import { rmSync } from "node:fs";
import { join } from "node:path";
import { formatErrorResponse } from "../../bridge";
import { isUnattendedAgyAcpHttpTurn } from "../../adapters/agy-acp/policy";
import { FORWARD_HEADERS } from "../../adapters/openai-responses/passthrough";
import { copyResponsesClientMetadata } from "../../adapters/openai-responses/transport";
import { getConfigDir } from "../../config";
import type { AdmissionLease } from "../../lib/admission";
import { isProxyError } from "../../lib/client-error-body";
import type { ClientFacingModelLabel } from "../../lib/error-destination";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import type { RequestExecutionBudget } from "../../lib/request-execution-budget";
import { WORKFLOW_LOCAL_REFUSAL_HEADER } from "../../lib/workflow-budget";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { buildCompactV1Output, decodeCompactionSummary, extractCompactUserMessages } from "../../responses/compaction";
import { appendRetentionNotice, applyReasoningRetention, type ReasoningRetentionResult } from "../../responses/reasoning-retention";
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";
import type { CapturedAdmissionPolicy } from "../../types/admission-policy";
import { resolveContextPrincipal, type DataPlaneAdmission } from "../auth-cors";
import { consumeForInspection } from "../relay";
import { markInternalRequestBody } from "../request-decompress";
import type { RequestLogContext } from "../request-log";
import { linkRequestSessionLane } from "../request-log-conversation";
import { rememberCompactHandoffRoute } from "./compact-handoff-route";
import { compactCancelledResponse } from "./compact-native-dispatch";
import { wrapAutoCompactionGpt6LunaErrorResponse, type CompactionRoutingOverride } from "./compaction-routing";
import { upstreamErrorCode } from "./context-overflow";
import { handleResponses } from "./core";
import { disabledProviderPreflightResponse, localAcpPreflightResponse } from "./vibe-acp-preflight";

async function decodeCompactTurnJson(response: Response, signal: AbortSignal): Promise<{
  json?: { output?: unknown[]; status?: unknown; error?: unknown };
  errorResponse?: Response;
}> {
  if (hasResponseMediaType(response.headers, "text/event-stream")) {
    if (!response.body) return { errorResponse: formatErrorResponse(502, "server_error", "compaction turn returned an empty event stream") };
    const terminal = { status: "incomplete" as "completed" | "failed" | "incomplete" };
    let completed: { id?: unknown; output?: unknown; status?: unknown } | undefined;
    await new Promise<void>(resolve => {
      consumeForInspection(response.body!, status => { terminal.status = status; }, signal, resolve, undefined, undefined, value => { completed = value; });
    });
    if (signal.aborted) return { errorResponse: compactCancelledResponse() };
    if (terminal.status !== "completed" || !completed) {
      return { errorResponse: formatErrorResponse(502, "upstream_error", `compaction turn did not complete (status: ${terminal.status})`) };
    }
    return { json: completed as { output?: unknown[]; status?: unknown; error?: unknown } };
  }
  try {
    return { json: await response.json() as { output?: unknown[]; status?: unknown; error?: unknown } };
  } catch {
    return { errorResponse: formatErrorResponse(502, "server_error", "compaction turn returned a non-JSON response") };
  }
}

function buildRoutedCompactionOutput(
  json: { output?: unknown[]; status?: unknown; error?: unknown },
  inputItems: unknown[],
  retention: ReasoningRetentionResult,
): { response: Response; ok: boolean } {
  if (json.error) {
    const message = typeof json.error === "string" ? json.error : (json.error as { message?: unknown })?.message;
    return { ok: false, response: formatErrorResponse(502, "upstream_error", typeof message === "string" ? message : "compaction turn failed") };
  }
  if (json.status !== "completed") {
    return { ok: false, response: formatErrorResponse(502, "upstream_error", `compaction turn did not complete (status: ${String(json.status ?? "unknown")})`) };
  }
  const compactionItems = (json.output ?? []).filter(
    (item): item is { type: string; encrypted_content?: string } => Boolean(item) && typeof item === "object" && (item as { type?: string }).type === "compaction",
  );
  if (compactionItems.length !== 1) {
    return { ok: false, response: formatErrorResponse(502, "invalid_response_error", `compaction turn produced ${compactionItems.length} compaction items, expected exactly 1`) };
  }
  const encrypted = compactionItems[0]!.encrypted_content;
  if (typeof encrypted === "string" && encrypted.trim().length > 0 && !encrypted.startsWith("ocx1:")) {
    const output = [...compactionItems, ...(retention.retainedReasoning ?? [])];
    if (retention.archived) {
      output.push({ type: "message", role: "user", content: [{ type: "input_text", text: appendRetentionNotice("", retention.archived).trimStart() }] });
    }
    return { ok: true, response: new Response(JSON.stringify({ output }), { headers: { "Content-Type": "application/json" } }) };
  }
  const decoded = typeof encrypted === "string" ? decodeCompactionSummary(encrypted) : null;
  if (decoded === null || decoded.trim().length === 0) {
    return { ok: false, response: formatErrorResponse(502, "invalid_response_error", "compaction turn produced an empty summary") };
  }
  const output = [...buildCompactV1Output(extractCompactUserMessages(inputItems), appendRetentionNotice(decoded, retention.archived)), ...(retention.retainedReasoning ?? [])];
  return { ok: true, response: new Response(JSON.stringify({ output }), { headers: { "Content-Type": "application/json" } }) };
}

function buildRoutedCompactionRequest(
  req: Request,
  route: RouteResult,
  raw: { model: string; input?: unknown; [key: string]: unknown },
  inputItems: unknown[],
  daybreakCompact: boolean,
): Request {
  const internalHeaders = new Headers({ "content-type": "application/json" });
  for (const name of FORWARD_HEADERS) {
    const value = req.headers.get(name);
    if (value || (value !== null && (name === "x-codex-installation-id" || name === "x-codex-turn-metadata"))) internalHeaders.set(name, value);
  }
  copyResponsesClientMetadata(internalHeaders, req.headers, route.provider);
  const internalReq = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: internalHeaders,
    body: JSON.stringify({
      ...raw,
      stream: isCanonicalOpenAiForwardProvider(route.provider) || daybreakCompact || route.combo ? true : false,
      input: [...inputItems, { type: "compaction_trigger" }],
    }),
  });
  linkRequestSessionLane(req, markInternalRequestBody(internalReq));
  return internalReq;
}

export async function executeRoutedCompactionTurn(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  route: RouteResult;
  raw: { model: string; input?: unknown; [key: string]: unknown };
  daybreakCompact: boolean;
  sendBudget: RequestExecutionBudget;
  nativeNotFound?: Response;
  turnAdmissionLease?: AdmissionLease;
  admission?: DataPlaneAdmission;
  clientModelLabel?: ClientFacingModelLabel;
  compactionRoutingOverride?: CompactionRoutingOverride | null;
  advisorAdmissionPolicy?: CapturedAdmissionPolicy;
}): Promise<Response> {
  const { req, config, logCtx, route, raw, sendBudget, nativeNotFound } = args;
  const agyAcpUnattendedHttpTurn = isUnattendedAgyAcpHttpTurn(req.headers, raw);
  if (!route.combo) {
    const disabled = disabledProviderPreflightResponse({ adapterName: route.provider.adapter, logCtx });
    if (disabled) return disabled;
  }
  if (agyAcpUnattendedHttpTurn && !route.combo && route.routeKind !== "policy"
    && (route.provider.adapter === "agy-acp" || route.provider.adapter === "vibe-acp")) {
    const refusal = localAcpPreflightResponse({
      adapterName: route.provider.adapter, provider: route.provider, requestHeaders: req.headers, forwardHeaders: req.headers,
      body: raw, unattendedHttpTurn: true, comboAttempt: false, internalDecisionCall: false, subagentFallback: false, logCtx,
    });
    if (refusal) return refusal;
  }
  const rawInputItems = Array.isArray(raw.input) ? (raw.input as unknown[]) : [];
  const retention: ReasoningRetentionResult = config.reasoningRetention?.enabled === true && !isCanonicalOpenAiForwardProvider(route.provider)
    ? applyReasoningRetention(rawInputItems, {
      archiveDir: join(getConfigDir(), "reasoning-archive"),
      contextWindow: route.staticPolicy.model.contextWindow ?? route.staticPolicy.model.maxInputTokens,
      maxContextPercent: config.reasoningRetention?.maxContextPercent,
      maxTokens: config.reasoningRetention?.maxTokens,
    })
    : { input: rawInputItems };
  let keepArchive = false;
  try {
    const inputItems = retention.input;
    const internalReq = buildRoutedCompactionRequest(req, route, raw, inputItems, args.daybreakCompact);
    const sendsBeforeHandoff = sendBudget.used;
    const prior = { terminalSource: logCtx.terminalSource, errorCode: logCtx.errorCode, localReason: logCtx.localTerminalReason, spendDetail: logCtx.spendRefusalDetail };
    const response = await handleResponses(internalReq, config, logCtx, {
      clientModelLabel: args.clientModelLabel, abortSignal: req.signal, turnAdmissionLease: args.turnAdmissionLease, sendBudget,
      compactionRecoveryKind: "compaction-v1", compactionRoutingOverride: args.compactionRoutingOverride,
      advisorAdmissionPolicy: args.advisorAdmissionPolicy,
      replayPrincipal: { clientPrincipalId: resolveContextPrincipal(req, config, args.admission) },
      agyAcpUnattendedHttpTurn,
      ...(args.admission ? { admission: args.admission } : {}),
    });
    if (req.signal.aborted) {
      void response.body?.cancel(req.signal.reason).catch(() => undefined);
      void nativeNotFound?.body?.cancel(req.signal.reason).catch(() => undefined);
      return compactCancelledResponse();
    }
    if (nativeNotFound && response.status === 429 && sendBudget.used === sendsBeforeHandoff && isProxyError(response)
      && (response.headers.has(WORKFLOW_LOCAL_REFUSAL_HEADER) || upstreamErrorCode(await response.clone().text()) === "request_send_budget_exhausted")) {
      await response.body?.cancel().catch(() => undefined);
      logCtx.terminalSource = prior.terminalSource;
      logCtx.errorCode = prior.errorCode;
      logCtx.localTerminalReason = prior.localReason;
      logCtx.spendRefusalDetail = prior.spendDetail;
      return nativeNotFound;
    }
    void nativeNotFound?.body?.cancel().catch(() => undefined);
    if (!response.ok) return wrapAutoCompactionGpt6LunaErrorResponse(args.compactionRoutingOverride, response);
    const decoded = await decodeCompactTurnJson(response, req.signal);
    if (decoded.errorResponse) return wrapAutoCompactionGpt6LunaErrorResponse(args.compactionRoutingOverride, decoded.errorResponse);
    if (req.signal.aborted) return compactCancelledResponse();
    const built = buildRoutedCompactionOutput(decoded.json!, inputItems, retention);
    if (built.ok) {
      if (!args.compactionRoutingOverride) rememberCompactHandoffRoute(req, args.admission, raw.model);
      keepArchive = true;
    }
    return built.ok ? built.response : wrapAutoCompactionGpt6LunaErrorResponse(args.compactionRoutingOverride, built.response);
  } finally {
    if (!keepArchive && retention.archived) rmSync(retention.archived.path, { force: true });
  }
}
