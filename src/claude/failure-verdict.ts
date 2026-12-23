import { applyTerminalRefusalClientHeaders, isReplayRefusalCode, replayRefusedStatus, terminalReplayVetoStatus, withheldReplayDiagnostic, type ReplayRefusalCode } from "../lib/upstream-retry";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../responses/incomplete-reason";
import { httpStatusFromTerminalError, isClientClosedMessage, isTerminalRefusalCode, recognizedUpstreamError, terminalRefusalFallbackMessage, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { clientErrorCodeMessage, markProxyError } from "../lib/client-error-body";
import { upstreamConditionMessage } from "../lib/upstream-condition";
import { messagesOverflowPresentation, ownedAnthropicErrorPayload, type OwnedAnthropicErrorOptions } from "../lib/messages-error-body";

type Rec = Record<string, unknown>;
/** Delivered projections and the original records consumed by one Messages collector. */
export interface MessagesFailureVerdictSink {
  delivered?: { client: string; legacy: Rec; replayRefusalCode?: ReplayRefusalCode; replayVetoStatus?: number }[];
  collected?: Rec;
  collectedProjection?: boolean;
  collectedErrorEvent?: true;
  /** The matched, admitted terminal selected this code's explicit retry veto. */
  collectedReplayRefusalCode?: ReplayRefusalCode;
  collectedReplayVetoStatus?: number;
}
export function admitMessagesFailure(sink: MessagesFailureVerdictSink | undefined, client: Rec, legacy: Rec, replayRefusalCode?: ReplayRefusalCode, replayVetoStatus?: number): void {
  if (sink) (sink.delivered ??= []).push({ client: JSON.stringify(client), legacy, replayRefusalCode, replayVetoStatus });
}
export function collectMessagesFailure(sink: MessagesFailureVerdictSink | undefined, client: Rec): void {
  if (!sink) return;
  sink.collectedErrorEvent = true;
  const next = sink.delivered?.[0];
  if (next?.client === JSON.stringify(client)) {
    sink.delivered!.shift();
    sink.collected = next.legacy;
    sink.collectedProjection = true;
    sink.collectedReplayRefusalCode = next.replayRefusalCode;
    sink.collectedReplayVetoStatus = next.replayVetoStatus;
  } else {
    sink.collected = client;
    sink.collectedProjection = false;
    sink.collectedReplayRefusalCode = undefined;
    sink.collectedReplayVetoStatus = undefined;
  }
}

/** A retry veto and the public error identity are independent facts. */
export function messagesTerminalReplay(
  error: { code?: unknown; type?: unknown; status?: unknown }, message: string, explicitVeto: boolean,
  classifiedStatus: number, ownedPresentation: boolean,
) {
  const code = typeof error.code === "string" ? error.code : undefined;
  const refusalCode = isReplayRefusalCode(code) ? code : undefined;
  const identityStatus = httpStatusFromTerminalError({ code, type: typeof error.type === "string" ? error.type : undefined });
  const classified = ownedPresentation || code === "context_length_exceeded" || code === UNDECLARED_TOOL_CALL_ERROR_CODE
    || code === "structured_output_schema_invalid" || code === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON
    || isTerminalRefusalCode(code) || identityStatus === 401 || identityStatus === 403;
  const withhold = explicitVeto && !refusalCode && !classified;
  const status = refusalCode ? replayRefusedStatus(refusalCode, explicitVeto)
    : withhold ? terminalReplayVetoStatus(message, true, error.status)! : classifiedStatus;
  return { status, refusalCode, vetoStatus: explicitVeto ? status : undefined, withhold,
    policyCode: isTerminalRefusalCode(code) ? code : undefined };
}

export type MessagesTerminalReplay = ReturnType<typeof messagesTerminalReplay>;

export function messagesTerminalErrorPayload(options: OwnedAnthropicErrorOptions, replay?: MessagesTerminalReplay): Rec {
  const status = options.status;
  const policyCode = replay?.policyCode;
  const payload = replay?.refusalCode
    ? ownedAnthropicErrorPayload({ status, code: replay.refusalCode, contract: "replay_refused", evidence: { status } })
    : replay?.withhold
      ? ownedAnthropicErrorPayload({ status, evidence: { status }, localError: markProxyError({ message: withheldReplayDiagnostic(status) }) })
      : ownedAnthropicErrorPayload(options);
  if (policyCode) {
    const error = payload.error as Rec;
    // An overflow can also come from condition classification after the writer's overflow check.
    const fixed = clientErrorCodeMessage(policyCode) ?? terminalRefusalFallbackMessage(policyCode);
    if (messagesOverflowPresentation(error.message) || error.message === upstreamConditionMessage("context_overflow")
      || options.evidence.message === fixed) {
      error.message = fixed;
    }
  }
  if (policyCode || replay?.vetoStatus !== undefined) payload.retryable = false;
  return payload;
}

/**
 * HTTP status for a collected Messages error, shared by the translated and the direct fold.
 * A declared client refusal keeps its 4xx: as a 502 Claude Code retries a verdict that cannot
 * change. Server classes and rate limits keep the 502 these paths have always answered. A 400
 * worded as a client close answers the 499 httpStatusFromTerminalError logs for it.
 */
export function collectedMessagesErrorStatus(error: { type?: unknown; code?: unknown; message?: unknown } | undefined): number {
  if (error?.code === "context_length_exceeded") return 400;
  const refusal = recognizedUpstreamError(error ?? {})?.httpStatus;
  if (refusal === undefined || refusal >= 429) return 502;
  return refusal === 400 && isClientClosedMessage(String(error?.message ?? "")) ? 499 : refusal;
}

/** A matched writer terminal may forbid replay without changing the collector's HTTP status. */
export function collectedMessagesHeaders(sink: MessagesFailureVerdictSink, message: Rec): Headers {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (sink.collectedProjection && message.retryable === false) applyTerminalRefusalClientHeaders(headers);
  return headers;
}
