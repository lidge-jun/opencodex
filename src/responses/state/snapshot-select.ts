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
  const hintLimit = Math.min(residentEntryMaxBytes, totalMaxBytes);
  let estimatedResidentBytes = 0;
  let estimatedResidents = 0;
  for (const [id, state] of ordered) {
    if (state.kind === "resident") {
      if (!state.connectionOwned && state.serializedBytes > 0 && state.serializedBytes <= hintLimit) {
        estimatedResidentBytes += state.serializedBytes;
        estimatedResidents++;
      }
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
  const overhead = (count: number) => prefix.length + suffix.length + Math.max(0, count - 1);
  const maxCapacity = totalMaxBytes + overhead(ordered.length);
  const estimatedBytes = Math.min(totalMaxBytes, total + estimatedResidentBytes);
  let buffer = Buffer.allocUnsafe(estimatedBytes + overhead(stubs.size + estimatedResidents));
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
    const written = buffer.length - offset;
    const required = prefix.length + size + Number(ids.length > 0) + written;
    if (required > buffer.length) {
      const larger = Buffer.allocUnsafe(Math.min(maxCapacity, Math.max(required, buffer.length * 2)));
      const next = larger.length - written;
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
