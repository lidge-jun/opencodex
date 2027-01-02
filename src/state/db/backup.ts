import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { assertPrivateSqliteEntryOrMissing } from "../../lib/private-sqlite-path";
import { readSqliteWithoutWriting } from "../sqlite-version-probe";
import {
  OCX_APPLICATION_ID,
  OcxDbBackupError,
  readVersionOnConnection,
  type OcxDbHandle,
} from "./connection";

let backupSequence = 0;

export interface OcxDbBackupOptions {
  readonly backupDir?: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly reason?: string;
  readonly nowUnixMs?: number;
  readonly afterVacuumHook?: (stagedPath: string) => void;
}

export interface OcxDbBackupReceipt {
  readonly path: string;
  readonly sha256: string;
  readonly byteLen: number;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly reason: string | null;
  readonly quickCheckOk: boolean;
}

export function formatBackupTimestamp(unixMs: number): string {
  const date = new Date(Math.max(0, unixMs));
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const mo = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const h = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const s = String(date.getUTCSeconds()).padStart(2, "0");
  const ms = String(date.getUTCMilliseconds()).padStart(3, "0");
  return `${y}${mo}${d}T${h}${mi}${s}-${ms}Z`;
}

export function syncFilePath(path: string): void {
  // Windows FlushFileBuffers requires GENERIC_WRITE, so open read+write for fsync.
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function syncDirectoryPath(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function verifyStagedBackup(
  stagedPath: string,
  expectedUserVersion: number,
  expectedApplicationId: number,
): void {
  readSqliteWithoutWriting(stagedPath, reader => {
    const rows = reader
      .query<{ quick_check: string }, []>("PRAGMA quick_check")
      .all()
      .map(row => row.quick_check);
    if (rows.length !== 1 || rows[0] !== "ok") {
      throw new OcxDbBackupError(`backup PRAGMA quick_check failed: ${JSON.stringify(rows)}`);
    }
    const state = readVersionOnConnection(reader);
    if (state.userVersion !== expectedUserVersion) {
      throw new OcxDbBackupError(
        `backup user_version ${state.userVersion} does not match source ${expectedUserVersion}`,
      );
    }
    const expectedApp = expectedApplicationId === 0 ? OCX_APPLICATION_ID : expectedApplicationId;
    if ((expectedApplicationId !== 0 || expectedUserVersion >= 1) && state.applicationId !== expectedApp) {
      throw new OcxDbBackupError(
        `backup application_id ${state.applicationId} does not match expected ${expectedApp}`,
      );
    }
  });
}

export function sanitizeBackupReason(reason: string | undefined): string | null {
  if (reason === undefined) return null;
  const cleaned = reason
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!cleaned) {
    throw new OcxDbBackupError(`invalid backup reason: ${JSON.stringify(reason)}`);
  }
  return cleaned;
}

export function ensurePrivateBackupDir(backupDir: string): void {
  try {
    const parent = join(backupDir, "..");
    const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
    if (parentInfo?.isSymbolicLink()) {
      throw new OcxDbBackupError("refusing symbolic link at backup parent directory");
    }
    const existing = lstatSync(backupDir, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) {
      throw new OcxDbBackupError("refusing symbolic link at backup directory");
    }
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const after = lstatSync(backupDir);
    if (after.isSymbolicLink() || !after.isDirectory()) {
      throw new OcxDbBackupError("refusing non-directory or symbolic link at backup directory");
    }
    if (process.platform !== "win32") chmodSync(backupDir, 0o700);
  } catch (error) {
    if (error instanceof OcxDbBackupError) throw error;
    throw new OcxDbBackupError(`cannot create backup directory: ${String(error)}`);
  }
}

export function createVerifiedOcxDbBackup(
  handle: OcxDbHandle,
  options: OcxDbBackupOptions,
): OcxDbBackupReceipt {
  const backupDir = options.backupDir ?? handle.backupDir;
  ensurePrivateBackupDir(backupDir);
  const reason = sanitizeBackupReason(options.reason);

  backupSequence += 1;
  const stamp = formatBackupTimestamp(options.nowUnixMs ?? Date.now());
  const stem = reason
    ? `ocx.${reason}.v${options.fromVersion}.${stamp}.${process.pid}.${backupSequence}`
    : `ocx.v${options.fromVersion}-to-v${options.toVersion}.${stamp}.${process.pid}.${backupSequence}`;
  const stagedPath = join(backupDir, `.${stem}.sqlite.tmp`);
  const finalPath = join(backupDir, `${stem}.sqlite`);

  const sourceState = readVersionOnConnection(handle.db);
  try {
    assertPrivateSqliteEntryOrMissing(stagedPath);
    handle.db.query("VACUUM INTO ?1").run(stagedPath);
    if (process.platform !== "win32") chmodSync(stagedPath, 0o600);
    options.afterVacuumHook?.(stagedPath);
    verifyStagedBackup(stagedPath, options.fromVersion, sourceState.applicationId);
    syncFilePath(stagedPath);
    const bytes = readFileSync(stagedPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const byteLen = statSync(stagedPath).size;
    renameSync(stagedPath, finalPath);
    syncDirectoryPath(backupDir);
    return {
      path: finalPath,
      sha256,
      byteLen,
      fromVersion: options.fromVersion,
      toVersion: options.toVersion,
      reason,
      quickCheckOk: true,
    };
  } catch (error) {
    try {
      rmSync(stagedPath, { force: true });
    } catch {
      // Best-effort cleanup of staged temporary backup.
    }
    if (error instanceof OcxDbBackupError) throw error;
    throw new OcxDbBackupError(`pre-migration backup failed: ${String(error)}`);
  }
}
