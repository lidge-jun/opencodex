import type { UpstreamConditionEvidence } from "../../lib/upstream-condition";
import { ownedAnthropicErrorPayload, ownedAnthropicErrorResponse, messagesOverflowPresentation, messagesRelayedOverflowPresentation } from "../../lib/messages-error-body";
import { admitMessagesFailure, collectedMessagesErrorStatus, collectedMessagesHeaders, messagesTerminalErrorPayload, messagesTerminalReplay, type MessagesTerminalReplay, type MessagesFailureVerdictSink } from "../../claude/failure-verdict";
import { applyReplayRefusalClientHeaders, applyTerminalRefusalClientHeaders, isTransientUpstreamStatus, replayRefusedStatus } from "../../lib/upstream-retry";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../../lib/translator-budget";
import { anthropicErrorBody, isThroughputLimitText } from "../../claude/outbound";
import { collectAnthropicMessage } from "./messages-collector";
import type { AnthropicMessageEncodeOptions } from "./messages";
type Rec = Record<string, unknown>;
/**
 * Fold an encoded Messages stream into the non-streaming client response, with the status
 * mapping the Messages ingress applied to its collected message: a translator overflow is 413,
 * a classified context rejection is 400; a declared client refusal keeps its 4xx; an admitted replay
 * refusal uses its client retry policy; other error frames/unexpected failures stay 502.
 */
export async function collectAnthropicMessageResponse(
  stream: ReadableStream<Uint8Array>,
  model: string,
  translatorBudget: TranslatorBudget,
  failureVerdictSink?: MessagesFailureVerdictSink,
): Promise<Response> {
  let message: Rec;
  const collectorVerdictSink: MessagesFailureVerdictSink = failureVerdictSink ?? {};
  try {
    message = await collectAnthropicMessage(stream, model, translatorBudget, collectorVerdictSink);
  } catch (error) {
    if (isTranslatorBudgetExceededError(error)) {
      const legacy = anthropicErrorBody(413, error.message, "request_too_large", "translation_buffer_limit");
      return ownedAnthropicErrorResponse({ status: 413, type: "request_too_large", code: "translation_buffer_limit",
        evidence: { status: 413, message: error.message }, overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
    }
    const message = error instanceof Error ? error.message : String(error);
    const legacy = anthropicErrorBody(502, message, "api_error");
    return ownedAnthropicErrorResponse({ status: 502, type: "api_error", evidence: { status: 502, message },
      contract: "transport_failed", overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
  }
  const code = collectorVerdictSink.collectedReplayRefusalCode;
  const vetoStatus = collectorVerdictSink.collectedReplayVetoStatus;
  if (code) {
    const status = replayRefusedStatus(code, vetoStatus !== undefined);
    const response = ownedAnthropicErrorResponse({
      status, code, contract: "replay_refused", overflow: false,
      evidence: { status, code },
    });
    applyReplayRefusalClientHeaders(response.headers, code, vetoStatus !== undefined);
    return response;
  }
  if (vetoStatus !== undefined) {
    const response = Response.json(message, { status: vetoStatus });
    applyTerminalRefusalClientHeaders(response.headers);
    return response;
  }
  const legacy = collectorVerdictSink.collected ?? message;
  const isError = legacy.type === "error";
  const translatedError = isError && typeof legacy.error === "object"
    ? (legacy as { error: { type?: unknown; code?: unknown; message?: unknown } }).error
    : undefined;
  if (translatedError?.code === "translation_buffer_limit") {
    const originalMessage = typeof translatedError.message === "string" ? translatedError.message : "upstream translation buffer exceeded the safe limit";
    const legacy = anthropicErrorBody(413, originalMessage, "request_too_large", "translation_buffer_limit");
    return ownedAnthropicErrorResponse({ status: 413, type: "request_too_large", code: "translation_buffer_limit",
      evidence: { status: 413, message: originalMessage }, overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
  }
  const status = isError ? collectedMessagesErrorStatus(translatedError) : 200;
  if (collectorVerdictSink.collectedErrorEvent && !collectorVerdictSink.collectedProjection) {
    const error = (message.error ?? {}) as Rec;
    const originalMessage = typeof error.message === "string" ? error.message : "";
    const throughput = isThroughputLimitText(originalMessage);
    message = ownedAnthropicErrorPayload({ status, type: typeof error.type === "string" ? error.type : undefined,
      code: typeof error.code === "string" ? error.code : undefined,
      evidence: { status, message: originalMessage },
      overflow: messagesRelayedOverflowPresentation(JSON.stringify(message), message),
      ...(error.code === "context_length_exceeded" && throughput ? { condition: "rate_limited" as const } : {}),
    });
  }
  return new Response(JSON.stringify(message), {
    status,
    headers: collectedMessagesHeaders(collectorVerdictSink, message),
  });
}

