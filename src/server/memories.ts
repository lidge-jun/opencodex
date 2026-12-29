import { providerCapabilityRefusal } from "./provider-capability-refusal";
import { formatErrorResponse } from "../bridge";
import { codexSidecarPoolErrorResponse } from "./responses/codex-auth-error";
import {
  CodexAccountCooldownError, CodexAuthContextError, CodexMainProfileDrainingError, CodexDirectAuthenticationError,
  CodexPoolAuthenticationError, CodexThreadAffinityExpiredError, CodexMainSubstitutionUnavailableError,
  codexMainProfileDrainingResponse, cooldownErrorResponse, materializeCodexUpstreamAuth,
  isCodexAuthContextUsable, resolveCodexAuthContext, releaseCodexAuthContextProbeLease,
} from "../codex/auth-context";
import { isolateCodexPoolClientMetadata, mergeCodexSelectedHeaders } from "../codex/forward-transport-headers";
import { CodexInstallationIdUnavailableError } from "../codex/installation-id";
import { formatCodexProviderForLog } from "../codex/routing";
import { selectOpenAiForwardSidecar } from "../providers/openai-sidecar";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers-destination";
import { clearableDeadline, type ClearableDeadline } from "../lib/abort";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { formatClientRetryAfter } from "../lib/client-retry-after";
import type { AdmissionLease } from "../lib/admission";
import type { OcxConfig } from "../types";
import { admissionScopeDenial } from "./admission-model-scope";
import { ForwardAdmissionCredentialError, validateForwardAdmissionCredential, type DataPlaneAdmission } from "./auth-cors";
import { readBoundedJsonRequestBody } from "./request-decompress";
import { codexLogAccountId, decodeRequestErrorResponse } from "./responses";
import { codexAccountSelectionForTurn } from "./lifecycle";
import type { RequestLogContext } from "./request-log";

const MAX_BYTES = 16 * 1024 * 1024;
// Trace summarization runs a model upstream, so it gets more time than a history/notes lookup. The one
// deadline still starts before the body is read and bounds selection, dispatch and the response read.
const DEFAULT_DEADLINE_MS = 120_000;
let deadlineMs = DEFAULT_DEADLINE_MS;

/** Test seam: shortens the relay deadline; undefined restores the default. */
export function setMemoriesDeadlineForTests(ms: number | undefined): void {
  deadlineMs = ms ?? DEFAULT_DEADLINE_MS;
}

function cancelled(req: Request, deadline: ClearableDeadline): Response | undefined {
  if (req.signal.aborted) return formatErrorResponse(499, "client_closed_request", "Memory request canceled by client");
  if (deadline.didExpire()) return formatErrorResponse(504, "upstream_error", "Memory operation exceeded its deadline");
}

export async function handleMemories(
  req: Request, config: OcxConfig, logCtx: RequestLogContext, lease?: AdmissionLease,
  admission?: DataPlaneAdmission, revalidateAdmission?: () => DataPlaneAdmission | null,
): Promise<Response> {
  const deadline = clearableDeadline(deadlineMs, req.signal);
  try {
    return await relay(req, config, logCtx, deadline, lease, admission, revalidateAdmission);
  } finally { deadline.clear(); }
}

async function relay(
  req: Request, config: OcxConfig, logCtx: RequestLogContext, deadline: ClearableDeadline,
  lease?: AdmissionLease, admission?: DataPlaneAdmission, revalidateAdmission?: () => DataPlaneAdmission | null,
): Promise<Response> {
  const substituteMainCredential = admission?.source === "bearer";
  try { if (!substituteMainCredential) validateForwardAdmissionCredential(req.headers, config); }
  catch (err) {
    if (err instanceof ForwardAdmissionCredentialError) return formatErrorResponse(401, "authentication_error", err.message);
    throw err;
  }
  // The service selects the model. The local "memories" quota label grants no model access.
  const denied = admissionScopeDenial(config, admission, undefined, {
    providerName: OPENAI_CODEX_PROVIDER_ID, modelId: undefined,
  });
  if (denied) return denied;
  let body: unknown;
  try { body = await readBoundedJsonRequestBody(req, MAX_BYTES, undefined, { signal: deadline.signal }); }
  catch (err) { return cancelled(req, deadline) ?? decodeRequestErrorResponse(err, "memories"); }
  const { forwardCandidates: [candidate], unsupported } = selectOpenAiForwardSidecar(config);
  if (unsupported) return providerCapabilityRefusal(unsupported);
  if (!candidate) return formatErrorResponse(400, "invalid_request_error", "Memory operations require the native ChatGPT forward provider");
  let headers: Headers;
  try {
    const context = await resolveCodexAuthContext(req.headers, config, candidate.accountMode, {
      signal: deadline.signal, modelId: "memories", admission, substituteMainCredentialForDirect: substituteMainCredential,
      beginCodexAccountSelection: codexAccountSelectionForTurn(lease),
    });
    if (context.kind !== "main" && context.probeLeaseId) {
      releaseCodexAuthContextProbeLease(context);
      return formatErrorResponse(503, "upstream_error", "Model quota recovery is pending; retry memory operation later");
    }
    if (!isCodexAuthContextUsable(context, config)) throw new CodexPoolAuthenticationError("Selected Codex account is unavailable");
    logCtx.provider = formatCodexProviderForLog(candidate.providerName, codexLogAccountId(context), config);
    headers = mergeCodexSelectedHeaders(resolveProviderHeaders(candidate.provider.headers), materializeCodexUpstreamAuth(req.headers, context, {
      config, modelId: "memories", admission, substituteMainCredential,
    }));
    if (context.kind === "pool") body = isolateCodexPoolClientMetadata(body, context.chatgptAccountId);
    validateForwardAdmissionCredential(headers, config);
  } catch (err) {
    const response = cancelled(req, deadline); if (response) return response;
    if (err instanceof CodexInstallationIdUnavailableError) return formatErrorResponse(503, "server_busy", err.message);
    if (err instanceof CodexAccountCooldownError) return cooldownErrorResponse(err);
    if (err instanceof CodexMainProfileDrainingError) return codexMainProfileDrainingResponse();
    if (err instanceof CodexThreadAffinityExpiredError) return formatErrorResponse(409, "invalid_request_error", "Codex thread account affinity expired; start a new session");
    if (err instanceof CodexPoolAuthenticationError && err.placement === "health") return codexSidecarPoolErrorResponse(err);
    if (err instanceof CodexAuthContextError || err instanceof CodexPoolAuthenticationError || err instanceof CodexDirectAuthenticationError
      || err instanceof CodexMainSubstitutionUnavailableError || err instanceof ForwardAdmissionCredentialError) {
      return formatErrorResponse(401, "authentication_error", "Selected Codex account is unavailable or needs reauthentication");
    }
    throw err;
  }
  headers.set("content-type", "application/json");
  for (const key of ["x-openai-subagent", "x-openai-memgen-request"]) {
    const value = req.headers.get(key); if (value !== null) headers.set(key, value);
  }
  const stopped = cancelled(req, deadline); if (stopped) return stopped;
  let dispatchAdmission = admission;
  if (revalidateAdmission) {
    const current = revalidateAdmission();
    if (!current || !admission || current.kind !== admission.kind || current.source !== admission.source
      || (current.kind !== "loopback" && (admission.kind === "loopback" || current.contextPrincipalId !== admission.contextPrincipalId))
      || (current.kind === "configured" && (admission.kind !== "configured" || current.keyId !== admission.keyId))) {
      return formatErrorResponse(401, "authentication_error", "API key changed during this request; retry with current credentials");
    }
    dispatchAdmission = current;
  }
  // The key can retain its identity while its policy changes during account selection.
  const dispatchDenied = admissionScopeDenial(config, dispatchAdmission, undefined, {
    providerName: candidate.providerName, modelId: undefined,
  });
  if (dispatchDenied) return dispatchDenied;
  let response: Response | undefined;
  try {
    response = await fetch(`${candidate.provider.baseUrl}/memories/trace_summarize`, {
      method: "POST", headers, body: JSON.stringify(body), signal: deadline.signal, redirect: "manual",
    });
    const result = await readBoundedResponseBytes(response, { maxBytes: MAX_BYTES, signal: deadline.signal });
    if (result.oversized) return formatErrorResponse(502, "upstream_error", "Memory response exceeded 16 MiB");
    const output = new Headers();
    for (const key of ["content-type", "retry-after", "x-request-id"]) {
      const raw = response.headers.get(key);
      const value = key === "retry-after" ? formatClientRetryAfter(raw) ?? null : raw;
      if (value !== null) output.set(key, value);
    }
    return new Response([204, 205, 304].includes(response.status) ? null : result.bytes, { status: response.status, headers: output });
  } catch {
    return cancelled(req, deadline) ?? formatErrorResponse(502, "upstream_error", "Memory upstream connection failed");
  } finally { if (response?.body && !response.body.locked) void response.body.cancel().catch(() => undefined); }
}
