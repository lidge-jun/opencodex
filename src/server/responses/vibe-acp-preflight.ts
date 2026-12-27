/**
 * Pipeline preflight for the Mistral Vibe (ACP, local) provider (#9569): refuse a turn its use policy
 * forbids with a structured HTTP 403 before sidecars run or a streaming response is committed. The
 * adapter repeats the policy check before it starts `vibe-acp`.
 *
 * Unlike the Antigravity preflight, a refusal here never invites another candidate: it is marked
 * non-replayable and is not a policy-candidate refusal, so neither a combo nor a routing profile can
 * hop from Vibe to the Mistral API (or any other paid route). A route chosen by a routing profile
 * is refused only when the operator has restricted Vibe to local interactive turns.
 */
import { codexAppServerTurnPolicyRefusal } from "../../adapters/codex-app-server/policy";
import { vibeAcpPolicyRefusal } from "../../adapters/vibe-acp/policy";
import { disabledProviderRefusal, FEATURE_DISABLED_CODE, type DisabledProviderRefusal } from "../../features/provider-kill-switch";
import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { markLocalRefusalNonReplayable } from "../../lib/upstream-retry";
import type { RequestLogContext } from "../request-log";
import { agyAcpPreflightResponse } from "./agy-acp-preflight";

type PreflightInput = Parameters<typeof agyAcpPreflightResponse>[0] & {
  /** The route was selected by a routing profile (initially or as a fallback candidate). */
  policyRoute?: boolean;
};

export function vibeAcpPreflightResponse(input: PreflightInput): Response | undefined {
  if (input.adapterName !== "vibe-acp") return undefined;
  const headers = new Headers(input.requestHeaders);
  input.forwardHeaders.forEach((value, name) => headers.set(name, value));
  const refusal = vibeAcpPolicyRefusal({
    headers, body: input.body, comboAttempt: input.comboAttempt, internalDecisionCall: input.internalDecisionCall,
    subagentFallback: input.subagentFallback, inboundTransport: input.inboundTransport, unattendedHttpTurn: input.unattendedHttpTurn,
    policyRoute: input.policyRoute === true,
    restrictToLocalInteractive: input.provider?.restrictToLocalInteractive || undefined,
  });
  if (!refusal) return undefined;
  const response = new Response(JSON.stringify({ error: {
    type: refusal.errorType, code: refusal.code, param: null, message: refusal.message,
  } }), { status: refusal.status, headers: { "Content-Type": "application/json" } });
  if (input.logCtx) {
    rememberProxyErrorMessage(input.logCtx, refusal.message, { status: refusal.status, type: refusal.errorType, code: refusal.code });
  }
  markProxyError(response);
  markLocalRefusalNonReplayable(response);
  return response;
}

export function codexAppServerPreflightResponse(input: PreflightInput): Response | undefined {
  if (input.adapterName !== "codex-app-server") return undefined;
  const automated = input.comboAttempt === true
    || input.subagentFallback === true
    || input.policyRoute === true
    || input.internalDecisionCall === true;
  if (!automated) return undefined;
  const refusal = codexAppServerTurnPolicyRefusal({
    authKind: "siwc",
    selectionMode: "pool_failover",
    triggeredBy: "error_failover",
    allowOpenAiCodexPoolFallback: input.comboAttempt === true,
  });
  if (!refusal) return undefined;
  const response = new Response(JSON.stringify({
    error: {
      type: refusal.errorType,
      code: refusal.code,
      param: null,
      message: refusal.message,
      retryable: false,
    },
  }), { status: refusal.status, headers: { "Content-Type": "application/json" } });
  if (input.logCtx) {
    rememberProxyErrorMessage(input.logCtx, refusal.message, { status: refusal.status, type: refusal.errorType, code: refusal.code });
  }
  markProxyError(response);
  markLocalRefusalNonReplayable(response);
  return response;
}

/** A provider whose kill switch is on. Like Vibe, the refusal ends the request: no other route may take the turn. */
export function disabledProviderPreflightResponse(input: Pick<PreflightInput, "adapterName" | "logCtx">): Response | undefined {
  const refusal = disabledProviderRefusal(input.adapterName);
  return refusal && disabledProviderResponse(refusal, input.logCtx);
}

/** The same refusal while the request is still being prepared, when the log row has no route of its own yet. */
export function disabledRouteResponse(route: { providerName: string; modelId: string; provider: { adapter: string } }, logCtx: RequestLogContext): Response | undefined {
  const response = disabledProviderPreflightResponse({ adapterName: route.provider.adapter, logCtx });
  if (!response) return undefined;
  logCtx.provider = route.providerName;
  logCtx.model = route.modelId;
  logCtx.errorCode = FEATURE_DISABLED_CODE;
  return response;
}

export function disabledProviderResponse(refusal: DisabledProviderRefusal, logCtx: PreflightInput["logCtx"]): Response {
  const { status, errorType: type, code, message } = refusal;
  const response = Response.json({ error: { type, code, param: null, message, retryable: false } }, { status });
  rememberProxyErrorMessage(logCtx, message, { status, type, code });
  markProxyError(response);
  markLocalRefusalNonReplayable(response);
  return response;
}

/** The kill-switch, Antigravity, Mistral Vibe, or Codex App Server preflight refusal for this adapter, if any. */
export function localAcpPreflightResponse(input: PreflightInput): Response | undefined {
  return disabledProviderPreflightResponse(input) ?? agyAcpPreflightResponse(input) ?? vibeAcpPreflightResponse(input) ?? codexAppServerPreflightResponse(input);
}
