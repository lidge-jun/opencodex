/** Edits to single Claude tier defaults, shared by the settings route, the locked config save and the CLI. */
import type { ClaudeTierModels } from "./context-windows";

export const CLAUDE_TIERS = ["opus", "sonnet", "haiku", "fable"] as const satisfies readonly (keyof ClaudeTierModels)[];
export type ClaudeTier = (typeof CLAUDE_TIERS)[number];
/** Named tiers only. null clears the tier. */
export type ClaudeTierEdits = Partial<Record<ClaudeTier, string | null>>;

export function applyClaudeTierEdits(current: unknown, edits: ClaudeTierEdits): ClaudeTierModels | undefined {
  const source = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
  const next = new Map(Object.entries(source));
  for (const tier of CLAUDE_TIERS) {
    const edit = edits[tier];
    if (edit !== undefined) next.set(tier, edit);
    const value = next.get(tier);
    if (typeof value !== "string" || value.trim() === "") next.delete(tier);
  }
  return next.size > 0 ? Object.fromEntries(next) as ClaudeTierModels : undefined;
}
