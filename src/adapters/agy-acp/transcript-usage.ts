/** The context size an Antigravity turn reports to the client never undercounts the client's own transcript. */
import { estimateInputTokens } from "../../server/responses/input-admission";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";

/** Estimated tokens of the whole client request: system text, history, tool results and tool schemas. */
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

/** Apply the floor to every terminal usage the turn emits; other events pass through unchanged. */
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
