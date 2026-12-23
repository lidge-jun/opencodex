/**
 * Stored Gemini interactions: the history behind `previous_interaction_id` and the resource behind
 * `GET /v1beta/interactions/{id}`.
 *
 * Process memory only: nothing is written to disk or the request log, and a restart forgets every
 * interaction (clients then get 404 and resend history). Every entry belongs to one owner string the
 * caller resolves (the salted principal of the presented data-plane key, or "loopback" for a keyless
 * loopback caller); a lookup by any other owner is indistinguishable from a missing id. Expiry is lazy:
 * an expired entry is dropped on the next write or lookup, and the app-owned memory budget can evict it
 * before that. Bounds: 24 hours from the last
 * write, 1,000 entries and 64 MiB in total, 200 entries and 16 MiB per owner, 8 MiB per entry. A write
 * can rotate entries belonging to its own key. A shared keyless write rotates only predecessors of the
 * selected branch. A write that cannot fit leaves every unexpired entry in place.
 * Only the app-owned memory budget evicts across owners.
 */
import type { RetainedStoreSnapshot } from "../lib/app-owned-memory";

export const KEYLESS_INTERACTION_OWNER = "loopback";
export const INTERACTION_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_STORED_INTERACTIONS = 1_000;
export const MAX_INTERACTION_STORE_BYTES = 64 * 1024 * 1024;
export const MAX_OWNER_INTERACTIONS = 200;
export const MAX_OWNER_INTERACTION_BYTES = 16 * 1024 * 1024;
export const MAX_INTERACTION_BYTES = 8 * 1024 * 1024;

export interface StoredInteraction {
  id: string;
  owner: string;
  /** Chat messages that continue the conversation (no system role). */
  history: Record<string, unknown>[];
  /** The GET body: the interaction resource with input and output steps. */
  resource: Record<string, unknown>;
  bytes: number;
  writtenAt: number;
  /** First stored turn of the conversation; a continuation inherits its predecessor's chain. */
  chain: string;
}

const entries = new Map<string, StoredInteraction>();
const ownerTotals = new Map<string, { count: number; bytes: number }>();
// Edges only between retained keyless turns. Deleted turns retain neither history nor metadata.
const keylessParents = new Map<string, string>();
let totalBytes = 0;

function drop(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  if (entry.owner === KEYLESS_INTERACTION_OWNER) {
    const parent = keylessParents.get(id);
    keylessParents.delete(id);
    for (const [child, predecessor] of keylessParents) {
      if (predecessor !== id) continue;
      if (parent === undefined) keylessParents.delete(child);
      else keylessParents.set(child, parent);
    }
  }
  entries.delete(id);
  totalBytes -= entry.bytes;
  const totals = ownerTotals.get(entry.owner);
  if (totals) {
    totals.count -= 1;
    totals.bytes -= entry.bytes;
    if (totals.count <= 0) ownerTotals.delete(entry.owner);
  }
}

function sweep(now: number): void {
  for (const [id, entry] of entries) {
    // Insertion order is write order, but a clock that steps back must not hide an older entry.
    if (now - entry.writtenAt >= INTERACTION_TTL_MS) drop(id);
  }
}

export function interactionEntryBytes(entry: Pick<StoredInteraction, "history" | "resource">): number {
  return Buffer.byteLength(JSON.stringify(entry.history)) + Buffer.byteLength(JSON.stringify(entry.resource));
}

/** Store an interaction. Returns false when it is too large to keep; the answer is unaffected. */
export function rememberInteraction(
  entry: { id: string; owner: string; history: Record<string, unknown>[]; resource: Record<string, unknown>; previous?: string },
  now = Date.now(),
  maxBytes = MAX_INTERACTION_BYTES,
): boolean {
  const bytes = interactionEntryBytes(entry);
  if (bytes > Math.min(maxBytes, MAX_INTERACTION_BYTES)) return false;
  // Read before the sweep: an expired predecessor still names the conversation its successor continues.
  const parent = entry.previous === undefined ? undefined : entries.get(entry.previous);
  const chain = parent?.owner === entry.owner ? parent.chain : entry.previous ?? entry.id;
  sweep(now);
  const previous = entries.get(entry.id);
  if (previous && previous.owner !== entry.owner) return false;
  const extraCount = previous ? 0 : 1;
  const extraBytes = bytes - (previous?.bytes ?? 0);
  const owned = ownerTotals.get(entry.owner);
  let countNeeded = Math.max((owned?.count ?? 0) + extraCount - MAX_OWNER_INTERACTIONS, entries.size + extraCount - MAX_STORED_INTERACTIONS);
  let bytesNeeded = Math.max((owned?.bytes ?? 0) + extraBytes - MAX_OWNER_INTERACTION_BYTES, totalBytes + extraBytes - MAX_INTERACTION_STORE_BYTES);
  const keyless = entry.owner === KEYLESS_INTERACTION_OWNER;
  let parentId = keyless && parent?.owner === entry.owner && entries.get(parent.id) === parent ? parent.id : undefined;
  const retire = new Set<string>();
  if (countNeeded > 0 || bytesNeeded > 0) {
    const ancestors = new Set<string>();
    for (let id = parentId; id !== undefined; id = keylessParents.get(id)) ancestors.add(id);
    for (const candidate of entries.values()) {
      if (candidate.owner !== entry.owner || candidate.id === entry.id || (keyless && !ancestors.has(candidate.id))) continue;
      retire.add(candidate.id);
      countNeeded--;
      bytesNeeded -= candidate.bytes;
      if (countNeeded <= 0 && bytesNeeded <= 0) break;
    }
    if (countNeeded > 0 || bytesNeeded > 0) return false;
  }
  // A replacement must not link back to the old incarnation of its own id.
  while (parentId !== undefined && (parentId === entry.id || retire.has(parentId))) parentId = keylessParents.get(parentId);
  for (const id of retire) drop(id);
  drop(entry.id);
  if (parentId !== undefined) keylessParents.set(entry.id, parentId);
  entries.set(entry.id, { id: entry.id, owner: entry.owner, history: entry.history, resource: entry.resource, bytes, writtenAt: now, chain });
  totalBytes += bytes;
  const totals = ownerTotals.get(entry.owner) ?? { count: 0, bytes: 0 };
  ownerTotals.set(entry.owner, { count: totals.count + 1, bytes: totals.bytes + bytes });
  return true;
}

export function recallInteraction(id: string, owner: string | undefined, now = Date.now()): Readonly<StoredInteraction> | undefined {
  const entry = entries.get(id);
  if (!entry || owner === undefined || entry.owner !== owner) return undefined;
  if (now - entry.writtenAt >= INTERACTION_TTL_MS) { drop(id); return undefined; }
  return entry;
}

export function forgetInteraction(id: string, owner: string | undefined, now = Date.now()): boolean {
  if (!recallInteraction(id, owner, now)) return false;
  drop(id);
  return true;
}

/** App-owned memory accounting: every entry is plain memory and may be evicted oldest first. */
export function interactionsRetainedStoreSnapshot(): RetainedStoreSnapshot {
  const oldest = entries.values().next().value;
  return { count: entries.size, bytes: totalBytes, evictableBytes: totalBytes, pinnedBytes: 0, oldestAt: oldest ? oldest.writtenAt : null };
}

export function evictOldestInteractionForBudget(): number {
  const oldest = entries.keys().next().value;
  if (oldest === undefined) return 0;
  const bytes = entries.get(oldest)!.bytes;
  drop(oldest);
  return bytes;
}

export function clearInteractionsForTests(): void {
  entries.clear();
  ownerTotals.clear();
  keylessParents.clear();
  totalBytes = 0;
}
