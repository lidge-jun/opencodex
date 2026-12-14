import { clientFacingModelText } from "../../lib/error-destination";
import { isProxyError, ownedChatErrorPayload } from "../../lib/client-error-body";
import type { AdapterEvent, OcxConfig, OcxProviderConfig } from "../../types";
import { effectiveAdapterContract } from "../../adapters/registry";
import { carryResponseToolOwnership } from "./response-tool-ownership";
import { routeConcreteModel, type RouteResult } from "../../router";
import { preservesPhysicalComboProvider, resolveComboId } from "../../combos/identifiers";
import { copyPlainData } from "../../lib/plain-data";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { readBoundedResponseBytes } from "../../lib/bounded-body";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import { isRequestExecutionBudget, type RequestExecutionBudget, type SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import {
  applyTerminalRefusalClientHeaders, carryReplayRefusal, hasExplicitClientReplayVeto, isAutomaticReplayBlocked,
  isNonReplayableUpstreamCode, markResponseNonReplayable, observedReplayRefusalCode, projectReplayRefusal,
  REPLAY_REFUSAL_NO_RETRY_HEADER, REPLAY_REFUSAL_NO_RETRY_VALUE, replayRefusalVerdict, requireClientReplayVeto, TRANSIENT_RETRY_MAX_ATTEMPTS,
} from "../../lib/upstream-retry";
import { httpStatusFromTerminalError, isCyberPolicyCode, isTerminalRefusalCode } from "../../lib/errors";
import { isCanonicalOpenAiForwardProvider, supportsNativeResponsesCompactEndpoint, supportsNativeResponsesCompactionTrigger } from "../../providers/openai-tiers";
import { bridgeToResponsesSSE, formatErrorResponse } from "../../bridge";
import { buildCompactV1Output, decodeCompactionSummary, encodeCompactionSummary, extractCompactUserMessages } from "../../responses/compaction";
import { bufferedCompactionFailure } from "../../responses/compaction-summary";
import {
  decodeRetainedCompaction, encodeRetainedCompaction, expandRetainedCompactionInput, isRetainedCompactionEnvelopeItem,
} from "../../responses/retained-compaction";
import { collectReasoningTexts, isLocallyRetainedReasoningItem } from "../../responses/reasoning-retention";
import { isOpaqueReasoningItem } from "../../responses/reasoning-envelope";
import { finishRequestAttempt, usageFromResponsesPayload, type RequestLogContext } from "../request-log";
import { restoreLocalFailureState, takeLocalFailureState } from "../request-log-failure-detail";
import { linkRequestSessionLane } from "../request-log-conversation";
import { isNativePassthroughSseResponse, markNativePassthroughSseResponse, isEagerRelaySseResponse, markEagerRelaySseResponse } from "../relay";
import type { HandleResponsesOptions } from "./core-options";
import { consumeComboFailure, createChildPassthroughCallbackGate } from "./core-combo-failure";
import { failedTerminalReplayVerdict, preflightComboStreamResponse } from "./combo-stream-preflight";
import { conversationCarriesUploadedFiles } from "./account-change-state";
import { selfContainedResponsesBody } from "./reset-replay";
import {
  decideCompactionOverflowShrink, decideCompactionRecovery, readCompactionRecoveryConfig,
  type CompactionRecoveryEvidence,
} from "./compaction-recovery-policy";
import {
  compactionOverflowShrinkNotice, compactionOverflowShrinkRatio, shrinkCompactionInputForOverflow,
  type CompactionOverflowShrink, type CompactionOverflowShrinkOptions,
} from "../../responses/compaction-overflow-shrink";
import { runWithPreTurnCompaction429Fallback } from "./compaction-preturn-fallback";
import { sanitizeNonReplayableUpstreamError } from "./non-replayable-error";

type Options = HandleResponsesOptions & { translatorBudget: TranslatorBudget };
type Dispatch = (req: Request, config: OcxConfig, log: RequestLogContext, options: Options) => Promise<Response>;
const MAX_BYTES = 32 * 1024 * 1024;
const RETAINED_USER_CHARS = 80_000;
/**
 * Same-origin reset replay admits client-owned shell, computer and patch pairs, but cross-provider
 * compaction recovery parses the input through `parseRequest`, which cannot preserve these items
 * (and translated routes refuse `computer_call_output`). Keep them out of `portableBody`.
 */
const NON_PORTABLE_CLIENT_TOOL_HISTORY_TYPES: ReadonlySet<string> = new Set([
  "local_shell_call", "local_shell_call_output",
  "shell_call", "shell_call_output",
  "computer_call", "computer_call_output",
  "apply_patch_call", "apply_patch_call_output",
]);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const token = (value: unknown): string | undefined => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;

function identity(route: RouteResult): string {
  return JSON.stringify([route.providerName, route.modelId, route.codexAccountMode ?? "", route.codexAccountNamespace ?? ""]);
}

function physicalSends(log: RequestLogContext): number {
  // activeAttempt normally also belongs to attempts: count each receipt exactly once.
  const attempts = new Set([...(log.attempts ?? []), ...(log.activeAttempt ? [log.activeAttempt] : [])]);
  return [...attempts].reduce((sum, attempt) => sum + Math.max(0, attempt.sendCount), 0);
}

/** Reconcile only this leg's physical receipts; never charge already-booked adapter sends again. */
function settlePhysicalSends(log: RequestLogContext, budget: RequestExecutionBudget, beforeSends: number, beforeUsed: number, reported: number, permit?: SingleUseDispatchPermit): number {
  const sent = Math.max(0, physicalSends(log) - beforeSends);
  // A legacy fetch leg does not claim the hop through adapterDispatchBudget. Settle its
  // prepaid booking explicitly; an adapter-owned leg already claimed it, making this a no-op.
  if (sent > 0) permit?.assumeCharge();
  else permit?.release();
  // An external report may settle a prepaid booking without changing used. Its explicit
  // receipt outranks the numeric delta, or the same source send would be charged twice.
  const unreported = Math.max(0, sent - Math.max(reported, Math.max(0, budget.used - beforeUsed)));
  if (unreported > 0 && !budget.spendEnforced) budget.used += unreported;
  return sent;
}

function portableBody(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.input) || body.store === true || conversationCarriesUploadedFiles(body)) return false;
  if (body.input.some(item => record(item) && typeof item.type === "string" && NON_PORTABLE_CLIENT_TOOL_HISTORY_TYPES.has(item.type))) return false;
  // Native ciphertext cannot be summarized by another provider. Never silently replace it with a note.
  if (body.input.some(item => record(item) && ["compaction", "compaction_summary", "context_compaction"].includes(String(item.type))
    && typeof item.encrypted_content === "string" && !item.encrypted_content.startsWith("ocx1:") && !decodeRetainedCompaction(item.encrypted_content))) return false;
  // The replay check accepts these because a second send to the same origin only repeats the
  // inference. Another provider is a different question: agent_message content can be backend
  // ciphertext it cannot read (#9185).
  if (body.input.some(item => record(item) && (item.type === "agent_message" || item.type === "configuration_update"))) return false;
  const input = body.input.filter(item => !record(item) || item.type !== "compaction_trigger");
  return selfContainedResponsesBody({ ...body, store: false, input }, { namelessClientTools: false });
}

function routed(route: RouteResult, kind: "compaction-v1" | "compaction-v2"): boolean {
  return !route.combo && route.routeKind !== "policy" && route.routeReason !== "default-provider"
    && !isCanonicalOpenAiForwardProvider(route.provider)
    && !(kind === "compaction-v1"
      ? supportsNativeResponsesCompactEndpoint(route.providerName, route.provider)
      : supportsNativeResponsesCompactionTrigger(route.provider));
}

function resolvesToCombo(config: OcxConfig, selector: string): boolean {
  return !preservesPhysicalComboProvider(config) && resolveComboId(config, selector) !== null;
}

/**
 * How a shrink retry on this route sizes its input. Items the retry never sends upstream are
 * neither counted nor removed. Local reasoning retention withholds every reasoning item and
 * retained frame on a routed v2 attempt, but only when some reasoning is readable
 * (`prepareCompactionRetention` keeps the body unchanged otherwise), and routed v1 removed them
 * before its snapshot (compact.ts). An adapter that builds from parsed messages never sends
 * reasoning `parseRequest` turns into nothing. A passthrough Responses adapter forwards the raw
 * input unless the provider drops every reasoning item (`dropResponsesReasoningItems`). An earlier
 * retained compaction envelope reaches the provider as its summary plus its reasoning frames, so
 * it counts at that size, without the frames retention withholds.
 */
export function compactionShrinkSizing(
  config: OcxConfig, kind: "compaction-v1" | "compaction-v2",
  provider: Pick<OcxProviderConfig, "adapter" | "dropResponsesReasoningItems">, input: readonly unknown[],
): CompactionOverflowShrinkOptions {
  let withheld = false;
  if (config.reasoningRetention?.enabled === true && kind !== "compaction-v1") {
    try { withheld = collectReasoningTexts(expandRetainedCompactionInput(input)).length > 0; } catch { /* The first attempt refused a malformed envelope. */ }
  }
  let passthrough = true;
  try { passthrough = effectiveAdapterContract(provider.adapter).wire === "openai-responses"; } catch { /* Unknown adapter: count everything. */ }
  const dropsAllReasoning = passthrough && provider.dropResponsesReasoningItems === true;
  const localOnly = (item: unknown) => (withheld && isLocallyRetainedReasoningItem(item))
    || (dropsAllReasoning && !!item && typeof item === "object" && (item as { type?: unknown }).type === "reasoning")
    || (!passthrough && isOpaqueReasoningItem(item));
  const sentChars = (item: unknown): number | undefined => {
    if (!isRetainedCompactionEnvelopeItem(item)) return undefined;
    try {
      const parts = expandRetainedCompactionInput([item]) as unknown[];
      return parts.reduce<number>((sum, part) => sum + (localOnly(part) ? 0 : JSON.stringify(part).length), 0);
    } catch { return undefined; }
  };
  return { localOnly, sentChars };
}

/** One reader, bounded bytes, and an exact replacement body; never clone a live stream. */
async function bufferedJson(response: Response, signal: AbortSignal): Promise<{ response: Response; json?: Record<string, unknown> }> {
  const bytes = await readBoundedResponseBytes(response, { signal, maxBytes: MAX_BYTES, inactivityTimeoutMs: 300_000 });
  if (bytes.oversized) return { response: formatErrorResponse(502, "translation_buffer_limit", "Compaction recovery response exceeded its byte limit") };
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const replacement = new Response(bytes.bytes, { status: response.status, statusText: response.statusText, headers });
  carryResponseToolOwnership(response, replacement);
  carryReplayRefusal(response, replacement);
  try {
    const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.bytes));
    return { response: replacement, ...(record(json) ? { json } : {}) };
  } catch { return { response: replacement }; }
}

/**
 * Opt-in recovery for routed compaction only. Native compact/ciphertext, stored continuations,
 * policy/combo routes and hosted tools retain their original failure. This owns no credentials.
 */
export async function runWithCompactionRecovery(
  req: Request, config: OcxConfig, logCtx: RequestLogContext, options: Options, dispatch: Dispatch,
): Promise<Response> {
  return runWithPreTurnCompaction429Fallback(req, config, logCtx, options, runConfiguredCompactionRecovery(dispatch));
}

function runConfiguredCompactionRecovery(dispatch: Dispatch): Dispatch {
  return async (req, config, logCtx, options) => {
  const configured = readCompactionRecoveryConfig(config.compactionRecovery);
  // A saved emergency selector that became a combo alias keeps the original failure; the
  // same-route shrink below never leaves the conversation's route, so it may still run.
  const recovery = configured && !resolvesToCombo(config, configured.model) ? configured : null;
  const shrinkOnOverflow = config.compactionOverflowShrink === true;
  const kind = options.compactionRecoveryKind ?? "compaction-v2";
  if ((!recovery && !shrinkOnOverflow) || options.compactionRecoveryAttempted || options.comboAttempt
    || (options.inboundWire && options.inboundWire !== "responses")) {
    return dispatch(req, config, logCtx, options);
  }
  let snapshot: Record<string, unknown> | undefined;
  let snapshotBytes = 0;
  let sourceRoute: RouteResult | undefined;
  let partialOutput = false;
  let replayUnsafe = false;
  let adapterError: Extract<AdapterEvent, { type: "error" }> | undefined;
  let sourceFailure: Response | undefined;
  let recoveryPermit: SingleUseDispatchPermit | undefined;
  let restoreSourceLog: ((attemptStatus?: number) => void) | undefined;
  let sourceReportedSends = 0;
  const gate = createChildPassthroughCallbackGate(options);
  const signal = options.abortSignal ?? req.signal;
  const spentBefore = options.sendBudget?.used ?? 0;
  const sendsBefore = physicalSends(logCtx);
  const firstOptions: Options = {
    ...options,
    onCompactionRecoverySendsReported(count) {
      sourceReportedSends += count;
      options.onCompactionRecoverySendsReported?.(count);
    },
    onRequestBodyParsed(body) {
      options.onRequestBodyParsed?.(body);
      if (!record(body) || !Array.isArray(body.input) || typeof body.model !== "string"
        || !body.input.some(item => record(item) && item.type === "compaction_trigger") || !portableBody(body)) return;
      const users = extractCompactUserMessages(body.input);
      if ((users.at(-1)?.length ?? 0) > RETAINED_USER_CHARS) return;
      try {
        const bytes = jsonUtf8Bytes(body, MAX_BYTES);
        const reservation = options.translatorBudget.reserveTransient(bytes, { kind: "request_copies" });
        try {
          const copy = copyPlainData(body);
          if (!copy.ok) return;
          snapshot = copy.value;
          snapshotBytes = bytes;
          reservation.commitRetained();
        } finally { reservation.release(); }
      } catch { /* Optional recovery cannot reject an otherwise valid original request. */ }
    },
    onCompactionRecoveryRoute(route) {
      options.onCompactionRecoveryRoute?.(route);
      if (snapshot && routed(route, kind)) sourceRoute = { ...route };
    },
    onCompactionRecoveryAdapterEvent(event) {
      options.onCompactionRecoveryAdapterEvent?.(event);
      if (!snapshot) return;
      if (event.type === "heartbeat") replayUnsafe ||= event.replayUnsafe === true;
      else if (event.type === "error") adapterError = event;
      else if (event.type !== "done") partialOutput = true;
    },
    onResponseComplete: model => snapshot ? gate.onResponseComplete(model) : options.onResponseComplete?.(model),
    onNativePassthroughTerminal: status => snapshot ? gate.onTerminal(status) : options.onNativePassthroughTerminal?.(status),
    onNativePassthroughCancel: () => snapshot ? gate.onCancel() : options.onNativePassthroughCancel?.(),
  };
  try {
    let response = await dispatch(req, config, logCtx, firstOptions);
    if (firstOptions.compactionRoutingOverride && !options.compactionRoutingOverride) {
      options.compactionRoutingOverride = firstOptions.compactionRoutingOverride;
    }
    const keep = (value: Response) => { gate.commit(); return value; };
    if (!snapshot || !sourceRoute || signal.aborted || req.signal.aborted) return keep(response);
    // A veto already stops recovery. A buffered HTTP success can still need a client-facing failure status.
    if (isAutomaticReplayBlocked(response) && (!response.ok || !hasResponseMediaType(response.headers, "application/json"))) return keep(response);
    let target: RouteResult | undefined;
    if (recovery) {
      try {
        const resolved = routeConcreteModel(config, recovery.model);
        if (!resolved.credentialDomainRewrite && routed(resolved, kind) && identity(sourceRoute) !== identity(resolved)) target = resolved;
      } catch { /* An unroutable emergency selector leaves only the same-route shrink. */ }
    }
    if (!target && !shrinkOnOverflow) return keep(response);
    const budget = options.sendBudget;
    const settleSourceSends = () => budget && isRequestExecutionBudget(budget)
      ? settlePhysicalSends(logCtx, budget, sendsBefore, spentBefore, sourceReportedSends) : 0;
    const originalModel = firstOptions.clientModelLabel ? clientFacingModelText(firstOptions.clientModelLabel)
      : firstOptions.compactionRoutingOverride?.sourceModel ?? String(snapshot.model);
    // Use the established protocol commit boundary. For runTurn streams the direct event
    // observer additionally preserves side-effect heartbeats that the bridge does not publish.
    if (response.ok && hasResponseMediaType(response.headers, "text/event-stream")) {
      const native = isNativePassthroughSseResponse(response);
      const eager = isEagerRelaySseResponse(response);
      const preflight = await preflightComboStreamResponse(response, logCtx);
      response = preflight.response;
      if (preflight.kind !== "failed") {
        if (native) markNativePassthroughSseResponse(response);
        if (eager) markEagerRelaySseResponse(response);
        return keep(response);
      }
    } else if (response.ok) {
      const summaryFailure = bufferedCompactionFailure(response);
      const buffered = await bufferedJson(response, signal);
      response = buffered.response;
      const json = buffered.json;
      if (!json || json.status !== "failed" || (Array.isArray(json.output) && json.output.length > 0)) return keep(response);
      const verdict = replayRefusalVerdict(json);
      const code = verdict.refusalCode ?? observedReplayRefusalCode(response);
      const failed = code
        ? projectReplayRefusal(code, verdict.explicitVeto || hasExplicitClientReplayVeto(response) || adapterError?.retryable === false)
        : Response.json(summaryFailure ? { error: summaryFailure } : { error: json.error, response: json }, { status: adapterError?.status ?? 502 });
      if (!code && failedTerminalReplayVerdict(json)) applyTerminalRefusalClientHeaders(failed.headers);
      void response.body?.cancel().catch(() => undefined);
      response = carryResponseToolOwnership(response, carryReplayRefusal(response, failed));
      if (!code && summaryFailure) {
        requireClientReplayVeto(response);
        settleSourceSends();
        return keep(response);
      }
    }
    if (response.ok || replayUnsafe || partialOutput || signal.aborted || req.signal.aborted) {
      if (replayUnsafe) markResponseNonReplayable(response);
      return keep(response);
    }
    if (adapterError?.retryable === false) requireClientReplayVeto(response);
    const failure = await consumeComboFailure(response, signal, Date.now(), undefined, !isProxyError(response));
    response = failure.response;
    const code = token(adapterError?.code) ?? token(failure.upstreamCode);
    const errorType = token(adapterError?.errorType) ?? token(failure.upstreamType);
    // Reset-only fetch legs report their physical receipt but historically leave used alone.
    // Reconcile only a failed, eligible compaction; successful/disabled requests stay unchanged.
    const sourceSends = settleSourceSends();
    const evidence: CompactionRecoveryEvidence = {
      requestKind: options.compactionRecoveryKind ?? "compaction-v2", recoveryAttempts: 0,
      cancelled: signal.aborted || req.signal.aborted, nonReplayable: !!failure.nonReplayable || isNonReplayableUpstreamCode(code),
      partialOutput, toolEffects: replayUnsafe,
      remainingSends: budget && isRequestExecutionBudget(budget) ? budget.remainingBaseSends(TRANSIENT_RETRY_MAX_ATTEMPTS) : 0,
      originalModel: identity(sourceRoute), fallbackModel: identity(target ?? sourceRoute), provider: sourceRoute.provider.adapter,
      httpStatus: adapterError?.status ?? response.status, responseStatus: "failed", errorCode: code, errorType,
      authenticationDenied: response.status === 401 || response.status === 403,
      policyDenied: isCyberPolicyCode(code), budgetDenied: code === "translation_buffer_limit",
      refusal: isTerminalRefusalCode(code), upstreamFailure: sourceSends > 0,
    };
    // A classified overflow first retries the conversation's own route with a smaller input, the
    // remedy codex-rs applies to local compaction. It keeps the history on the selected provider.
    let shrink: CompactionOverflowShrink | undefined;
    // A source reached through a cross-provider redirect cannot be re-sent under the recovery
    // provider guard, so it keeps the emergency rung (or the original failure) as before.
    if (!sourceRoute.credentialDomainRewrite && decideCompactionOverflowShrink(shrinkOnOverflow, evidence).shrink
      && Array.isArray(snapshot.input)) {
      const reported = failure.upstreamMessage ?? adapterError?.message ?? failure.classificationText;
      const candidate = shrinkCompactionInputForOverflow(snapshot.input, compactionOverflowShrinkRatio(reported),
        compactionShrinkSizing(config, kind, sourceRoute.provider, snapshot.input));
      if (candidate.changed) shrink = candidate;
    }
    if (!budget || !isRequestExecutionBudget(budget)) return keep(response);
    let childRoute: RouteResult;
    let childModel: string;
    if (shrink) {
      childRoute = sourceRoute;
      // Re-send the selector exactly as the first attempt parsed it. Rebuilding it from the resolved
      // route would be read as a fresh public selector and could take a further redirect hop.
      childModel = String(snapshot.model);
    } else {
      const decision = target ? decideCompactionRecovery(recovery, evidence) : undefined;
      // The original attempt may have yielded while an operator assigned this selector to a combo.
      if (!target || !decision?.recover || resolvesToCombo(config, decision.model)) return keep(response);
      childRoute = target;
      childModel = decision.model;
    }
    const fallbackBeforeSends = physicalSends(logCtx);
    const fallbackBeforeUsed = budget.used;
    const reservation = budget.reserveDispatch({
      sendClass: "combo-failover", targetKey: `${shrink ? "compaction-shrink" : "compaction"}:${identity(childRoute)}`,
      countedExternally: true, replaySafe: true,
    });
    if (!reservation.allowed) return keep(response);
    recoveryPermit = reservation.permit;
    sourceFailure = response;
    gate.discard();
    // Finish the first physical attempt while retaining its receipt in attempts[].
    if (logCtx.activeAttempt) finishRequestAttempt(logCtx.activeAttempt, response.status,
      Math.max(0, Date.now() - (logCtx.activeAttemptStartedAt ?? Date.now())), logCtx.activeAttempt.usage ?? logCtx.usage);
    // Snapshot the original log fields before the fallback rewrites them: a failed fallback
    // returns the original failure, so the log must keep describing that failure, not the
    // fallback's model, provider, route decision or terminal error.
    const SOURCE_LOG_FIELDS = [
      "model", "provider", "providerAdapter", "requestedAlias", "servedModel", "wireModel",
      "resolvedModel", "routeDecision", "tierOutcome", "activeTierMetadata", "usage",
      "usageFromBridge", "upstreamError", "terminalHttpStatus", "terminalErrorCode",
      "terminalIncompleteReason", "errorCode",
    ] as const;
    const sourceLog: Partial<Record<keyof RequestLogContext, unknown>> = {};
    const logFields = logCtx as unknown as Record<string, unknown>;
    for (const field of SOURCE_LOG_FIELDS) sourceLog[field] = logCtx[field];
    // The source's local verdict leaves with it; a non-local detail stays as the source's own record.
    const sourceLocal = takeLocalFailureState(logCtx);
    const sourceDetail = logCtx.failureDetail;
    restoreSourceLog = (attemptStatus?: number) => {
      if (logCtx.activeAttempt) finishRequestAttempt(logCtx.activeAttempt, attemptStatus ?? sourceFailure!.status,
        Math.max(0, Date.now() - (logCtx.activeAttemptStartedAt ?? Date.now())), logCtx.activeAttempt.usage ?? logCtx.usage);
      delete logCtx.activeAttempt;
      delete logCtx.activeAttemptStartedAt;
      // The fallback's own local verdict (mark and detail) must not describe the restored source.
      if (takeLocalFailureState(logCtx).local && sourceDetail) logCtx.failureDetail = sourceDetail;
      for (const field of SOURCE_LOG_FIELDS) {
        if (sourceLog[field] === undefined) delete logFields[field];
        else logFields[field] = sourceLog[field];
      }
      restoreLocalFailureState(logCtx, sourceLocal);
    };
    delete logCtx.activeAttempt;
    delete logCtx.activeAttemptStartedAt;
    delete logCtx.usage;
    delete logCtx.usageFromBridge;
    delete logCtx.upstreamError;
    delete logCtx.terminalHttpStatus;
    delete logCtx.terminalErrorCode;
    delete logCtx.terminalIncompleteReason;
    const headers = new Headers(req.headers);
    // Another provider must not receive the caller's credentials. A same-route shrink goes back to
    // the destination that already received them, so it keeps the first attempt's headers.
    if (!shrink) {
      headers.delete("authorization");
      headers.delete("chatgpt-account-id");
    }
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    const nextBody = { ...snapshot, ...(shrink ? { input: shrink.input } : {}), model: childModel, stream: false, store: false };
    const bytes = jsonUtf8Bytes(nextBody, MAX_BYTES);
    const serialization = options.translatorBudget.reserveTransient(bytes, { kind: "request_copies" });
    let fallback: Response;
    let fallbackReportedSends = 0;
    try {
      const child = new Request(req.url, { method: "POST", headers, body: JSON.stringify(nextBody), signal: req.signal });
      linkRequestSessionLane(req, child);
      // The source send is finished. The child reuses this account-load holder and may
      // select the same Kiro account, so return its lease before child admission can
      // acquire and replace the holder's reference.
      if (options.accountLoad?.lease) {
        options.accountLoad.lease.release();
        options.accountLoad.lease = null;
      }
      fallback = await dispatch(child, config, logCtx, {
        ...options, clientModelLabel: firstOptions.clientModelLabel, compactionRecoveryAttempted: true, compactionRecoveryPermit: recoveryPermit,
        compactionRecoveryTargetProvider: childRoute.providerName,
        // A shrink repeats the first attempt's routing decision; the emergency target keeps the logical model.
        compactionRoutingOverride: shrink ? firstOptions.compactionRoutingOverride ?? undefined : { sourceModel: originalModel },
        onRequestBodyRead: undefined, onRequestBodyParsed: undefined,
        onCompactionRecoveryRoute: undefined, onCompactionRecoveryAdapterEvent: undefined,
        onCompactionRecoverySendsReported: count => {
          fallbackReportedSends += count;
          options.onCompactionRecoverySendsReported?.(count);
        },
        onResponseComplete: undefined, onNativePassthroughTerminal: undefined, onNativePassthroughCancel: undefined,
      });
    } finally {
      settlePhysicalSends(logCtx, budget, fallbackBeforeSends, fallbackBeforeUsed, fallbackReportedSends, recoveryPermit);
      serialization.release();
    }
    if (signal.aborted || req.signal.aborted) {
      void fallback.body?.cancel().catch(() => undefined);
      return formatErrorResponse(499, "client_cancelled", "Client cancelled compact request");
    }
    if (!fallback.ok) {
      // A terminal replacement describes the last physical attempt. Publishing the earlier
      // retryable source failure would lose its veto and invite another send of the turn.
      if (isAutomaticReplayBlocked(fallback)) {
        void response.body?.cancel().catch(() => undefined);
        requireClientReplayVeto(fallback);
        return carryResponseToolOwnership(fallback, await sanitizeNonReplayableUpstreamError(fallback, signal));
      }
      void fallback.body?.cancel().catch(() => undefined);
      restoreSourceLog?.(fallback.status);
      return response;
    }
    const completed = await bufferedJson(fallback, signal);
    const json = completed.json;
    if (json?.status === "failed" || json?.status === "incomplete") {
      const errors = [json.error, json.last_error, json].filter(record);
      const verdict = replayRefusalVerdict(json);
      const refusalCode = verdict.refusalCode ?? observedReplayRefusalCode(completed.response);
      if (refusalCode || isAutomaticReplayBlocked(completed.response) || failedTerminalReplayVerdict(json)) {
        void response.body?.cancel().catch(() => undefined);
        void completed.response.body?.cancel().catch(() => undefined);
        const safe = refusalCode ? projectReplayRefusal(refusalCode, verdict.explicitVeto || hasExplicitClientReplayVeto(completed.response)) : projectBufferedFallbackFailure(completed.response.status, errors, bufferedCompactionFailure(fallback));
        return carryResponseToolOwnership(completed.response, carryReplayRefusal(completed.response, safe));
      }
    }
    const items = json && Array.isArray(json.output) ? json.output : [];
    const compactions = items.filter(value => record(value) && value.type === "compaction");
    const permitted = items.every(value => record(value) && (value.type === "compaction" || value.type === "reasoning"));
    const item = permitted && compactions.length === 1 ? compactions[0] as Record<string, unknown> : undefined;
    const structured = item && typeof item.encrypted_content === "string" ? decodeRetainedCompaction(item.encrypted_content) : null;
    const summary = structured?.summary ?? (item && typeof item.encrypted_content === "string" ? decodeCompactionSummary(item.encrypted_content) : null);
    if (json?.status !== "completed" || !summary?.trim()) {
      void completed.response.body?.cancel().catch(() => undefined);
      restoreSourceLog?.(completed.response.status);
      return response;
    }
    // v1 unpacks this text through buildCompactV1Output, which already re-adds retained user
    // messages as items; embedding them here too would duplicate the same text in the output.
    // A shrunk retry tells the next model that some history was cut before it was summarized.
    const summaryText = shrink ? `${summary}\n\n${compactionOverflowShrinkNotice(shrink)}` : summary;
    const preserved = options.compactionRecoveryKind === "compaction-v1" ? summaryText : (() => {
      const usersOnly = Array.isArray(snapshot.input) ? snapshot.input.filter(item => collectReasoningTexts([item]).length === 0) : snapshot.input;
      const retained = buildCompactV1Output(extractCompactUserMessages(usersOnly), summary).slice(0, -1);
      const userText = extractCompactUserMessages(retained).map((text, index) => `User message ${index + 1}:\n${text}`).join("\n\n");
      return `${summaryText}\n\nRetained original user messages (verbatim; preserve their goals and constraints):\n${userText}`;
    })();
    const encryptedContent = structured ? encodeRetainedCompaction(preserved, structured.reasoning) : encodeCompactionSummary(preserved);
    item!.encrypted_content = encryptedContent;
    json.model = originalModel;
    void completed.response.body?.cancel().catch(() => undefined);
    void response.body?.cancel().catch(() => undefined);
    if (snapshot.stream === true) {
      const usage = usageFromResponsesPayload(json.usage);
      async function* events(): AsyncGenerator<AdapterEvent> {
        yield { type: "text_delta", text: preserved };
        yield { type: "done", compactionEncryptedContent: encryptedContent, ...(usage ? { usage } : {}) };
      }
      return new Response(bridgeToResponsesSSE(events(), originalModel, undefined, undefined, undefined, undefined, 2_000,
        { compaction: true, translatorBudget: options.translatorBudget, onCompletedResponse: () => options.onResponseComplete?.(originalModel) }), { headers: { "content-type": "text/event-stream" } });
    }
    options.onResponseComplete?.(originalModel);
    return Response.json(json);
  } catch (error) {
    gate.discard();
    if (signal.aborted || req.signal.aborted) return formatErrorResponse(499, "client_cancelled", "Client cancelled compact request");
    if (sourceFailure) { restoreSourceLog?.(); return sourceFailure; }
    throw error;
  } finally {
    if (snapshotBytes) options.translatorBudget.releaseRetained(snapshotBytes, { kind: "request_copies" });
    recoveryPermit?.release();
    snapshot = undefined;
  }
  };
}

function projectBufferedFallbackFailure(httpStatus: number, errors: Record<string, unknown>[], summaryFailure?: ReturnType<typeof bufferedCompactionFailure>): Response {
  const upstream = errors.find(error => isNonReplayableUpstreamCode(error.code)) ?? errors[0];
  const type = typeof upstream?.type === "string" ? upstream.type : undefined;
  const code = typeof upstream?.code === "string" ? upstream.code : undefined;
  const status = httpStatusFromTerminalError({ type, code });
  const { error: { type: safeType, code: safeCode, message } } = ownedChatErrorPayload({
    status, type, code, evidence: { status, type, code },
  });
  const error = summaryFailure ?? { type: safeType, code: safeCode === code ? safeCode : null, message };
  const safe = Response.json({ status: "failed", retryable: false, output: [], error, last_error: error }, {
    status: httpStatus, headers: { [REPLAY_REFUSAL_NO_RETRY_HEADER]: REPLAY_REFUSAL_NO_RETRY_VALUE },
  });
  markResponseNonReplayable(safe);
  return safe;
}
