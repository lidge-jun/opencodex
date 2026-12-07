import { isReplayRefusalCode, replayRefusedStatus, terminalReplayVetoStatus, withheldReplayDiagnostic, type ReplayRefusalCode } from "../lib/upstream-retry";
import { httpStatusFromTerminalError, isTerminalRefusalCode, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { markProxyError } from "../lib/client-error-body";
import { ownedAnthropicErrorPayload, type OwnedAnthropicErrorOptions } from "../lib/messages-error-body";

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
    || isTerminalRefusalCode(code) || identityStatus === 401 || identityStatus === 403;
  const withhold = explicitVeto && !refusalCode && !classified;
  const status = refusalCode ? replayRefusedStatus(refusalCode, explicitVeto)
    : withhold ? terminalReplayVetoStatus(message, true, error.status)! : classifiedStatus;
  return { status, refusalCode, vetoStatus: explicitVeto ? status : undefined, withhold };
}

export type MessagesTerminalReplay = ReturnType<typeof messagesTerminalReplay>;

export function messagesTerminalErrorPayload(options: OwnedAnthropicErrorOptions, replay?: MessagesTerminalReplay): Rec {
  const status = options.status;
  const payload = replay?.refusalCode
    ? ownedAnthropicErrorPayload({ status, code: replay.refusalCode, contract: "replay_refused", evidence: { status } })
    : replay?.withhold
      ? ownedAnthropicErrorPayload({ status, evidence: { status }, localError: markProxyError({ message: withheldReplayDiagnostic(status) }) })
      : ownedAnthropicErrorPayload(options);
  if (replay?.vetoStatus !== undefined) payload.retryable = false;
  return payload;
}
