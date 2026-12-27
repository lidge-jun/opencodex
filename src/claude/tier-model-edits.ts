/** Edits to single Claude tier defaults, shared by the settings route, the locked config save and the CLI. */
import type { ClaudeTierModels } from "./context-windows";

export const CLAUDE_TIERS = ["opus", "sonnet", "haiku", "fable"] as const satisfies readonly (keyof ClaudeTierModels)[];
export type ClaudeTier = (typeof CLAUDE_TIERS)[number];
/** Named tiers only. null clears the tier. */
export type ClaudeTierEdits = Partial<Record<ClaudeTier, string | null>>;

/** `current` with the named tiers changed, or undefined when no tier is left. */
export function applyClaudeTierEdits(current: unknown, edits: ClaudeTierEdits): ClaudeTierModels | undefined {
  const source = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
  const next: ClaudeTierModels = {};
  for (const tier of CLAUDE_TIERS) {
    const edit = edits[tier];
    const value = edit === undefined ? source[tier] : edit;
    if (typeof value === "string" && value.trim() !== "") next[tier] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}
