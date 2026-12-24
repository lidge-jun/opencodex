/** The string table of the request-history index: each distinct name is stored once. */
import type { Database } from "bun:sqlite";

/** Distinct conversation ids grow with the ledger; the write cache stays bounded. */
const MAX_CACHED_NAMES = 200_000;

export type HistoryNameWriter = ((value: unknown) => number | null) & { finalize(): void };

/** Returns the id of a name, adding it when new. Call inside the transaction that writes the row. */
export function historyNameWriter(handle: Database): HistoryNameWriter {
  const find = handle.prepare<{ id: number }, [string]>("SELECT id FROM history_names WHERE value = ?");
  const add = handle.prepare<unknown, [string]>("INSERT INTO history_names (value) VALUES (?)");
  const cache = new Map<string, number>();
  const refOf = (value: unknown): number | null => {
    if (typeof value !== "string") return null;
    const cached = cache.get(value);
    if (cached !== undefined) return cached;
    const id = find.get(value)?.id ?? Number(add.run(value).lastInsertRowid);
    if (cache.size >= MAX_CACHED_NAMES) cache.clear();
    cache.set(value, id);
    return id;
  };
  return Object.assign(refOf, { finalize: () => { find.finalize(); add.finalize(); } });
}

/** Resolves ids back to names, remembering each one for the lifetime of the reader. */
export function historyNameReader(handle: Database): (ref: number | null) => string | null {
  const find = handle.query<{ value: string }, [number]>("SELECT value FROM history_names WHERE id = ?");
  const cache = new Map<number, string | null>();
  return ref => {
    if (ref === null) return null;
    let value = cache.get(ref);
    if (value === undefined) {
      value = find.get(ref)?.value ?? null;
      cache.set(ref, value);
    }
    return value;
  };
}

/** SQL for the id of a bound name. An unknown name is NULL and matches no row. */
export const NAME_REF_SQL = "(SELECT id FROM history_names WHERE value = ?)";
