import { normalizeKiroModelId } from "../../providers/kiro-models";
import type { OcxParsedRequest } from "../../types";

export type KiroReasoningMode = "native" | "emulated";

// Kiro takes a native effort field for these models, and each model family names it differently: the
// GPT-5.6 family's `reasoning.effort` versus the Claude-specific `output_config.effort`.
export const KIRO_NATIVE_EFFORT_FIELDS: Record<string, "reasoning" | "output_config"> = {
  "gpt-5.6-sol": "reasoning",
  "gpt-5.6-terra": "reasoning",
  "gpt-5.6-luna": "reasoning",
  // 260923 preemptive (see kiro-models.ts): same native field as the GPT-5.6 family.
  "gpt-6-sol": "reasoning",
  "gpt-6-luna": "reasoning",
  // 260930 preemptive (see kiro-models.ts): same native field as GPT-6 Sol.
  "gpt-6.1-sol": "reasoning",
  // 261027 preemptive: GPT-6.1 Terra (mirrors GPT-6.1 Sol; see kiro-models.ts).
  "gpt-6.1-terra": "reasoning",
  // 261118 preemptive: GPT-6.2 Sol and Astra (mirror GPT-6.1 Sol; see kiro-models.ts).
  "gpt-6.2-sol": "reasoning",
  "gpt-6.2-astra": "reasoning",
  // 261212 preemptive: GPT-6.3 Astra (mirrors GPT-6.1 Sol; see kiro-models.ts).
  "gpt-6.3-astra": "reasoning",
  // 261222 preemptive: 5.6 fields mirror the corresponding 5.5 rows; not live-probed.
  "claude-opus-5.6": "output_config",
  "claude-sonnet-5.6": "output_config",
  // Claude models whose output_config.effort was accepted by a live probe on 2026-11-07, at every ladder
  // rung except xhigh on the 4.6 pair.
  "claude-opus-5": "output_config",
  "claude-opus-5.5": "output_config",
  "claude-opus-4.8": "output_config",
  "claude-opus-4.7": "output_config",
  "claude-opus-4.6": "output_config",
  "claude-sonnet-5.5": "output_config",
  "claude-sonnet-5": "output_config",
  "claude-sonnet-4.6": "output_config",
  "claude-haiku-5.5": "output_config",
};

export const KIRO_NATIVE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// The newly enabled models have evidence for these rungs only. Keep the previous
// emulation for xhigh, and never widen their native wire when the shared ladder grows.
const KIRO_LUNA_TERRA_NATIVE_EFFORTS = new Set(["low", "medium", "high", "max"]);
// Kiro rejects a native xhigh for these two (HTTP 400, live probe 2026-11-07); it stays emulated.
const KIRO_NO_XHIGH_NATIVE_MODELS = new Set(["claude-opus-4.6", "claude-sonnet-4.6"]);
// These models used the emulated block for every effort before native effort was verified, so `minimal` —
// the one value outside the native ladder that arrives as the caller's own request — keeps that block
// rather than becoming an error.
const KIRO_EMULATED_EXTRA_EFFORT_MODELS = new Set([
  "claude-opus-4.8",
  "claude-opus-4.7",
  "claude-opus-4.6",
  // 261222 preemptive: retain the Sonnet 5.5 emulation path for minimal.
  "claude-sonnet-5.6",
  "claude-sonnet-5.5",
  "claude-sonnet-5",
  "claude-sonnet-4.6",
  "claude-haiku-5.5",
]);
/** The one outside-ladder value that keeps the emulated block instead of failing the request. */
const KIRO_EMULATED_LEGACY_EFFORT = "minimal";

export function kiroNativeEffortField(
  modelId: string,
  effort?: string,
): "reasoning" | "output_config" | undefined {
  const model = normalizeKiroModelId(modelId);
  if ((model === "gpt-5.6-luna" || model === "gpt-5.6-terra")
    && effort !== undefined && !KIRO_LUNA_TERRA_NATIVE_EFFORTS.has(effort)) return undefined;
  if (KIRO_NO_XHIGH_NATIVE_MODELS.has(model) && effort === "xhigh") return undefined;
  if (KIRO_EMULATED_EXTRA_EFFORT_MODELS.has(model) && effort === KIRO_EMULATED_LEGACY_EFFORT) {
    return undefined;
  }
  return KIRO_NATIVE_EFFORT_FIELDS[model];
}

/** True when an effort outside the native ladder keeps the emulated path instead of failing. */
export function kiroEmulatesUnsupportedEffort(modelId: string, effort?: string): boolean {
  return effort === KIRO_EMULATED_LEGACY_EFFORT
    && KIRO_EMULATED_EXTRA_EFFORT_MODELS.has(normalizeKiroModelId(modelId));
}

export function kiroReasoningMode(modelId: string, effort?: string): KiroReasoningMode {
  return kiroNativeEffortField(modelId, effort) ? "native" : "emulated";
}

export function kiroThinkingBudget(parsed: OcxParsedRequest): number | undefined {
  const effort = parsed.options.reasoning;
  if (!effort || effort === "none") return undefined;
  const maxTokens = parsed.options.maxOutputTokens || 4096;
  const percent: Record<string, number> = {
    minimal: 0.10,
    low: 0.20,
    medium: 0.50,
    high: 0.80,
    xhigh: 0.90,
    max: 0.95,
  };
  const ratio = percent[effort];
  return ratio === undefined ? undefined : Math.max(1, Math.floor(maxTokens * ratio));
}

export function injectKiroThinkingTags(content: string, parsed: OcxParsedRequest): string {
  if (kiroReasoningMode(parsed.modelId, parsed.options.reasoning) !== "emulated") return content;
  const budget = kiroThinkingBudget(parsed);
  if (!budget) return content;
  const instruction = [
    "Think in English for better reasoning quality.",
    "Be thorough and systematic, consider edge cases, challenge assumptions, and verify reasoning before answering.",
    "After thinking, respond in the user's language.",
  ].join("\n");
  return [
    "<thinking_mode>enabled</thinking_mode>",
    `<max_thinking_length>${budget}</max_thinking_length>`,
    `<thinking_instruction>${instruction}</thinking_instruction>`,
    "",
    content,
  ].join("\n");
}

/**
 * The blob from a Kiro `reasoningContentEvent` has two possible homes on a replayed assistant turn,
 * and the wire validates the SHAPE of each rather than its content: `signature` takes the emitted
 * string verbatim, while `redactedContent` is a base64 member.
 */
export const KIRO_REASONING_SIGNATURE_TAG = "signature:";

export function tagKiroReasoningBlob(field: "signature" | "redactedContent", data: string): string {
  return field === "signature" ? KIRO_REASONING_SIGNATURE_TAG + data : data;
}

/** The wire field a stored blob arrived on, and its untagged value. */
export function splitKiroReasoningBlob(value: string): { field: "signature" | "redactedContent"; data: string } {
  return value.startsWith(KIRO_REASONING_SIGNATURE_TAG)
    ? { field: "signature", data: value.slice(KIRO_REASONING_SIGNATURE_TAG.length) }
    : { field: "redactedContent", data: value };
}

/** The `reasoningContent` object on an `assistantResponseMessage`. */
export type KiroReasoningContent = { signature: string } | { redactedContent: string };

/** `reasoningContent` for a replayed `assistantResponseMessage`, carrying the blob verbatim. */
export function kiroReasoningContent(value: string): KiroReasoningContent {
  const { field, data } = splitKiroReasoningBlob(value);
  return field === "signature" ? { signature: data } : { redactedContent: data };
}
