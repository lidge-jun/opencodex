import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFileAsync, chmodIfDrifted, resolveWriteTarget } from "../../config";
import type { StoredResponseState } from "../state";
import { noteWrittenStoreFile, StateStoreForwardFormatError } from "../../state/format-guard";
import { isResponseStateMemoryOnly, refuseResponseStatePersistence, responseStateFormatRefusal } from "./persistence-mode";
import { assertSnapshotFormatSupported, snapshotOnDiskMatches, unknownStoreFingerprint, type SnapshotLoadResult } from "./snapshot-codec";
import { selectSnapshotEntriesWithIds, snapshotPayload } from "./snapshot-select";
import {
  appendDeltaJournalAsync,
  baseSnapshotIdentityStillIntact,
  buildDeltaJournalChunk,
  captureSnapshotDiskIdentity,
  deltaCompactAgeMs,
  deltaCompactByteThreshold,
  deltaCompactRecordThreshold,
  deltaJournalEnableFromBytes,
  deltaJournalPathForTarget,
  snapshotBytesDigest,
  unlinkDeltaJournal,
  type SnapshotDiskIdentity,
} from "./delta-journal";
import { writeDestination } from "../../lib/write-destination";
import { forgetUnsavedSpills, pinSpillHome, unpinSpillHome } from "../spill-home";
import { holdsUnknownState, lacksSpillFiles, type OwnedStore } from "./store-ownership";

/**
 * "unstable": written, but there are newer changes. "moved": the path of the snapshot is or was led
 * elsewhere by a link, so its file lacks this save. The link moved during the save, and the old file
 * has the save if that was after the rename. Or the link leads to a store with data of its own, which
 * stays as it is. Both outcomes ask for another save.
 */
export type SnapshotWriteOutcome = "stable" | "unstable" | "moved" | "failed";

export interface PersistWriteParams {
  path: string;
  attemptLimit: number;
  forceCompact: boolean;
  states: ReadonlyMap<string, StoredResponseState>;
  snapshotTotalBytes: number;
  /** Largest snapshot the loader accepts. */
  snapshotFileMaxBytes: number;
  residentEntryMaxBytes: number;
  nowMs: () => number;
  readRevision: () => number;
  onAttempt?: () => void;
  onStable: () => void;
  /** Every spill file the state needs, or null while spill jobs run. */
  spillFileNames?: () => ReadonlySet<string> | null;
}

/**
 * Coordinates incremental delta-journal appends and bounded full-snapshot
 * compaction for `responses-state.json` (#10282).
 */
export class ResponseStatePersistWriter {
  private readonly dirtyIds = new Set<string>();
  private readonly deletedIds = new Set<string>();
  private readonly persistedIds = new Set<string>();
  private baseIdentity: SnapshotDiskIdentity | null = null;
  private lastSnapshotBytes = 0;
  private lastSnapshotDigest: string | null = null;
  private lastSnapshotTarget: string | null = null;
  private journalBytes = 0;
  private journalRecords = 0;
  private lastCompactionAt = 0;

  notePut(id: string): void {
    this.dirtyIds.add(id);
    this.deletedIds.delete(id);
  }

  noteDelete(id: string): void {
    this.deletedIds.add(id);
    this.dirtyIds.delete(id);
  }

  noteLoaded(result: SnapshotLoadResult, loadedIds: Iterable<string>, nowMs: number): void {
    this.dirtyIds.clear();
    this.deletedIds.clear();
    this.persistedIds.clear();
    for (const id of loadedIds) this.persistedIds.add(id);
    this.baseIdentity = result.baseIdentity ?? null;
    this.lastSnapshotBytes = result.baseIdentity?.size ?? 0;
    this.lastSnapshotDigest = null;
    this.lastSnapshotTarget = result.baseIdentity?.target ?? null;
    this.owned = result.owned;
    pinSpillHome();
    this.journalBytes = result.journalBytes;
    this.journalRecords = result.journalRecords;
    this.lastCompactionAt = nowMs;
  }

  hasActiveJournal(): boolean {
    return this.journalRecords > 0 || this.journalBytes > 0;
  }

  debounceMs(baseMs: number, scaleFromBytes: number, maxMs: number): number {
    if (this.lastSnapshotBytes <= scaleFromBytes) return baseMs;
    const scaled = Math.round(baseMs * (this.lastSnapshotBytes / scaleFromBytes));
    return Math.min(scaled, maxMs);
  }

  metricsForTests(): {
    baseSnapshotBytes: number;
    journalBytes: number;
    journalRecords: number;
    dirtyCount: number;
    deletedCount: number;
  } {
    return {
      baseSnapshotBytes: this.lastSnapshotBytes,
      journalBytes: this.journalBytes,
      journalRecords: this.journalRecords,
      dirtyCount: this.dirtyIds.size,
      deletedCount: this.deletedIds.size,
    };
  }

  reset(): void {
    this.dirtyIds.clear();
    this.deletedIds.clear();
    this.persistedIds.clear();
    this.baseIdentity = null;
    this.lastSnapshotBytes = 0;
    this.lastSnapshotDigest = null;
    this.lastSnapshotTarget = null;
    this.journalBytes = 0;
    this.journalRecords = 0;
    this.lastCompactionAt = 0;
    this.unsavedSinceMove = false;
    this.owned = null;
    this.unknownStore = undefined;
    this.warnedWaiting = false;
    unpinSpillHome();
  }

  private restoreBatch(batchDirty: ReadonlySet<string>, batchDeleted: ReadonlySet<string>): void {
    for (const id of batchDirty) {
      if (!this.deletedIds.has(id)) this.dirtyIds.add(id);
    }
    for (const id of batchDeleted) {
      if (!this.dirtyIds.has(id)) this.deletedIds.add(id);
    }
  }

  private owned: OwnedStore | null = null;
  /** Fingerprint of the store with data of its own that the link leads to, so waiting saves read it once. */
  private unknownStore: string | undefined;

  /** Whether the snapshot path still leads to where the store was loaded or last saved. */
  ownsDestinationOf(path: string): boolean {
    return this.owned === null || this.owned.destination === writeDestination(path);
  }

  /** Set once a warning said that saves wait, until one succeeds. */
  private warnedWaiting = false;

  /** Throws when a save would replace a store whose data this process never loaded, or name spill files that are not there. */
  private assertMayMove(path: string, destination: string, maxBytes: number, spillFileNames: PersistWriteParams["spillFileNames"]): void {
    if (this.owned !== null && this.owned.destination !== destination) {
      const fingerprint = unknownStoreFingerprint(path, destination);
      if (fingerprint === undefined || fingerprint !== this.unknownStore) {
        if (holdsUnknownState(path, destination, this.owned, maxBytes)) this.unknownStore = fingerprint ?? "";
        else this.unknownStore = undefined;
      }
      if (this.unknownStore !== undefined) this.refuseMove("a store with data of its own, which is left unchanged");
    }
    if (lacksSpillFiles(spillFileNames)) this.refuseMove("a directory without the spill files of the current state");
  }

  private refuseMove(place: string): never {
    this.warnWaiting(place);
    throw new Error("The path of the Responses snapshot leads to " + place);
  }

  private warnWaiting(place: string): void {
    if (this.warnedWaiting) return;
    this.warnedWaiting = true;
    console.warn("[responses-state] A link in the path of the snapshot leads to " + place + ". Continuations stay in memory until it leads back. A restart loads what is there.");
  }

  /** Set from a save whose link moved until a later one succeeds, however those in between fail. */
  unsavedSinceMove = false;

  async write(params: PersistWriteParams): Promise<SnapshotWriteOutcome> {
    const outcome = await this.writeAttempts(params);
    if (outcome !== "failed") this.unsavedSinceMove = outcome === "moved";
    return outcome;
  }

  private async writeAttempts(params: PersistWriteParams): Promise<SnapshotWriteOutcome> {
    const {
      path,
      attemptLimit,
      forceCompact,
      states,
      snapshotTotalBytes,
      snapshotFileMaxBytes,
      residentEntryMaxBytes,
      nowMs,
      readRevision,
      onAttempt,
      onStable,
      spillFileNames,
    } = params;
    // Where the path led when the attempt began. A link anywhere in it can move while the save waits.
    let destination = writeDestination(path);
    let moved = false;
    this.owned ??= { destination };
    /**
     * Throws once the files on disk may not be changed any more. A newer build sharing this home may
     * have written them since they were loaded, and a refusal stands until restart, even if files
     * this build supports are back by then. Every wait gives others a turn, so each change to the
     * files comes right after this check. `target` is the file a save under way is about to change. It
     * is checked as well, because the path may be a link that points to another file by now.
     */
    const assertWritable = (target = path): void => {
      const refusal = responseStateFormatRefusal();
      if (refusal) throw refusal;
      if (isResponseStateMemoryOnly()) throw new Error("Responses state is kept in memory only");
      let failure: unknown;
      // Both outcomes are recorded here, because the code this runs in may handle the error or wrap it.
      try { for (const file of new Set([path, target])) assertSnapshotFormatSupported(file, snapshotFileMaxBytes); }
      catch (error) {
        if (error instanceof StateStoreForwardFormatError) {
          refuseResponseStatePersistence(error);
          throw error;
        }
        failure = error;
      }
      // Also when the check failed: the link may lead to a place that cannot be inspected by now.
      const now = writeDestination(path);
      if (now !== destination || (target !== path && now !== writeDestination(target))) {
        moved = true;
        throw new Error("The link to the Responses snapshot moved during the save");
      }
      if (failure !== undefined) throw failure;
      try { this.assertMayMove(path, now, snapshotFileMaxBytes, spillFileNames); }
      catch (error) {
        moved = true;
        throw error;
      }
    };
    try {
      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        destination = writeDestination(path);
        assertWritable();
        const revision = readRevision();
        const batchDirty = new Set(this.dirtyIds);
        const batchDeleted = new Set(this.deletedIds);

        // Background debounced persist: append only changed entries to the sibling
        // delta journal whenever a large intact base snapshot is on disk, durable
        // entries remain (an empty store compacts immediately to reclaim disk), and
        // the journal stays within its compaction bounds.
        let hasDurableEntries = false;
        for (const entry of states.values()) {
          if (entry.kind !== "resident" || entry.connectionOwned !== true) {
            hasDurableEntries = true;
            break;
          }
        }
        if (
          !forceCompact
          && hasDurableEntries
          && this.baseIdentity !== null
          && this.baseIdentity.size >= deltaJournalEnableFromBytes()
          && baseSnapshotIdentityStillIntact(path, this.baseIdentity)
        ) {
          const createNew = this.journalRecords === 0 && this.journalBytes === 0;
          const chunk = buildDeltaJournalChunk({
            dirtyIds: batchDirty,
            deletedIds: batchDeleted,
            persistedIds: this.persistedIds,
            states,
            residentEntryMaxBytes,
            ...(createNew
              ? { includeBaseHeader: { digest: this.baseIdentity.digest, bytes: this.baseIdentity.size } }
              : {}),
          });
          const ageExceeded = this.journalRecords > 0 && nowMs() - this.lastCompactionAt >= deltaCompactAgeMs();
          if (chunk.recordCount === 0 && !ageExceeded) {
            for (const id of batchDirty) this.dirtyIds.delete(id);
            for (const id of batchDeleted) this.deletedIds.delete(id);
            onAttempt?.();
            if (revision === readRevision()) {
              onStable();
              return "stable";
            }
            continue;
          }
          const nextBytes = this.journalBytes + chunk.buffer.byteLength;
          const nextRecords = this.journalRecords + chunk.recordCount;
          const byteCeiling = Math.min(deltaCompactByteThreshold(this.baseIdentity.size), snapshotTotalBytes);
          if (chunk.recordCount > 0 && nextBytes <= byteCeiling && nextRecords <= deltaCompactRecordThreshold() && !ageExceeded) {
            for (const id of batchDirty) this.dirtyIds.delete(id);
            for (const id of batchDeleted) this.deletedIds.delete(id);
            const { target } = this.baseIdentity;
            forgetUnsavedSpills();
            const appended = await appendDeltaJournalAsync(deltaJournalPathForTarget(target), chunk.buffer, createNew, () => assertWritable(target));
            if (appended) {
              if (createNew) this.owned.journal = new Bun.CryptoHasher("sha256");
              this.owned.journal?.update(chunk.buffer);
              this.journalBytes = nextBytes;
              this.journalRecords = nextRecords;
              for (const id of chunk.putIds) this.persistedIds.add(id);
              for (const id of chunk.delIds) this.persistedIds.delete(id);
              onAttempt?.();
              if (revision === readRevision()) {
                onStable();
                return "stable";
              }
              continue;
            }
            // Append failed (permissions/symlink/IO): restore batch and compact cleanly below.
            this.restoreBatch(batchDirty, batchDeleted);
          }
        }

        // Full bounded snapshot write / compaction.
        const selected = selectSnapshotEntriesWithIds(states, snapshotTotalBytes, residentEntryMaxBytes);
        const payload = snapshotPayload(selected.entries);
        const payloadBytes = payload.byteLength;
        const payloadDigest = Bun.hash(payload).toString(36);
        const resolvedTarget = resolveWriteTarget(path);
        const journalPath = deltaJournalPathForTarget(resolvedTarget);
        const journalExists = this.hasActiveJournal() || existsSync(journalPath);
        const unchanged = !journalExists
          && this.lastSnapshotDigest !== null
          && payloadDigest === this.lastSnapshotDigest
          && payloadBytes === this.lastSnapshotBytes
          && this.lastSnapshotTarget === resolvedTarget
          && existsSync(path)
          && await snapshotOnDiskMatches(path, payload);
        assertWritable();

        for (const id of batchDirty) this.dirtyIds.delete(id);
        for (const id of batchDeleted) this.deletedIds.delete(id);

        if (!unchanged) {
          try {
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            try { chmodIfDrifted(dirname(path), 0o700); } catch { /* best-effort (e.g. Windows) */ }
            let written = path;
            await atomicWriteFileAsync(path, payload, undefined, {
              validateBeforeRename: target => { written = target; assertWritable(target); forgetUnsavedSpills(); },
            });
            noteWrittenStoreFile(path, payload, written);
            const digest = snapshotBytesDigest(payload);
            this.owned = { destination: writeDestination(written), digest };
            this.unknownStore = undefined;
            this.warnedWaiting = false;
            assertWritable(written);
            pinSpillHome();
            unlinkDeltaJournal(path);
            this.lastSnapshotDigest = payloadDigest;
            this.lastSnapshotBytes = payloadBytes;
            this.lastSnapshotTarget = resolveWriteTarget(path);
            this.baseIdentity = captureSnapshotDiskIdentity(path, payload, digest);
            this.journalBytes = 0;
            this.journalRecords = 0;
            this.lastCompactionAt = nowMs();
            this.persistedIds.clear();
            for (const id of selected.ids) this.persistedIds.add(id);
          } catch (error) {
            this.restoreBatch(batchDirty, batchDeleted);
            throw error;
          }
        } else {
          this.baseIdentity ??= captureSnapshotDiskIdentity(path, payload);
        }
        onAttempt?.();
        if (revision === readRevision()) {
          onStable();
          return "stable";
        }
      }
      return "unstable";
    } catch {
      if (responseStateFormatRefusal()) return "failed";
      // A move can also make the save fail before its next check, for instance with its directory, or have
      // happened before the attempt and lead to a place that cannot be used.
      if (moved || writeDestination(path) !== destination) return "moved";
      if (this.ownsDestinationOf(path)) return "failed";
      this.warnWaiting("a place that cannot be used");
      return "moved";
    }
  }
}
