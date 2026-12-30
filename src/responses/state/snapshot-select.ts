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
 * Reserve stubs and tombstones first so residents cannot crowd out spill references.
 * Fill the buffer backwards to admit newest residents first while preserving map order.
 */
export function assembleSnapshot(
  states: ReadonlyMap<string, StoredResponseState>,
  totalMaxBytes: number,
  residentEntryMaxBytes: number,
): { payload: Buffer; ids: string[] } {
  const ordered = [...states].reverse();
  const stubs = new Map<string, string>();
  let total = 0;
  let estimate = 0;
  for (const [id, state] of ordered) {
    if (state.kind === "resident") {
      if (!state.connectionOwned) estimate += Math.min(state.serializedBytes || 0, residentEntryMaxBytes);
      continue;
    }
    const { sizeBytes: _sizeBytes, ...smallState } = state;
    const entry = JSON.stringify([id, smallState]);
    const size = Buffer.byteLength(entry);
    if (total + size > totalMaxBytes) continue;
    total += size;
    stubs.set(id, entry);
  }
  const prefix = '{"version":2,"states":[';
  const suffix = "]}";
  const overhead = prefix.length + suffix.length + ordered.length;
  let buffer = Buffer.allocUnsafe(Math.min(totalMaxBytes, total + estimate) + overhead);
  let offset = buffer.length - suffix.length;
  buffer.write(suffix, offset);
  const ids: string[] = [];
  let residentsFull = false;
  for (const [id, state] of ordered) {
    let entry: string;
    let size: number;
    if (state.kind === "resident") {
      if (residentsFull || state.connectionOwned) continue;
      const { sizeBytes: _sizeBytes, serializedBytes: _serializedBytes, kind: _kind, ...resident } = state;
      entry = JSON.stringify([id, resident]);
      size = Buffer.byteLength(entry);
      if (size > residentEntryMaxBytes) continue;
      if (total + size > totalMaxBytes) {
        residentsFull = true;
        continue;
      }
      total += size;
    } else {
      const stub = stubs.get(id);
      if (!stub) continue;
      entry = stub;
      size = Buffer.byteLength(entry);
    }
    // Admission measurements are hints only. Exact UTF-8 bytes govern both caps.
    if (offset < prefix.length + size + Number(ids.length > 0)) {
      const larger = Buffer.allocUnsafe(totalMaxBytes + overhead);
      const next = larger.length - (buffer.length - offset);
      buffer.copy(larger, next, offset);
      buffer = larger;
      offset = next;
    }
    if (ids.length) buffer[--offset] = 0x2c; // comma
    offset -= size;
    if (buffer.write(entry, offset, size, "utf8") !== size) throw new Error("Incomplete snapshot entry");
    ids.push(id);
  }
  offset -= prefix.length;
  buffer.write(prefix, offset);
  return { payload: buffer.subarray(offset), ids: ids.reverse() };
}
