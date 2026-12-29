export interface GrokCandidate {
  id: string;
  contextWindow?: number;
  native: boolean;
}

interface GrokGroupRow extends GrokCandidate {
  /** The alias from the written fence, or null when the model is not registered. */
  alias: string | null;
  enabled: boolean;
}

interface GrokGroupView {
  rows: GrokGroupRow[];
  total: number;
  enabled: number;
}

export function grokGroupView(
  candidates: readonly GrokCandidate[],
  aliasById: ReadonlyMap<string, string>,
  excluded: ReadonlySet<string>,
  group: "native" | "routed",
): GrokGroupView {
  const rows = candidates
    .filter(c => (group === "native") === c.native)
    .map(c => ({
      ...c,
      alias: aliasById.get(c.id) ?? null,
      enabled: !excluded.has(c.id),
    }))
    // Registered models first; stable inside each partition so server order survives.
    .toSorted((a, b) => Number(!a.enabled) - Number(!b.enabled));
  return {
    rows,
    total: rows.length,
    enabled: rows.filter(r => r.enabled).length,
  };
}
