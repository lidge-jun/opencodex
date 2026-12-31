import { boundedServiceTier } from "../lib/response-service-tier";
import { isLikelyRealAnthropicThinkingSignature } from "../responses/reasoning-envelope";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { normalizedClientExtraContent } from "../responses/provider-opaque-metadata";
import { createSseBlockBuffer, sseDataPayload } from "../server/sse-payload-rewrite";
import { ChatMessageBuffer } from "./chat-message-buffer";
import type { FailureVerdictSink } from "./failure-verdict";
import {
  ChatCompletionsStreamError,
  collectedChatError,
  isChatCompletionsStreamError,
  refusalTranslationError,
} from "./outbound-errors";
import { appendedUtf8Bytes, chatCompletionsUsage, isRec, toolCallId, type Rec } from "./outbound-wire";

function flatNumericFields(value: unknown, fields: readonly string[]): Rec {
  const out: Rec = {};
  if (isRec(value)) for (const field of fields) {
    const number = value[field];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) out[field] = number;
  }
  return out;
}
function flatCollectorUsage(value: unknown): Rec | undefined {
  if (!isRec(value)) return undefined;
  const out = flatNumericFields(value, ["prompt_tokens", "completion_tokens", "total_tokens"]);
  for (const [field, counters] of [
    ["prompt_tokens_details", ["cached_tokens", "audio_tokens"]],
    ["completion_tokens_details", ["reasoning_tokens", "audio_tokens", "accepted_prediction_tokens", "rejected_prediction_tokens"]],
  ] as const) {
    const details = flatNumericFields(value[field], counters);
    if (Object.keys(details).length > 0) out[field] = details;
  }
  return out;
}
const FLAT_FINISH_REASONS: ReadonlyMap<string, string> = new Map([
  ["stop", "stop"], ["length", "length"], ["tool_calls", "tool_calls"], ["content_filter", "content_filter"],
  ["function_call", "function_call"], ["error", "error"],
]);
function flatCollectorChoices(value: unknown): Rec[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const first = value[0];
  if (!isRec(first)) return [];
  const choice: Rec = {};
  if (typeof first.finish_reason === "string") choice.finish_reason = FLAT_FINISH_REASONS.get(first.finish_reason) ?? "error";
  if (!isRec(first.delta)) return [choice];
  const original = first.delta;
  const delta: Rec = {};
  for (const field of ["content", "reasoning_content"]) if (typeof original[field] === "string") delta[field] = original[field];
  if (original.refusal !== undefined) {
    // Preserve the collector's invalid-refusal verdict without retaining an invalid object.
    delta.refusal = typeof original.refusal === "string" || original.refusal === null ? original.refusal : false;
  }
  if (Array.isArray(original.reasoning_details)) delta.reasoning_details = original.reasoning_details.filter(isRec).flatMap(detail => {
    const type = detail.type === "reasoning.text" ? "reasoning.text" : detail.type === "reasoning.encrypted" ? "reasoning.encrypted"
      : detail.type === "reasoning.summary" ? "reasoning.summary" : undefined;
    if (!type) return [];
    const entry: Rec = { type };
    if (type === "reasoning.text") {
      if (typeof detail.text === "string") entry.text = detail.text;
      if (typeof detail.signature === "string" && isLikelyRealAnthropicThinkingSignature(detail.signature)) entry.signature = detail.signature;
    } else if (type === "reasoning.summary") {
      if (typeof detail.summary !== "string") return [];
      entry.summary = detail.summary;
    } else if (typeof detail.data === "string") entry.data = detail.data;
    if (typeof detail.format === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,95}-v[1-9][0-9]{0,3}$/.test(detail.format)) entry.format = detail.format;
    if (typeof detail.id === "string" && detail.id.length <= 128
      && /^(?:reasoning[-_]|summary[-_]|rs[-_])[A-Za-z0-9._:-]+$/.test(detail.id)) entry.id = detail.id;
    if (typeof detail.index === "number" && Number.isSafeInteger(detail.index) && detail.index >= 0) entry.index = detail.index;
    return [entry];
  });
  if (Array.isArray(original.tool_calls)) delta.tool_calls = original.tool_calls.filter(isRec).map(tool => {
    const call: Rec = {};
    if (typeof tool.index === "number" && Number.isSafeInteger(tool.index) && tool.index >= 0) call.index = tool.index;
    if (typeof tool.id === "string") call.id = tool.id;
    const fn: Rec = {};
    if (isRec(tool.function)) for (const field of ["name", "arguments"]) if (typeof tool.function[field] === "string") fn[field] = tool.function[field];
    call.function = fn;
    return call;
  });
  choice.delta = delta;
  return [choice];
}

/** Client fields from ordinary chunks needed only by a buffered native collector. */
export class ChatCompletionsCollectorSource {
  private pending: Array<{ wire: string; fields: string; bytes: number }> = [];
  constructor(private readonly budget: TranslatorBudget) {}
  retain(wire: string, chunk: Rec): void {
    const fields = JSON.stringify({ usage: flatCollectorUsage(chunk.usage), service_tier: boundedServiceTier(chunk.service_tier), choices: flatCollectorChoices(chunk.choices) });
    const bytes = Buffer.byteLength(wire) + Buffer.byteLength(fields) + 64;
    this.budget.chargeRetained(bytes, { kind: "retained_collectors" });
    this.pending.push({ wire, fields, bytes });
  }
  take(wire: string): Rec | undefined {
    const next = this.pending[0];
    if (!next || next.wire !== wire) return undefined;
    this.pending.shift();
    this.budget.releaseRetained(next.bytes, { kind: "retained_collectors" });
    return JSON.parse(next.fields) as Rec;
  }
  clear(): void {
    for (const entry of this.pending) this.budget.releaseRetained(entry.bytes, { kind: "retained_collectors" });
    this.pending.length = 0;
  }
}

interface CollectedCall {
  id: string;
  name: string;
  arguments: string;
  argumentBytes: number;
  extra?: Rec;
}

// The wire index is stable across deltas and available before the call ID.
function callScope(index: number): string {
  return `chat_collect_${index}`;
}

function rethrowOverflow(error: unknown): void {
  if (isTranslatorBudgetExceededError(error)) {
    throw new ChatCompletionsStreamError(error.message, {
      status: 502,
      type: "upstream_error",
      code: error.code,
    });
  }
}

class CompletionCollector {
  private readonly message: ChatMessageBuffer;
  private readonly toolCalls = new Map<number, CollectedCall>();
  private finishReason = "stop";
  private usage: unknown;
  private serviceTier?: string;

  constructor(private readonly budget: TranslatorBudget) {
    this.message = new ChatMessageBuffer(budget);
  }

  accept(parsed: Rec, sink?: FailureVerdictSink): void {
    if (isRec(parsed.error)) throw collectedChatError(parsed.error, sink);
    if (parsed.usage) this.usage = parsed.usage;
    if (typeof parsed.service_tier === "string") this.serviceTier = parsed.service_tier;
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
    if (!isRec(choice)) return;
    if (typeof choice.finish_reason === "string") this.finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!isRec(delta)) return;
    if (typeof delta.content === "string") this.message.append("content", delta.content);
    if (delta.refusal !== undefined && delta.refusal !== null) {
      if (typeof delta.refusal !== "string") throw refusalTranslationError();
      this.message.append("refusal", delta.refusal);
    }
    if (typeof delta.reasoning_content === "string") this.message.append("reasoning", delta.reasoning_content);
    if (Array.isArray(delta.reasoning_details)) {
      for (const entry of delta.reasoning_details) if (isRec(entry)) this.message.addDetails(entry);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) if (isRec(call)) this.addToolCall(call);
    }
  }

  private addToolCall(tc: Rec): void {
    const index = typeof tc.index === "number" ? tc.index : 0;
    let current = this.toolCalls.get(index);
    if (!current) {
      current = { id: "", name: "", arguments: "", argumentBytes: 0 };
      this.toolCalls.set(index, current);
      this.budget.openCall(callScope(index));
    }
    if (typeof tc.id === "string") current.id = tc.id;
    const extra = normalizedClientExtraContent(tc.extra_content);
    if (extra) current.extra = extra;
    const fn = isRec(tc.function) ? tc.function : {};
    // Done-frame final arguments are authoritative last-write-wins snapshots.
    if (typeof fn.name === "string" && fn.name.length > 0) current.name = fn.name;
    if (typeof fn.arguments !== "string") return;
    const args = fn.arguments;
    const replace = args.startsWith("{") || args.startsWith("[") || current.arguments.length === 0;
    const nextBytes = replace
      ? Buffer.byteLength(args)
      : appendedUtf8Bytes(current.arguments, current.argumentBytes, args);
    const scope = { kind: "tool_args" as const, callId: callScope(index) };
    const reservation = this.budget.reserveTransient(nextBytes, scope);
    try {
      current.arguments = replace ? args : current.arguments + args;
      reservation.commitRetained();
      this.budget.releaseRetained(current.argumentBytes, scope);
      current.argumentBytes = nextBytes;
    } catch (error) {
      reservation.release();
      throw error;
    }
  }

  release(chargedCopies: number[] = []): void {
    this.message.release();
    for (const bytes of chargedCopies) this.budget.releaseRetained(bytes, { kind: "retained_collectors" });
    for (const index of this.toolCalls.keys()) this.budget.closeCall(callScope(index));
  }

  private transferCalls(): Rec[] {
    const chargedCopies: number[] = [];
    try {
      return [...this.toolCalls.entries()].sort(([a], [b]) => a - b).map(([index, tc]) => {
        const copy = {
          id: tc.id || toolCallId(),
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
          ...(tc.extra ?? {}),
        };
        const copyBytes = Buffer.byteLength(JSON.stringify(copy));
        this.budget.chargeRetained(copyBytes, { kind: "retained_collectors" });
        chargedCopies.push(copyBytes);
        this.budget.closeCall(callScope(index));
        return copy;
      });
    } catch (error) {
      this.release(chargedCopies);
      rethrowOverflow(error);
      throw error;
    }
  }

  finish(model: string): Rec {
    const calls = this.transferCalls();
    const reason = calls.length && this.finishReason === "stop" ? "tool_calls" : this.finishReason;
    const usage = isRec(this.usage) ? this.usage : chatCompletionsUsage(undefined);
    return this.message.completion(model, reason, calls, usage, this.serviceTier);
  }
}

/** Fold a Chat Completions SSE stream into a final completion JSON. */
export async function collectChatCompletion(
  stream: ReadableStream<Uint8Array>,
  model: string,
  translatorBudget: TranslatorBudget,
  failureVerdictSink?: FailureVerdictSink,
  collectorSource?: ChatCompletionsCollectorSource,
): Promise<Rec> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const buffer = createSseBlockBuffer(translatorBudget);
  const collector = new CompletionCollector(translatorBudget);
  try {
    // Share native relay framing, while retaining the collector's existing admission
    // order: release each consumed input frame before accumulating its output fields.
    // CRLF and multiline data obey the same contract as the streaming response.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer.append(decoder.decode(value, { stream: true }));
      for (let frame = buffer.next(); frame; frame = buffer.next()) {
        const data = sseDataPayload(frame.block)?.trim();
        if (!data || data === "[DONE]") continue;
        let decoded: unknown;
        try { decoded = JSON.parse(data); } catch { continue; }
        if (!isRec(decoded)) continue;
        collector.accept(collectorSource?.take(data) ?? decoded, failureVerdictSink);
      }
      buffer.compact();
    }
  } catch (error) {
    // Cancel while we still own the reader so a failed collection releases its upstream.
    try { await reader.cancel(error); } catch { /* preserve the original failure */ }
    collector.release();
    rethrowOverflow(error);
    if (isChatCompletionsStreamError(error)) throw error;
    throw new ChatCompletionsStreamError(error instanceof Error ? error.message : String(error));
  } finally {
    // Preserve the previous EOF contract: only delimiter-terminated events are collected.
    // A partial final frame is discarded, with its retained input ownership released.
    buffer.clear();
    collectorSource?.clear();
    reader.releaseLock();
  }
  return collector.finish(model);
}
