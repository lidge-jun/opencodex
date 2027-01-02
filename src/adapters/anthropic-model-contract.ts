/** Per-model Anthropic Messages contract: which wire shapes a Claude family accepts. */

/**
 * Claude families that moved to adaptive thinking: they 400 on `thinking.type: "enabled"` ("Use
 * \"thinking.type.adaptive\" and \"output_config.effort\" to control thinking behavior."), while
 * older families (Haiku 4.5, Sonnet 4.x, Opus <= 4.6) 400 on `adaptive` — so both wire shapes must
 * stay.
 */
const ADAPTIVE_THINKING_FAMILY_MINIMUMS: Record<string, readonly [major: number, minor: number]> = {
  sonnet: [5, 0],
  opus: [4, 7],
  fable: [0, 0],
  haiku: [5, 5],
};

/** Family/version parse for a Claude model id, tolerant of a routing prefix. */
export function claudeFamilyVersion(modelId: string): { family: string; major: number; minor: number } | undefined {
  // Find the segment that actually starts with `claude-`, rather than assuming it is either
  // the first (breaks `anthropic/claude-sonnet-5`) or the last (breaks `claude-sonnet-5/variant`,
  // where the slash carries a vendor suffix rather than a routing prefix).
  const match = /(?:^|\/)claude-([a-z]+)-(\d+)(?:[.-](\d{1,2}))?(?!\d)/i.exec(modelId);
  if (!match) return undefined;
  return {
    family: match[1]!.toLowerCase(),
    major: Number(match[2]),
    minor: match[3] === undefined ? 0 : Number(match[3]),
  };
}

function atLeast(parsed: { major: number; minor: number }, minimum: readonly [number, number]): boolean {
  return parsed.major > minimum[0] || (parsed.major === minimum[0] && parsed.minor >= minimum[1]);
}

function meetsFamilyMinimum(
  modelId: string,
  minimums: Record<string, readonly [major: number, minor: number]>,
): boolean {
  const parsed = claudeFamilyVersion(modelId);
  if (!parsed) return false;
  const minimum = minimums[parsed.family];
  return minimum !== undefined && atLeast(parsed, minimum);
}

/** Anthropic's documented minimum `thinking.budget_tokens`. */
export const MIN_THINKING_BUDGET = 1024;
/** Minimum visible-output room kept below `max_tokens` (so `max_tokens > budget_tokens` always holds). */
export const OUTPUT_FLOOR = 4096;

/** Map a Responses reasoning effort to an Anthropic extended-thinking budget (tokens, >= 1024). */
export function reasoningBudget(effort: string): number {
  switch (effort) {
    case "minimal": return 1024;
    case "low": return 4096;
    case "high": return 16384;
    case "xhigh": return 24576;
    case "max": return 32000;
    case "medium":
    default: return 8192;
  }
}

export function persistentThinkingBudget(effort: string, maxTokens: number): number {
  return Math.max(MIN_THINKING_BUDGET, Math.min(reasoningBudget(effort), maxTokens - OUTPUT_FLOOR));
}

export function usesAdaptiveThinking(modelId: string): boolean {
  return meetsFamilyMinimum(modelId, ADAPTIVE_THINKING_FAMILY_MINIMUMS);
}

/** Models with conversation-bound thinking (platform.claude.com/docs/en/build-with-claude/preserved-thinking). */
export function supportsPreservedThinking(modelId: string): boolean {
  return meetsFamilyMinimum(modelId, { opus: [5, 5], sonnet: [5, 5], haiku: [5, 5], fable: [5, 1], mythos: [5, 1] });
}

/** Sonnet 5.5 only: `thinking.type` accepts only `adaptive` and `between_tools`. */
export function usesBetweenToolsFloor(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  return parsed?.family === "sonnet" && parsed.major === 5 && parsed.minor === 5;
}

/**
 * Claude families that (a) think by DEFAULT when the request omits `thinking`, and (b) accept an
 * explicit `thinking: {type: "disabled"}` to turn it off.
 */
export function supportsExplicitThinkingDisable(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  return (parsed?.family === "sonnet" && atLeast(parsed, [5, 0]) && !atLeast(parsed, [5, 5]))
    || (parsed?.family === "haiku" && atLeast(parsed, [5, 5]));
}

/**
 * Forced `tool_choice` (`any` / `tool`) 400s on Opus 5.5, Fable 5.1 and Sonnet 5.5 and later
 * ("tool_choice: type \"tool\" and \"any\" are not supported for this model.").
 */
export function rejectsForcedToolChoice(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  if (parsed?.family === "opus") return atLeast(parsed, [5, 5]);
  if (parsed?.family === "fable") return atLeast(parsed, [5, 1]);
  return parsed?.family === "sonnet" && atLeast(parsed, [5, 5]);
}

// Families that 400 on any non-default `temperature`, `top_p` or `top_k` ("temperature is deprecated for
// this model."), with or without thinking.
const SAMPLING_REJECTION_FAMILY_MINIMUMS: Record<string, readonly [major: number, minor: number]> = {
  sonnet: [5, 0],
  opus: [4, 7],
  fable: [0, 0],
  haiku: [5, 5],
};

export function rejectsSamplingParameters(modelId: string): boolean {
  return meetsFamilyMinimum(modelId, SAMPLING_REJECTION_FAMILY_MINIMUMS);
}

/**
 * Families that accept `temperature` or `top_p` alone but 400 when both are sent ("temperature and
 * top_p cannot both be specified for this model.").
 */
export function rejectsCombinedSampling(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  if (!parsed || rejectsSamplingParameters(modelId)) return false;
  return ["opus", "sonnet", "haiku"].includes(parsed.family) && atLeast(parsed, [4, 5]);
}

// Families that reject both `thinking: disabled` and `thinking: between_tools`: Opus 5.5 and every Fable
// (live 2026-09-29), Opus 5.6 and Sonnet 5.6 (live 2026-12-22).
function hasNoThinkingOffSwitch(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  if (parsed?.family === "fable") return true;
  if (parsed?.family === "sonnet") return atLeast(parsed, [5, 6]);
  return parsed?.family === "opus" && atLeast(parsed, [5, 5]);
}

/** Whether `reasoning: "none"` is sent as `output_config.effort: "low"` on a normal turn. */
export function mapsReasoningNoneToLowEffort(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  return (parsed?.family === "opus" || parsed?.family === "sonnet") && atLeast(parsed, [5, 6]);
}

/** Opus 5.5 and later get `thinking.display: "updates"` on first-party Anthropic by default. */
export function defaultsToProgressUpdates(modelId: string): boolean {
  const parsed = claudeFamilyVersion(modelId);
  return parsed?.family === "opus" && atLeast(parsed, [5, 5]);
}

type SidecarThinkingFields =
  | { thinking: { type: "disabled" } | { type: "between_tools" } }
  | { output_config: { effort: "low" } };

/** The lowest-thinking fields a sidecar spreads into its Messages body for `modelId`. */
export function sidecarThinkingOff(modelId: string): SidecarThinkingFields {
  if (usesBetweenToolsFloor(modelId)) return { thinking: { type: "between_tools" } };
  if (hasNoThinkingOffSwitch(modelId)) return { output_config: { effort: "low" } };
  return { thinking: { type: "disabled" } };
}
