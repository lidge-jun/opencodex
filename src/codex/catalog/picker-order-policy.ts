/** A saved preset is a policy over the current routed models, not a frozen list of ids. */
export type ModelPickerPreset = "alphabetical" | "provider" | "most-used";
export interface PickerUsageRow { provider: string; model: string; requests: number }
export interface PickerModelIdentity { provider: string; id: string; namespaced: string }

function parts(slug: string): [string, string] {
  const slash = slug.indexOf("/");
  return slash < 0 ? ["", slug] : [slug.slice(0, slash), slug.slice(slash + 1)];
}

const compare = (a: string, b: string) => a.localeCompare(b, "en");
function byProvider(a: string, b: string): number {
  const [ap, am] = parts(a), [bp, bm] = parts(b);
  return compare(ap, bp) || compare(am, bm);
}

/** Match the dashboard's usage snapshot attribution without guessing ambiguous aliases. */
export function rankPickerUsage(
  candidates: readonly string[],
  usage: readonly PickerUsageRow[],
  identities: readonly PickerModelIdentity[],
): string[] {
  const unique = [...new Set(candidates)];
  const candidateSet = new Set(unique);
  const raw = new Map<string, Set<string>>();
  const owners = new Map<string, Set<string>>();
  for (const row of identities) {
    if (!candidateSet.has(row.namespaced)) continue;
    const key = JSON.stringify([row.provider, row.id]);
    const values = raw.get(key) ?? new Set<string>();
    values.add(row.namespaced);
    raw.set(key, values);
    const sources = owners.get(row.namespaced) ?? new Set<string>();
    sources.add(key);
    owners.set(row.namespaced, sources);
  }
  const unambiguous = (slug: string): string | null => (owners.get(slug)?.size ?? 0) > 1 ? null : slug;
  const resolve = (provider: string, id: string): string | null | undefined => {
    const exact = raw.get(JSON.stringify([provider, id]));
    if (exact) return exact.size === 1 ? unambiguous([...exact][0]!) : null;
    if (id.startsWith(`${provider}/`) && candidateSet.has(id)) return unambiguous(id);
    const slug = `${provider}/${id}`;
    return !id.includes("/") && candidateSet.has(slug) ? unambiguous(slug) : undefined;
  };
  const counts = new Map<string, number>();
  for (const row of usage) {
    const target = resolve(row.provider, row.model);
    if (target) counts.set(target, (counts.get(target) ?? 0) + row.requests);
  }
  return unique.sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || byProvider(a, b));
}

/**
 * Reapply a preset to the current routed ids. A saved complete/native order is an explicit
 * manual order and must never be silently replaced, even if stale provenance is present.
 * Most-used is a snapshot: surviving ids retain their saved rank; new ids have no snapshot
 * rank and are ordered by provider after them.
 */
export function resolveModelPickerPreset(
  mode: unknown,
  saved: unknown,
  candidates: readonly string[],
): string[] | null {
  if (mode !== "provider" && mode !== "alphabetical" && mode !== "most-used") return null;
  const previous = Array.isArray(saved)
    ? saved.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  if (previous.some(id => !id.includes("/"))) return null;
  const current = [...new Set(candidates.filter(id => id.includes("/")))];
  if (mode === "provider") return current.sort(byProvider);
  if (mode === "alphabetical") {
    return current.sort((a, b) => compare(parts(a)[1], parts(b)[1]) || byProvider(a, b));
  }
  const ranks = new Map(previous.map((id, index) => [id, index]));
  return current.sort((a, b) => (ranks.get(a) ?? Number.MAX_SAFE_INTEGER)
    - (ranks.get(b) ?? Number.MAX_SAFE_INTEGER) || byProvider(a, b));
}
