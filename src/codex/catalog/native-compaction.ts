import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import type { RawEntry } from "./parsing";

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** The retained row can be the destination itself or the on-disk row before roster projection. */
export function applyNativeCompactionBudget(
  entry: RawEntry,
  retained: RawEntry | undefined,
  window: number,
  ceiling: number,
  configured: number | undefined,
): void {
  const current = retained?.auto_compact_token_limit;
  const record = retained?.opencodex_native_compaction;
  let original = positive(current) ? Math.min(current, ceiling) : ceiling;
  // Only undo a reduction that still describes this exact row. A smaller unmarked
  // value may be a native policy, even if it happens to equal an old setting.
  if (record && typeof record === "object" && !Array.isArray(record)) {
    const prior = record as Record<string, unknown>;
    if (prior.slug === entry.slug && prior.window === window && prior.applied === current
      && positive(current) && positive(prior.original) && prior.original > current
      && prior.original <= Math.floor(window * 0.9)) {
      original = Math.min(prior.original, ceiling);
    }
  }
  const applied = clampAutoCompactTokenLimit(window, original, configured);
  entry.auto_compact_token_limit = applied;
  if (applied < original) {
    entry.opencodex_native_compaction = { slug: entry.slug, window, original, applied };
  } else {
    delete entry.opencodex_native_compaction;
  }
}
