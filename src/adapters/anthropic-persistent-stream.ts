import { reportResponseSendReading } from "../lib/response-send-readings";
import { SseEncodingError } from "../lib/sse-decoder";
import { releaseTranslatedEvent, retainTranslatedEvent, type TranslatorBudget } from "../lib/translator-budget";
import { isLikelyRealAnthropicThinkingSignature } from "../responses/reasoning-envelope";
import type { AdapterEvent, OcxParsedRequest, OcxUsage } from "../types";
import { isDirectAnthropicCaller, isMessagesToolName, PERSISTENT_MODEL_MISMATCH, persistentProtocolError } from "./anthropic-persistent";
import { anthropicFailedStop, anthropicStreamOverflow } from "./anthropic-terminal-events";
import { isAnthropicRecord as record, mergeAnthropicUsage, serverToolInput, usageFromAnthropic, type PendingAnthropicUsage } from "./anthropic-wire";
import { isConformingToolCallId } from "./tool-call-id";

type Expected = NonNullable<OcxParsedRequest["_providerPersistent"]>;
type Row = Record<string, unknown>;

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const validSignature = (value: unknown) => typeof value === "string" && isLikelyRealAnthropicThinkingSignature(value);

const tokenCounters = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
const cacheCounters = ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"];

function cumulativeTotal(current: Row, previous: PendingAnthropicUsage, keys: string[]) {
  let total = 0;
  for (const key of keys) {
    const count = current[key];
    if (count === undefined) continue;
    const prior = previous?.[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0
      || typeof prior === "number" && count < prior) return;
    total += count;
  }
  if (Number.isSafeInteger(total)) return total;
}

const inputCounters = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];

/** A gateway can estimate the input at message_start. A later full restatement replaces it. */
export function mergePersistentAnthropicUsage(base: PendingAnthropicUsage, next: unknown): PendingAnthropicUsage {
  const restated = record(next) && inputCounters.every(key => next[key] !== undefined);
  const usage = mergeAnthropicUsage(base && restated ? { ...base, cache_creation: undefined } : base, next);
  if (!usage || next === undefined) return usage;
  if (cumulativeTotal(usage, restated ? { output_tokens: base?.output_tokens } : base, tokenCounters) === undefined) return null;
  const prior = !restated && record(base?.cache_creation) ? base.cache_creation : undefined;
  if (usage.cache_creation != null && !record(usage.cache_creation)) return null;
  if (prior || record(usage.cache_creation)) {
    const split: Row = {};
    for (const key of cacheCounters) {
      const value = usage.cache_creation?.[key];
      split[key] = value === undefined ? prior?.[key] : value;
    }
    const written = cumulativeTotal(split, prior, cacheCounters);
    const total = usage.cache_creation_input_tokens;
    if (written === undefined || written > (typeof total === "number" ? total : 0)) return null;
    usage.cache_creation = split;
  }
  return usage;
}

const invalidFrame = "Invalid Anthropic stream sequence";
const stops = new Set(["tool_use", "end_turn", "stop_sequence", "error", "refusal", "content_filter",
  "max_tokens", "model_context_window_exceeded", "pause_turn"]);
const cutOff = new Set(["max_tokens", "pause_turn", "model_context_window_exceeded"]);

/** Anthropic answers for an alias such as claude-haiku-4-5 with the dated snapshot behind it. */
const servesModel = (served: unknown, modelId: string) => typeof served === "string"
  && (served === modelId || served.startsWith(modelId) && /^-20\d{6}$/.test(served.slice(modelId.length)));

class StreamSequence {
  private started = false;
  private block: string | undefined;
  private index = 0;
  private signed = false;
  private text = false;
  private textInBlock = false;
  private emptyText = false;
  private stopped = false;
  private readonly calls = new Set<string>();

  constructor(private readonly expected: Expected) {}

  check(event: string | undefined, data: Row): string | undefined {
    if (event && data.type !== undefined && event !== data.type) return invalidFrame;
    const type = event || data.type;
    if (type === "ping" || type === "error") return;
    const usage = type === "message_start" && record(data.message) ? data.message.usage : data.usage;
    if (this.exceedsOutputLimit(usage)) return "Unexpected Anthropic output token count";
    if (type === "message_start") return this.start(data.message);
    if (!this.started) return invalidFrame;
    if (type === "message_stop") return this.stopped ? undefined : invalidFrame;
    if (this.stopped) return invalidFrame;
    if (type === "message_delta") return this.stop(data.delta);
    if (data.index !== this.index) return invalidFrame;
    if (type === "content_block_start") return this.openBlock(data.content_block);
    if (!this.block) return invalidFrame;
    if (type === "content_block_stop") return this.closeBlock();
    return type === "content_block_delta" ? this.extendBlock(this.block, data.delta) : invalidFrame;
  }

  private exceedsOutputLimit(usage: unknown): boolean {
    if (!record(usage) || usage.output_tokens === undefined) return false;
    const tokens = usage.output_tokens;
    return typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0 || tokens > this.expected.maxOutputTokens;
  }

  private start(message: unknown): string | undefined {
    if (this.started || !record(message) || !servesModel(message.model, this.expected.modelId)) return PERSISTENT_MODEL_MISMATCH;
    if (message.role !== undefined && message.role !== "assistant" || message.stop_reason != null
      || message.content !== undefined && (!Array.isArray(message.content) || message.content.length)) return invalidFrame;
    this.started = true;
  }

  private stop(delta: unknown): string | undefined {
    if (this.block || !record(delta)) return invalidFrame;
    const reason = delta.stop_reason;
    if (reason == null) return;
    if (typeof reason !== "string" || !stops.has(reason)) return "Unknown Anthropic stop reason";
    const answered = reason === "end_turn" || reason === "stop_sequence";
    if (this.emptyText && (answered || reason === "tool_use")) return "Empty Anthropic text block cannot be replayed";
    if (reason === "tool_use" && !this.calls.size) return "Missing Anthropic tool call";
    if (answered && (this.calls.size || !this.text)) return "Incomplete Anthropic answer";
    this.stopped = true;
  }

  private openBlock(value: unknown): string | undefined {
    if (this.block || !record(value)) return invalidFrame;
    if (value.type === "tool_use") {
      const issue = this.openCall(value);
      if (issue) return issue;
    } else if (value.type === "thinking") {
      if (typeof value.thinking !== "string" || value.signature !== undefined && typeof value.signature !== "string") return invalidFrame;
      this.signed = validSignature(value.signature);
    } else if (value.type === "redacted_thinking") {
      if (!nonblank(value.data)) return invalidFrame;
    } else if (value.type === "text" && typeof value.text === "string") {
      this.text ||= nonblank(value.text);
      this.textInBlock = value.text.length > 0;
    } else return "Unsupported Anthropic content block";
    this.block = value.type;
  }

  private openCall({ id, name, caller, input }: Row): string | undefined {
    if (this.expected.singleTool && this.calls.size > 0) return "Parallel Anthropic tool use is disabled";
    if (typeof id !== "string" || !isConformingToolCallId(id) || this.calls.has(id) || this.expected.usedToolIds?.has(id)
      || !isDirectAnthropicCaller(caller) || !isMessagesToolName(name)
      || !record(input) || Object.keys(input).length) return "Invalid Anthropic tool call";
    if (this.expected.tools && !this.expected.tools.has(name)) return "Undeclared or disabled Anthropic tool";
    this.calls.add(id);
  }

  private closeBlock(): string | undefined {
    if (this.block === "thinking" && !this.signed) return "Missing Anthropic thinking signature";
    if (this.block === "text" && !this.textInBlock) this.emptyText = true;
    this.block = undefined;
    this.index++;
  }

  private extendBlock(block: string, delta: unknown): string | undefined {
    if (!record(delta)) return invalidFrame;
    if (block === "text" && delta.type === "text_delta" && typeof delta.text === "string") {
      this.text ||= nonblank(delta.text);
      this.textInBlock ||= delta.text.length > 0;
      return;
    }
    if (block === "thinking" && delta.type === "signature_delta" && typeof delta.signature === "string") {
      this.signed = validSignature(delta.signature);
      return;
    }
    if (block === "thinking" && !this.signed && delta.type === "thinking_delta" && typeof delta.thinking === "string") return;
    if (block === "redacted_thinking" && delta.type === "thinking_delta" && delta.thinking === "") return;
    if (block === "tool_use" && delta.type === "input_json_delta" && typeof delta.partial_json === "string") return;
    return invalidFrame;
  }
}

export class PersistentAnthropicStream {
  private readonly sequence: StreamSequence;
  private signature: Extract<AdapterEvent, { type: "thinking_signature" }> | undefined;
  private previousText = false;
  private brokenInput = false;
  private startInput = false;
  private finalOutput = false;

  constructor(private readonly expected: Expected, private readonly response: Response, private readonly budget: TranslatorBudget) {
    this.sequence = new StreamSequence(expected);
  }

  observeStart(usage: unknown): void { this.startInput = record(usage) && Number.isSafeInteger(usage.input_tokens); }

  observeStop(usage: unknown): void { this.finalOutput = record(usage) && Number.isSafeInteger(usage.output_tokens); }

  private accounted(usage: OcxUsage | undefined): boolean { return !!usage && this.startInput && this.finalOutput; }

  terminalUsage(pending: PendingAnthropicUsage): OcxUsage | undefined {
    const usage = usageFromAnthropic(pending);
    if (!this.accounted(usage)) reportResponseSendReading(this.response, undefined);
    return usage;
  }

  invalid(message: string, pending: PendingAnthropicUsage): AdapterEvent {
    return persistentProtocolError(message, this.terminalUsage(pending));
  }

  invalidFrame(event: string | undefined, data: Row, pending: PendingAnthropicUsage): AdapterEvent | undefined {
    const issue = this.sequence.check(event, data);
    return issue ? this.invalid(issue, data.type === "message_delta" ? mergePersistentAnthropicUsage(pending, data.usage) : pending) : undefined;
  }

  failure(error: unknown, pending: PendingAnthropicUsage): AdapterEvent {
    if (error instanceof SseEncodingError) return this.invalid(error.message, pending);
    return { ...anthropicStreamOverflow(error), retryable: false, usage: this.terminalUsage(pending) };
  }

  failedStop(reason: string | undefined, usage: OcxUsage | undefined): AdapterEvent | undefined {
    if (this.expected.independentReview && !this.accounted(usage)) return persistentProtocolError("Missing independent review accounting", usage);
    if (reason !== undefined && cutOff.has(reason)) return { type: "incomplete", reason, retryable: false, usage };
    const failed = anthropicFailedStop(reason, usage);
    if (failed) return failed.type === "error" ? { ...failed, retryable: false } : failed;
    return this.brokenInput ? persistentProtocolError("Invalid Anthropic tool input", usage) : undefined;
  }

  *openBlock(block: { type: string; text?: string }): Generator<AdapterEvent> {
    const text = block.type === "text";
    if (this.previousText && text) yield { type: "assistant_boundary" };
    this.previousText = text;
    if (text && block.text) yield { type: "text_delta", text: block.text };
  }

  replaceSignature(signature: string): void {
    const next = { type: "thinking_signature", signature } as const;
    retainTranslatedEvent(next, this.budget);
    if (this.signature) releaseTranslatedEvent(this.signature, this.budget);
    this.signature = next;
  }

  *closeBlock(): Generator<AdapterEvent> {
    const signature = this.signature;
    if (!signature) return;
    this.signature = undefined;
    releaseTranslatedEvent(signature, this.budget);
    yield signature;
  }

  acceptsToolInput(json: string): boolean {
    const accepted = !json || !!serverToolInput(json);
    this.brokenInput ||= !accepted;
    return accepted;
  }

  release(): void { if (this.signature) releaseTranslatedEvent(this.signature, this.budget); }
}
