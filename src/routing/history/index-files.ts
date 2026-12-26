/**
 * When the request-history index file itself may be removed.
 *
 * The index can be rebuilt from `usage.jsonl`, so a file nobody can read any more (another format)
 * or nobody has read for `HISTORY_INDEX_UNUSED_DAYS` only costs disk space. It is removed only
 * while the ledger still holds everything it was built from: the same file, at least as long as
 * the indexed part. Otherwise it might be the last trace of rows the ledger lost, and it stays.
 */
import { Database } from "bun:sqlite";
import { existsSync, renameSync, statfsSync, statSync, unlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { persistedUsageLogIdentityMatches, type PersistedUsageEntry, type UsageLogRevision } from "../../usage/log";
import { openUsageLedger, type UsageLedgerFile } from "../../usage/ledger-file";
import { usageLedgerLineHash } from "../../usage/ledger-lines";
import { retiredFilePath } from "./build-file";
import { metaValue, REQUEST_HISTORY_MAX_RECORD_BYTES } from "./ingest";
import { ROW_LOCATION_COLUMNS, type HistoryRowLocation } from "./query-sql";
import { HISTORY_META_KEYS, HISTORY_SCHEMA_VERSION } from "./schema";

export const HISTORY_INDEX_UNUSED_DAYS = 30;
const DAY_MS = 86_400_000;
/** Space a rebuild asks for: well above the measured 12% of the ledger, plus a fixed reserve. */
const BUILD_BYTES_PER_LEDGER_BYTE = 0.2;
const BUILD_RESERVE_BYTES = 64 * 1024 * 1024;

export interface HistoryFileState {
  schemaVersion: string | null;
  source: { path: string; dev: string; ino: string; birthtimeMs: number };
  indexedOffset: number;
  /** UTC day of the newest read; the build day when the file never recorded one. */
  lastUsedDay: number;
}

export function utcDay(nowMs: number): number {
  return Math.floor(nowMs / DAY_MS);
}

export function readHistoryFileState(handle: Database): HistoryFileState {
  const text = (key: string): string => metaValue(handle, key) ?? "";
  const lastReadDay = metaValue(handle, HISTORY_META_KEYS.lastReadDay);
  return {
    schemaVersion: metaValue(handle, HISTORY_META_KEYS.schemaVersion),
    source: {
      path: text(HISTORY_META_KEYS.sourcePath),
      dev: text(HISTORY_META_KEYS.sourceDev),
      ino: text(HISTORY_META_KEYS.sourceIno),
      birthtimeMs: Number(text(HISTORY_META_KEYS.sourceBirthtimeMs)),
    },
    indexedOffset: Number(text(HISTORY_META_KEYS.indexedOffset)) || 0,
    lastUsedDay: lastReadDay === null ? utcDay(Number(text(HISTORY_META_KEYS.builtAtMs)) || 0) : Number(lastReadDay),
  };
}

export type HistoryBoundarySample =
  | { kind: "empty"; indexedRows: number; indexedOffset: number }
  | { kind: "v4"; rows: HistoryRowLocation[] }
  | { kind: "v3"; firstJson: string; lastJson: string | null }
  | { kind: "unverifiable" };

const BOUNDARY_SCAN_CHUNK_BYTES = 256 * 1024;

function hasTable(handle: Database, name: string): boolean {
  return handle.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

function tableHasColumn(handle: Database, table: string, column: string): boolean {
  const columns = handle.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some(entry => entry.name === column);
}

/**
 * Capture boundary row evidence from an open index handle so drifted-device reuse and retirement
 * can verify ledger content even after the handle is closed.
 */
export function captureHistoryBoundary(handle: Database): HistoryBoundarySample {
  if (!hasTable(handle, "schema_meta")) return { kind: "unverifiable" };
  const schemaVersion = metaValue(handle, HISTORY_META_KEYS.schemaVersion);
  const indexedOffset = Number(metaValue(handle, HISTORY_META_KEYS.indexedOffset)) || 0;
  const indexedRows = Number(metaValue(handle, HISTORY_META_KEYS.indexedRows)) || 0;
  if (schemaVersion === String(HISTORY_SCHEMA_VERSION)) {
    if (!hasTable(handle, "history_rows")) return { kind: "unverifiable" };
    const first = handle.query<HistoryRowLocation, []>(
      `SELECT ${ROW_LOCATION_COLUMNS} FROM history_rows ORDER BY byte_offset ASC LIMIT 1`,
    ).get();
    const last = handle.query<HistoryRowLocation, []>(
      `SELECT ${ROW_LOCATION_COLUMNS} FROM history_rows ORDER BY byte_offset DESC LIMIT 1`,
    ).get();
    if (!first || !last) return { kind: "empty", indexedRows, indexedOffset };
    return { kind: "v4", rows: first.byte_offset === last.byte_offset ? [first] : [first, last] };
  }
  if (schemaVersion === "3") {
    if (!hasTable(handle, "requests") || !tableHasColumn(handle, "requests", "row_json")) {
      return { kind: "unverifiable" };
    }
    const first = handle.query<{ row_json: string }, []>(
      "SELECT row_json FROM requests ORDER BY rowid ASC LIMIT 1",
    ).get();
    const last = handle.query<{ row_json: string }, []>(
      "SELECT row_json FROM requests ORDER BY rowid DESC LIMIT 1",
    ).get();
    if (!first || !last) return { kind: "empty", indexedRows, indexedOffset };
    return {
      kind: "v3",
      firstJson: first.row_json,
      lastJson: last.row_json === first.row_json ? null : last.row_json,
    };
  }
  return { kind: "unverifiable" };
}

function readLedgerExact(ledger: UsageLedgerFile, position: number, length: number): Buffer | null {
  const buf = Buffer.allocUnsafe(length);
  for (let filled = 0; filled < length;) {
    const read = ledger.read(buf, filled, length - filled, position + filled);
    if (read <= 0) return null;
    filled += read;
  }
  return buf;
}

function isValidUsageLine(line: Buffer): boolean {
  if (line.length === 0 || line.length > REQUEST_HISTORY_MAX_RECORD_BYTES) return false;
  const text = line.toString("utf-8");
  if (!text.trim()) return false;
  try {
    const parsed = JSON.parse(text) as PersistedUsageEntry;
    return !!parsed && typeof parsed === "object"
      && typeof parsed.requestId === "string"
      && typeof parsed.timestamp === "number"
      && typeof parsed.provider === "string"
      && typeof parsed.model === "string"
      && typeof parsed.status === "number"
      && typeof parsed.durationMs === "number";
  } catch {
    return false;
  }
}

function firstValidLedgerLine(ledger: UsageLedgerFile, limitBytes: number): Buffer | null {
  if (limitBytes <= 0) return null;
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let oversized = false;
  for (let position = 0; position < limitBytes;) {
    const chunkBytes = Math.min(BOUNDARY_SCAN_CHUNK_BYTES, limitBytes - position);
    const buf = readLedgerExact(ledger, position, chunkBytes);
    if (!buf) return null;
    let lineStart = 0;
    for (let index = 0; index < buf.length; index += 1) {
      if (buf[index] !== 0x0a) continue;
      const segment = buf.subarray(lineStart, index);
      if (!oversized && fragmentBytes + segment.length <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
        const line = fragments.length === 0
          ? segment
          : Buffer.concat([...fragments, segment], fragmentBytes + segment.length);
        if (isValidUsageLine(line)) return Buffer.from(line);
      }
      fragments = [];
      fragmentBytes = 0;
      oversized = false;
      lineStart = index + 1;
    }
    const remainder = buf.subarray(lineStart);
    if (remainder.length > 0) {
      if (!oversized && fragmentBytes + remainder.length <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
        fragments.push(Buffer.from(remainder));
        fragmentBytes += remainder.length;
      } else {
        fragments = [];
        fragmentBytes = 0;
        oversized = true;
      }
    }
    position += chunkBytes;
  }
  return null;
}

function lastValidLedgerLine(ledger: UsageLedgerFile, indexedOffset: number): Buffer | null {
  if (indexedOffset <= 0) return null;
  let suffixParts: Buffer[] = [];
  let suffixBytes = 0;
  let oversized = false;
  for (let end = indexedOffset; end > 0;) {
    const start = Math.max(0, end - BOUNDARY_SCAN_CHUNK_BYTES);
    const buf = readLedgerExact(ledger, start, end - start);
    if (!buf) return null;
    let lineEnd = buf.length;
    if (end === indexedOffset) {
      if (buf[buf.length - 1] !== 0x0a) return null;
      lineEnd = buf.length - 1;
    }
    while (lineEnd >= 0) {
      const nl = lineEnd > 0 ? buf.lastIndexOf(0x0a, lineEnd - 1) : -1;
      if (nl !== -1) {
        const prefix = buf.subarray(nl + 1, lineEnd);
        if (!oversized && prefix.length + suffixBytes <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
          const line = suffixParts.length === 0
            ? prefix
            : Buffer.concat([prefix, ...suffixParts.slice().reverse()], prefix.length + suffixBytes);
          if (isValidUsageLine(line)) return Buffer.from(line);
        }
        suffixParts = [];
        suffixBytes = 0;
        oversized = false;
        lineEnd = nl;
        continue;
      }
      const prefix = buf.subarray(0, lineEnd);
      // Only evaluate a line starting at offset 0 once the scan reaches start === 0;
      // otherwise carry the partial suffix into the preceding chunk to preserve framing.
      if (start === 0) {
        if (!oversized && prefix.length + suffixBytes <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
          const line = suffixParts.length === 0
            ? prefix
            : Buffer.concat([prefix, ...suffixParts.slice().reverse()], prefix.length + suffixBytes);
          if (isValidUsageLine(line)) return Buffer.from(line);
        }
      } else if (prefix.length > 0) {
        if (!oversized && prefix.length + suffixBytes <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
          suffixParts.push(Buffer.from(prefix));
          suffixBytes += prefix.length;
        } else {
          suffixParts = [];
          suffixBytes = 0;
          oversized = true;
        }
      }
      break;
    }
    end = start;
  }
  return null;
}

/**
 * Verify captured boundary rows against the live ledger before accepting a macOS/APFS reboot
 * `st_dev` change for reuse or retirement.
 */
export function verifyHistoryBoundary(
  sample: HistoryBoundarySample,
  indexedOffset: number,
  revision: UsageLogRevision,
): boolean {
  if (Number(revision.size) < indexedOffset) return false;
  if (sample.kind === "unverifiable") return false;
  if (sample.kind === "empty") return sample.indexedRows === 0 && sample.indexedOffset === 0;
  let ledger: UsageLedgerFile;
  try {
    ledger = openUsageLedger(revision.path);
  } catch {
    return false;
  }
  try {
    const opened = ledger.revision();
    if (opened.dev !== revision.dev
      || opened.ino !== revision.ino
      || opened.birthtimeMs !== revision.birthtimeMs
      || opened.size < indexedOffset) {
      return false;
    }
    if (sample.kind === "v4") {
      for (const row of sample.rows) {
        const start = row.byte_offset;
        const end = start + row.byte_length;
        if (!Number.isSafeInteger(start) || start < 0
          || !Number.isSafeInteger(row.byte_length) || row.byte_length <= 0
          || row.byte_length > REQUEST_HISTORY_MAX_RECORD_BYTES
          || end + 1 > opened.size) {
          return false;
        }
        const from = Math.max(0, start - 1);
        const buf = readLedgerExact(ledger, from, end + 1 - from);
        if (!buf) return false;
        const lineStart = start - from;
        if ((start > 0 && buf[lineStart - 1] !== 0x0a) || buf[lineStart + row.byte_length] !== 0x0a) {
          return false;
        }
        const line = buf.subarray(lineStart, lineStart + row.byte_length);
        if (usageLedgerLineHash(line) !== row.line_hash) return false;
        let parsed: PersistedUsageEntry | null = null;
        try { parsed = JSON.parse(line.toString("utf-8")) as PersistedUsageEntry; } catch { return false; }
        if (parsed?.requestId !== row.request_id) return false;
      }
      return true;
    }
    if (indexedOffset <= 0) return false;
    const first = firstValidLedgerLine(ledger, indexedOffset);
    if (!first || !first.equals(Buffer.from(sample.firstJson, "utf-8"))) return false;
    if (sample.lastJson !== null) {
      const last = lastValidLedgerLine(ledger, indexedOffset);
      if (!last || !last.equals(Buffer.from(sample.lastJson, "utf-8"))) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    ledger.close();
  }
}

/** The state and boundary evidence of the file at `path`, or null when unreadable. */
export function inspectHistoryFileWithBoundary(
  path: string,
): { state: HistoryFileState; boundary: HistoryBoundarySample } | null {
  let handle: Database | undefined;
  try {
    handle = new Database(path, { readwrite: true, create: false });
    handle.exec("PRAGMA busy_timeout = 0");
    return { state: readHistoryFileState(handle), boundary: captureHistoryBoundary(handle) };
  } catch {
    return null;
  } finally {
    handle?.close();
  }
}

/** The state of the file at `path`, or null when it cannot be read as a history index. */
export function inspectHistoryFile(path: string): HistoryFileState | null {
  return inspectHistoryFileWithBoundary(path)?.state ?? null;
}

/** Whether the ledger still holds every row the index was built from. */
export function ledgerCoversIndex(
  state: HistoryFileState,
  revision: UsageLogRevision | null,
  platform?: NodeJS.Platform,
): boolean {
  return revision !== null
    && persistedUsageLogIdentityMatches(state.source, revision, platform)
    && Number(revision.size) >= state.indexedOffset;
}

/**
 * Run `move`, which renames the file, while no other connection in any process has it open. Returns
 * false when one does. OpenCodex always opens the index in WAL mode, and leaving that mode needs
 * sole access, so SQLite answers the question itself and folds the WAL into the file.
 *
 * On POSIX the exclusive lock is held across the rename, so a process that opens the file meanwhile
 * gets SQLITE_BUSY on its first statement and cannot attach a WAL to the file on its way out. Windows
 * refuses to rename an open file, which protects such a process but means closing it here first.
 */
let beforeRemovalOpenHookForTests: (() => void) | undefined;
let removalBoundaryHookForTests: (() => void) | undefined;

/** Test seam: run right before `withSoleAccessGuarded` stats and opens the index for guarded move/removal. */
export function setHistoryBeforeRemovalOpenHookForTests(hook: (() => void) | undefined): void {
  beforeRemovalOpenHookForTests = hook;
}

/** Test seam: run right after sole access is acquired and before the removal-boundary guard checks. */
export function setHistoryRemovalBoundaryHookForTests(hook: (() => void) | undefined): void {
  removalBoundaryHookForTests = hook;
}

type SoleAccessResult = "done" | "in-use" | "aborted";

function sameFileIdentity(path: string, expected: { dev: bigint; ino: bigint }): boolean {
  const current = statSync(path, { bigint: true, throwIfNoEntry: false });
  return current !== undefined && current.dev === expected.dev && current.ino === expected.ino;
}

function withSoleAccessGuarded(
  path: string,
  canMove: ((handle: Database) => boolean) | undefined,
  move: () => void,
): SoleAccessResult {
  if (canMove) beforeRemovalOpenHookForTests?.();
  const initialStat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!initialStat) return "aborted";
  const handle = new Database(path, { readwrite: true, create: false });
  let inExclusive = false;
  let closed = false;
  const closeHandle = () => {
    if (closed) return;
    closed = true;
    handle.close();
  };
  try {
    handle.exec("PRAGMA busy_timeout = 0");
    const statement = handle.prepare<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE");
    try {
      if (statement.get()?.journal_mode !== "delete") return "in-use";
    } finally {
      statement.finalize();
    }
    if (process.platform !== "win32") {
      handle.exec("BEGIN EXCLUSIVE");
      inExclusive = true;
    }
    if (canMove) {
      removalBoundaryHookForTests?.();
      if (!sameFileIdentity(path, initialStat) || !canMove(handle) || !sameFileIdentity(path, initialStat)) {
        if (inExclusive) {
          handle.exec("ROLLBACK");
          inExclusive = false;
        }
        return "aborted";
      }
    }
    if (process.platform === "win32") closeHandle();
    // Before the rename: afterwards the name may already belong to another process's new index.
    removeSideFiles(path);
    move();
    return "done";
  } catch (error) {
    if (inExclusive) {
      try { handle.exec("ROLLBACK"); } catch { /* closing releases the lock */ }
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code)) return "in-use";
    if (isSharingViolation(error)) return "in-use";
    throw error;
  } finally {
    closeHandle();
  }
}

export function withSoleAccess(path: string, move: () => void): boolean {
  return withSoleAccessGuarded(path, undefined, move) === "done";
}

/** Windows refuses to rename or delete an open file; elsewhere these codes mean what they say. */
function isSharingViolation(error: unknown): boolean {
  if (process.platform !== "win32") return false;
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

/** With sole access and no WAL these hold nothing; some SQLite builds leave them behind. */
function removeSideFiles(path: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    try { unlinkSync(path + suffix); } catch { /* usually already gone */ }
  }
}

const deletions = new Set<Promise<void>>();

/** Test seam: wait until every removed file is gone from the disk. */
export async function flushHistoryFileDeletionsForTests(): Promise<void> {
  await Promise.all(deletions);
}

export type HistoryFileOutcome = { kind: "done"; bytes: number } | { kind: "in-use" } | { kind: "aborted" };

/**
 * Remove the file unless something has it open or `canRemove` rejects at the removal boundary.
 * Deleting 16 GB takes about 0.2 s, so the renamed file is deleted off the serving thread.
 */
export function removeHistoryFile(
  path: string,
  canRemove?: (handle: Database) => boolean,
): HistoryFileOutcome {
  const retired = retiredFilePath(path, process.pid);
  let bytes = 0;
  const outcome = withSoleAccessGuarded(path, canRemove, () => {
    bytes = statSync(path).size;
    renameSync(path, retired);
  });
  if (outcome === "in-use") return { kind: "in-use" };
  if (outcome === "aborted") return { kind: "aborted" };
  const deletion = rm(retired, { force: true })
    .catch(() => { /* the sweep of abandoned builds removes it once this process is gone */ })
    .finally(() => { deletions.delete(deletion); });
  deletions.add(deletion);
  return { kind: "done", bytes };
}

/** Name for an old-format file that has to stay while the current format takes its place. */
export function keptHistoryFilePath(path: string, schemaVersion: string | null): string {
  const base = path.replace(/\.sqlite$/, "");
  const version = /^\d{1,6}$/.test(schemaVersion ?? "") ? schemaVersion : "unknown";
  for (let copy = 1; ; copy += 1) {
    const candidate = `${base}-v${version}${copy === 1 ? "" : `-${copy}`}.sqlite`;
    if (!existsSync(candidate)) return candidate;
  }
}

export function setHistoryFileAside(
  path: string,
  target: string,
  canMove?: (handle: Database) => boolean,
): HistoryFileOutcome {
  let bytes = 0;
  const outcome = withSoleAccessGuarded(path, canMove, () => {
    bytes = statSync(path).size;
    renameSync(path, target);
  });
  if (outcome === "in-use") return { kind: "in-use" };
  if (outcome === "aborted") return { kind: "aborted" };
  return { kind: "done", bytes };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(0, Math.round(bytes / 1e6))} MB`;
}

let freeBytesAt = (dir: string): number | null => {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return bavail * bsize;
  } catch {
    return null;
  }
};

/** Test seam: replace the free-space probe; `undefined` keeps the current one. */
export function setHistoryFreeBytesForTests(probe: (dir: string) => number | null): () => void {
  const previous = freeBytesAt;
  freeBytesAt = probe;
  return () => { freeBytesAt = previous; };
}

/** Why a rebuild of this ledger would not fit on the disk, or null when it fits or is unknown. */
export function buildSpaceShortage(indexPath: string, ledgerBytes: number): string | null {
  const free = freeBytesAt(dirname(indexPath));
  const needed = ledgerBytes * BUILD_BYTES_PER_LEDGER_BYTE + BUILD_RESERVE_BYTES;
  if (free === null || free >= needed) return null;
  return `request history needs about ${formatBytes(needed)} of free disk space to build its index, and ${formatBytes(free)} is free`;
}
