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
import type { UsageLogRevision } from "../../usage/log";
import { retiredFilePath } from "./build-file";
import { metaValue } from "./ingest";
import { HISTORY_META_KEYS } from "./schema";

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

/** The state of the file at `path`, or null when it cannot be read as a history index. */
export function inspectHistoryFile(path: string): HistoryFileState | null {
  let handle: Database | undefined;
  try {
    handle = new Database(path, { readwrite: true, create: false });
    handle.exec("PRAGMA busy_timeout = 0");
    return readHistoryFileState(handle);
  } catch {
    return null;
  } finally {
    handle?.close();
  }
}

/** Whether the ledger still holds every row the index was built from. */
export function ledgerCoversIndex(state: HistoryFileState, revision: UsageLogRevision | null): boolean {
  return revision !== null
    && state.source.path === revision.path
    && state.source.dev === revision.dev
    && state.source.ino === revision.ino
    && state.source.birthtimeMs === Number(revision.birthtimeMs)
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
export function withSoleAccess(path: string, move: () => void): boolean {
  const handle = new Database(path, { readwrite: true, create: false });
  try {
    handle.exec("PRAGMA busy_timeout = 0");
    const statement = handle.prepare<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE");
    try {
      if (statement.get()?.journal_mode !== "delete") return false;
    } finally {
      statement.finalize();
    }
    if (process.platform === "win32") handle.close();
    else handle.exec("BEGIN EXCLUSIVE");
    // Before the rename: afterwards the name may already belong to another process's new index.
    removeSideFiles(path);
    move();
    return true;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code)) return false;
    if (isSharingViolation(error)) return false;
    throw error;
  } finally {
    handle.close();
  }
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

export type HistoryFileOutcome = { kind: "done"; bytes: number } | { kind: "in-use" };

/**
 * Remove the file unless something has it open. Deleting 16 GB takes about 0.2 s, so the renamed file is deleted off the serving thread.
 */
export function removeHistoryFile(path: string): HistoryFileOutcome {
  const bytes = statSync(path).size;
  const retired = retiredFilePath(path, process.pid);
  if (!withSoleAccess(path, () => renameSync(path, retired))) return { kind: "in-use" };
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

export function setHistoryFileAside(path: string, target: string): HistoryFileOutcome {
  const bytes = statSync(path).size;
  if (!withSoleAccess(path, () => renameSync(path, target))) return { kind: "in-use" };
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
