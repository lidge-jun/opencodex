import { constants as sqliteConstants, Database } from "bun:sqlite";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
  preparePrivateSqliteDatabase,
} from "../../lib/private-sqlite-path";
import {
  closeWithoutCheckpoint,
  readSqliteWithoutWriting,
  reserveReaderDescriptors,
  sqliteFileUri,
} from "../sqlite-version-probe";
import {
  OCX_CURRENT_SCHEMA_VERSION,
  OCX_DB_FILENAME,
  assertOcxDbVersionSupported,
  configureOcxDbConnection,
  createOcxDbHandle,
  readVersionOnConnection,
  type OcxDbEngine,
  type OcxDbHandle,
  type OcxDbVersionState,
} from "./connection";
import { migrateOcxDb, type OcxMigrationEntry } from "./migrate";

const READ_ONLY_URI = sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI;

export interface OcxDbOpenOptions {
  readonly path: string;
  readonly backupDir?: string;
  readonly readOnly?: boolean;
  readonly autoMigrate?: boolean;
  readonly supportedVersion?: number;
  readonly engine?: OcxDbEngine;
  readonly appVersion?: string;
  readonly homeId?: string;
  readonly migrations?: readonly OcxMigrationEntry[];
  readonly migrationsDir?: string;
}

export type OcxDbVersionProbe =
  | { readonly kind: "missing-or-empty" }
  | { readonly kind: "existing"; readonly state: OcxDbVersionState };

export function ocxDbPathForHome(homeDir: string): string {
  return join(homeDir, OCX_DB_FILENAME);
}

export function ocxDbBackupDirForHome(homeDir: string): string {
  return join(homeDir, "backups", "db");
}

function fileSizeOrMissing(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.size;
}

export function probeOcxDbVersion(dbPath: string): OcxDbVersionProbe {
  assertPrivateSqliteEntryOrMissing(dbPath);
  assertPrivateSqliteSidecars(dbPath);
  const size = fileSizeOrMissing(dbPath);
  if (!size) return { kind: "missing-or-empty" };
  const state = readSqliteWithoutWriting(dbPath, readVersionOnConnection);
  return { kind: "existing", state };
}

export function openOcxDb(options: OcxDbOpenOptions): OcxDbHandle {
  const supportedVersion = options.supportedVersion ?? OCX_CURRENT_SCHEMA_VERSION;
  const readOnly = options.readOnly ?? false;
  const backupDir = options.backupDir ?? ocxDbBackupDirForHome(dirname(options.path));

  reserveReaderDescriptors();
  const probe = probeOcxDbVersion(options.path);
  if (probe.kind === "existing") {
    assertOcxDbVersionSupported(probe.state, supportedVersion);
  }

  if (readOnly) {
    if (probe.kind === "missing-or-empty") {
      throw new Error(`ocx.db does not exist at ${options.path}`);
    }
    const db = new Database(sqliteFileUri(options.path) + "?mode=ro", READ_ONLY_URI);
    try {
      configureOcxDbConnection(db, true);
      assertOcxDbVersionSupported(readVersionOnConnection(db), supportedVersion);
      return createOcxDbHandle(db, options.path, backupDir, true, supportedVersion);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  const parent = dirname(options.path);
  if (parent !== "." && parent !== "") {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(parent, 0o700);
  }
  preparePrivateSqliteDatabase(options.path);

  const db = new Database(options.path);

  try {
    assertOcxDbVersionSupported(readVersionOnConnection(db), supportedVersion);
    if (process.platform !== "win32") chmodSync(options.path, 0o600);
    configureOcxDbConnection(db, false);
  } catch (error) {
    closeWithoutCheckpoint(db, options.path);
    throw error;
  }

  const handle = createOcxDbHandle(db, options.path, backupDir, false, supportedVersion);
  if (options.autoMigrate !== false) {
    try {
      migrateOcxDb(handle, {
        engine: options.engine ?? "ts",
        appVersion: options.appVersion,
        homeId: options.homeId,
        migrations: options.migrations,
        migrationsDir: options.migrationsDir,
      });
    } catch (error) {
      handle.closeWithoutCheckpoint();
      throw error;
    }
  }

  return handle;
}
