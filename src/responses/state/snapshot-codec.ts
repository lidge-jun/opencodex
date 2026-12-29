import { restoreLoweredAgentMessages } from "../item-provenance";
import { lstatSync, statSync, type Stats } from "node:fs";
import { validReplayOwnerKey } from "./replay-owner";
import type {
  ResidentInput,
  ResidentResponseState,
  SpillFailedResponseState,
  SpilledResponseState,
  StoredResponseState,
} from "../state";
import type { ResponseSpillRef } from "../spill-store";
import type { OcxProviderContinuationState } from "../../types";
import { assertJsonStoreFileSupported, parseJsonStore, readStoreFile, StateStoreForwardFormatError } from "../../state/format-guard";
import {
  assertDeltaJournalSupported,
  captureSnapshotDiskIdentity,
  deltaJournalPathForSnapshot,
  deltaJournalPathForTarget,
  hashDeltaJournal,
  replayMatchingDeltaJournal,
  snapshotBytesDigest,
  type SnapshotDiskIdentity,
} from "./delta-journal";
import { writeDestination } from "../../lib/write-destination";
import type { OwnedStore } from "./store-ownership";

export interface SnapshotLoadStore {
  replaceMapEntry(id: string, next: StoredResponseState): void;
  deleteEntry?(id: string): void;
  stubSize(id: string, entry: Omit<SpilledResponseState, "sizeBytes">): number;
  tombstone(id: string, createdAt: number): SpillFailedResponseState;
  measureResidentEntry(id: string, entry: ResidentInput): ResidentResponseState | null;
  admitResident(id: string, candidate: ResidentResponseState): void;
}

export interface SnapshotLoadResult {
  oversized: boolean;
  failed: boolean;
  /** A newer build wrote the snapshot or its journal. Nothing was loaded and neither may be replaced. */
  refusal?: StateStoreForwardFormatError;
  fingerprint?: string;
  baseIdentity?: SnapshotDiskIdentity;
  journalBytes: number;
  journalRecords: number;
  owned: OwnedStore;
}

function fileFingerprint(stat: Stats | undefined): string | undefined {
  return stat === undefined ? "absent" : stat.isFile()
    ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : undefined;
}

function missingFile(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A content-free stamp covering both base snapshot and any sibling delta journal. */
export function snapshotFileFingerprint(path: string): string | undefined {
  let base: string | undefined;
  try { base = fileFingerprint(statSync(path, { throwIfNoEntry: false })); }
  catch (error) { base = missingFile(error) ? "absent" : undefined; }
  if (base === undefined) return undefined;
  let delta: string | undefined;
  try { delta = fileFingerprint(lstatSync(deltaJournalPathForSnapshot(path), { throwIfNoEntry: false })); }
  catch (error) { delta = missingFile(error) ? "absent" : undefined; }
  return delta === undefined ? undefined : `${base}|${delta}`;
}

/** A stamp of every file a save to another destination would replace or remove. */
export function unknownStoreFingerprint(path: string, destination: string): string | undefined {
  const [snapshot, literal] = [snapshotFileFingerprint(destination), snapshotFileFingerprint(deltaJournalPathForTarget(path))];
  return snapshot === undefined || literal === undefined ? undefined : snapshot + "|" + literal;
}

/** Verify the snapshot on disk is still byte-identical and owner-only (0600 on POSIX). */
export async function snapshotOnDiskMatches(path: string, payload: Buffer): Promise<boolean> {
  try {
    const file = Bun.file(path);
    if (file.size !== payload.byteLength) return false;
    if (!payload.equals(await file.bytes())) return false;
    if (process.platform !== "win32" && (statSync(path).mode & 0o777) !== 0o600) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Throws `StateStoreForwardFormatError` when a newer build wrote the snapshot or its delta journal.
 * Both count, because writing a snapshot also removes the journal. A snapshot above `maxBytes` is
 * judged by its first bytes: it is never loaded, but the next save would replace it.
 */
export function assertSnapshotFormatSupported(path: string, maxBytes: number): void {
  assertJsonStoreFileSupported("responses-state", path, maxBytes);
  assertDeltaJournalSupported(path);
}

/** Why the files on disk belong to a newer build. Undefined when they do not, or cannot be read. */
export function snapshotFormatRefusal(path: string, maxBytes: number): StateStoreForwardFormatError | undefined {
  try { assertSnapshotFormatSupported(path, maxBytes); }
  catch (error) { if (error instanceof StateStoreForwardFormatError) return error; }
  return undefined;
}

function refusedSnapshot(refusal: StateStoreForwardFormatError): Omit<SnapshotLoadResult, "owned"> {
  return { oversized: false, failed: false, refusal, journalBytes: 0, journalRecords: 0 };
}

/** Read failures are distinct from confirmed absence: neither callers nor cleanup may finalize them. */
export function loadSnapshotEntries(path: string, maxBytes: number, store: SnapshotLoadStore, cutoff = -Infinity): SnapshotLoadResult {
  const owned: OwnedStore = { destination: writeDestination(path), journal: hashDeltaJournal(path) };
  return { ...readSnapshotEntries(path, maxBytes, store, cutoff, owned), owned };
}

function readSnapshotEntries(path: string, maxBytes: number, store: SnapshotLoadStore, cutoff: number, owned: OwnedStore): Omit<SnapshotLoadResult, "owned"> {
  let fingerprint: string | undefined;
  let rawBytes: Buffer;
  let acceptFile: () => void;
  try {
    // stat and read both follow symlinks. A FIFO or device could block or supply unbounded input.
    const stat = statSync(path, { throwIfNoEntry: false });
    fingerprint = snapshotFileFingerprint(path);
    assertDeltaJournalSupported(path);
    // Confirmed absent/non-regular targets retain the existing empty-snapshot behavior.
    // A failed stat/read is different: the catch below leaves a later load possible.
    if (!stat?.isFile()) return { oversized: false, failed: false, fingerprint, journalBytes: 0, journalRecords: 0 };
    if (stat.size > maxBytes) {
      assertJsonStoreFileSupported("responses-state", path, maxBytes);
      return { oversized: true, failed: false, fingerprint, journalBytes: 0, journalRecords: 0 };
    }
    ({ bytes: rawBytes, accept: acceptFile } = readStoreFile(path));
  } catch (error) {
    if (error instanceof StateStoreForwardFormatError) return refusedSnapshot(error);
    return missingFile(error) ? { oversized: false, failed: false, fingerprint: "absent|absent", journalBytes: 0, journalRecords: 0 }
      : { oversized: false, failed: true, journalBytes: 0, journalRecords: 0 };
  }
  owned.digest = snapshotBytesDigest(rawBytes);
  let raw: { version?: unknown; states?: unknown } | undefined;
  try { raw = parseJsonStore("responses-state", rawBytes.toString("utf-8")) as typeof raw; }
  catch (error) { return refusedSnapshot(error as StateStoreForwardFormatError); }
  if (raw === undefined) return { oversized: false, failed: false, fingerprint, journalBytes: 0, journalRecords: 0 };
  acceptFile();
  let journalBytes = 0;
  let journalRecords = 0;
  let baseIdentity: SnapshotDiskIdentity | undefined;
  if (raw && (raw.version === 1 || raw.version === 2) && Array.isArray(raw.states)) {
    for (const entry of raw.states) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
      loadSnapshotEntry(entry[0], entry[1], store, cutoff);
    }
    if (raw.version === 2) {
      baseIdentity = captureSnapshotDiskIdentity(path, rawBytes, owned.digest) ?? undefined;
    }
    if (store.deleteEntry) {
      const deleteEntry = store.deleteEntry;
      const replayed = replayMatchingDeltaJournal(path, owned.digest, rawBytes.byteLength, {
        onPut: (id, state) => loadSnapshotEntry(id, state, store, cutoff),
        onDelete: deleteEntry,
      });
      if (replayed.applied) {
        journalBytes = replayed.bytes;
        journalRecords = replayed.records;
      }
    }
  }
  return { oversized: false, failed: false, fingerprint, baseIdentity, journalBytes, journalRecords };
}

/** Decode and account live cold rows without running admission or disk maintenance. */
export function stageSnapshotEntries(path: string, maxBytes: number, store: SnapshotLoadStore, cutoff: number) {
  const entries = new Map<string, StoredResponseState>();
  let bytes = 0;
  const stage = (id: string, entry: StoredResponseState): void => {
    bytes += entry.sizeBytes - (entries.get(id)?.sizeBytes ?? 0);
    entries.delete(id);
    entries.set(id, entry);
  };
  const stageDelete = (id: string): void => {
    const existing = entries.get(id);
    if (!existing) return;
    bytes = Math.max(0, bytes - existing.sizeBytes);
    entries.delete(id);
  };
  const result = loadSnapshotEntries(path, maxBytes, { ...store, replaceMapEntry: stage, admitResident: stage, deleteEntry: stageDelete }, cutoff);
  let oldestCreatedAt = Infinity;
  for (const entry of entries.values()) oldestCreatedAt = Math.min(oldestCreatedAt, entry.createdAt);
  return { path, entries, bytes, oldestCreatedAt, ...result };
}

interface LegacySnapshotState {
  createdAt?: unknown;
  clientThreadId?: unknown;
  replayOwnerKey?: unknown;
  items?: unknown;
  loweredAgentIndices?: unknown;
  providers?: OcxProviderContinuationState;
  conversationId?: unknown;
  cursorCheckpointUsable?: unknown;
  unforcedStoreFalse?: unknown;
}

function isSpillRef(value: unknown): value is ResponseSpillRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return ref.version === 1
    && typeof ref.fileName === "string"
    && typeof ref.digest === "string"
    && /^[0-9a-f]{64}$/.test(ref.digest)
    && typeof ref.payloadBytes === "number"
    && Number.isSafeInteger(ref.payloadBytes)
    && ref.payloadBytes >= 0;
}

export function loadSnapshotEntry(id: string, value: unknown, store: SnapshotLoadStore, cutoff: number): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const rec = value as LegacySnapshotState & { kind?: unknown; spill?: unknown };
  if (typeof rec.createdAt !== "number" || !Number.isFinite(rec.createdAt) || rec.createdAt < cutoff) return;
  if (rec.replayOwnerKey !== undefined && !validReplayOwnerKey(rec.replayOwnerKey)) {
    store.replaceMapEntry(id, store.tombstone(id, rec.createdAt));
    return;
  }
  const replayOwnerKey = rec.replayOwnerKey;
  const clientThreadId = typeof rec.clientThreadId === "string" && rec.clientThreadId.trim().length > 0
    ? rec.clientThreadId.trim()
    : undefined;
  // A malformed boundary degrades to "never skip" rather than to a bad index: an untrusted
  // snapshot must not be able to authorize dropping conversation history.
  const anchorFor = (itemCount: number): number | undefined => {
    const raw = (rec as { providerOutputStart?: unknown }).providerOutputStart;
    return Number.isSafeInteger(raw) && (raw as number) >= 0 && (raw as number) <= itemCount
      ? raw as number
      : undefined;
  };
  // Restricted retention requires proven provider output; legacy unrestricted rows stay readable.
  if (rec.unforcedStoreFalse === true
    && anchorFor(rec.kind === "spill" ? Number.MAX_SAFE_INTEGER : Array.isArray(rec.items) ? rec.items.length : 0) === undefined) return;
  if (rec.kind === "spill") {
    if (!isSpillRef(rec.spill)) return;
    const base: Omit<SpilledResponseState, "sizeBytes"> = {
      kind: "spill",
      createdAt: rec.createdAt,
      ...(clientThreadId ? { clientThreadId } : {}),
      ...(replayOwnerKey ? { replayOwnerKey } : {}),
      // Item count is unknown until materialization, so accept any non-negative integer
      // here; the spill payload validator re-checks it against the real array.
      ...(anchorFor(Number.MAX_SAFE_INTEGER) !== undefined ? { providerOutputStart: anchorFor(Number.MAX_SAFE_INTEGER) } : {}),
      ...(rec.providers ? { providers: rec.providers } : {}),
      ...(rec.unforcedStoreFalse === true ? { unforcedStoreFalse: true } : {}),
      loweredAgentIndices: rec.loweredAgentIndices,
      spill: rec.spill,
    };
    store.replaceMapEntry(id, { ...base, sizeBytes: store.stubSize(id, base) });
    return;
  }
  if (rec.kind === "spill-failed") {
    store.replaceMapEntry(id, store.tombstone(id, rec.createdAt));
    return;
  }
  if (rec.kind !== undefined && rec.kind !== "resident") return;
  if (!Array.isArray(rec.items)) return;
  if (!restoreLoweredAgentMessages(rec.items, rec.loweredAgentIndices)) {
    store.replaceMapEntry(id, store.tombstone(id, rec.createdAt));
    return;
  }
  const providers = rec.providers ?? (typeof rec.conversationId === "string"
    ? {
        cursor: {
          conversationId: rec.conversationId,
          ...(typeof rec.cursorCheckpointUsable === "boolean"
            ? { checkpointUsable: rec.cursorCheckpointUsable }
            : {}),
        },
      }
    : undefined);
  const resident = store.measureResidentEntry(id, {
    createdAt: rec.createdAt,
    ...(clientThreadId ? { clientThreadId } : {}),
    ...(replayOwnerKey ? { replayOwnerKey } : {}),
    items: rec.items,
    ...(anchorFor(rec.items.length) !== undefined ? { providerOutputStart: anchorFor(rec.items.length) } : {}),
    ...(providers ? { providers } : {}),
    ...(rec.unforcedStoreFalse === true ? { unforcedStoreFalse: true } : {}),
  });
  if (!resident) {
    store.replaceMapEntry(id, store.tombstone(id, rec.createdAt));
    return;
  }
  store.admitResident(id, resident);
}
