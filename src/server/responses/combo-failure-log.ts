import type { RequestLogContext } from "../request-log";
import { attributeFinalRequest } from "../request-log-failure-attribution";
import { carryLocalFailureState } from "../request-log-failure-detail";
import { carryProxyErrorContext } from "../../lib/client-error-body";

export function adoptComboFailureLog(
  logCtx: RequestLogContext,
  childLog: RequestLogContext,
  comboId: string,
  responseModel: string,
): void {
  // Attempts remain the complete physical history; the logical row mirrors the failed
  // target whose response is returned, including an earlier quota refusal on exhaustion.
  // The ingress finalizer cannot stamp this child once activeAttempt is cleared below.
  if (childLog.activeAttempt) {
    attributeFinalRequest({
      status: childLog.activeAttempt.status,
      terminalSource: childLog.terminalSource,
      transportPhase: childLog.transportPhase,
      causeHint: childLog.causeHint,
      outputObserved: childLog.firstOutputMs !== undefined,
      locallyAnswered: childLog.localTerminalReason !== undefined,
      attempt: childLog.activeAttempt,
    });
  }
  carryProxyErrorContext(childLog, logCtx);
  Object.assign(logCtx, childLog, {
    client: logCtx.client,
    requestedModel: responseModel,
    requestedAlias: logCtx.requestedAlias,
    model: responseModel,
    provider: "combo",
    comboId,
    routeDecision: logCtx.routeDecision,
    attempts: logCtx.attempts,
    activeAttempt: undefined,
    activeAttemptStartedAt: undefined,
  });
  carryLocalFailureState(childLog, logCtx);
}

/** Publish late native terminal metadata without replacing fields already observed by WS. */
export function publishComboChildTerminalLog(logCtx: RequestLogContext, childLog: RequestLogContext): void {
  if (logCtx.terminalHttpStatus === undefined && childLog.terminalHttpStatus !== undefined) logCtx.terminalHttpStatus = childLog.terminalHttpStatus;
  if (logCtx.terminalIncompleteReason === undefined && childLog.terminalIncompleteReason !== undefined) logCtx.terminalIncompleteReason = childLog.terminalIncompleteReason;
  if (logCtx.committedIncompleteReason === undefined && childLog.committedIncompleteReason !== undefined) logCtx.committedIncompleteReason = childLog.committedIncompleteReason;
  if (logCtx.terminalErrorCode === undefined && childLog.terminalErrorCode !== undefined) logCtx.terminalErrorCode = childLog.terminalErrorCode;
  if (logCtx.observedTerminalStatus === undefined && childLog.observedTerminalStatus !== undefined) logCtx.observedTerminalStatus = childLog.observedTerminalStatus;
  if (logCtx.upstreamError === undefined && childLog.upstreamError !== undefined) logCtx.upstreamError = childLog.upstreamError;
  if (logCtx.usage === undefined && childLog.usage !== undefined) {
    logCtx.usage = childLog.usage;
    logCtx.usageWireParsed = childLog.usageWireParsed;
  }
}
