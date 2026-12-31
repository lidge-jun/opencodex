import type { TranslatorBudget } from "../lib/translator-budget";
import { normalizedClientExtraContent } from "../responses/provider-opaque-metadata";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../responses/incomplete-reason";
import { ChatMessageBuffer } from "./chat-message-buffer";
import { ChatCompletionsStreamError, chatCompletionsIncompleteOutcome, refusalTranslationError } from "./outbound-errors";
import { chatCompletionsUsage, isRec, toolCallId, type Rec } from "./outbound-wire";
import { reasoningDetailEntriesForItem } from "./reasoning-details";

function incompleteFinishReason(body: Rec): string | undefined {
  const incomplete = isRec(body.incomplete_details) ? body.incomplete_details : {};
  if (body.status !== "incomplete") return;
  const outcome = chatCompletionsIncompleteOutcome(incomplete.reason, undefined);
  if ("finishReason" in outcome) return outcome.finishReason;
  if (outcome.code === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON) {
    throw new ChatCompletionsStreamError(outcome.failMessage, {
      status: outcome.status ?? 502,
      type: outcome.type ?? "upstream_error",
      code: outcome.code,
    });
  }
  throw new ChatCompletionsStreamError("upstream response ended without a supported completion boundary", {
    code: "upstream_incomplete", type: "upstream_error",
  });
}

function addMessage(message: ChatMessageBuffer, item: Rec): void {
  if (!Array.isArray(item.content)) return;
  for (const part of item.content) {
    if (!isRec(part)) continue;
    if (part.type === "output_text" && typeof part.text === "string") {
      message.appendPart("content", part.text);
    } else if (part.type === "refusal" && Object.hasOwn(part, "refusal")) {
      if (typeof part.refusal !== "string") throw refusalTranslationError();
      message.appendPart("refusal", part.refusal);
    }
  }
}

function addReasoningText(message: ChatMessageBuffer, parts: unknown, type: string): void {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (isRec(part) && part.type === type && typeof part.text === "string") {
      message.appendPart("reasoning", part.text);
    }
  }
}

function addReasoning(message: ChatMessageBuffer, item: Rec, budget?: TranslatorBudget): void {
  const entries = reasoningDetailEntriesForItem(item, message.detailCount, budget);
  if (entries.length) message.addDetails(entries);
  addReasoningText(message, item.summary, "summary_text");
  addReasoningText(message, item.content, "reasoning_text");
}

function addToolCall(toolCalls: Rec[], raw: Rec, translatorBudget?: TranslatorBudget): void {
  const call = {
    id: typeof raw.call_id === "string" ? raw.call_id : toolCallId(),
    type: "function",
    function: {
      name: typeof raw.name === "string" ? raw.name : "",
      arguments: typeof raw.arguments === "string" ? raw.arguments : "{}",
    },
    ...(normalizedClientExtraContent(raw.extra_content) ?? {}),
  };
  // A complete buffered call still obeys the same per-call cap as live deltas.
  // Reserve before serializing, then transfer ownership to the complete call.
  // The internal scope stays nonempty even when an upstream call_id is empty.
  const argumentsReservation = translatorBudget?.reserveTransient(Buffer.byteLength(call.function.arguments), {
    kind: "tool_args", callId: `chat_json_${toolCalls.length}`,
  });
  try {
    translatorBudget?.chargeRetained(Buffer.byteLength(JSON.stringify(call)), { kind: "retained_collectors" });
    toolCalls.push(call);
  } finally {
    argumentsReservation?.release();
  }
}

/** Non-streaming: /v1/responses JSON -> Chat Completions message JSON. */
export function responsesJsonToChatCompletion(json: unknown, model: string, translatorBudget?: TranslatorBudget): Rec {
  const body = isRec(json) ? json : {};
  const incompleteFinish = incompleteFinishReason(body);
  const message = new ChatMessageBuffer(translatorBudget);
  const toolCalls: Rec[] = [];
  for (const item of Array.isArray(body.output) ? body.output : []) {
    if (!isRec(item)) continue;
    switch (item.type) {
      case "message": addMessage(message, item); break;
      case "reasoning": addReasoning(message, item, translatorBudget); break;
      case "function_call": addToolCall(toolCalls, item, translatorBudget); break;
    }
  }
  const finishReason = incompleteFinish ?? (toolCalls.length > 0 ? "tool_calls" : "stop");
  return message.completion(model, finishReason, toolCalls, chatCompletionsUsage(body.usage), body.service_tier);
}
