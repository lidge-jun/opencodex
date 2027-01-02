import { PERSISTENT_PROTOCOL_ERROR } from "../../adapters/anthropic-persistent";
import { normalizeFinalKiroHttpError } from "../../adapters/kiro-retry";
import { unwrapUpstreamRetryEvidenceError } from "../../codex/auth-context";
import { carryProxyError, isProxyError, proxyErrorPresentation, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { CYBER_POLICY_ERROR_CODE, CYBER_POLICY_FALLBACK_MESSAGE, httpStatusFromTerminalError, isCyberPolicyCode } from "../../lib/errors";
import { redactSecretString } from "../../lib/redact";
import { hasExplicitClientReplayVeto, isAutomaticReplayBlocked, isReplayRefusalCode, observedReplayRefusalCode, replayRefusalBodyVerdict, replayRefusalEvent, SendBudgetExhaustedError, withheldReplayDiagnostic } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxUsage } from "../../types";
import { admissionModelDeniedBody, AdmissionModelDeniedError, MODEL_NOT_ALLOWED_FOR_KEY } from "../admission-model-scope";
import { markLocalRequestLogRefusal, type RequestLogContext } from "../request-log";
import { normalizeUpstreamErrorText, readDisplaySafeErrorText } from "./core-errors";
import { HostedAdvisorSpendRefusal } from "./policy-request-scope";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

export function continuationErrorEvent(error: unknown, logCtx: RequestLogContext, managed: boolean): ErrorEvent {
  const refusal = unwrapUpstreamRetryEvidenceError(error);
  if (refusal instanceof HostedAdvisorSpendRefusal) return refusal.event();
  if (refusal instanceof AdmissionModelDeniedError) {
    const code = (managed ? admissionModelDeniedBody(refusal).error.code : undefined) ?? MODEL_NOT_ALLOWED_FOR_KEY;
    if (managed) {
      markLocalRequestLogRefusal(logCtx, code);
      logCtx.terminalHttpStatus = 403;
      logCtx.errorCode = code;
    }
    rememberProxyErrorMessage(logCtx, refusal.message, { status: 403, type: MODEL_NOT_ALLOWED_FOR_KEY, code, presentation: "scope" });
    return { type: "error", message: refusal.message, status: 403, errorType: MODEL_NOT_ALLOWED_FOR_KEY, code, retryable: false };
  }
  if (refusal instanceof SendBudgetExhaustedError) {
    rememberProxyErrorMessage(logCtx, refusal.message, { status: 429, type: "rate_limit_error", code: refusal.code, presentation: "send" });
    return { type: "error", status: 429, errorType: "rate_limit_error", code: refusal.code, message: refusal.message, retryable: false };
  }
  return {
    type: "error",
    message: "Provider continuation failed: " + redactSecretString(error instanceof Error ? error.message : String(error)),
  };
}

function withheldFailure(logCtx: RequestLogContext, status: number, source: string | { type?: string; code?: string }, usage?: OcxUsage): AdapterEvent {
  const message = withheldReplayDiagnostic(status);
  if (status === 401 || status === 403) {
    const { type, code } = typeof source === "string" ? normalizeUpstreamErrorText(source, "") : source;
    if (httpStatusFromTerminalError({ type, code }) !== status) rememberProxyErrorMessage(logCtx, message, { status });
  }
  return { type: "error", status, message, retryable: false, usage };
}

export async function continuationHttpFailure(response: Response, logCtx: RequestLogContext, providerName: string, signal: AbortSignal): Promise<AdapterEvent> {
  if (providerName === "kiro") response = carryProxyError(response, await normalizeFinalKiroHttpError(response, signal));
  const errorText = await readDisplaySafeErrorText(response, signal, "unknown error");
  const verdict = replayRefusalBodyVerdict(errorText);
  const refusalCode = verdict.refusalCode ?? observedReplayRefusalCode(response);
  if (refusalCode) return replayRefusalEvent(refusalCode, verdict.explicitVeto || hasExplicitClientReplayVeto(response));
  if (verdict.explicitVeto || hasExplicitClientReplayVeto(response)) return withheldFailure(logCtx, response.status, errorText);
  const normalized = normalizeUpstreamErrorText(errorText, "unknown error");
  const message = normalized.cyberPolicy
    ? normalized.message ?? (isCyberPolicyCode(normalized.code) ? CYBER_POLICY_FALLBACK_MESSAGE : normalized.safeText)
    : "Provider continuation error " + response.status + ": " + normalized.safeText;
  const status = normalized.cyberPolicy ? 400 : response.status;
  const errorType = normalized.type ?? CYBER_POLICY_ERROR_CODE;
  if (isProxyError(response)) rememberProxyErrorMessage(logCtx, message, { status,
    type: normalized.cyberPolicy ? errorType : undefined, code: normalized.cyberPolicy ? CYBER_POLICY_ERROR_CODE : undefined, presentation: proxyErrorPresentation(response) });
  return {
    type: "error", status, message,
    ...(normalized.cyberPolicy ? { errorType, code: CYBER_POLICY_ERROR_CODE, retryable: false }
      : isAutomaticReplayBlocked(response) ? { retryable: false } : {}),
  };
}

export function projectContinuationFailure(event: AdapterEvent, current: Response, logCtx: RequestLogContext, managed: boolean): AdapterEvent {
  if (event.type !== "error" || managed && event.code === PERSISTENT_PROTOCOL_ERROR && !hasExplicitClientReplayVeto(current)) return event;
  if (isReplayRefusalCode(event.code)) return {
    ...event, ...replayRefusalEvent(event.code, event.retryable === false || hasExplicitClientReplayVeto(current)),
  };
  if (hasExplicitClientReplayVeto(current) ||
    (event.retryable === false && !isCyberPolicyCode(event.code))) {
    const status = event.status !== undefined && Number.isInteger(event.status) && event.status >= 400 && event.status <= 599 ? event.status : 502;
    return withheldFailure(logCtx, status, { type: event.errorType, code: event.code }, event.usage);
  }
  return event;
}
