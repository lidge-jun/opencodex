/** Process-local content-addressed blob store and KV handler shared across Cursor streams. */
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { enforceAppOwnedMemoryBudget } from "../../lib/app-owned-memory";
import { debugProviderDiagnostic } from "../../lib/debug";
import {
  ErrorSchema,
  GetBlobResultSchema,
  KvClientMessageSchema,
  SetBlobResultSchema,
  type KvServerMessage,
} from "./gen/agent_pb";
import { clientBytes } from "./native-exec-common";
import {
  CURSOR_BLOB_MAX_TOTAL_BYTES,
  DEFAULT_BLOB_LIMITS,
  blobBytesEqual,
  blobKey,
  computeBlobClassAccounting,
  cursorBlobServeIntegrityOk,
  isBlobExpired,
  planBlobEvictions,
  selectOldestEvictableBlobKey,
  type CursorBlobAdmission,
  type CursorBlobEntry,
  type CursorBlobLimits,
  type CursorBlobMetrics,
  type CursorBlobProvenance,
  type CursorBlobRejectionReason,
  type CursorBlobRequestScopeState,
  type CursorBlobRequestScopeToken,
} from "./blob-store-accounting";

export {
  CURSOR_BLOB_MAX_TOTAL_BYTES,
  cursorBlobServeIntegrityOk,
  type CursorBlobMetrics,
  type CursorBlobRequestScopeToken,
};

const blobs = new Map<string, CursorBlobEntry>();
const blobRequestScopes = new Map<CursorBlobRequestScopeToken, CursorBlobRequestScopeState>();
let blobLimits: CursorBlobLimits = { ...DEFAULT_BLOB_LIMITS };
let blobBytes = 0;
let blobKeyBytes = 0;
let blobLocalBytes = 0;
let blobPinnedBytes = 0;
let blobEvictableBytes = 0;
let blobOldestEvictableAt: number | null = null;
let rejectedEntryTooLarge = 0;
let rejectedPinnedSaturation = 0;
let blobExpiryAccountingTimer: ReturnType<typeof setTimeout> | undefined;
let blobNextUnpinnedExpiryAt: number | null = null;
let blobNextRemoteExpiryAt: number | null = null;
let blobScopeSequence = 0;

function recomputeBlobClassAccounting(): void {
  const now = Date.now();
  const next = computeBlobClassAccounting(blobs, blobLimits.ttlMs, now);
  blobLocalBytes = next.localBytes;
  blobPinnedBytes = next.pinnedBytes;
  blobEvictableBytes = next.evictableBytes;
  blobOldestEvictableAt = next.oldestEvictableAt;
  blobNextUnpinnedExpiryAt = next.nextUnpinnedExpiryAt;
  blobNextRemoteExpiryAt = next.nextRemoteExpiryAt;
  scheduleBlobExpiryAccounting(now);
}

function reconcileBlobClassAccountingAndEnforce(): void {
  recomputeBlobClassAccounting();
  enforceAppOwnedMemoryBudget();
}

function scheduleBlobExpiryAccounting(now: number): void {
  if (blobExpiryAccountingTimer) clearTimeout(blobExpiryAccountingTimer);
  blobExpiryAccountingTimer = undefined;
  const nextExpiry = blobNextRemoteExpiryAt;
  if (nextExpiry === null || nextExpiry <= now || !Number.isFinite(nextExpiry)) return;
  blobExpiryAccountingTimer = setTimeout(() => {
    blobExpiryAccountingTimer = undefined;
    reconcileBlobClassAccountingAndEnforce();
  }, Math.max(0, nextExpiry - now));
  blobExpiryAccountingTimer.unref?.();
}

/** O(1) class/timer update for a newly admitted key when no other row changed. */
function accountAdmittedBlob(k: string, entry: CursorBlobEntry, now: number): void {
  const requestPinned = entry.requestPins.size > 0;
  const expired = isBlobExpired(entry, now, blobLimits.ttlMs);
  const provenancePinned = entry.provenance === "remote-setBlobArgs" && !expired;
  const logicalBytes = entry.sizeBytes + k.length;
  if (entry.provenance === "local-regenerated") blobLocalBytes += entry.sizeBytes;
  if (requestPinned || provenancePinned) blobPinnedBytes += logicalBytes;
  if (!requestPinned && (entry.provenance === "local-regenerated" || expired)) {
    blobEvictableBytes += logicalBytes;
    blobOldestEvictableAt = blobOldestEvictableAt === null ? entry.storedAt : Math.min(blobOldestEvictableAt, entry.storedAt);
  }
  if (requestPinned) return;
  const expiresAt = entry.storedAt + blobLimits.ttlMs;
  blobNextUnpinnedExpiryAt = blobNextUnpinnedExpiryAt === null
    ? expiresAt
    : Math.min(blobNextUnpinnedExpiryAt, expiresAt);
  if (entry.provenance !== "remote-setBlobArgs" || expiresAt <= now) return;
  const previousRemoteExpiry = blobNextRemoteExpiryAt;
  blobNextRemoteExpiryAt = previousRemoteExpiry === null
    ? expiresAt
    : Math.min(previousRemoteExpiry, expiresAt);
  if (!blobExpiryAccountingTimer || previousRemoteExpiry === null || expiresAt < previousRemoteExpiry) {
    scheduleBlobExpiryAccounting(now);
  }
}

function deleteBlob(k: string, recompute = true): number {
  const entry = blobs.get(k);
  if (!entry) return 0;
  blobs.delete(k);
  blobBytes -= entry.sizeBytes;
  blobKeyBytes -= k.length;
  for (const scope of entry.requestPins) blobRequestScopes.get(scope)?.keys.delete(k);
  if (recompute) recomputeBlobClassAccounting();
  return entry.sizeBytes + k.length;
}

function releaseHydratedBlob(k: string, requestScope?: CursorBlobRequestScopeToken): void {
  const entry = blobs.get(k);
  if (!entry) return;
  const scopes = requestScope ? [requestScope] : [...entry.requestPins];
  let changed = false;
  for (const scope of scopes) {
    if (!entry.requestPins.delete(scope)) continue;
    changed = true;
    const state = blobRequestScopes.get(scope);
    state?.keys.delete(k);
    if (state?.sealed && state.keys.size === 0) blobRequestScopes.delete(scope);
  }
  if (changed) reconcileBlobClassAccountingAndEnforce();
}

function setBlob(
  k: string,
  data: Uint8Array,
  provenance: CursorBlobProvenance,
  requestScope?: CursorBlobRequestScopeToken,
): CursorBlobAdmission {
  if (data.byteLength > blobLimits.maxEntryBytes) {
    rejectedEntryTooLarge++;
    return { admitted: false, reason: "entry_too_large" };
  }
  const now = Date.now();
  const existing = blobs.get(k);
  const sameData = existing ? blobBytesEqual(existing.data, data) : false;
  if (existing && !sameData && existing.requestPins.size > 0) {
    return { admitted: false, reason: "request_pinned_conflict" };
  }
  const plan = planBlobEvictions({
    blobs,
    limits: blobLimits,
    totalBytes: blobBytes,
    nextUnpinnedExpiryAt: blobNextUnpinnedExpiryAt,
    key: k,
    incomingBytes: data.byteLength,
    existing,
    sameData,
    now,
  });
  if (!plan.ok) {
    rejectedPinnedSaturation++;
    return { admitted: false, reason: "pinned_saturation" };
  }

  const reuseExisting = existing !== undefined && sameData && !plan.existingRemovedByTtl;
  const mergedProvenance: CursorBlobProvenance = reuseExisting && existing.provenance === "remote-setBlobArgs"
    ? "remote-setBlobArgs"
    : provenance;
  const storedAt = reuseExisting && existing.provenance === "remote-setBlobArgs" && provenance === "local-regenerated"
    ? existing.storedAt
    : now;

  const requestPins = new Set<CursorBlobRequestScopeToken>();
  if (reuseExisting) {
    for (const scope of existing.requestPins) {
      if (blobRequestScopes.has(scope)) requestPins.add(scope);
    }
  }
  const scopeState = requestScope ? blobRequestScopes.get(requestScope) : undefined;
  if (requestScope && scopeState && !scopeState.sealed) requestPins.add(requestScope);

  const entry: CursorBlobEntry = {
    data: reuseExisting ? existing.data : data.slice(),
    storedAt,
    sizeBytes: data.byteLength,
    provenance: mergedProvenance,
    requestPins,
  };
  for (const candidateKey of plan.removals) deleteBlob(candidateKey, false);
  if (blobs.has(k)) deleteBlob(k, false);
  blobs.set(k, entry);
  blobBytes += entry.sizeBytes;
  blobKeyBytes += k.length;
  for (const scope of entry.requestPins) blobRequestScopes.get(scope)?.keys.add(k);
  if (plan.removals.size > 0 || existing !== undefined) {
    reconcileBlobClassAccountingAndEnforce();
  } else {
    accountAdmittedBlob(k, entry, now);
    enforceAppOwnedMemoryBudget();
  }
  return { admitted: true, replaced: existing !== undefined };
}

function getBlob(k: string): Uint8Array | undefined {
  const entry = blobs.get(k);
  if (!entry) return undefined;
  if (entry.requestPins.size === 0 && isBlobExpired(entry, Date.now(), blobLimits.ttlMs)) {
    deleteBlob(k);
    return undefined;
  }
  return entry.data;
}

/** Store a blob (SHA-256 keyed) in the shared map that `handleCursorNativeKv` serves. */
export class CursorBlobAdmissionError extends Error {
  readonly code = "cursor_blob_capacity";

  constructor(readonly reason: CursorBlobRejectionReason) {
    super("Cursor blob capacity is exhausted; retry with a smaller request.");
    this.name = "CursorBlobAdmissionError";
  }
}

export function createCursorBlobRequestScope(): CursorBlobRequestScopeToken {
  const scope = Symbol(`cursor-blob-request-${++blobScopeSequence}`);
  blobRequestScopes.set(scope, { keys: new Set(), sealed: false, kind: "request" });
  return scope;
}

export function sealCursorBlobRequestScope(scope: CursorBlobRequestScopeToken): void {
  const state = blobRequestScopes.get(scope);
  if (!state) return;
  state.sealed = true;
  if (state.keys.size === 0) blobRequestScopes.delete(scope);
}

export function releaseCursorBlobRequestScope(scope: CursorBlobRequestScopeToken): void {
  const state = blobRequestScopes.get(scope);
  if (!state) return;
  for (const k of state.keys) blobs.get(k)?.requestPins.delete(scope);
  blobRequestScopes.delete(scope);
  reconcileBlobClassAccountingAndEnforce();
}

export function storeCursorBlob(data: Uint8Array, requestScope?: CursorBlobRequestScopeToken): Uint8Array {
  const blobId = new Uint8Array(createHash("sha256").update(data).digest());
  const admission = setBlob(blobKey(blobId), data, "local-regenerated", requestScope);
  if (!admission.admitted) throw new CursorBlobAdmissionError(admission.reason);
  return blobId;
}

export function cursorBlobByteLength(blobId: Uint8Array): number | null {
  const entry = blobs.get(blobKey(blobId));
  return entry ? entry.data.byteLength : null;
}

/** Read one stored root for usage estimation without hydration, pin release, or served-byte accounting. */
export function cursorBlobTextForEstimate(blobId: Uint8Array): string | null {
  if (!(blobId instanceof Uint8Array) || blobId.byteLength === 0) return null;
  try {
    const entry = blobs.get(blobKey(blobId));
    if (!entry) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(entry.data);
  } catch {
    debugProviderDiagnostic("cursor", "blob-estimate-unreadable", { bytes: blobId.byteLength });
    return null;
  }
}

export function createCursorBlobCheckpointLease(label: string): CursorBlobRequestScopeToken {
  const scope = Symbol("cursor-blob-checkpoint-" + (++blobScopeSequence) + "-" + label.slice(0, 16));
  blobRequestScopes.set(scope, { keys: new Set(), sealed: false, kind: "checkpoint" });
  return scope;
}

export function pinCursorBlobIdsForCheckpoint(
  blobIds: readonly Uint8Array[],
  lease: CursorBlobRequestScopeToken,
): boolean {
  const state = blobRequestScopes.get(lease);
  if (!state || state.sealed) return false;
  const added: Array<{ entry: { requestPins: Set<CursorBlobRequestScopeToken> }; key: string }> = [];
  for (const blobId of blobIds) {
    if (blobId.byteLength === 0) continue;
    const k = blobKey(blobId);
    const entry = blobs.get(k);
    if (!entry || (isBlobExpired(entry, Date.now(), blobLimits.ttlMs) && entry.requestPins.size === 0 && entry.provenance !== "remote-setBlobArgs")) {
      for (const pinned of added) {
        pinned.entry.requestPins.delete(lease);
        state.keys.delete(pinned.key);
      }
      return false;
    }
    if (!entry.requestPins.has(lease)) {
      entry.requestPins.add(lease);
      state.keys.add(k);
      added.push({ entry, key: k });
    }
  }
  reconcileBlobClassAccountingAndEnforce();
  return true;
}

export function hasCursorBlob(blobId: Uint8Array): boolean {
  return getBlob(blobKey(blobId)) !== undefined;
}

export function cursorBlobMetrics(): CursorBlobMetrics {
  return {
    count: blobs.size,
    totalBytes: blobBytes,
    keyBytes: blobKeyBytes,
    localBytes: blobLocalBytes,
    pinnedBytes: blobPinnedBytes,
    rejectedEntryTooLarge,
    rejectedPinnedSaturation,
    oldestAt: blobOldestEvictableAt,
  };
}

export function cursorBlobRetainedStoreSnapshot(): {
  count: number;
  bytes: number;
  evictableBytes: number;
  pinnedBytes: number;
  oldestAt: number | null;
} {
  return {
    count: blobs.size,
    bytes: blobBytes + blobKeyBytes,
    evictableBytes: blobEvictableBytes,
    pinnedBytes: blobPinnedBytes,
    oldestAt: blobOldestEvictableAt,
  };
}

export function evictOldestCursorBlobForBudget(): number {
  const oldestKey = selectOldestEvictableBlobKey(blobs, blobLimits.ttlMs, Date.now());
  return oldestKey ? deleteBlob(oldestKey) : 0;
}

export function setCursorBlobLimitsForTests(limits?: Partial<CursorBlobLimits>): void {
  resetCursorBlobStateForTests();
  blobLimits = limits ? { ...DEFAULT_BLOB_LIMITS, ...limits } : { ...DEFAULT_BLOB_LIMITS };
}

export function cursorBlobMaxEntryBytes(): number {
  return blobLimits.maxEntryBytes;
}

export function resetCursorBlobStateForTests(): void {
  if (blobExpiryAccountingTimer) clearTimeout(blobExpiryAccountingTimer);
  blobExpiryAccountingTimer = undefined;
  blobs.clear();
  blobRequestScopes.clear();
  blobBytes = 0;
  blobKeyBytes = 0;
  rejectedEntryTooLarge = 0;
  rejectedPinnedSaturation = 0;
  recomputeBlobClassAccounting();
}

export function cursorBlobStoreDebugSnapshotForTests(): Array<{
  key: string;
  sizeBytes: number;
  storedAt: number;
  provenance: CursorBlobProvenance;
  requestPins: number;
  dataDigest: string;
  pinTokens: string[];
}> {
  return [...blobs].map(([k, entry]) => ({
    key: k,
    sizeBytes: entry.sizeBytes,
    storedAt: entry.storedAt,
    provenance: entry.provenance,
    requestPins: entry.requestPins.size,
    dataDigest: createHash("sha256").update(entry.data).digest("hex"),
    pinTokens: [...entry.requestPins].map(scope => String(scope.description ?? "scope")).sort(),
  }));
}

export function handleCursorNativeKv(
  kvMsg: KvServerMessage,
  requestScope?: CursorBlobRequestScopeToken,
): Uint8Array {
  if (kvMsg.message.case === "getBlobArgs") {
    const k = blobKey(kvMsg.message.value.blobId);
    const blobData = getBlob(k);
    if (blobData && !cursorBlobServeIntegrityOk(kvMsg.message.value.blobId, blobData)) {
      debugProviderDiagnostic("cursor", "blob-integrity-mismatch", {
        blobKey: k.slice(0, 18),
        servedBytes: blobData.byteLength,
      });
    }
    if (blobData && requestScope && blobRequestScopes.get(requestScope)?.kind === "request") {
      releaseHydratedBlob(k, requestScope);
    }
    return clientBytes({
      message: {
        case: "kvClientMessage",
        value: create(KvClientMessageSchema, {
          id: kvMsg.id,
          message: { case: "getBlobResult", value: create(GetBlobResultSchema, blobData ? { blobData } : {}) },
        }),
      },
    });
  }
  if (kvMsg.message.case === "setBlobArgs") {
    const admission = setBlob(
      blobKey(kvMsg.message.value.blobId),
      kvMsg.message.value.blobData,
      "remote-setBlobArgs",
      requestScope,
    );
    return clientBytes({
      message: {
        case: "kvClientMessage",
        value: create(KvClientMessageSchema, {
          id: kvMsg.id,
          message: {
            case: "setBlobResult",
            value: create(SetBlobResultSchema, admission.admitted ? {} : {
              error: create(ErrorSchema, {
                message: "Cursor blob capacity is exhausted; the blob was not stored.",
              }),
            }),
          },
        }),
      },
    });
  }
  return clientBytes({ message: { case: "kvClientMessage", value: create(KvClientMessageSchema, { id: kvMsg.id }) } });
}
