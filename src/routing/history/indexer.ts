/**
 * Derived request-history index (RI-02).
 *
 * `usage.jsonl` stays canonical; this module maintains a rebuildable SQLite
 * projection (ADR-1, ADR-8). On every open/query it verifies schema version,
 * file identity and byte offset, then appends whatever complete
 * JSONL rows arrived since the last index. Missing/corrupt/stale index or a
 * replaced/truncated source triggers an automatic full rebuild; canonical
 * history is never touched.
 *
 * A full rebuild of a ledger of at least `REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES`
 * runs on a worker thread (#6990): the worker writes a private build file and
 * this thread swaps it in once complete. Async readers wait for it; the
 * routing-time sync entry never waits and throws `RequestHistoryIndexBusyError`.
 * Full integrity scans run on that worker at open and periodically while in
 * use, never synchronously on the serving thread (#7966). An index far behind
 * its ledger catches up on the same worker.
 *
 * The index holds no ledger lines, only where they are: list, detail and
 * analytics reads fetch their rows from the ledger (`withRequestHistoryEntries`).
 */

import { Database } from "bun:sqlite";
import { existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import { getConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import {
  currentUsageLogRevision,
  normalizeUsageEntryForTest,
  persistedUsageLogIdentityMatches,
  usageLogPath,
  type PersistedUsageEntry,
  type UsageLogRevision,
} from "../../usage/log";
import { readUsageLedgerLines, usageLedgerLineHash, UsageLedgerSpanError } from "../../usage/ledger-lines";
import {
  HISTORY_DDL,
  HISTORY_META_KEYS,
  HISTORY_SCHEMA_VERSION,
  historyIndexPath,
} from "./schema";
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  InvalidCursorError,
  type HistoryCursor,
} from "./cursor";
import {
  ingestSourceTail,
  metaValue,
  recordSourceMeta,
  RequestHistoryIndexStaleError,
  resetAndCreateSchema,
  setMeta,
} from "./ingest";
import { buildFilePath, removeAbandonedBuilds, removeBuildFiles } from "./build-file";
import { RebuildWorkerJob } from "./rebuild-job";
import { RequestHistoryIntegrityMonitor, type RequestHistoryIntegrityOptions } from "./integrity";
import { isHistoryIndexCorruption } from "./sqlite-errors";
import {
  buildSpaceShortage,
  captureHistoryBoundary,
  formatBytes,
  HISTORY_INDEX_UNUSED_DAYS,
  inspectHistoryFileWithBoundary,
  keptHistoryFilePath,
  ledgerCoversIndex,
  readHistoryFileState,
  removeHistoryFile,
  setHistoryFileAside,
  utcDay,
  verifyHistoryBoundary,
  type HistoryBoundarySample,
  type HistoryFileState,
} from "./index-files";
import { ROW_LOCATION_COLUMNS, selectHistoryPage, type HistoryRowLocation, type RequestHistoryFilters } from "./query-sql";

export {
  REQUEST_HISTORY_INSERT_BATCH,
  REQUEST_HISTORY_MAX_RECORD_BYTES,
  REQUEST_HISTORY_READ_CHUNK_BYTES,
} from "./ingest";

export interface RequestHistoryIndexMeta {
  schemaVersion: number;
  dbPath: string;
  sourceSize: number;
  sourceMtimeMs: number;
  indexedOffset: number;
  indexedRows: number;
  builtAtMs: number;
  lastError: string | null;
}

export type { RequestHistoryFilters } from "./query-sql";

export interface RequestHistoryPage {
  rows: PersistedUsageEntry[];
  nextCursor?: string;
  hasMore: boolean;
  meta: RequestHistoryIndexMeta;
}

export const REQUEST_HISTORY_MAX_PAGE_SIZE = 100;
export const REQUEST_HISTORY_DEFAULT_PAGE_SIZE = 50;
// Ledgers at least this large rebuild on the worker; smaller ones rebuild
// inline, where a worker spawn would cost more than the ingest.
export const REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES = 1024 * 1024;
// Blocking the event loop is only acceptable for this much ledger. A larger rebuild that cannot
// run on the worker leaves history unavailable, and a larger lag catches up on the worker.
const INLINE_REBUILD_MAX_BYTES = 64 * 1024 * 1024;
export const REQUEST_HISTORY_INLINE_TAIL_MAX_BYTES = 8 * 1024 * 1024;
// A worker build that failed for any reason but a replaced ledger is not
// retried by routing-time reads for this long, so a persistent failure (disk
// full, unreadable ledger) cannot spawn a worker on every routing decision.
const WORKER_FAILURE_COOLDOWN_MS = 30_000;
// Async readers wait for at most this many worker rebuilds before reporting the
// index busy (a ledger replaced again during every build).
const MAX_ASYNC_REFRESH_BUILDS = 4;

/** The index is being rebuilt in the background; routing treats history as unknown meanwhile. */
export class RequestHistoryIndexBusyError extends Error {
  readonly code = "request_history_index_busy";
  constructor(message = "request-history index is rebuilding") {
    super(message);
    this.name = "RequestHistoryIndexBusyError";
  }
}

/** The index was closed while a reader waited for its rebuild. */
export class RequestHistoryIndexClosedError extends Error {
  readonly code = "request_history_index_closed";
  constructor(message = "request-history index was closed during a rebuild") {
    super(message);
    this.name = "RequestHistoryIndexClosedError";
  }
}

/** The ledger kept changing under recorded rows, so no trustworthy answer exists right now. */
export class RequestHistoryRowsUnavailableError extends Error {
  readonly code = "request_history_unavailable";
  constructor() {
    super("request history rows changed in the ledger while they were read");
    this.name = "RequestHistoryRowsUnavailableError";
  }
}

interface WorkerRebuild {
  readonly job: RebuildJob;
  readonly promise: Promise<void>;
}

/** The part of a rebuild worker job the indexer drives; tests substitute a failing one. */
type RebuildJob = Pick<RebuildWorkerJob, "build" | "dispose" | "afterExit"> & Partial<Pick<RebuildWorkerJob, "append" | "progress">>;
let createRebuildJob: () => RebuildJob = () => new RebuildWorkerJob();

/** Test seam: replace the worker job factory; `undefined` restores the real worker. */
export function setRequestHistoryRebuildJobFactoryForTests(factory: (() => RebuildJob) | undefined): void {
  createRebuildJob = factory ?? (() => new RebuildWorkerJob());
}

/** Internal signal: the refresh needs a rebuild that is running (or now started) on the worker. */
class RebuildHandedOff {
  constructor(readonly rebuild: WorkerRebuild) {}
}

/** An initial integrity check, or a scanner draining before index replacement. */
class IntegrityHandedOff {
  constructor(readonly promise: Promise<void>) {}
}

let db: Database | null = null;
let dbPath = "";
/** The file `db` opened. Another process, such as `ocx logs rebuild-index`, may put a new one in its place. */
let dbFile: string | null = null;
let openPromise: Promise<RequestHistoryIndexMeta> | null = null;
let manualRebuild: Promise<RequestHistoryIndexMeta> | null = null;
let workerRebuild: WorkerRebuild | null = null;
let workerFailure: { at: number; error: unknown } | null = null;
let workerRebuildMinBytes = REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES;
let maxAsyncRefreshBuilds = MAX_ASYNC_REFRESH_BUILDS;
let buildSequence = 0;
// Bumped by closeRequestHistoryIndex, so a rebuild finishing after a close is discarded.
let indexLifetime = 0;
let integrity = new RequestHistoryIntegrityMonitor();
let integrityDrain: Promise<void> | null = null;
let corruptHandle: Database | null = null;
/** The handle whose recorded rows no longer match the ledger, and when that was last found. */
let movedHandle: Database | null = null;
let movedAt = Number.NEGATIVE_INFINITY;
let inlineTailMaxBytes = REQUEST_HISTORY_INLINE_TAIL_MAX_BYTES;
/** An append that ended at an unterminated line; repeating it for the same file would not advance. */
let finishedAppend: { fromOffset: number; size: number } | null = null;
let notedRead: { handle: Database; day: number } | null = null;
const keptFilesLogged = new Set<string>();
let validatedBuildPath: string | null = null;

/** Test seam: replace integrity scheduling without leaving a scanner on an old file. */
export function setRequestHistoryIntegrityOptionsForTests(options?: RequestHistoryIntegrityOptions): void {
  closeRequestHistoryIndex();
  integrity = new RequestHistoryIntegrityMonitor(options);
}

function stopIntegrityScan(): Promise<void> | null {
  const pending = integrity.quiesce();
  if (pending && !integrityDrain) {
    const drained = pending.finally(() => {
      if (integrityDrain === drained) integrityDrain = null;
    });
    integrityDrain = drained;
  }
  return integrityDrain;
}

/** Never delete/rename a database that a cancelled scanner may still hold on Windows. */
function prepareIndexReplacement(): void {
  const pending = stopIntegrityScan();
  if (pending) throw new IntegrityHandedOff(pending);
}

/** Test seam: move the worker threshold; `undefined` restores the default. */
export function setRequestHistoryWorkerRebuildMinBytesForTests(bytes: number | undefined): void {
  workerRebuildMinBytes = bytes ?? REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES;
}

/** Test seam: the largest lag indexed on the serving thread; `undefined` restores the default. */
export function setRequestHistoryInlineTailMaxBytesForTests(bytes: number | undefined): void {
  inlineTailMaxBytes = bytes ?? REQUEST_HISTORY_INLINE_TAIL_MAX_BYTES;
}

/** Test seam: how many worker rebuilds one async refresh waits for; `undefined` restores the default. */
export function setRequestHistoryAsyncRefreshBuildsForTests(builds: number | undefined): void {
  maxAsyncRefreshBuilds = builds ?? MAX_ASYNC_REFRESH_BUILDS;
}

function indexDbPath(): string {
  const dir = getConfigDir();
  const path = historyIndexPath(dir);
  // macOS's SQLite keeps the WAL side files after the last close, so uninstall has to know them.
  for (const suffix of ["", "-wal", "-shm"]) recordOwnedConfigPath(dir, path + suffix);
  return path;
}

function readIndexedMeta(dbHandle: Database): Omit<RequestHistoryIndexMeta, "dbPath"> {
  const asNumber = (key: string): number => {
    const value = metaValue(dbHandle, key);
    const parsed = value === null ? NaN : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    schemaVersion: asNumber(HISTORY_META_KEYS.schemaVersion) || HISTORY_SCHEMA_VERSION,
    sourceSize: asNumber(HISTORY_META_KEYS.sourceSize),
    sourceMtimeMs: asNumber(HISTORY_META_KEYS.sourceMtimeMs),
    indexedOffset: asNumber(HISTORY_META_KEYS.indexedOffset),
    indexedRows: asNumber(HISTORY_META_KEYS.indexedRows),
    builtAtMs: asNumber(HISTORY_META_KEYS.builtAtMs),
    lastError: metaValue(dbHandle, HISTORY_META_KEYS.lastError),
  };
}

function metaFor(dbHandle: Database): RequestHistoryIndexMeta {
  return { dbPath, ...readIndexedMeta(dbHandle) };
}

function sourceIdentity(): UsageLogRevision | null {
  return currentUsageLogRevision();
}

function readStoredMetaField(dbHandle: Database, key: string): string {
  return metaValue(dbHandle, key) ?? "";
}

export function sourceIdentityMatches(dbHandle: Database, revision: UsageLogRevision | null): boolean {
  const stored = readIndexedMeta(dbHandle);
  if (revision === null) return stored.sourceSize === 0;
  const storedPath = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourcePath);
  if (!storedPath) return false;
  // Compared as exact decimal strings; see UsageLogRevision for why ids are not Numbers.
  const storedDev = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceDev);
  const storedIno = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceIno);
  const storedBirthtimeMs = Number(readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceBirthtimeMs));
  return storedPath === revision.path
    && storedDev === revision.dev
    && storedIno === revision.ino
    && storedBirthtimeMs === Number(revision.birthtimeMs);
}

/**
 * Persisted cross-restart identity check. Keeps strict `dev + ino` on Linux/Windows and tolerates
 * macOS/APFS reboot `st_dev` drift when `path`, `ino`, and `birthtimeMs` match (#7041).
 */
export function persistedSourceIdentityMatches(
  dbHandle: Database,
  revision: UsageLogRevision | null,
  platform?: NodeJS.Platform,
): boolean {
  const stored = readIndexedMeta(dbHandle);
  if (revision === null) return stored.sourceSize === 0;
  const storedPath = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourcePath);
  if (!storedPath) return false;
  return persistedUsageLogIdentityMatches({
    path: storedPath,
    dev: readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceDev),
    ino: readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceIno),
    birthtimeMs: Number(readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceBirthtimeMs)),
  }, revision, platform);
}

/**
 * Spot-check boundary rows (first and last indexed lines) against the live ledger before accepting
 * a macOS/APFS reboot `st_dev` change.
 */
function verifyDriftedHistoryBoundary(dbHandle: Database, revision: UsageLogRevision): boolean {
  const stored = readIndexedMeta(dbHandle);
  return verifyHistoryBoundary(captureHistoryBoundary(dbHandle), stored.indexedOffset, revision);
}

function sameLiveLedgerIdentity(left: UsageLogRevision, right: UsageLogRevision): boolean {
  return left.path === right.path
    && left.dev === right.dev
    && left.ino === right.ino
    && left.birthtimeMs === right.birthtimeMs;
}

/**
 * Establish coverage for retiring or removing a persisted index file, and build the removal-boundary
 * guard that re-reads the locked index's state, eligibility, and boundary inside `withSoleAccess`
 * immediately before rename.
 */
function removalGuardForIndex(
  state: HistoryFileState,
  boundary: HistoryBoundarySample,
  isEligible: (lockedState: HistoryFileState) => boolean,
  onRejection?: (reason: "ineligible" | "coverage") => void,
): ((lockedHandle: Database) => boolean) | null {
  const initial = sourceIdentity();
  if (!initial || !ledgerCoversIndex(state, initial)) return null;
  const initialDrifted = state.source.dev !== initial.dev;
  if (initialDrifted && !verifyHistoryBoundary(boundary, state.indexedOffset, initial)) return null;
  return (lockedHandle: Database) => {
    let lockedState: HistoryFileState;
    let lockedBoundary: HistoryBoundarySample;
    try {
      lockedState = readHistoryFileState(lockedHandle);
      lockedBoundary = captureHistoryBoundary(lockedHandle);
    } catch {
      onRejection?.("coverage");
      return false;
    }
    if (!isEligible(lockedState)) {
      onRejection?.("ineligible");
      return false;
    }
    const live = sourceIdentity();
    if (!live
      || !sameLiveLedgerIdentity(live, initial)
      || !ledgerCoversIndex(lockedState, live)) {
      onRejection?.("coverage");
      return false;
    }
    const lockedDrifted = lockedState.source.dev !== live.dev;
    if (lockedDrifted && !verifyHistoryBoundary(lockedBoundary, lockedState.indexedOffset, live)) {
      onRejection?.("coverage");
      return false;
    }
    if (lockedDrifted) {
      const afterScan = sourceIdentity();
      if (!afterScan
        || !sameLiveLedgerIdentity(afterScan, live)
        || !ledgerCoversIndex(lockedState, afterScan)) {
        onRejection?.("coverage");
        return false;
      }
    }
    return true;
  };
}

/** Remove the index file and its WAL side files. */
function removeIndexFiles(path: string): void {
  // Windows: a partially-opened handle from a failed `new Database` can hold
  // the file briefly after the throw. Retry the unlink before recreating.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      for (const suffix of ["-wal", "-shm"] as const) {
        try { unlinkSync(`${path}${suffix}`); } catch { /* sidecar may not exist */ }
      }
      if (existsSync(path)) unlinkSync(path);
      return;
    } catch {
      if (attempt === 4) return;
      Bun.sleepSync(50);
    }
  }
}

function destroyAndRecreate(path: string, reason: string): Database {
  prepareIndexReplacement();
  if (db) {
    try { db.close(); } catch { /* already closed */ }
    db = null;
  }
  removeIndexFiles(path);
  const fresh = new Database(path, { create: true });
  fresh.exec("PRAGMA journal_mode = WAL");
  fresh.exec("PRAGMA busy_timeout = 5000");
  resetAndCreateSchema(fresh);
  setMeta(fresh, HISTORY_META_KEYS.lastError, reason);
  db = fresh;
  dbFile = fileIdentity(path);
  corruptHandle = null;
  movedHandle = null;
  validatedBuildPath = null;
  return fresh;
}

function storedSchemaVersion(handle: Database): string | null {
  const table = handle.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get();
  return table ? metaValue(handle, HISTORY_META_KEYS.schemaVersion) : null;
}

/**
 * Make room for the current format. The old file is removed when the ledger still holds all of its
 * rows and is otherwise kept under another name. A file another process has open is not touched.
 */
function retireOldFormat(handle: Database, schemaVersion: string | null): "retired" | "preserved-successor" {
  prepareIndexReplacement();
  const state = readHistoryFileState(handle);
  const boundary = captureHistoryBoundary(handle);
  try { handle.close(); } catch { /* already closed */ }
  if (db === handle) db = null;
  const isOldFormat = (lockedState: HistoryFileState) =>
    lockedState.schemaVersion !== String(HISTORY_SCHEMA_VERSION);
  let rejectionReason: "ineligible" | "coverage" | null = null;
  const canRemove = removalGuardForIndex(state, boundary, isOldFormat, reason => {
    rejectionReason = reason;
  });
  if (canRemove) {
    const removed = removeHistoryFile(dbPath, canRemove);
    if (removed.kind === "in-use") {
      throw new RequestHistoryIndexBusyError("the request-history index of another OpenCodex version is still open in another process");
    }
    if (removed.kind === "done") {
      console.log(`[request-history] removed the old index (format ${schemaVersion ?? "unknown"}), freed ${formatBytes(removed.bytes)}`);
      return "retired";
    }
    // Another process already replaced the path with a current-format index; keep it in place.
    if (rejectionReason === "ineligible") return "preserved-successor";
  }
  const target = keptHistoryFilePath(dbPath, schemaVersion);
  const outcome = setHistoryFileAside(dbPath, target, lockedHandle => storedSchemaVersion(lockedHandle) !== String(HISTORY_SCHEMA_VERSION));
  if (outcome.kind === "in-use") {
    throw new RequestHistoryIndexBusyError("the request-history index of another OpenCodex version is still open in another process");
  }
  if (outcome.kind === "aborted") {
    // Another process already published a current-format index (or removed the old one).
    return "preserved-successor";
  }
  recordOwnedConfigPath(getConfigDir(), target);
  console.log(`[request-history] kept the old index (format ${schemaVersion ?? "unknown"}, ${formatBytes(outcome.bytes)}) as ${target}: usage.jsonl no longer holds everything it was built from`);
  return "retired";
}

function fileIdentity(path: string): string | null {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

function openIndexDb(): Database {
  if (integrityDrain) throw new IntegrityHandedOff(integrityDrain);
  const path = indexDbPath();
  if (db && dbFile !== fileIdentity(dbPath)) {
    // SQLite answers every further read of a replaced file with an I/O error.
    prepareIndexReplacement();
    try { db.close(); } catch { /* already unusable */ }
    db = null;
  }
  if (db) return db;
  let handle: Database | undefined;
  try {
    handle = new Database(path, { create: true });
    handle.exec("PRAGMA journal_mode = WAL");
    handle.exec("PRAGMA busy_timeout = 5000");
    // A file of another format is replaced below. Running this format's DDL on it first could
    // build an index over all of its rows on the serving thread.
    if (storedSchemaVersion(handle) === null) {
      handle.exec(HISTORY_DDL);
      // Fresh database: record the schema version so the next refresh treats
      // it as current instead of destroying the file we just created.
      setMeta(handle, HISTORY_META_KEYS.schemaVersion, HISTORY_SCHEMA_VERSION);
      setMeta(handle, HISTORY_META_KEYS.indexedOffset, 0);
      setMeta(handle, HISTORY_META_KEYS.indexedRows, 0);
      setMeta(handle, HISTORY_META_KEYS.builtAtMs, Date.now());
      setMeta(handle, HISTORY_META_KEYS.lastError, "created");
    }
  } catch (error) {
    // A partially-opened handle on a corrupt file can hold the OS lock on
    // Windows; close it before the destructive recreate.
    if (handle) {
      try { handle.close(); } catch { /* already unusable */ }
    }
    if (!isHistoryIndexCorruption(error)) throw error;
    handle = destroyAndRecreate(path, "unreadable database recreated");
  }
  dbPath = path;
  db = handle;
  dbFile = fileIdentity(path);
  if (validatedBuildPath === path) {
    integrity.acceptRebuilt(handle, path);
    validatedBuildPath = null;
  }
  return handle;
}

function ensureSchemaAndIdentity(
  initialHandle: Database,
): { status: "ready"; verifiedRevision: UsageLogRevision | null } | { status: "rebuilt" } {
  let dbHandle = initialHandle;
  try {
    if (corruptHandle === dbHandle) {
      destroyAndRecreate(dbPath, "integrity check failed; index rebuilt");
      return { status: "rebuilt" };
    }
    for (let attempt = 0; ; attempt += 1) {
      const storedVersion = metaValue(dbHandle, HISTORY_META_KEYS.schemaVersion);
      if (storedVersion === String(HISTORY_SCHEMA_VERSION)) break;
      const outcome = retireOldFormat(dbHandle, storedVersion);
      if (outcome === "retired") {
        destroyAndRecreate(dbPath, `schema version ${storedVersion ?? "missing"} -> ${HISTORY_SCHEMA_VERSION}`);
        return { status: "rebuilt" };
      }
      if (attempt >= 2) {
        throw new RequestHistoryIndexBusyError("request-history index format upgrade is still in progress in another process");
      }
      // Another process replaced or removed the old file; reopen and validate what is now at dbPath.
      dbHandle = openIndexDb();
    }
    const revision = sourceIdentity();
    if (!sourceIdentityMatches(dbHandle, revision)) {
      if (revision === null
        || !persistedSourceIdentityMatches(dbHandle, revision)
        || !verifyDriftedHistoryBoundary(dbHandle, revision)) {
        destroyAndRecreate(dbPath, "source identity changed; index rebuilt");
        return { status: "rebuilt" };
      }
    }
    if (movedHandle === dbHandle) {
      destroyAndRecreate(dbPath, "ledger rows moved; index rebuilt");
      return { status: "rebuilt" };
    }
    const check = integrity.inspect(dbHandle, dbPath);
    if (check.state === "pending") throw new IntegrityHandedOff(check.promise);
    if (check.state === "unavailable") {
      throw new RequestHistoryIndexBusyError("request-history integrity check unavailable");
    }
    if (check.state === "corrupt") {
      corruptHandle = dbHandle;
      destroyAndRecreate(dbPath, "integrity check failed; index rebuilt");
      return { status: "rebuilt" };
    }
    return { status: "ready", verifiedRevision: revision };
  } catch (error) {
    if (!isHistoryIndexCorruption(error)) throw error;
    // A file that opens but is not actually SQLite (or is mid-corruption)
    // throws on the first statement; treat it as corrupt and rebuild.
    corruptHandle = dbHandle;
    integrity.markCorrupt(dbHandle);
    destroyAndRecreate(dbPath, "index unreadable; rebuilt");
    return { status: "rebuilt" };
  }
}

function fullRebuild(dbHandle: Database, reason: string): void {
  prepareIndexReplacement();
  resetAndCreateSchema(dbHandle);
  setMeta(dbHandle, HISTORY_META_KEYS.lastError, reason);
  const path = usageLogPath();
  const revision = sourceIdentity();
  recordSourceMeta(dbHandle, revision);
  if (revision === null) {
    setMeta(dbHandle, HISTORY_META_KEYS.sourceSize, 0);
    setMeta(dbHandle, HISTORY_META_KEYS.indexedOffset, 0);
    setMeta(dbHandle, HISTORY_META_KEYS.indexedRows, 0);
    setMeta(dbHandle, HISTORY_META_KEYS.builtAtMs, Date.now());
    integrity.acceptRebuilt(dbHandle, dbPath);
    corruptHandle = null;
    return;
  }
  const inserted = ingestSourceTail(dbHandle, path, 0);
  const current = readIndexedMeta(dbHandle);
  setMeta(dbHandle, HISTORY_META_KEYS.indexedRows, inserted);
  setMeta(dbHandle, HISTORY_META_KEYS.indexedOffset, Math.max(current.indexedOffset, 0));
  setMeta(dbHandle, HISTORY_META_KEYS.builtAtMs, Date.now());
  integrity.acceptRebuilt(dbHandle, dbPath);
  corruptHandle = null;
}

function workerCoolingDown(): boolean {
  return workerFailure !== null && Date.now() - workerFailure.at < WORKER_FAILURE_COOLDOWN_MS;
}

/** Run one job on a new worker and publish its outcome through `workerRebuild`. */
function startWorkerJob(
  run: (job: RebuildJob) => Promise<unknown>,
  publish: () => void,
  cleanup: () => void,
): WorkerRebuild | null {
  let job: RebuildJob;
  try {
    job = createRebuildJob();
  } catch {
    return null;
  }
  const lifetime = indexLifetime;
  const rebuild: { job: RebuildJob; promise: Promise<void> } = { job, promise: Promise.resolve() };
  rebuild.promise = run(job)
    .then(() => {
      if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
      publish();
      workerFailure = null;
    })
    .catch((error: unknown) => {
      // A replaced ledger is retried at once; a close is nobody's failure.
      if (lifetime === indexLifetime && !(error instanceof RequestHistoryIndexStaleError)) {
        workerFailure = { at: Date.now(), error };
      }
      throw error;
    })
    .finally(() => {
      if (workerRebuild === rebuild) workerRebuild = null;
      void job.afterExit(cleanup);
    });
  // A rebuild started by the routing-time entry has no awaiting reader.
  rebuild.promise.catch(() => undefined);
  workerRebuild = rebuild;
  return rebuild;
}

function startWorkerRebuild(reason: string, revision: UsageLogRevision): WorkerRebuild | null {
  const indexPath = dbPath || indexDbPath();
  const buildPath = buildFilePath(indexPath, process.pid, ++buildSequence);
  return startWorkerJob(
    job => job.build(indexPath, buildPath, reason, revision),
    () => installBuild(buildPath, indexPath),
    () => removeBuildFiles(buildPath),
  );
}

/** Index the rows after `fromOffset` into the published file without blocking its readers. */
function startWorkerAppend(fromOffset: number, revision: UsageLogRevision): WorkerRebuild | null {
  const indexPath = dbPath;
  return startWorkerJob(
    job => job.append ? job.append(indexPath, fromOffset, revision) : Promise.reject(new Error("worker cannot append")),
    () => { finishedAppend = { fromOffset, size: Number(revision.size) }; },
    () => undefined,
  );
}

function recentWorkerFailure(): RequestHistoryIndexBusyError {
  if (!workerFailure) return new RequestHistoryIndexBusyError("request-history index worker is unavailable");
  const { error } = workerFailure;
  const cause = error instanceof Error ? error.message : String(error);
  return new RequestHistoryIndexBusyError(`request-history index rebuild failed recently: ${cause}`);
}

/** How far the running background build has read, or null when none runs or none reported yet. */
export function requestHistoryBuildProgress(): { bytesRead: number; bytesTotal: number } | null {
  if (!workerRebuild) return null;
  return workerRebuild.job.progress ?? { bytesRead: 0, bytesTotal: Number(sourceIdentity()?.size ?? 0) };
}

/** Swap a complete worker build in for the current index file. */
function installBuild(buildPath: string, indexPath: string): void {
  prepareIndexReplacement();
  if (db) {
    try { db.close(); } catch { /* already closed */ }
    db = null;
  }
  removeIndexFiles(indexPath);
  renameSync(buildPath, indexPath);
  corruptHandle = null;
  validatedBuildPath = indexPath;
}

/**
 * Who is refreshing. Routing-time reads never rebuild a large ledger inline;
 * async readers do once the worker has just failed, up to `INLINE_REBUILD_MAX_BYTES`.
 */
type RefreshCaller = "routing" | "reader";

/** Full rebuild, on the worker when the ledger is large enough to stall the event loop. */
function rebuildFromLedger(handle: Database, reason: string, caller: RefreshCaller): void {
  prepareIndexReplacement();
  const revision = sourceIdentity();
  if (revision !== null && Number(revision.size) >= workerRebuildMinBytes) {
    const shortage = buildSpaceShortage(dbPath, Number(revision.size));
    if (shortage) throw new RequestHistoryIndexBusyError(shortage);
    if (workerCoolingDown()) {
      if (caller === "routing") throw recentWorkerFailure();
    } else {
      const rebuild = startWorkerRebuild(reason, revision);
      if (rebuild) throw new RebuildHandedOff(rebuild);
    }
    if (Number(revision.size) > INLINE_REBUILD_MAX_BYTES) throw recentWorkerFailure();
  }
  fullRebuild(handle, reason);
}

/** Hand a large lag to the worker. Returns when the caller should index it inline instead. */
function catchUpOnWorker(revision: UsageLogRevision, fromOffset: number, caller: RefreshCaller): void {
  const size = Number(revision.size);
  if (size - fromOffset <= inlineTailMaxBytes) return;
  // What the last append left behind is one unterminated line; the inline path remembers it.
  if (finishedAppend?.fromOffset === fromOffset && finishedAppend.size === size) return;
  if (workerCoolingDown()) {
    if (caller === "routing") throw recentWorkerFailure();
  } else {
    const append = startWorkerAppend(fromOffset, revision);
    if (append) throw new RebuildHandedOff(append);
  }
  if (size - fromOffset > INLINE_REBUILD_MAX_BYTES) throw recentWorkerFailure();
}

/** Record the day of a read, once a day, so an index nobody uses can be recognized. */
function noteRead(handle: Database): void {
  const day = utcDay(Date.now());
  if (notedRead?.handle === handle && notedRead.day === day) return;
  try {
    if (metaValue(handle, HISTORY_META_KEYS.lastReadDay) !== String(day)) setMeta(handle, HISTORY_META_KEYS.lastReadDay, day);
    notedRead = { handle, day };
  } catch (error) {
    // A busy file only postpones the note; damage belongs to the caller's repair path.
    if (isHistoryIndexCorruption(error)) throw error;
  }
}

function refreshOnceLockedSync(caller: RefreshCaller): RequestHistoryIndexMeta {
  if (workerRebuild) throw new RebuildHandedOff(workerRebuild);
  openIndexDb();
  const state = ensureSchemaAndIdentity(db!);
  const handle = db!;
  if (state.status === "rebuilt") {
    rebuildFromLedger(handle, "rebuilt after identity/schema mismatch", caller);
    return metaFor(handle);
  }
  const revision = sourceIdentity();
  if (state.verifiedRevision !== null) {
    if (revision === null) {
      const current = readIndexedMeta(handle);
      if (current.indexedRows > 0) fullRebuild(handle, "source ledger missing; index reset");
      return metaFor(handle);
    }
    if (!sameLiveLedgerIdentity(revision, state.verifiedRevision)) {
      const rebuilt = destroyAndRecreate(dbPath, "source identity changed; index rebuilt");
      rebuildFromLedger(rebuilt, "rebuilt after identity/schema mismatch", caller);
      return metaFor(rebuilt);
    }
    if (readStoredMetaField(handle, HISTORY_META_KEYS.sourceDev) !== state.verifiedRevision.dev) {
      setMeta(handle, HISTORY_META_KEYS.sourceDev, state.verifiedRevision.dev);
    }
  } else if (revision !== null && !sourceIdentityMatches(handle, revision)) {
    const rebuilt = destroyAndRecreate(dbPath, "source identity changed; index rebuilt");
    rebuildFromLedger(rebuilt, "rebuilt after identity/schema mismatch", caller);
    return metaFor(rebuilt);
  }
  const current = readIndexedMeta(handle);
  if (revision === null) {
    // Source gone: the derived index must not outlive its canonical ledger.
    if (current.indexedRows > 0) fullRebuild(handle, "source ledger missing; index reset");
    return metaFor(handle);
  }
  const tailNextOffset = current.indexedOffset;
  if (Number(revision.size) < tailNextOffset) {
    // Truncated source: offsets no longer make sense.
    rebuildFromLedger(handle, "source truncated; index rebuilt", caller);
    return metaFor(handle);
  }
  if (tailNextOffset < Number(revision.size)) {
    catchUpOnWorker(revision, tailNextOffset, caller);
    try {
      const inserted = ingestSourceTail(handle, revision.path, tailNextOffset, { expected: revision });
      // A clean tail ingest proves the index is healthy: clear any earlier
      // rebuild marker so status readers can distinguish rebuilds from tails.
      if (inserted > 0) setMeta(handle, HISTORY_META_KEYS.lastError, "");
    } catch (error) {
      if (!(error instanceof RequestHistoryIndexStaleError)) throw error;
      const rebuilt = destroyAndRecreate(dbPath, "source identity changed; index rebuilt");
      rebuildFromLedger(rebuilt, "rebuilt after identity/schema mismatch", caller);
      return metaFor(rebuilt);
    }
  }
  return metaFor(handle);
}

function refreshLockedSync(caller: RefreshCaller): RequestHistoryIndexMeta {
  try {
    const meta = refreshOnceLockedSync(caller);
    if (db) noteRead(db);
    return meta;
  } catch (error) {
    // Metadata reads and incremental writes can encounter damage even between
    // scheduled checks. Operational failures (busy, locked, I/O, full) propagate.
    if (!isHistoryIndexCorruption(error)) throw error;
    if (db) {
      corruptHandle = db;
      integrity.markCorrupt(db);
    }
    const handle = destroyAndRecreate(dbPath, "SQLite corruption; index rebuilt");
    rebuildFromLedger(handle, "SQLite corruption; index rebuilt", caller);
    return metaFor(handle);
  }
}

/**
 * Synchronous refresh for routing-time evidence reads (RI-06+). Never waits
 * for a worker rebuild: while one runs (this call may start it), throws
 * `RequestHistoryIndexBusyError`, which health scoring reads as unknown evidence.
 */
export function openRequestHistoryIndexSync(): RequestHistoryIndexMeta {
  if (manualRebuild) throw new RequestHistoryIndexBusyError();
  try {
    return refreshLockedSync("routing");
  } catch (error) {
    if (error instanceof RebuildHandedOff || error instanceof IntegrityHandedOff) throw new RequestHistoryIndexBusyError();
    throw error;
  }
}

async function refreshWaitingForWorker(fromManualRebuild = false): Promise<RequestHistoryIndexMeta> {
  const lifetime = indexLifetime;
  for (let builds = 0; ; ) {
    if (manualRebuild && !fromManualRebuild) {
      await manualRebuild;
      if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
      continue;
    }
    let handedOff: RebuildHandedOff;
    try {
      return refreshLockedSync("reader");
    } catch (error) {
      if (error instanceof IntegrityHandedOff) {
        await error.promise;
        if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
        continue;
      }
      if (!(error instanceof RebuildHandedOff)) throw error;
      handedOff = error;
    }
    // Only a refresh that needs yet another build hits the limit; one that
    // follows a successful build returns that index above.
    if (builds >= maxAsyncRefreshBuilds) throw new RequestHistoryIndexBusyError();
    let failure: unknown = null;
    await handedOff.rebuild.promise.catch((error: unknown) => { failure = error ?? new Error("rebuild failed"); });
    builds += 1;
    if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
    if (failure !== null && builds >= maxAsyncRefreshBuilds) throw failure;
  }
}

/**
 * Open (and refresh) the index. Single-flight: concurrent callers share one
 * refresh, and wait for a worker rebuild without blocking the event loop.
 * Missing/corrupt index or ledger state is repaired or reflected in the
 * returned meta; a close during a rebuild rejects with
 * `RequestHistoryIndexClosedError`.
 */
export function openRequestHistoryIndex(): Promise<RequestHistoryIndexMeta> {
  if (!openPromise) {
    const pending = refreshWaitingForWorker().finally(() => {
      if (openPromise === pending) openPromise = null;
    });
    openPromise = pending;
  }
  return openPromise;
}

export function closeRequestHistoryIndex(): void {
  indexLifetime += 1;
  stopIntegrityScan();
  corruptHandle = null;
  movedHandle = null;
  movedAt = Number.NEGATIVE_INFINITY;
  finishedAppend = null;
  notedRead = null;
  validatedBuildPath = null;
  const rebuild = workerRebuild;
  workerRebuild = null;
  workerFailure = null;
  // The rebuild's own settlement removes its build files once the thread exits.
  if (rebuild) void rebuild.job.dispose();
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    db = null;
  }
  openPromise = null;
  manualRebuild = null;
}

export type RequestHistoryMaintenanceOutcome = "absent" | "kept" | "removed" | "busy";

/**
 * The Home's own upkeep of the index file: remove one in an old format, or one nobody has read for
 * `HISTORY_INDEX_UNUSED_DAYS`, while the ledger still holds everything in it. Never called for a
 * request. "busy" means it is worth trying again soon.
 */
export function maintainRequestHistoryIndex(nowMs = Date.now()): RequestHistoryMaintenanceOutcome {
  const path = historyIndexPath(getConfigDir());
  if (workerRebuild || manualRebuild || openPromise || integrityDrain) return "busy";
  removeAbandonedBuilds(path);
  if (!existsSync(path)) return "absent";
  const inspected = inspectHistoryFileWithBoundary(path);
  if (!inspected) return "kept";
  const { state, boundary } = inspected;
  const oldFormat = state.schemaVersion !== String(HISTORY_SCHEMA_VERSION);
  const unusedDays = utcDay(nowMs) - state.lastUsedDay;
  // An empty current file has nothing to free.
  if (!oldFormat && (unusedDays < HISTORY_INDEX_UNUSED_DAYS || state.indexedOffset === 0)) return "kept";
  const what = oldFormat ? `old index (format ${state.schemaVersion ?? "unknown"})` : `index, unused for ${unusedDays} days`;
  const logKept = () => {
    if (!keptFilesLogged.has(path)) {
      keptFilesLogged.add(path);
      console.log(`[request-history] kept the ${what}: usage.jsonl no longer holds everything it was built from`);
    }
  };
  const isEligible = (candidate: HistoryFileState): boolean => {
    const candidateOldFormat = candidate.schemaVersion !== String(HISTORY_SCHEMA_VERSION);
    const candidateUnusedDays = utcDay(nowMs) - candidate.lastUsedDay;
    return candidateOldFormat
      || (candidateUnusedDays >= HISTORY_INDEX_UNUSED_DAYS && candidate.indexedOffset > 0);
  };
  let rejectionReason: "ineligible" | "coverage" | null = null;
  const canRemove = removalGuardForIndex(state, boundary, isEligible, reason => {
    rejectionReason = reason;
  });
  if (!canRemove) {
    logKept();
    return "kept";
  }
  if (db && dbPath === path) {
    if (stopIntegrityScan()) return "busy";
    closeRequestHistoryIndex();
  }
  const outcome = removeHistoryFile(path, canRemove);
  if (outcome.kind === "in-use") return "busy";
  if (outcome.kind === "aborted") {
    if (rejectionReason === "coverage") logKept();
    return "kept";
  }
  console.log(`[request-history] removed the ${what}, freed ${formatBytes(outcome.bytes)}; it is rebuilt when request history is next used`);
  return "removed";
}

/** Force a full rebuild from the canonical ledger (CLI / tests). */
export function rebuildRequestHistoryIndex(): Promise<RequestHistoryIndexMeta> {
  if (!manualRebuild) {
    const pending = rebuildManually(indexLifetime).finally(() => {
      if (manualRebuild === pending) manualRebuild = null;
    });
    manualRebuild = pending;
  }
  return manualRebuild;
}

async function rebuildManually(lifetime: number): Promise<RequestHistoryIndexMeta> {
  const draining = stopIntegrityScan();
  if (draining) await draining;
  if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
  while (workerRebuild) await workerRebuild.promise.catch(() => undefined);
  if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
  let handle = openIndexDb();
  const storedVersion = storedSchemaVersion(handle);
  if (storedVersion !== null && storedVersion !== String(HISTORY_SCHEMA_VERSION)) {
    // The same as after an upgrade: a file in an old format may hold rows the ledger lost.
    retireOldFormat(handle, storedVersion);
    handle = openIndexDb();
  }
  const revision = sourceIdentity();
  if (revision !== null && Number(revision.size) >= workerRebuildMinBytes) {
    workerFailure = null;
    const rebuild = startWorkerRebuild("manual rebuild requested", revision);
    if (rebuild) {
      try {
        await rebuild.promise;
        if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
        return refreshWaitingForWorker(true);
      } catch (error) {
        // A close is final; any other worker failure falls back to the inline rebuild below.
        if (lifetime !== indexLifetime || error instanceof RequestHistoryIndexClosedError) throw error;
      }
      fullRebuild(openIndexDb(), "manual rebuild requested");
      return metaFor(db!);
    }
  }
  fullRebuild(handle, "manual rebuild requested");
  return metaFor(handle);
}

function requireDb(): Database {
  const handle = db;
  if (!handle) throw new Error("request-history index is not open");
  return handle;
}

/** Invalidate only the live generation, including errors from routing's synchronous reads. */
export function reportRequestHistoryCorruption(error: unknown, handle: Database): boolean {
  if (!isHistoryIndexCorruption(error)) return false;
  if (db === handle) {
    corruptHandle = handle;
    integrity.markCorrupt(handle);
  }
  return true;
}

/** Read-only operations may retry once after repair; ordinary SQLite failures propagate. */
export async function withRequestHistoryRead<T>(read: (handle: Database, meta: RequestHistoryIndexMeta) => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const meta = await openRequestHistoryIndex();
    const handle = requireDb();
    try {
      return read(handle, meta);
    } catch (error) {
      if (!reportRequestHistoryCorruption(error, handle) || attempt > 0) throw error;
    }
  }
}

/** What one read selected, and how it folds the ledger rows it asked for. */
export interface HistoryEntrySelection<T> {
  rows: readonly HistoryRowLocation[];
  /** Receives each row as written, in ledger order, with its position in `rows`. */
  onEntry(entry: PersistedUsageEntry, index: number): void;
  finish(): T;
}

/**
 * Select rows in the index, then read them from the ledger. A row is accepted only when its line
 * is still the one that was indexed. If the ledger moved under the index, the index is rebuilt
 * once; a second mismatch reports the history as unavailable instead of guessing.
 */
export async function withRequestHistoryEntries<T>(
  select: (handle: Database, meta: RequestHistoryIndexMeta) => HistoryEntrySelection<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const { selection, source, handle } = await withRequestHistoryRead((handle, meta) => ({
      selection: select(handle, meta), source: readHistoryFileState(handle).source, handle,
    }));
    try {
      await readUsageLedgerLines(
        source,
        selection.rows.map(row => ({ offset: row.byte_offset, length: row.byte_length })),
        (line, index) => {
          const row = selection.rows[index]!;
          if (usageLedgerLineHash(line) !== row.line_hash) {
            throw new UsageLedgerSpanError("a recorded row was rewritten");
          }
          let entry: PersistedUsageEntry | null = null;
          try { entry = JSON.parse(line.toString("utf-8")) as PersistedUsageEntry; } catch { /* reported below */ }
          if (entry?.requestId !== row.request_id) {
            throw new UsageLedgerSpanError("a recorded row holds another request");
          }
          selection.onEntry(entry, index);
        },
      );
      return selection.finish();
    } catch (error) {
      if (!(error instanceof UsageLedgerSpanError)) throw error;
      if (attempt > 0 || Date.now() - movedAt < WORKER_FAILURE_COOLDOWN_MS) {
        throw new RequestHistoryRowsUnavailableError();
      }
      // A replaced ledger is noticed by the next refresh anyway; this covers an in-place rewrite.
      if (db === handle && sourceIdentityMatches(handle, sourceIdentity())) {
        movedHandle = handle;
        movedAt = Date.now();
      }
    }
  }
}

export async function queryRequestHistory(
  filters: RequestHistoryFilters,
  rawCursor: string | null | undefined,
  pageSize: number | undefined,
): Promise<RequestHistoryPage> {
  const cursor = decodeHistoryCursor(rawCursor);
  if (rawCursor !== null && rawCursor !== undefined && cursor === null) {
    throw new InvalidCursorError();
  }
  const limit = Math.min(
    Math.max(1, Math.trunc(pageSize ?? REQUEST_HISTORY_DEFAULT_PAGE_SIZE)),
    REQUEST_HISTORY_MAX_PAGE_SIZE,
  );
  return withRequestHistoryEntries((handle, meta) => {
    const selected = selectHistoryPage(handle, filters, cursor, limit + 1);
    const hasMore = selected.length > limit;
    const rows = selected.slice(0, limit);
    const entries: PersistedUsageEntry[] = [];
    const last = rows.at(-1);
    return {
      rows,
      onEntry: (entry, index) => { entries[index] = normalizeUsageEntryForTest(entry); },
      finish: () => ({
        rows: entries,
        ...(hasMore && last ? { nextCursor: encodeHistoryCursor({ t: last.timestamp, i: last.request_id }) } : {}),
        hasMore,
        meta,
      }),
    };
  });
}

export async function requestHistoryRowById(requestId: string): Promise<PersistedUsageEntry | null> {
  return withRequestHistoryEntries(handle => {
    const row = handle.query<HistoryRowLocation, [string]>(
      `SELECT ${ROW_LOCATION_COLUMNS} FROM history_rows WHERE request_id = ?`,
    ).get(requestId);
    let found: PersistedUsageEntry | null = null;
    return {
      rows: row ? [row] : [],
      onEntry: entry => { found = normalizeUsageEntryForTest(entry); },
      finish: () => found,
    };
  });
}

export async function requestHistoryIndexStatus(): Promise<RequestHistoryIndexMeta> {
  return openRequestHistoryIndex();
}

/**
 * Raw handle for analytics-style queries. Callers must await
 * `openRequestHistoryIndex()` first; the handle is valid until
 * `closeRequestHistoryIndex()`.
 */
export function requestHistoryDb(): Database {
  if (!db) throw new Error("request-history index is not open");
  return db;
}
