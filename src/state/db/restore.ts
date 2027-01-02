import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
} from "../../lib/private-sqlite-path";
import {
  createVerifiedOcxDbBackup,
  ensurePrivateBackupDir,
  formatBackupTimestamp,
  syncDirectoryPath,
  syncFilePath,
  verifyStagedBackup,
  type OcxDbBackupReceipt,
} from "./backup";
import {
  OCX_CURRENT_SCHEMA_VERSION,
  OcxDbBackupError,
  assertOcxDbVersionSupported,
  readVersionOnConnection,
  withWriteTransaction,
  type OcxDbEngine,
} from "./connection";
import { ocxDbBackupDirForHome, openOcxDb, probeOcxDbVersion } from "./open";
import { markOutboxDirtyForRestoreOnDb } from "./outbox";
import { verifyOcxDbPath } from "./verify";

let restoreSequence = 0;

export interface OcxDbRestoreOptions {
  readonly dbPath: string;
  readonly backupPath: string;
  readonly backupDir?: string;
  readonly engine?: OcxDbEngine;
  readonly nowUnixMs?: number;
  readonly supportedVersion?: number;
}

export interface OcxDbRestoreReceipt {
  readonly restoredFrom: string;
  readonly dbPath: string;
  readonly preRestoreBackup: OcxDbBackupReceipt | null;
  readonly markedDirtyStores: readonly string[];
  readonly markedDirtyOutboxIds: readonly number[];
  readonly verified: boolean;
}

function capturePreRestoreSnapshot(
  dbPath: string,
  backupDir: string,
  nowUnixMs: number,
  supportedVersion: number,
): OcxDbBackupReceipt | null {
  const liveSize = statSync(dbPath, { throwIfNoEntry: false })?.size;
  if (!liveSize) return null;
  ensurePrivateBackupDir(backupDir);
  try {
    const live = openOcxDb({
      path: dbPath,
      backupDir,
      autoMigrate: false,
      supportedVersion,
    });
    try {
      const state = readVersionOnConnection(live.db);
      return createVerifiedOcxDbBackup(live, {
        backupDir,
        fromVersion: state.userVersion,
        toVersion: state.userVersion,
        reason: "pre-restore",
        nowUnixMs,
      });
    } finally {
      live.close();
    }
  } catch {
    restoreSequence += 1;
    const stamp = formatBackupTimestamp(nowUnixMs);
    const stem = `ocx.pre-restore-raw.${stamp}.${process.pid}.${restoreSequence}`;
    const stagedPath = join(backupDir, `.${stem}.sqlite.tmp`);
    const finalPath = join(backupDir, `${stem}.sqlite`);
    copyFileSync(dbPath, stagedPath);
    if (process.platform !== "win32") chmodSync(stagedPath, 0o600);
    syncFilePath(stagedPath);
    const bytes = readFileSync(stagedPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    renameSync(stagedPath, finalPath);
    const liveWal = `${dbPath}-wal`;
    if (existsSync(liveWal)) {
      const walCopy = `${finalPath}-wal`;
      copyFileSync(liveWal, walCopy);
      if (process.platform !== "win32") chmodSync(walCopy, 0o600);
      syncFilePath(walCopy);
    }
    syncDirectoryPath(backupDir);
    return {
      path: finalPath,
      sha256,
      byteLen: bytes.byteLength,
      fromVersion: 0,
      toVersion: 0,
      reason: "pre-restore-raw",
      quickCheckOk: false,
    };
  }
}

function swapStagedDatabaseAtomically(stagedPath: string, dbPath: string): void {
  const dbParent = dirname(dbPath);
  const sidecars = ["-wal", "-shm", "-journal"].map(suffix => ({
    live: `${dbPath}${suffix}`,
    saved: `${stagedPath}.prev${suffix}`,
    moved: false,
  }));

  try {
    for (const sidecar of sidecars) {
      if (existsSync(sidecar.live)) {
        renameSync(sidecar.live, sidecar.saved);
        sidecar.moved = true;
      }
    }
    renameSync(stagedPath, dbPath);
    syncDirectoryPath(dbParent);
  } catch (error) {
    for (const sidecar of sidecars) {
      if (sidecar.moved && existsSync(sidecar.saved)) {
        try {
          renameSync(sidecar.saved, sidecar.live);
        } catch {
          // Best-effort rollback of sidecar.
        }
      }
    }
    throw error;
  }

  for (const sidecar of sidecars) {
    if (sidecar.moved) rmSync(sidecar.saved, { force: true });
  }
}

export function restoreBackup(options: OcxDbRestoreOptions): OcxDbRestoreReceipt {
  const supportedVersion = options.supportedVersion ?? OCX_CURRENT_SCHEMA_VERSION;
  const nowUnixMs = options.nowUnixMs ?? Date.now();
  const engine: OcxDbEngine = options.engine ?? "ts";
  const backupDir = options.backupDir ?? ocxDbBackupDirForHome(dirname(options.dbPath));

  if (resolve(options.backupPath) === resolve(options.dbPath)) {
    throw new OcxDbBackupError("refusing to restore ocx.db from itself");
  }

  assertPrivateSqliteEntryOrMissing(options.backupPath);
  assertPrivateSqliteSidecars(options.backupPath);
  assertPrivateSqliteEntryOrMissing(options.dbPath);
  assertPrivateSqliteSidecars(options.dbPath);

  let probe: ReturnType<typeof probeOcxDbVersion>;
  let report: ReturnType<typeof verifyOcxDbPath>;
  try {
    probe = probeOcxDbVersion(options.backupPath);
    if (probe.kind !== "existing") {
      throw new OcxDbBackupError(`backup file is missing or empty: ${options.backupPath}`);
    }
    assertOcxDbVersionSupported(probe.state, supportedVersion);
    report = verifyOcxDbPath(options.backupPath);
  } catch (error) {
    if (error instanceof OcxDbBackupError) throw error;
    throw new OcxDbBackupError(
      `backup verification failed before restore: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!report.ok) {
    throw new OcxDbBackupError(
      `backup verification failed before restore: ${report.issues.join("; ")}`,
    );
  }

  const preRestoreBackup = capturePreRestoreSnapshot(
    options.dbPath,
    backupDir,
    nowUnixMs,
    supportedVersion,
  );

  const dbParent = dirname(options.dbPath);
  if (dbParent !== "." && dbParent !== "") {
    const parentInfo = lstatSync(dbParent, { throwIfNoEntry: false });
    if (parentInfo?.isSymbolicLink()) {
      throw new OcxDbBackupError(`refusing symbolic link at database directory: ${dbParent}`);
    }
    mkdirSync(dbParent, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dbParent, 0o700);
  }

  restoreSequence += 1;
  const restoreStem = `ocx.restore.${process.pid}.${restoreSequence}`;
  const stagedPath = join(dbParent, `.${restoreStem}.sqlite.tmp`);
  try {
    assertPrivateSqliteEntryOrMissing(stagedPath);
    copyFileSync(options.backupPath, stagedPath);
    if (process.platform !== "win32") chmodSync(stagedPath, 0o600);
    verifyStagedBackup(stagedPath, report.userVersion, report.applicationId);
    syncFilePath(stagedPath);
    swapStagedDatabaseAtomically(stagedPath, options.dbPath);
  } catch (error) {
    try {
      rmSync(stagedPath, { force: true });
    } catch {
      // Best-effort cleanup of staged restore file.
    }
    if (error instanceof OcxDbBackupError) throw error;
    throw new OcxDbBackupError(`restore swap failed: ${String(error)}`);
  }

  const restored = openOcxDb({
    path: options.dbPath,
    backupDir,
    autoMigrate: false,
    supportedVersion,
  });
  try {
    const dirty = withWriteTransaction(restored, db => {
      const marked = markOutboxDirtyForRestoreOnDb(db, {
        nowUnixMs,
        engine,
        reason: "post_restore",
      });
      db.query(
        `INSERT INTO ocx_meta (key, value, updated_at_ms)
         VALUES ('last_restore_at_ms', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
      ).run(String(nowUnixMs), nowUnixMs);
      db.query(
        `INSERT INTO ocx_meta (key, value, updated_at_ms)
         VALUES ('last_restore_from', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
      ).run(options.backupPath, nowUnixMs);
      return marked;
    });
    return {
      restoredFrom: options.backupPath,
      dbPath: options.dbPath,
      preRestoreBackup,
      markedDirtyStores: dirty.markedStores,
      markedDirtyOutboxIds: dirty.outboxIds,
      verified: true,
    };
  } finally {
    restored.close();
  }
}
