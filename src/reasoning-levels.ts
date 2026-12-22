// Descriptions mirror the upstream bundled models.json canonical wording (openai/codex PR #31684).
export const CODEX_REASONING_LEVELS: { effort: string; description: string }[] = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
  { effort: "xhigh", description: "Extra high reasoning depth for complex problems" },
  { effort: "max", description: "Maximum reasoning depth for the hardest problems" },
  { effort: "ultra", description: "Maximum reasoning with automatic task delegation" },
];

/** Words providers list beside levels that switch reasoning instead of grading it. Persistent has its own rules. */
const NOT_A_LEVEL = new Set(["enabled", "disabled", "on", "off", "true", "false", "auto", "default", "persistent"]);

/** True for a level name this version has no rank for, as a provider can add at any time (#10031). */
export function isNewReasoningLevel(value: unknown): boolean {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
    && !NOT_A_LEVEL.has(value) && value !== "none" && value !== "minimal"
    && !CODEX_REASONING_LEVELS.some(level => level.effort === value);
}
