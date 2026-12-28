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
import { forgetUnsavedSpill, pinSpillHome, unpinSpillHome } from "../spill-home";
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
  /** Every spill file the entries name, or null while spill jobs run. */
  spillFileNames?: () => ReadonlySet<string> | null;
}

/** The spill files a save names. Read together with its content, since entries change while it is written. */
function spillFilesOf(ids: Iterable<string>, states: ReadonlyMap<string, StoredResponseState>): string[] {
  const names: string[] = [];
  for (const id of ids) {
    const entry = states.get(id);
    if (entry?.kind === "spill") names.push(entry.spill.fileName);
  }
  return names;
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
    this.interrupted.clear();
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
  /**
   * Stores that got a snapshot before the link moved away again, by destination, until a save succeeds.
   * The state still belongs to `owned`, but a save may replace these, because this process wrote them.
   */
  private readonly interrupted = new Map<string, OwnedStore>();
  /**
   * Fingerprint of the store with data of its own that the link leads to, so waiting saves read it once.
   * Cleared when the known snapshot or journal changes, since the store may match it from then on.
   */
  private unknownStore: string | undefined;

  /** Whether the snapshot path still leads to where the store was loaded or last saved. */
  ownsDestinationOf(path: string): boolean {
    return this.owned === null || this.owned.destination === writeDestination(path);
  }

  /** Set once a warning said that saves wait, until one succeeds. */
  private warnedWaiting = false;

  /**
   * Gives the known store whose content is at the destination, or that lies there itself. Throws when a save
   * would replace a store whose data this process never loaded, or name spill files that are not there.
   */
  private assertMayMove(owned: OwnedStore, path: string, destination: string, maxBytes: number, spillFileNames: () => ReadonlySet<string> | null): OwnedStore {
    let found: OwnedStore | undefined = owned;
    if (owned.destination !== destination) {
      const fingerprint = unknownStoreFingerprint(path, destination);
      if (fingerprint === undefined || fingerprint !== this.unknownStore) {
        found = [owned, ...this.interrupted.values()].find(known => !holdsUnknownState(path, destination, known, maxBytes));
        this.unknownStore = found ? undefined : fingerprint ?? "";
      }
      if (!found || this.unknownStore !== undefined) this.refuseMove("a store with data of its own, which is left unchanged");
    }
    if (lacksSpillFiles(spillFileNames)) this.refuseMove("a directory without the spill files of the current state");
    return found;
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
    /** The spill files the snapshot under way names. An entry may have been replaced since. */
    let named: string[] = [];
    const neededSpillFiles = (): ReadonlySet<string> | null => {
      const current = spillFileNames?.();
      return current ? new Set([...current, ...named]) : null;
    };
    const owned = this.owned ??= { destination };
    /** The known store that the last check found at the destination. */
    let found = owned;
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
      try { found = this.assertMayMove(this.owned ?? owned, path, now, snapshotFileMaxBytes, neededSpillFiles); }
      catch (error) {
        moved = true;
        throw error;
      }
    };
    try {
      for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
        destination = writeDestination(path);
        named = [];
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
            const appending = spillFilesOf(chunk.putIds, states);
            const { owned } = this;
            const appended = await appendDeltaJournalAsync(deltaJournalPathForTarget(target), chunk.buffer, createNew, () => assertWritable(target), written => {
              appending.forEach(forgetUnsavedSpill);
              if (createNew) owned.journal = new Bun.CryptoHasher("sha256");
              if (written === undefined) owned.journal = undefined;
              else owned.journal?.update(chunk.buffer.subarray(0, written));
              this.unknownStore = undefined;
            });
            if (appended) {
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
            // Append failed (permissions/symlink/IO): restore batch and compact cleanly below, or with the
            // next save if that fails as well. The journal may hold some of the records.
            this.baseIdentity = null;
            this.restoreBatch(batchDirty, batchDeleted);
          }
        }

        // Full bounded snapshot write / compaction.
        const selected = selectSnapshotEntriesWithIds(states, snapshotTotalBytes, residentEntryMaxBytes);
        const payload = snapshotPayload(selected.entries);
        named = spillFilesOf(selected.ids, states);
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
              validateBeforeRename: target => { written = target; assertWritable(target); },
              // A link can move, and a size limit apply, before this function goes on.
              afterRename: () => named.forEach(forgetUnsavedSpill),
            });
            noteWrittenStoreFile(path, payload, written);
            const digest = snapshotBytesDigest(payload);
            // Where the link led right before the rename. It may lead elsewhere by now. The state then stays
            // with its store and the spill files there, and a later save can go to either place. The journal
            // beside the new snapshot is still the one of the store the check found.
            const saved: OwnedStore = { destination, digest };
            if (destination === this.owned.destination) this.owned.digest = digest;
            else this.interrupted.set(destination, { ...saved, journal: found.journal?.copy() });
            this.unknownStore = undefined;
            assertWritable(written);
            this.owned = saved;
            this.interrupted.clear();
            this.warnedWaiting = false;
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
