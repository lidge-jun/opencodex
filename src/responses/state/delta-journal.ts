/**
 * Incremental append-only delta journal for `responses-state.json` (#10282).
 *
 * Under active traffic `responses-state.json` can sit at its 24 MiB cap. Rewriting
 * the whole file on every 30 s debounce produces ~2.88 GiB/hr of SSD write
 * amplification even when only one or two responses changed.
 *
 * Instead, background persists append only dirty/deleted entries to a sibling
 * NDJSON journal (`<resolved-snapshot>.delta.jsonl`) bound to the base snapshot's
 * SHA-256 digest and byte length:
 *
 *   line 1: {"v":1,"op":"base","digest":"<sha256>","bytes":<n>}
 *   line k: {"v":1,"op":"put","id":"...","state":{...}}
 *        or {"v":1,"op":"del","id":"..."}
 *
 * Crash safety:
 * - A truncated or corrupt trailing line is ignored on load; earlier complete lines
 *   and the base snapshot still recover.
 * - If the base snapshot is compacted (atomically replaced) and the process crashes
 *   before unlinking the old journal, the next startup sees a digest mismatch and
 *   ignores the stale journal cleanly.
 * - Bounded compaction folds the journal back into `responses-state.json` once
 *   accumulated bytes, record count, or age crosses its ceiling, and on graceful
 *   shutdown (`flushResponseState`).
 */
import {
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { chmodIfDrifted, resolveWriteTarget } from "../../config";
import { hardenSecretPathAsync } from "../../lib/windows-secret-acl";
import {
  assertLeadingJsonSupported, assertStoreFormatSupported, checkOncePerFileState, parseJsonStore, readLeadingText, StateStoreForwardFormatError,
} from "../../state/format-guard";
import type { StoredResponseState } from "../state";
import { serializeSnapshotEntryState } from "./snapshot-select";

export const DELTA_JOURNAL_VERSION = 1;
export const DELTA_JOURNAL_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** Base snapshot size above which background persists append to the delta journal
 *  instead of rewriting the full snapshot (matches SNAPSHOT_DEBOUNCE_SCALE_FROM_BYTES). */
export const DELTA_JOURNAL_DEFAULT_ENABLE_FROM_BYTES = 1 * 1024 * 1024;
const DELTA_JOURNAL_DEFAULT_MIN_COMPACT_BYTES = 2 * 1024 * 1024;
const DELTA_JOURNAL_DEFAULT_MAX_COMPACT_BYTES = 4 * 1024 * 1024;
const DELTA_JOURNAL_DEFAULT_MAX_RECORDS = 256;
const DELTA_JOURNAL_DEFAULT_MAX_AGE_MS = 30 * 60 * 1_000;

export interface DeltaCompactionThresholds {
  enableFromBytes?: number;
  minCompactBytes?: number;
  maxCompactBytes?: number;
  maxRecords?: number;
  maxAgeMs?: number;
}

let compactionOverrides: DeltaCompactionThresholds | null = null;

/** Test-only: tune delta-journal compaction ceilings (null restores production defaults). */
export function setResponseStateDeltaCompactionThresholdsForTests(
  overrides: DeltaCompactionThresholds | null,
): void {
  compactionOverrides = overrides;
}

export function deltaJournalEnableFromBytes(): number {
  return compactionOverrides?.enableFromBytes ?? DELTA_JOURNAL_DEFAULT_ENABLE_FROM_BYTES;
}

export function deltaCompactByteThreshold(baseSnapshotBytes: number): number {
  const minBytes = compactionOverrides?.minCompactBytes ?? DELTA_JOURNAL_DEFAULT_MIN_COMPACT_BYTES;
  const maxBytes = compactionOverrides?.maxCompactBytes ?? DELTA_JOURNAL_DEFAULT_MAX_COMPACT_BYTES;
  const scaled = Math.floor(baseSnapshotBytes / 2);
  return Math.min(maxBytes, Math.max(minBytes, scaled));
}

export function deltaCompactRecordThreshold(): number {
  return compactionOverrides?.maxRecords ?? DELTA_JOURNAL_DEFAULT_MAX_RECORDS;
}

export function deltaCompactAgeMs(): number {
  return compactionOverrides?.maxAgeMs ?? DELTA_JOURNAL_DEFAULT_MAX_AGE_MS;
}

export function deltaJournalPathForTarget(resolvedSnapshotTarget: string): string {
  return `${resolvedSnapshotTarget}.delta.jsonl`;
}

export function deltaJournalPathForSnapshot(snapshotPath: string): string {
  try {
    return deltaJournalPathForTarget(resolveWriteTarget(snapshotPath));
  } catch {
    return `${snapshotPath}.delta.jsonl`;
  }
}

/** The journals a save removes: beside the path itself and, when that is a link, beside its target. */
export function deltaJournalPathsToRemove(snapshotPath: string): Set<string> {
  const besidePath = deltaJournalPathForTarget(snapshotPath);
  const besideTarget = deltaJournalPathForSnapshot(snapshotPath);
  // Only the directory is a link: both name one journal.
  try { if (join(realpathSync(dirname(besidePath)), basename(besidePath)) === besideTarget) return new Set([besideTarget]); }
  catch { /* no directory yet */ }
  return new Set([besidePath, besideTarget]);
}

/**
 * Whether every record can be read. A line without its end is what a crash leaves, and replay ignores it.
 * Throws when a record is in a newer format.
 */
export function assertDeltaRecordsSupported(text: string): boolean {
  const id = "responses-state-delta", lines = text.split("\n");
  let readable = true;
  lines.forEach((line, index) => {
    if (!line) return;
    assertLeadingJsonSupported(id, line, "v");
    const record = parseJsonStore(id, line) as { v?: unknown } | null | undefined;
    assertStoreFormatSupported(id, record?.v);
    if ((record === null || typeof record !== "object") && index < lines.length - 1) readable = false;
  });
  return readable;
}

/**
 * Throws `StateStoreForwardFormatError` when any record of a journal a save would remove is in a newer
 * format. A newer build can add such records to a journal this build started, and replay skips what it
 * does not know.
 * A journal above the size replay accepts is judged by its first record. One that cannot be read counts
 * as absent, as it does for replay.
 */
export function assertDeltaJournalSupported(snapshotPath: string): void {
  for (const journalPath of deltaJournalPathsToRemove(snapshotPath)) assertJournalFileSupported(journalPath);
}

function assertJournalFileSupported(journalPath: string): void {
  try {
    checkOncePerFileState(journalPath, size => {
      assertDeltaRecordsSupported(size > DELTA_JOURNAL_FILE_MAX_BYTES ? readLeadingText(journalPath) : readFileSync(journalPath, "utf8"));
    });
  } catch (error) {
    if (error instanceof StateStoreForwardFormatError) throw error;
  }
}

export function snapshotBytesDigest(bytes: Uint8Array): string {
  return Bun.SHA256.hash(bytes, "hex");
}

export interface SnapshotDiskIdentity {
  dev: bigint;
  ino: bigint;
  size: number;
  digest: string;
  target: string;
}

export function captureSnapshotDiskIdentity(path: string, bytes: Uint8Array, digest = snapshotBytesDigest(bytes)): SnapshotDiskIdentity | null {
  try {
    const target = resolveWriteTarget(path);
    const stat = statSync(target, { bigint: true });
    if (!stat.isFile()) return null;
    if (process.platform !== "win32" && (stat.mode & 0o777n) !== 0o600n) return null;
    const size = Number(stat.size);
    if (size !== bytes.byteLength) return null;
    return { dev: stat.dev, ino: stat.ino, size, digest, target };
  } catch {
    return null;
  }
}

/** Fast O(1) stat verification that the base snapshot was not deleted, replaced, resized, or widened. */
export function baseSnapshotIdentityStillIntact(path: string, expected: SnapshotDiskIdentity): boolean {
  try {
    const target = resolveWriteTarget(path);
    if (target !== expected.target) return false;
    const stat = statSync(target, { bigint: true });
    if (!stat.isFile()) return false;
    if (stat.dev !== expected.dev || stat.ino !== expected.ino || Number(stat.size) !== expected.size) return false;
    if (process.platform !== "win32" && (stat.mode & 0o777n) !== 0o600n) return false;
    return true;
  } catch {
    return false;
  }
}

export interface BuiltDeltaChunk {
  buffer: Buffer;
  recordCount: number;
  putIds: string[];
  delIds: string[];
}

export function buildDeltaJournalChunk(params: {
  dirtyIds: ReadonlySet<string>;
  deletedIds: ReadonlySet<string>;
  persistedIds: ReadonlySet<string>;
  states: ReadonlyMap<string, StoredResponseState>;
  residentEntryMaxBytes: number;
  includeBaseHeader?: { digest: string; bytes: number };
}): BuiltDeltaChunk {
  const lines: string[] = [];
  const putIds: string[] = [];
  const delIds: string[] = [];
  let recordCount = 0;

  if (params.includeBaseHeader) {
    lines.push(JSON.stringify({
      v: DELTA_JOURNAL_VERSION,
      op: "base",
      digest: params.includeBaseHeader.digest,
      bytes: params.includeBaseHeader.bytes,
    }));
  }

  for (const id of params.deletedIds) {
    if (params.dirtyIds.has(id)) continue;
    if (!params.persistedIds.has(id)) continue;
    lines.push(JSON.stringify({ v: DELTA_JOURNAL_VERSION, op: "del", id }));
    delIds.push(id);
    recordCount += 1;
  }

  for (const id of params.dirtyIds) {
    const entry = params.states.get(id);
    if (!entry) {
      if (params.persistedIds.has(id)) {
        lines.push(JSON.stringify({ v: DELTA_JOURNAL_VERSION, op: "del", id }));
        delIds.push(id);
        recordCount += 1;
      }
      continue;
    }
    const serializedState = serializeSnapshotEntryState(entry, params.residentEntryMaxBytes);
    if (serializedState === null) {
      // Oversized resident (or connection-owned): excluded from disk persistence.
      // Only emit a deletion if an earlier version of this id was previously persisted.
      if (params.persistedIds.has(id)) {
        lines.push(JSON.stringify({ v: DELTA_JOURNAL_VERSION, op: "del", id }));
        delIds.push(id);
        recordCount += 1;
      }
      continue;
    }
    lines.push(`{"v":${DELTA_JOURNAL_VERSION},"op":"put","id":${JSON.stringify(id)},"state":${serializedState}}`);
    putIds.push(id);
    recordCount += 1;
  }

  const buffer = recordCount > 0 ? Buffer.from(`${lines.join("\n")}\n`, "utf8") : Buffer.alloc(0);
  return { buffer, recordCount, putIds, delIds };
}

/** Whether a new record starts on its own line. A write that failed halfway or a crash leaves the last one cut short. */
function endsWithCompleteRecord(fd: number, size: bigint): boolean {
  if (size === 0n) return true;
  const last = Buffer.alloc(1);
  return readSync(fd, last, 0, 1, size - 1n) === 1 && last.toString() === "\n";
}

function writeRecords(fd: number, chunk: Buffer, onWritten: (bytes?: number) => void): void {
  const { size } = fstatSync(fd);
  try { writeFileSync(fd, chunk); }
  finally {
    let written: number | undefined;
    try { written = fstatSync(fd).size - size; } catch { /* it may hold some */ }
    if (written !== 0) onWritten(written);
  }
}

/**
 * Append a prepared NDJSON chunk to the delta journal with owner-only permissions
 * and symlink refusal. Returns false when safety/mode/IO checks fail so the caller
 * falls back cleanly to a full atomic snapshot compaction. `onWritten` runs once the journal
 * holds any part of the chunk, also when writing it failed halfway, with the bytes added if known.
 */
export async function appendDeltaJournalAsync(
  journalPath: string,
  chunk: Buffer,
  createNew: boolean,
  assertWritable: () => void = () => {},
  onWritten: (bytes?: number) => void = () => {},
): Promise<boolean> {
  if (chunk.byteLength === 0) return true;
  try {
    const dir = dirname(journalPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodIfDrifted(dir, 0o700); } catch { /* best-effort */ }

    if (createNew) {
      // Remove any stale journal left from an earlier snapshot generation before wx create.
      try { unlinkSync(journalPath); } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
      }
      const fd = openSync(journalPath, "wx", 0o600);
      try {
        if (process.platform === "win32") {
          await hardenSecretPathAsync(journalPath, { required: true, timeoutMemoKey: journalPath, retryTimedOutOnce: true });
        } else {
          fchmodSync(fd, 0o600);
        }
        const opened = fstatSync(fd, { bigint: true });
        const linked = lstatSync(journalPath, { bigint: true });
        if (!opened.isFile() || !linked.isFile() || linked.isSymbolicLink()
          || opened.dev !== linked.dev || opened.ino !== linked.ino) {
          return false;
        }
        // Hardening can take a while on Windows. After a refusal since then the journal stays as it is:
        // empty, or with what a newer build has written to it by now.
        assertWritable();
        writeRecords(fd, chunk, onWritten);
      } finally {
        closeSync(fd);
      }
      return true;
    }

    const before = lstatSync(journalPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) return false;
    if (process.platform !== "win32" && (before.mode & 0o777n) !== 0o600n) return false;
    const fd = openSync(journalPath, "a+", 0o600);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return false;
      if (process.platform !== "win32" && (opened.mode & 0o777n) !== 0o600n) return false;
      if (!endsWithCompleteRecord(fd, opened.size)) return false;
      writeRecords(fd, chunk, onWritten);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

export function unlinkDeltaJournal(snapshotPath: string): void {
  for (const candidate of deltaJournalPathsToRemove(snapshotPath)) {
    try { unlinkSync(candidate); } catch { /* best-effort */ }
  }
}

/** Hash of the journal a snapshot has, usable or not, which later appends continue. */
export function hashDeltaJournal(snapshotPath: string): Bun.CryptoHasher | undefined {
  const journalPath = deltaJournalPathForSnapshot(snapshotPath);
  try {
    const stat = lstatSync(journalPath);
    if (!stat.isFile() || stat.size > DELTA_JOURNAL_FILE_MAX_BYTES) return undefined;
    return new Bun.CryptoHasher("sha256").update(readFileSync(journalPath));
  } catch { return undefined; }
}

export interface DeltaJournalReplayResult {
  applied: boolean;
  bytes: number;
  records: number;
}

function parseBaseHeader(line: string, expectedDigest: string, expectedBytes: number): boolean {
  try {
    const parsed = JSON.parse(line) as { v?: unknown; op?: unknown; digest?: unknown; bytes?: unknown };
    return parsed.v === DELTA_JOURNAL_VERSION
      && parsed.op === "base"
      && parsed.digest === expectedDigest
      && parsed.bytes === expectedBytes;
  } catch {
    return false;
  }
}

export interface DeltaJournalReplayHandlers {
  onPut(id: string, state: unknown): void;
  onDelete(id: string): void;
}

/**
 * Replay a sibling delta journal iff its `"base"` header matches the loaded base
 * snapshot's exact SHA-256 digest and byte length. Truncated or malformed
 * individual lines are skipped safely without discarding valid preceding records.
 */
export function replayMatchingDeltaJournal(
  snapshotPath: string,
  expectedDigest: string,
  expectedBytes: number,
  handlers: DeltaJournalReplayHandlers,
): DeltaJournalReplayResult {
  const journalPath = deltaJournalPathForSnapshot(snapshotPath);
  let bytes: Buffer;
  try {
    const stat = lstatSync(journalPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { applied: false, bytes: 0, records: 0 };
    if (stat.size === 0 || stat.size > DELTA_JOURNAL_FILE_MAX_BYTES) return { applied: false, bytes: 0, records: 0 };
    bytes = readFileSync(journalPath);
  } catch {
    return { applied: false, bytes: 0, records: 0 };
  }
  const text = bytes.toString("utf8");
  const firstNl = text.indexOf("\n");
  if (firstNl < 0) return { applied: false, bytes: 0, records: 0 };
  if (!parseBaseHeader(text.slice(0, firstNl), expectedDigest, expectedBytes)) {
    return { applied: false, bytes: 0, records: 0 };
  }
  let records = 0;
  let pos = firstNl + 1;
  while (pos < text.length) {
    const nextNl = text.indexOf("\n", pos);
    // A line without a terminating newline is a crash-truncated tail; ignore it safely.
    if (nextNl < 0) break;
    const line = text.slice(pos, nextNl);
    pos = nextNl + 1;
    if (!line) continue;
    let rec: { v?: unknown; op?: unknown; id?: unknown; state?: unknown };
    try { rec = JSON.parse(line); }
    catch { continue; }
    if (rec.v !== DELTA_JOURNAL_VERSION || typeof rec.id !== "string" || rec.id.length === 0) continue;
    if (rec.op === "del") {
      handlers.onDelete(rec.id);
      records += 1;
    } else if (rec.op === "put") {
      handlers.onPut(rec.id, rec.state);
      records += 1;
    }
  }
  return { applied: true, bytes: bytes.byteLength, records };
}

/**
 * Spill filenames referenced by a matching delta journal (additions and deletions
 * relative to the base snapshot). Used by read-only spill inspection (`ocx doctor`
 * and `/api/system/memory`) so uncompacted spill stubs are never mistaken for orphans.
 */
export function applyDeltaJournalSpillReferences(
  snapshotPath: string,
  snapshotBytes: Uint8Array,
  byId: Map<string, string>,
): void {
  const journalPath = deltaJournalPathForSnapshot(snapshotPath);
  let raw: Buffer;
  try {
    const stat = lstatSync(journalPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    if (stat.size === 0 || stat.size > DELTA_JOURNAL_FILE_MAX_BYTES) return;
    raw = readFileSync(journalPath);
  } catch {
    return;
  }
  const text = raw.toString("utf8");
  const firstNl = text.indexOf("\n");
  if (firstNl < 0) return;
  if (!parseBaseHeader(text.slice(0, firstNl), snapshotBytesDigest(snapshotBytes), snapshotBytes.byteLength)) return;
  let pos = firstNl + 1;
  while (pos < text.length) {
    const nextNl = text.indexOf("\n", pos);
    if (nextNl < 0) break;
    const line = text.slice(pos, nextNl);
    pos = nextNl + 1;
    if (!line) continue;
    let rec: { v?: unknown; op?: unknown; id?: unknown; state?: { kind?: unknown; spill?: { fileName?: unknown } } };
    try { rec = JSON.parse(line); }
    catch { continue; }
    if (rec.v !== DELTA_JOURNAL_VERSION || typeof rec.id !== "string") continue;
    if (rec.op === "del") {
      byId.delete(rec.id);
    } else if (rec.op === "put") {
      if (rec.state?.kind === "spill" && typeof rec.state?.spill?.fileName === "string") {
        byId.set(rec.id, rec.state.spill.fileName);
      } else {
        byId.delete(rec.id);
      }
    }
  }
}
