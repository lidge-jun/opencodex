import { Database } from "bun:sqlite";
import { chmodSync, existsSync, readdirSync, rmSync, statfsSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { flushPathToDisk, renameDurably } from "../../lib/durable-sync";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
  preparePrivateSqliteDatabase,
} from "../../lib/private-sqlite-path";
import { holderPidMayBeAlive } from "../../lib/process-holder.mjs";
import { hardenSecretPath } from "../../lib/windows-secret-acl";
import { openUsageLedger, type UsageLogRevision } from "../ledger-file";
import { usageLedgerBoundaryMatchesSync, UsageLedgerRebuildRequiredError } from "../ledger-scanner";
import {
  persistedUsageLogIdentityMatches,
  reconcilePersistedUsageLogRevision,
  usageLogIdentityKey,
  usageLogPath,
  usageLogRevisionKey,
} from "../log";
import { ingestUsageLedgerToDb } from "./ingest";
import {
  classifyUsageIndexDatabase,
  emptyUsageIndexMeta,
  hardenUsageIndexSidecars,
  isUsageIndexBusyError,
  isUsageIndexCorruptError,
  loadUsageIndexMigration,
  openUsageIndexForWrite,
  readLedgerPathRevision,
  readUsageIndexMeta,
  registerUsageIndexOwnership,
  USAGE_INDEX_SCHEMA_VERSION,
  UsageIndexCorruptError,
  UsageIndexForeignError,
  usageIndexPath,
  usageIndexSchemaIsCurrent,
  withUsageIndexWriteTx,
  writeUsageIndexMeta,
  type UsageIndexMeta,
} from "./open";

const LOAD_CACHE_KIB = 16 * 1024;
const INDEX_CACHE_KIB = 2 * 1024;
const BUILD_SIDE_FILES = ["", "-journal", "-wal", "-shm"] as const;
const BUILD_BYTES_PER_LEDGER_BYTE = 0.2;
const BUILD_RESERVE_BYTES = 64 * 1024 * 1024;

let buildSequence = 0;

export type UsageIndexRebuildStage =
  | "after-prebulk-schema"
  | "after-bulk-ingest"
  | "after-secondary-indexes"
  | "before-swap";

export interface UsageIndexRebuildOptions {
  configDir?: string;
  dbPath?: string;
  ledgerPath?: string;
  reason?: string;
  signal?: AbortSignal;
  onProgress?: (position: number, end: number) => void;
  onStage?: (stage: UsageIndexRebuildStage, context: { buildPath: string; db: Database | null }) => void | Promise<void>;
}

export interface UsageIndexRefreshOptions extends UsageIndexRebuildOptions {
  rebuild?: boolean;
}

export function usageIndexBuildFilePath(indexPath: string, pid: number, sequence: number): string {
  return `${indexPath}.rebuild-${pid}-${sequence}`;
}

export function removeUsageIndexBuildFiles(buildPath: string): void {
  for (const suffix of BUILD_SIDE_FILES) {
    try { rmSync(`${buildPath}${suffix}`, { force: true }); } catch { /* best-effort cleanup */ }
  }
}

export function removeAbandonedUsageIndexBuilds(indexPath: string): number {
  const prefix = `${basename(indexPath)}.rebuild-`;
  let names: string[];
  try {
    names = readdirSync(dirname(indexPath));
  } catch {
    return 0;
  }
  const abandoned = new Set<string>();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)-(\d+)/.exec(name.slice(prefix.length));
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || holderPidMayBeAlive(pid)) continue;
    abandoned.add(`${prefix}${match[1]}-${match[2]}`);
  }
  for (const name of abandoned) removeUsageIndexBuildFiles(join(dirname(indexPath), name));
  return abandoned.size;
}

function checkRebuildDiskSpace(indexPath: string, storedBytes: number): void {
  let freeBytes: number;
  try {
    const stat = statfsSync(dirname(indexPath));
    freeBytes = stat.bavail * stat.bsize;
  } catch {
    return;
  }
  const needed = storedBytes * BUILD_BYTES_PER_LEDGER_BYTE + BUILD_RESERVE_BYTES;
  if (freeBytes < needed) {
    throw new Error(`insufficient free disk space to rebuild usage index (${Math.round(freeBytes / 1e6)} MB free)`);
  }
}

function removeTargetSidecars(targetPath: string): void {
  for (const suffix of ["-wal", "-shm"] as const) {
    try { unlinkSync(`${targetPath}${suffix}`); } catch { /* sidecar absent */ }
  }
}

function isCorruptDatabaseError(error: unknown): boolean {
  if (error instanceof UsageIndexCorruptError) return true;
  return error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "SQLITE_CORRUPT";
}

function swapBuildIntoPlace(buildPath: string, targetPath: string): void {
  assertPrivateSqliteEntryOrMissing(targetPath);
  assertPrivateSqliteSidecars(targetPath);
  if (!existsSync(targetPath)) {
    removeTargetSidecars(targetPath);
    renameDurably(buildPath, targetPath, { replace: true });
    return;
  }
  const initialStat = statSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!initialStat) {
    removeTargetSidecars(targetPath);
    renameDurably(buildPath, targetPath, { replace: true });
    return;
  }
  let existing: Database;
  try {
    existing = new Database(targetPath, { readwrite: true, create: false });
  } catch (error) {
    if (isCorruptDatabaseError(error)) {
      removeTargetSidecars(targetPath);
      renameDurably(buildPath, targetPath, { replace: true });
      return;
    }
    throw error;
  }
  let inExclusive = false;
  let closed = false;
  const closeExisting = () => {
    if (closed) return;
    closed = true;
    existing.close();
  };
  try {
    existing.exec("PRAGMA busy_timeout = 0");
    const kind = classifyUsageIndexDatabase(existing);
    if (kind === "foreign") throw new UsageIndexForeignError();
    if (kind === "corrupt") {
      closeExisting();
      removeTargetSidecars(targetPath);
      renameDurably(buildPath, targetPath, { replace: true });
      return;
    }
    const modeStmt = existing.prepare<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE");
    let mode: string | undefined;
    try { mode = modeStmt.get()?.journal_mode; } finally { modeStmt.finalize(); }
    if (mode !== "delete") {
      throw Object.assign(new Error("usage index target is busy during swap"), { code: "SQLITE_BUSY" });
    }
    if (process.platform !== "win32") {
      existing.exec("BEGIN EXCLUSIVE");
      inExclusive = true;
    } else {
      closeExisting();
    }
    // Unlink stale -wal/-shm before atomic rename so the newly swapped DB never replays an old WAL.
    removeTargetSidecars(targetPath);
    renameDurably(buildPath, targetPath, { replace: true });
  } catch (error) {
    if (inExclusive) {
      try { existing.exec("ROLLBACK"); } catch { /* close releases lock */ }
    }
    if (isCorruptDatabaseError(error)) {
      closeExisting();
      removeTargetSidecars(targetPath);
      renameDurably(buildPath, targetPath, { replace: true });
      return;
    }
    throw error;
  } finally {
    closeExisting();
  }
}

export async function rebuildUsageIndex(options: UsageIndexRebuildOptions = {}): Promise<UsageIndexMeta> {
  const configDir = options.configDir ?? getConfigDir();
  const targetPath = options.dbPath ?? usageIndexPath(configDir);
  const ledgerPath = options.ledgerPath ?? usageLogPath(configDir);
  const reason = options.reason ?? "rebuild";
  options.signal?.throwIfAborted();
  removeAbandonedUsageIndexBuilds(targetPath);

  let snapshotRevision: UsageLogRevision | null = null;
  let storedBytes = 0;
  try {
    const probe = openUsageLedger(ledgerPath);
    try {
      snapshotRevision = probe.revision();
      storedBytes = probe.storedBytes(0, snapshotRevision.size);
    } finally {
      probe.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (storedBytes > 0) checkRebuildDiskSpace(targetPath, storedBytes);

  const migration = loadUsageIndexMigration();
  const buildPath = usageIndexBuildFilePath(targetPath, process.pid, ++buildSequence);
  removeUsageIndexBuildFiles(buildPath);
  preparePrivateSqliteDatabase(buildPath);

  let buildDb: Database | null = new Database(buildPath, { create: true, readwrite: true });
  try {
    buildDb.exec("PRAGMA journal_mode = MEMORY");
    buildDb.exec("PRAGMA synchronous = OFF");
    buildDb.exec(`PRAGMA cache_size = -${LOAD_CACHE_KIB}`);
    // Pre-bulk DDL creates only core tables and `usage_row_request`; secondary indexes come after ingest.
    buildDb.exec(migration.preBulkSql);
    await options.onStage?.("after-prebulk-schema", { buildPath, db: buildDb });
    options.signal?.throwIfAborted();

    let meta: UsageIndexMeta;
    if (snapshotRevision === null) {
      meta = { ...emptyUsageIndexMeta(), builtAtMs: Date.now(), lastError: reason };
      writeUsageIndexMeta(buildDb, meta);
    } else {
      const ingest = await ingestUsageLedgerToDb(buildDb, {
        ledgerPath,
        startAtBytes: 0,
        endOffset: snapshotRevision.size,
        expectedIdentityKey: usageLogIdentityKey(snapshotRevision),
        signal: options.signal,
        onProgress: options.onProgress,
      });
      meta = {
        schemaVersion: USAGE_INDEX_SCHEMA_VERSION,
        revision: ingest.revision,
        indexedOffset: ingest.processedThroughBytes,
        boundaryDigest: ingest.processedThroughDigest,
        filterIndexedRows: ingest.filterInsertedRows,
        historyIndexedRows: ingest.historyInsertedRows,
        invalidRows: ingest.invalidRows,
        oversizedRows: ingest.oversizedRows,
        tornSuffix: ingest.tornSuffix,
        minTimestamp: ingest.minTimestamp,
        maxTimestamp: ingest.maxTimestamp,
        builtAtMs: Date.now(),
        lastError: reason,
      };
      writeUsageIndexMeta(buildDb, meta);
    }

    await options.onStage?.("after-bulk-ingest", { buildPath, db: buildDb });
    options.signal?.throwIfAborted();

    buildDb.exec(`PRAGMA cache_size = -${INDEX_CACHE_KIB}`);
    buildDb.exec(migration.postBulkIndexSql);
    const checkStmt = buildDb.prepare<{ quick_check?: string }, []>("PRAGMA quick_check");
    let verdict: string | undefined;
    try { verdict = checkStmt.get()?.quick_check; } finally { checkStmt.finalize(); }
    if (verdict !== "ok") throw new UsageIndexCorruptError();

    await options.onStage?.("after-secondary-indexes", { buildPath, db: buildDb });
    options.signal?.throwIfAborted();

    // Leave the rebuilt file in DELETE mode before atomic swap so read-only openers on macOS/Windows
    // do not fail with SQLITE_CANTOPEN when -wal/-shm sidecars are absent; writers enable WAL with PERSIST_WAL.
    buildDb.exec("PRAGMA journal_mode = DELETE");
    buildDb.close();
    buildDb = null;

    flushPathToDisk(buildPath);
    await options.onStage?.("before-swap", { buildPath, db: null });
    options.signal?.throwIfAborted();

    swapBuildIntoPlace(buildPath, targetPath);
    if (process.platform !== "win32") {
      try { chmodSync(targetPath, 0o600); } catch { /* platform may ignore chmod */ }
    }
    hardenSecretPath(targetPath, { required: false });
    hardenUsageIndexSidecars(targetPath);
    recordOwnedConfigPath(configDir, targetPath);
    registerUsageIndexOwnership(configDir, targetPath);
    return meta;
  } catch (error) {
    if (buildDb) {
      try { buildDb.close(); } catch { /* already closed */ }
    }
    removeUsageIndexBuildFiles(buildPath);
    throw error;
  }
}

const earlier = (left: number | null, right: number | null): number | null =>
  left === null ? right : right === null ? left : Math.min(left, right);
const later = (left: number | null, right: number | null): number | null =>
  left === null ? right : right === null ? left : Math.max(left, right);

function hasUnknownTornDiagnostics(meta: UsageIndexMeta): boolean {
  return meta.tornSuffix === "unknown" && (meta.invalidRows > 0 || meta.oversizedRows > 0);
}

function verifyDriftedBoundary(meta: UsageIndexMeta, ledgerPath?: string): boolean {
  if (!meta.revision) return false;
  let ledger;
  try {
    ledger = openUsageLedger(ledgerPath ?? meta.revision.path);
  } catch {
    return false;
  }
  try {
    return usageLedgerBoundaryMatchesSync(ledger, meta.indexedOffset, meta.boundaryDigest);
  } finally {
    ledger.close();
  }
}

export async function refreshUsageIndex(options: UsageIndexRefreshOptions = {}): Promise<UsageIndexMeta> {
  const configDir = options.configDir ?? getConfigDir();
  const targetPath = options.dbPath ?? usageIndexPath(configDir);
  const ledgerPath = options.ledgerPath ?? usageLogPath(configDir);
  if (options.rebuild || !existsSync(targetPath)) {
    return rebuildUsageIndex({ ...options, configDir, dbPath: targetPath, ledgerPath });
  }
  let db: Database;
  try {
    db = openUsageIndexForWrite(configDir, targetPath);
  } catch (error) {
    if (error instanceof UsageIndexForeignError || isUsageIndexBusyError(error)) throw error;
    if (isUsageIndexCorruptError(error)) return rebuildUsageIndex({ ...options, configDir, dbPath: targetPath, ledgerPath, reason: "corrupt" });
    throw error;
  }

  let needsRebuildReason: string | null = null;
  try {
    if (!usageIndexSchemaIsCurrent(db)) {
      needsRebuildReason = "schema";
    } else {
      const meta = readUsageIndexMeta(db);
      const liveRevision = readLedgerPathRevision(ledgerPath);

      if (!persistedUsageLogIdentityMatches(meta.revision, liveRevision)) {
        needsRebuildReason = "identity_changed";
      } else if (liveRevision === null) {
        return meta;
      } else {
        const reconciled = reconcilePersistedUsageLogRevision(meta.revision, liveRevision);
        const devDrifted = meta.revision !== null && reconciled !== null && meta.revision.dev !== reconciled.dev;
        const effectiveMeta = devDrifted && reconciled ? { ...meta, revision: reconciled } : meta;
        const recordedSize = meta.revision?.size ?? 0;

        if (liveRevision.size < recordedSize || liveRevision.size < meta.indexedOffset || hasUnknownTornDiagnostics(meta)) {
          needsRebuildReason = "truncated_or_unknown_torn";
        } else if (liveRevision.size === recordedSize) {
          if (!reconciled || usageLogRevisionKey(reconciled) !== usageLogRevisionKey(liveRevision)) {
            needsRebuildReason = "same_size_changed";
          } else if (devDrifted) {
            if (!verifyDriftedBoundary(effectiveMeta, ledgerPath)) {
              needsRebuildReason = "drifted_boundary_mismatch";
            } else {
              withUsageIndexWriteTx(db, () => writeUsageIndexMeta(db, effectiveMeta));
              hardenUsageIndexSidecars(targetPath);
              return effectiveMeta;
            }
          } else {
            return effectiveMeta;
          }
        } else {
          try {
            const ingest = await ingestUsageLedgerToDb(db, {
              ledgerPath,
              startAtBytes: effectiveMeta.indexedOffset,
              expectedIdentityKey: usageLogIdentityKey(effectiveMeta.revision),
              expectedBoundaryDigest: effectiveMeta.boundaryDigest,
              signal: options.signal,
              onProgress: options.onProgress,
            });
            const next: UsageIndexMeta = {
              schemaVersion: USAGE_INDEX_SCHEMA_VERSION,
              revision: ingest.revision,
              indexedOffset: ingest.processedThroughBytes,
              boundaryDigest: ingest.processedThroughDigest,
              filterIndexedRows: effectiveMeta.filterIndexedRows + ingest.filterInsertedRows,
              historyIndexedRows: effectiveMeta.historyIndexedRows + ingest.historyInsertedRows,
              invalidRows: effectiveMeta.invalidRows - (effectiveMeta.tornSuffix === "invalid" ? 1 : 0) + ingest.invalidRows,
              oversizedRows: effectiveMeta.oversizedRows - (effectiveMeta.tornSuffix === "oversized" ? 1 : 0) + ingest.oversizedRows,
              tornSuffix: ingest.tornSuffix,
              minTimestamp: earlier(effectiveMeta.minTimestamp, ingest.minTimestamp),
              maxTimestamp: later(effectiveMeta.maxTimestamp, ingest.maxTimestamp),
              builtAtMs: Date.now(),
              lastError: ingest.historyInsertedRows > 0 || ingest.filterInsertedRows > 0 ? "" : effectiveMeta.lastError,
            };
            withUsageIndexWriteTx(db, () => writeUsageIndexMeta(db, next));
            hardenUsageIndexSidecars(targetPath);
            return next;
          } catch (error) {
            if (error instanceof UsageLedgerRebuildRequiredError || isUsageIndexCorruptError(error)) {
              needsRebuildReason = error instanceof UsageLedgerRebuildRequiredError ? error.reason : "corrupt";
            } else {
              throw error;
            }
          }
        }
      }
    }
  } finally {
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* close still runs */ }
    db.close();
  }

  return rebuildUsageIndex({ ...options, configDir, dbPath: targetPath, ledgerPath, reason: needsRebuildReason ?? "rebuild" });
}
