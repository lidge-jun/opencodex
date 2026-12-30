/** Pure accounting, eviction planning, and digest helpers for the Cursor blob store. */
import { createHash } from "node:crypto";

const BLOB_TTL_MS = 15 * 60_000;
const BLOB_MAX_ENTRIES = 4_096;
const BLOB_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
export const CURSOR_BLOB_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** Raw blob IDs up to this size keep their hex passthrough (live protocol carries 32-byte digests). */
const MAX_BLOB_ID_PASSTHROUGH_BYTES = 64;

export type CursorBlobProvenance = "local-regenerated" | "remote-setBlobArgs";
export type CursorBlobRequestScopeToken = symbol;
export type CursorBlobRejectionReason = "entry_too_large" | "pinned_saturation" | "request_pinned_conflict";
export type CursorBlobAdmission =
  | { admitted: true; replaced: boolean }
  | { admitted: false; reason: CursorBlobRejectionReason };

export interface CursorBlobEntry {
  data: Uint8Array;
  storedAt: number;
  sizeBytes: number;
  provenance: CursorBlobProvenance;
  requestPins: Set<CursorBlobRequestScopeToken>;
}

export interface CursorBlobLimits {
  ttlMs: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

export interface CursorBlobRequestScopeState {
  keys: Set<string>;
  sealed: boolean;
  kind: "request" | "checkpoint";
}

export interface CursorBlobMetrics {
  count: number;
  totalBytes: number;
  keyBytes: number;
  localBytes: number;
  pinnedBytes: number;
  rejectedEntryTooLarge: number;
  rejectedPinnedSaturation: number;
  oldestAt: number | null;
}

export interface CursorBlobClassAccounting {
  localBytes: number;
  pinnedBytes: number;
  evictableBytes: number;
  oldestEvictableAt: number | null;
  nextUnpinnedExpiryAt: number | null;
  nextRemoteExpiryAt: number | null;
}

export const DEFAULT_BLOB_LIMITS: CursorBlobLimits = {
  ttlMs: BLOB_TTL_MS,
  maxEntries: BLOB_MAX_ENTRIES,
  maxEntryBytes: BLOB_MAX_ENTRY_BYTES,
  maxTotalBytes: CURSOR_BLOB_MAX_TOTAL_BYTES,
};

export function blobKey(bytes: Uint8Array): string {
  if (bytes.byteLength <= MAX_BLOB_ID_PASSTHROUGH_BYTES) return `h:${Buffer.from(bytes).toString("hex")}`;
  return `d:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function isBlobExpired(entry: CursorBlobEntry, now: number, ttlMs: number): boolean {
  return now - entry.storedAt >= ttlMs;
}

export function blobBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Serve-time integrity for content-addressed blobs: a raw 32-byte blob id IS the SHA-256 of its
 * bytes, so served data whose digest mismatches the id signals in-store corruption.
 */
export function cursorBlobServeIntegrityOk(blobId: Uint8Array, served: Uint8Array): boolean {
  if (blobId.byteLength !== 32) return true;
  return createHash("sha256").update(served).digest().equals(Buffer.from(blobId));
}

export function computeBlobClassAccounting(
  blobs: ReadonlyMap<string, CursorBlobEntry>,
  ttlMs: number,
  now: number,
): CursorBlobClassAccounting {
  let localBytes = 0;
  let pinnedBytes = 0;
  let evictableBytes = 0;
  let oldestAt: number | null = null;
  let nextUnpinnedExpiry = Number.POSITIVE_INFINITY;
  let nextRemoteExpiry = Number.POSITIVE_INFINITY;
  for (const [k, entry] of blobs) {
    const requestPinned = entry.requestPins.size > 0;
    const expired = isBlobExpired(entry, now, ttlMs);
    const provenancePinned = entry.provenance === "remote-setBlobArgs" && !expired;
    if (entry.provenance === "local-regenerated") localBytes += entry.sizeBytes;
    if (requestPinned || provenancePinned) pinnedBytes += entry.sizeBytes + k.length;
    if (!requestPinned && (entry.provenance === "local-regenerated" || expired)) {
      evictableBytes += entry.sizeBytes + k.length;
      oldestAt = oldestAt === null ? entry.storedAt : Math.min(oldestAt, entry.storedAt);
    }
    if (!requestPinned) {
      const expiresAt = entry.storedAt + ttlMs;
      nextUnpinnedExpiry = Math.min(nextUnpinnedExpiry, expiresAt);
      if (entry.provenance === "remote-setBlobArgs" && expiresAt > now) {
        nextRemoteExpiry = Math.min(nextRemoteExpiry, expiresAt);
      }
    }
  }
  return {
    localBytes,
    pinnedBytes,
    evictableBytes,
    oldestEvictableAt: oldestAt,
    nextUnpinnedExpiryAt: Number.isFinite(nextUnpinnedExpiry) ? nextUnpinnedExpiry : null,
    nextRemoteExpiryAt: Number.isFinite(nextRemoteExpiry) ? nextRemoteExpiry : null,
  };
}

export function planBlobEvictions(input: {
  blobs: ReadonlyMap<string, CursorBlobEntry>;
  limits: CursorBlobLimits;
  totalBytes: number;
  nextUnpinnedExpiryAt: number | null;
  key: string;
  incomingBytes: number;
  existing: CursorBlobEntry | undefined;
  sameData: boolean;
  now: number;
}): { ok: true; removals: Set<string>; existingRemovedByTtl: boolean } | { ok: false } {
  const { blobs, limits, key, incomingBytes, existing, sameData, now } = input;
  const removals = new Set<string>();
  if (input.nextUnpinnedExpiryAt !== null && now >= input.nextUnpinnedExpiryAt) {
    for (const [candidateKey, entry] of blobs) {
      if (candidateKey === key && sameData) continue;
      if (entry.requestPins.size === 0 && isBlobExpired(entry, now, limits.ttlMs)) removals.add(candidateKey);
    }
  }
  const existingRemovedByTtl = existing !== undefined && removals.has(key);
  let projectedBytes = input.totalBytes;
  let projectedCount = blobs.size;
  for (const candidateKey of removals) {
    const entry = blobs.get(candidateKey);
    if (!entry) continue;
    projectedBytes -= entry.sizeBytes;
    projectedCount--;
  }
  if (existing && !existingRemovedByTtl) {
    projectedBytes -= existing.sizeBytes;
    projectedCount--;
  }
  projectedBytes += incomingBytes;
  projectedCount++;

  if (projectedBytes > limits.maxTotalBytes || projectedCount > limits.maxEntries) {
    const localVictims = [...blobs.entries()].sort((a, b) => a[1].storedAt - b[1].storedAt);
    for (const [candidateKey, entry] of localVictims) {
      if (
        candidateKey === key
        || removals.has(candidateKey)
        || entry.requestPins.size > 0
        || entry.provenance !== "local-regenerated"
      ) continue;
      removals.add(candidateKey);
      projectedBytes -= entry.sizeBytes;
      projectedCount--;
      if (projectedBytes <= limits.maxTotalBytes && projectedCount <= limits.maxEntries) break;
    }
  }

  if (projectedBytes > limits.maxTotalBytes || projectedCount > limits.maxEntries) {
    return { ok: false };
  }
  return { ok: true, removals, existingRemovedByTtl };
}

export function selectOldestEvictableBlobKey(
  blobs: ReadonlyMap<string, CursorBlobEntry>,
  ttlMs: number,
  now: number,
): string | undefined {
  let oldestKey: string | undefined;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const [candidateKey, entry] of blobs) {
    if (entry.requestPins.size > 0) continue;
    if (entry.provenance !== "local-regenerated" && !isBlobExpired(entry, now, ttlMs)) continue;
    if (entry.storedAt < oldestAt) {
      oldestAt = entry.storedAt;
      oldestKey = candidateKey;
    }
  }
  return oldestKey;
}
