import { CODEX_REASONING_LEVELS, type CodexReasoningLevel } from "../../reasoning-effort";
import { clampedDefaultEffort } from "./effort";
import type { RawEntry } from "./parsing";
import { hasOrdinaryLevel } from "./persistent-reasoning";

export function applySyntheticMaxLevel(entry: RawEntry, suppressed: boolean): void {
  const levels = Array.isArray(entry.supported_reasoning_levels)
    ? entry.supported_reasoning_levels as Array<Partial<CodexReasoningLevel>>
    : [];
  if (!suppressed) {
    if (levels.length === 0 || hasOrdinaryLevel(entry) || levels.some(level => level.effort === "max")) return;
    levels.push(CODEX_REASONING_LEVELS.find(level => level.effort === "max")
      ?? { effort: "max", description: "Maximum reasoning depth for the hardest problems" });
    entry.supported_reasoning_levels = levels;
  } else if (typeof entry.default_reasoning_level === "string"
    && !levels.some(level => level.effort === entry.default_reasoning_level)) {
    entry.default_reasoning_level = clampedDefaultEffort(
      entry.default_reasoning_level,
      levels.flatMap(level => typeof level.effort === "string" ? [level.effort] : []),
    );
  }
}
