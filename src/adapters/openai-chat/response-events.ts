import { diagnoseInvalidToolCalls, isRecord, type InvalidToolCallDiagnostic } from "./tool-call-validation";
import { TranslatorBudgetExceededError, type TranslatorBudget } from "../../lib/translator-budget";
import type { AdapterEvent, OcxProviderConfig, OcxUsage } from "../../types";
import { createInlineThinkContentSplitter } from "../inline-think-tags";
import { isTruncatedStopReason } from "../../responses/truncated-stop-reason";

export const TRUNCATED_FINISH: ReadonlySet<string> = new Set(["length", "max_tokens", "model_length"]);

export class ChatFinish {
  private reason?: string;
  private attemptedTool = false;

  constructor(private readonly summary: boolean, private readonly managed = false) {}

  get confirmed(): boolean { return this.reason !== undefined; }

  observe(next: unknown, delta?: Record<string, unknown>): void {
    if (this.summary) {
      this.attemptedTool ||= delta?.function_call != null || next === "tool_calls" || next === "function_call";
      if (isTruncatedStopReason(this.reason)) return;
    }
    if (this.managed && this.reason && (TRUNCATED_FINISH.has(this.reason) || this.reason === "content_filter")) return;
    if (typeof next === "string" && next) this.reason = next;
    else if (this.managed && delta && (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0
      || (typeof delta.content === "string" ? delta.content.trim().length > 0 : Array.isArray(delta.content) && delta.content.length > 0))) {
      this.reason = undefined;
    }
  }

  private stopReason(): string | undefined {
    if (this.summary && isTruncatedStopReason(this.reason)) return this.reason === "length" ? "max_tokens" : this.reason;
    if (this.attemptedTool) return "tool_use";
    if (this.managed || this.reason === "content_filter") return this.reason;
    return this.reason === "length" ? "max_tokens" : undefined;
  }

  done(usage: OcxUsage | undefined): AdapterEvent {
    const stopReason = this.stopReason();
    return { type: "done", usage, ...(stopReason ? { stopReason } : {}) };
  }
}

export function reasoningTextFrom(record: Record<string, unknown>): string | undefined {
  return typeof record.reasoning_content === "string" && record.reasoning_content.length > 0
    ? record.reasoning_content
    : typeof record.reasoning === "string" && record.reasoning.length > 0
      ? record.reasoning
      : undefined;
}

type ChatContentEvent = Extract<AdapterEvent, { type: "text_delta" | "reasoning_raw_delta" | "error" }>;

/** Mistral can mix typed blocks and strings in one response. Other destinations keep their parser. */
export function chatContentEvents(content: unknown, baseUrl: string, usage?: OcxUsage, buffered = false): ChatContentEvent[] {
  if (typeof content === "string") return content.length > 0 || buffered ? [{ type: "text_delta", text: content }] : [];
  if (!Array.isArray(content)) return [];
  let host: string;
  try { host = new URL(baseUrl).hostname; } catch { return []; }
  if (host !== "api.mistral.ai") return [];
  const invalid = (): ChatContentEvent[] => [{
    type: "error", status: 502, errorType: "upstream_error",
    message: "unsupported Mistral content block", ...(usage ? { usage } : {}),
  }];
  const events: ChatContentEvent[] = [];
  for (const block of content) {
    if (!isRecord(block)) return invalid();
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.length > 0 || buffered) events.push({ type: "text_delta", text: block.text });
    } else if (block.type === "thinking" && Array.isArray(block.thinking)) {
      for (const inner of block.thinking) {
        if (!isRecord(inner) || inner.type !== "text" || typeof inner.text !== "string") return invalid();
        if (inner.text.length > 0) events.push({ type: "reasoning_raw_delta", text: inner.text });
      }
    } else return invalid();
  }
  return events;
}

/** Keep adjacent text together; typed reasoning flushes and resets inline-tag parsing. */
export function createChatContentSplitter(provider: OcxProviderConfig, modelId: string | undefined, budget: TranslatorBudget) {
  let splitter = createInlineThinkContentSplitter(provider.inlineThinkTagModels, modelId, budget);
  return {
    feed(event: ChatContentEvent): AdapterEvent[] {
      if (event.type === "error") return [event];
      if (event.type === "text_delta") return splitter.feed(event.text);
      const pending = splitter.flush();
      splitter.dispose();
      splitter = createInlineThinkContentSplitter(provider.inlineThinkTagModels, modelId, budget);
      return [...pending, event];
    },
    flush: () => splitter.flush(),
    dispose: () => splitter.dispose(),
  };
}

/** Split a buffered answer with the same typed-reasoning boundaries as a stream. */
export function splitChatContentEvents(content: unknown, provider: OcxProviderConfig, modelId: string | undefined, budget: TranslatorBudget, usage?: OcxUsage): AdapterEvent[] {
  const events = chatContentEvents(content, provider.baseUrl, usage, true);
  if (events.some(event => event.type === "error")) return events;
  const splitter = createChatContentSplitter(provider, modelId, budget);
  try {
    return [...events.flatMap(event => splitter.feed(event)), ...splitter.flush()];
  } finally {
    splitter.dispose();
  }
}

interface ReasoningDetailSegment {
  key: string;
  text: string;
}

const MAX_REASONING_DETAIL_KEY_BYTES = 1024;
const MAX_REASONING_DETAIL_SEGMENTS = 1024;

/** Structured `reasoning_details` array (MiniMax M-series with `reasoning_split`). */
export function reasoningDetailSegmentsFrom(record: Record<string, unknown>): ReasoningDetailSegment[] {
  const raw = record.reasoning_details;
  if (!Array.isArray(raw)) return [];
  const segments: ReasoningDetailSegment[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    if (!isRecord(item)) continue;
    if (typeof item.text !== "string" || item.text.length === 0) continue;
    // Parsing retains nothing, so it rejects nothing.
    const key = typeof item.id === "string" && item.id.length > 0
      ? `id:${item.id}`
      : typeof item.index === "number"
        ? `i:${item.index}`
        : `n:${i}`;
    segments.push({ key, text: item.text });
  }
  return segments;
}

/** Per-stream cumulative-snapshot store for structured `reasoning_details`. */
export function createReasoningDetailSnapshotTracker(budget: TranslatorBudget): {
  ingest(segment: ReasoningDetailSegment): string | null;
  release(): void;
} {
  const snapshots = new Map<string, string>();
  const encoder = new TextEncoder();
  let retainedBytes = 0;
  return {
    ingest(segment) {
      const existing = snapshots.get(segment.key);
      if (existing === undefined && encoder.encode(segment.key).byteLength > MAX_REASONING_DETAIL_KEY_BYTES) {
        throw new TranslatorBudgetExceededError("reasoning", MAX_REASONING_DETAIL_KEY_BYTES);
      }
      if (existing === undefined && snapshots.size >= MAX_REASONING_DETAIL_SEGMENTS) {
        throw new TranslatorBudgetExceededError("reasoning", MAX_REASONING_DETAIL_SEGMENTS);
      }
      const prev = existing ?? "";
      if (segment.text === prev) return null;
      const extendsPrev = segment.text.startsWith(prev);
      const next = extendsPrev ? segment.text : prev + segment.text;
      const previousBytes = existing === undefined
        ? 0
        : encoder.encode(segment.key).byteLength + encoder.encode(prev).byteLength;
      const nextBytes = encoder.encode(segment.key).byteLength + encoder.encode(next).byteLength;
      const reservation = budget.reserveTransient(nextBytes, { kind: "reasoning" });
      try {
        snapshots.set(segment.key, next);
        reservation.commitRetained();
        budget.releaseRetained(previousBytes, { kind: "reasoning" });
        retainedBytes += nextBytes - previousBytes;
      } catch (error) {
        reservation.release();
        throw error;
      }
      return extendsPrev ? segment.text.slice(prev.length) : segment.text;
    },
    release() {
      budget.releaseRetained(retainedBytes, { kind: "reasoning" });
      retainedBytes = 0;
      snapshots.clear();
    },
  };
}

/** Single-segment `reasoning_details` entry for replaying preserved reasoning (MiniMax wire shape). */
export function reasoningDetailSegmentForWire(text: string): Record<string, unknown> {
  return { type: "reasoning.text", id: "reasoning-text-1", format: "MiniMax-response-v1", index: 0, text };
}

export function invalidChoicesEvent(usage?: OcxUsage): Extract<AdapterEvent, { type: "error" }> {
  return {
    type: "error",
    message: "upstream response contained invalid choices",
    ...(usage !== undefined ? { usage } : {}),
  };
}

export function invalidToolCallsEvent(
  rawToolCalls: unknown,
  mode: "stream" | "response",
  usage?: OcxUsage,
  diagnosticOverride?: InvalidToolCallDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  // The streamed accumulator knows things a rescan cannot: which field on which pending call was actually
  // rejected.
  const diagnostic = diagnosticOverride ?? diagnoseInvalidToolCalls(rawToolCalls, mode);
  const detail = diagnostic
    ? ` (${diagnostic.reason}${diagnostic.callIndex !== undefined ? `; callIndex=${diagnostic.callIndex}` : ""}; valueType=${diagnostic.valueType})`
    : "";
  return {
    type: "error",
    status: 502,
    errorType: "upstream_error",
    message: `upstream response contained invalid tool calls${detail}`,
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** A streamed tool call is only dispatchable once the upstream has named the function. */
export function unnamedToolCallEvent(usage?: OcxUsage): Extract<AdapterEvent, { type: "error" }> {
  return {
    type: "error",
    message: "upstream streamed a tool call without a function name — cannot dispatch",
    ...(usage !== undefined ? { usage } : {}),
  };
}

function usageDetail(details: unknown, key: string): unknown {
  return details && typeof details === "object" ? (details as Record<string, unknown>)[key] : undefined;
}

/** The Chat value when it is a number (zero included), else a numeric Responses-style alias. */
function chatOrAlias(chat: unknown, alias: unknown): number | undefined {
  if (typeof chat === "number") return chat;
  return typeof alias === "number" ? alias : undefined;
}

/** Details keep their historical pass-through of any defined Chat value when no number exists. */
function chatDetailOrAlias(chat: unknown, alias: unknown): number | undefined {
  return chatOrAlias(chat, alias) ?? (chat !== undefined ? chat as number : undefined);
}

/**
 * Some Chat Completions gateways report usage with Responses field names (`input_tokens`,
 * `output_tokens`, and their `*_details`), which used to record zero tokens.
 */
export function usageFromOpenAIChat(usage: Record<string, unknown> | undefined): OcxUsage | undefined {
  if (!usage) return undefined;
  const cached = chatDetailOrAlias(
    usageDetail(usage.prompt_tokens_details, "cached_tokens"),
    usageDetail(usage.input_tokens_details, "cached_tokens"),
  );
  const reasoning = chatDetailOrAlias(
    usageDetail(usage.completion_tokens_details, "reasoning_tokens"),
    usageDetail(usage.output_tokens_details, "reasoning_tokens"),
  );
  return {
    inputTokens: chatOrAlias(usage.prompt_tokens, usage.input_tokens) ?? 0,
    outputTokens: chatOrAlias(usage.completion_tokens, usage.output_tokens) ?? 0,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
  };
}
