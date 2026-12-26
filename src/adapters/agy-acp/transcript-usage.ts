/**
 * The context size an Antigravity turn reports to the client never undercounts the client's own
 * transcript.
 *
 * Codex decides when to compact from the usage each turn reports. An Antigravity session keeps
 * its own copy of the conversation: a resumed turn sends agy only the new messages, a full replay
 * is clipped to MAX_ACP_PROMPT_BYTES (./acp.ts), and agy reports the size of that session. The
 * transcript Codex holds keeps every tool output at full length and is replayed whole to the next
 * model the thread is switched to, so it can be several times larger than what agy reports. A
 * thread could show 8% of its window used while holding a 1.1M-token history, never compact, and
 * fail on the first turn after a switch to Claude (`prompt is too long`).
 *
 * Only the absolute checkpoint changes (OcxUsage.contextTotalTokens, which the Responses bridge
 * reports as the context in use). `inputTokens` and the cache counters stay agy's own figures, so
 * usage logs, cost and quota accounting are unchanged.
 */
import { estimateInputTokens } from "../../server/responses/input-admission";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";

/**
 * Estimated tokens of the whole client request: system text, history, tool results and tool
 * schemas. A request the estimator cannot walk (a pathologically nested tool argument) reports 0
 * and keeps agy's figure; the turn's own prompt serialization owns that failure.
 */
export function clientTranscriptTokens(parsed: OcxParsedRequest, provider?: OcxProviderConfig): number {
  try {
    return estimateInputTokens(parsed, parsed.modelId, provider);
  } catch {
    return 0;
  }
}

/** Raise the context checkpoint to the client transcript plus this turn's output when agy reported less. */
export function withClientTranscriptFloor(usage: OcxUsage, transcriptTokens: number): OcxUsage {
  const reported = usage.contextTotalTokens ?? usage.inputTokens + usage.outputTokens;
  const floor = transcriptTokens + usage.outputTokens;
  return Number.isSafeInteger(floor) && floor > reported ? { ...usage, contextTotalTokens: floor } : usage;
}

/**
 * Apply the floor to every terminal usage the turn emits; other events pass through unchanged.
 * The transcript is measured once, on the first usage, so a turn that fails earlier pays nothing.
 */
export function floorTranscriptUsage(
  emit: (event: AdapterEvent) => void,
  transcriptTokens: number | (() => number),
): (event: AdapterEvent) => void {
  if (typeof transcriptTokens === "number" && !(Number.isSafeInteger(transcriptTokens) && transcriptTokens > 0)) return emit;
  let measured = typeof transcriptTokens === "number" ? transcriptTokens : undefined;
  return event => {
    if ((event.type !== "done" && event.type !== "incomplete") || !event.usage) return emit(event);
    measured ??= (transcriptTokens as () => number)();
    emit(Number.isSafeInteger(measured) && measured > 0
      ? { ...event, usage: withClientTranscriptFloor(event.usage, measured) }
      : event);
  };
}
