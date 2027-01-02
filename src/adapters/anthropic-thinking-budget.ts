import { isNewReasoningLevel } from "../reasoning-effort";
import type { OcxParsedRequest } from "../types";
import { MIN_THINKING_BUDGET, OUTPUT_FLOOR, persistentThinkingBudget, reasoningBudget } from "./anthropic-model-contract";
import { OUTPUT_HEADROOM, REASONING_MAX_TOKENS_CEILING } from "./anthropic-wire";
import type { AdapterRequest } from "./base";

/** Anthropic requires max_tokens > budget_tokens >= 1024. Codex sends the same value for both. */
export function applyThinkingBudget(
  body: Record<string, unknown>,
  parsed: OcxParsedRequest,
  effort: string,
  maxOut: number,
  configuredMaxOut: number | undefined,
): AdapterRequest["reasoningLog"] {
  const fixed = parsed._providerPersistent;
  const wantBudget = reasoningBudget(effort);
  // Clamp to what the TARGET can emit, not to a flat 32k.
  const statedCeiling = typeof configuredMaxOut === "number" && configuredMaxOut > 0
    ? Math.max(configuredMaxOut, REASONING_MAX_TOKENS_CEILING)
    : REASONING_MAX_TOKENS_CEILING;
  const maxTokens = Math.min(statedCeiling, Math.max(maxOut, wantBudget + OUTPUT_HEADROOM));
  const budget = fixed ? persistentThinkingBudget(effort, fixed.maxOutputTokens)
    : Math.max(MIN_THINKING_BUDGET, Math.min(wantBudget, maxTokens - OUTPUT_FLOOR));
  body.max_tokens = fixed ? fixed.maxOutputTokens : maxTokens;
  body.thinking = { type: "enabled", budget_tokens: budget };
  // A token budget cannot express a new level, so it gets the medium one. The log says so.
  if (isNewReasoningLevel(effort)) return { effectiveEffort: "medium", wireField: "thinking_budget", wireValue: budget };
  return fixed ? { effectiveEffort: effort, wireField: "thinking_budget", wireValue: budget } : undefined;
}
