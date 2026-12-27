import type { StoredResponseState } from "../state";

/**
 * Serialize one durable response-state entry in the canonical snapshot wire format.
 * Returns null for memory-only connection entries and residents past `residentEntryMaxBytes`.
 */
export function serializeSnapshotEntryState(
  state: StoredResponseState,
  residentEntryMaxBytes: number,
): string | null {
  if (state.kind !== "resident") {
    const { sizeBytes: _sizeBytes, ...smallState } = state;
    return JSON.stringify(smallState);
  }
  if (state.connectionOwned === true) return null;
  const { sizeBytes: _sizeBytes, serializedBytes: _serializedBytes, kind: _kind, ...resident } = state;
  const body = JSON.stringify(resident);
  return Buffer.byteLength(body, "utf8") > residentEntryMaxBytes ? null : body;
}

/**
 * Pick the snapshot entries that fit the byte budgets, in `states` order, and
 * return them already serialized.
 *
 * Bounded stubs and tombstones are selected before residents: they are the
 * only durable references a spill file has, and demotion is oldest-first, so a
 * single newest-first pass would let resident payloads consume the whole
 * budget ahead of them. Residents then fill what remains, newest-first so the
 * most recent chains survive both legacy snapshot caps.
 *
 * Each entry has to be stringified once anyway to measure it, so the kept
 * UTF-8 bytes are returned instead of the entries: serializing the whole selection
 * again would walk up to the full snapshot budget a second time per write.
 */
export function selectSnapshotEntriesWithIds(
  states: ReadonlyMap<string, StoredResponseState>,
  totalMaxBytes: number,
  residentEntryMaxBytes: number,
): { entries: Buffer[]; ids: string[] } {
  const ordered = [...states].reverse();
  const persisted = new Map<string, Buffer>();
  let total = 0;
  // UTF-8 bytes, not UTF-16 code units: multibyte items otherwise slip past
  // both snapshot caps at up to 2x the intended size.
  for (const [id, state] of ordered) {
    if (state.kind === "resident") continue;
    const { sizeBytes: _sizeBytes, ...smallState } = state;
    const entry = JSON.stringify([id, smallState]);
    const size = Buffer.byteLength(entry, "utf8");
    if (total + size > totalMaxBytes) continue;
    total += size;
    persisted.set(id, Buffer.from(entry, "utf8"));
  }
  for (const [id, state] of ordered) {
    if (state.kind !== "resident") continue;
    // Connection-owned state is memory-only: it must never reach the snapshot.
    if (state.connectionOwned === true) continue;
    const { sizeBytes: _sizeBytes, serializedBytes: _serializedBytes, kind: _kind, ...resident } = state;
    const entry = JSON.stringify([id, resident]);
    const size = Buffer.byteLength(entry, "utf8");
    if (size > residentEntryMaxBytes) continue;
    if (total + size > totalMaxBytes) break;
    total += size;
    persisted.set(id, Buffer.from(entry, "utf8"));
  }
  // Emit in map order so reload and count eviction keep the same relative order as `states`.
  const entries: Buffer[] = [];
  const ids: string[] = [];
  for (const [id] of states) {
    const kept = persisted.get(id);
    if (kept) {
      entries.push(kept);
      ids.push(id);
    }
  }
  return { entries, ids };
}

export function selectSnapshotEntries(
  states: ReadonlyMap<string, StoredResponseState>,
  totalMaxBytes: number,
  residentEntryMaxBytes: number,
): Buffer[] {
  return selectSnapshotEntriesWithIds(states, totalMaxBytes, residentEntryMaxBytes).entries;
}

/**
 * The snapshot file body for serialized entries. Byte-identical to
 * `JSON.stringify({ version: 2, states: entries.map(e => JSON.parse(e)) })`: compact
 * JSON.stringify renders an array element exactly as it renders that value alone.
 */
export function snapshotPayload(serializedEntries: readonly Buffer[]): Buffer {
  // Joining as text can widen the entire snapshot for a single non-Latin-1
  // character, then require another full-size conversion for hashing and I/O.
  const parts: Buffer[] = [Buffer.from('{"version":2,"states":[')];
  const comma = Buffer.from(",");
  for (const entry of serializedEntries) {
    if (parts.length > 1) parts.push(comma);
    parts.push(entry);
  }
  parts.push(Buffer.from("]}"));
  return Buffer.concat(parts);
}
