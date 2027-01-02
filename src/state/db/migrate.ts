import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { createVerifiedOcxDbBackup, type OcxDbBackupReceipt } from "./backup";
import {
  OCX_APPLICATION_ID,
  OCX_CURRENT_SCHEMA_VERSION,
  OCX_MIN_READER_VERSION,
  OcxDbMigrationChecksumError,
  OcxDbReadOnlyError,
  assertOcxDbVersionSupported,
  markHandleRefused,
  raiseHandleSupportedVersion,
  readVersionOnConnection,
  runImmediateWrite,
  type OcxDbEngine,
  type OcxDbHandle,
} from "./connection";

export interface OcxMigrationManifestEntry {
  readonly version: number;
  readonly name: string;
  readonly file: string;
  readonly sha256: string;
}

export interface OcxMigrationManifest {
  readonly manifestVersion: number;
  readonly database: string;
  readonly applicationId: number;
  readonly currentSchemaVersion: number;
  readonly minReaderVersion: number;
  readonly migrations: readonly OcxMigrationManifestEntry[];
}

export interface OcxMigrationEntry extends OcxMigrationManifestEntry {
  readonly sql: string;
}

export interface OcxMigrationOptions {
  readonly engine?: OcxDbEngine;
  readonly appVersion?: string;
  readonly homeId?: string;
  readonly nowUnixMs?: number;
  readonly migrations?: readonly OcxMigrationEntry[];
  readonly migrationsDir?: string;
  readonly afterBackupVacuumHook?: (stagedPath: string) => void;
}

export interface OcxMigrationOutcome {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly appliedVersions: readonly number[];
  readonly backup: OcxDbBackupReceipt | null;
}

export function defaultOcxMigrationsDir(): string {
  return resolve(import.meta.dir, "..", "..", "..", "native", "ocx-store", "migrations", "ocx");
}

export function sha256LfNormalized(text: string): string {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n"), "utf8").digest("hex");
}

export function loadOcxMigrationManifest(migrationsDir = defaultOcxMigrationsDir()): OcxMigrationManifest {
  const raw = readFileSync(join(migrationsDir, "manifest.json"), "utf8");
  const parsed = JSON.parse(raw) as Partial<OcxMigrationManifest>;
  if (
    !parsed
    || parsed.manifestVersion !== 1
    || parsed.database !== "ocx"
    || parsed.applicationId !== OCX_APPLICATION_ID
    || parsed.currentSchemaVersion !== OCX_CURRENT_SCHEMA_VERSION
    || !Array.isArray(parsed.migrations)
  ) {
    throw new Error("invalid ocx migration manifest");
  }
  return parsed as OcxMigrationManifest;
}

export function validateOcxMigrations(entries: readonly OcxMigrationEntry[]): void {
  let previous = 0;
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.version) || entry.version <= previous) {
      throw new Error(`migrations must be strictly ascending: ${entry.version} after ${previous}`);
    }
    const actual = sha256LfNormalized(entry.sql);
    if (actual !== entry.sha256) {
      throw new OcxDbMigrationChecksumError(entry.version, entry.name, entry.sha256, actual);
    }
    previous = entry.version;
  }
}

export function loadOcxMigrations(migrationsDir = defaultOcxMigrationsDir()): readonly OcxMigrationEntry[] {
  const manifest = loadOcxMigrationManifest(migrationsDir);
  const entries = manifest.migrations.map(item => ({
    ...item,
    sql: readFileSync(join(migrationsDir, item.file), "utf8"),
  }));
  validateOcxMigrations(entries);
  return entries;
}

function upsertMeta(db: Database, key: string, value: string, updatedAtMs: number): void {
  db.query(
    `INSERT INTO ocx_meta (key, value, updated_at_ms)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
  ).run(key, value, updatedAtMs);
}

function insertMetaIfAbsent(db: Database, key: string, value: string, updatedAtMs: number): void {
  db.query(
    `INSERT OR IGNORE INTO ocx_meta (key, value, updated_at_ms)
     VALUES (?1, ?2, ?3)`,
  ).run(key, value, updatedAtMs);
}

function applySingleMigration(
  db: Database,
  entry: OcxMigrationEntry,
  engine: OcxDbEngine,
  appVersion: string,
  homeId: string | undefined,
  appliedAtMs: number,
  backupPath: string | null,
): void {
  db.exec(entry.sql.replaceAll("\r\n", "\n"));
  upsertMeta(db, "schema_version", String(entry.version), appliedAtMs);
  upsertMeta(db, "min_reader_version", String(OCX_MIN_READER_VERSION), appliedAtMs);
  upsertMeta(db, "application_id", String(OCX_APPLICATION_ID), appliedAtMs);
  insertMetaIfAbsent(db, "created_at_ms", String(appliedAtMs), appliedAtMs);
  insertMetaIfAbsent(db, "created_by_engine", engine, appliedAtMs);
  upsertMeta(db, "updated_at_ms", String(appliedAtMs), appliedAtMs);
  upsertMeta(db, "updated_by_engine", engine, appliedAtMs);
  if (homeId !== undefined) {
    insertMetaIfAbsent(db, "home_id", homeId, appliedAtMs);
  }
  db.query(
    `INSERT INTO schema_migration
       (version, name, sha256, applied_at_ms, applied_by_engine, app_version, backup_path)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  ).run(entry.version, entry.name, entry.sha256, appliedAtMs, engine, appVersion, backupPath);
  db.exec(`PRAGMA user_version = ${entry.version};`);
}

export function migrateOcxDb(handle: OcxDbHandle, options: OcxMigrationOptions = {}): OcxMigrationOutcome {
  if (handle.readOnly) {
    throw new OcxDbReadOnlyError();
  }
  const migrations = options.migrations ?? loadOcxMigrations(options.migrationsDir);
  validateOcxMigrations(migrations);

  const targetVersion = migrations.at(-1)?.version ?? 0;
  let initialFromVersion = 0;
  try {
    const state = readVersionOnConnection(handle.db);
    assertOcxDbVersionSupported(state, targetVersion);
    initialFromVersion = state.userVersion;
  } catch (error) {
    markHandleRefused(handle);
    throw error;
  }

  if (initialFromVersion === targetVersion) {
    raiseHandleSupportedVersion(handle, targetVersion);
    return { fromVersion: initialFromVersion, toVersion: targetVersion, appliedVersions: [], backup: null };
  }

  let backupHook = options.afterBackupVacuumHook;
  const takeBackup = (fromVer: number): OcxDbBackupReceipt => {
    const hook = backupHook;
    backupHook = undefined;
    return createVerifiedOcxDbBackup(handle, {
      fromVersion: fromVer,
      toVersion: targetVersion,
      nowUnixMs: options.nowUnixMs,
      afterVacuumHook: hook,
    });
  };

  let backup: OcxDbBackupReceipt | null = null;
  let backupTakenForVersion: number | null = null;
  if (initialFromVersion > 0) {
    backup = takeBackup(initialFromVersion);
    backupTakenForVersion = initialFromVersion;
  }

  const engine: OcxDbEngine = options.engine ?? "ts";
  const appVersion = options.appVersion ?? "0.0.0";
  const appliedAtMs = options.nowUnixMs ?? Date.now();
  const appliedVersions: number[] = [];
  let expectedVersion = initialFromVersion;

  for (const entry of migrations) {
    if (entry.version <= initialFromVersion) continue;
    while (true) {
      const outcome = runImmediateWrite(handle, targetVersion, (db, current) => {
        if (current.userVersion >= entry.version) {
          return { kind: "skip" as const, observedVersion: current.userVersion };
        }
        if (
          current.userVersion > 0
          && current.userVersion > expectedVersion
          && (backupTakenForVersion === null || backupTakenForVersion < current.userVersion)
        ) {
          return { kind: "needs-backup" as const, fromVer: current.userVersion };
        }
        applySingleMigration(db, entry, engine, appVersion, options.homeId, appliedAtMs, backup?.path ?? null);
        return { kind: "applied" as const };
      });
      if (outcome.kind === "needs-backup") {
        backup = takeBackup(outcome.fromVer);
        backupTakenForVersion = outcome.fromVer;
        expectedVersion = outcome.fromVer;
        continue;
      }
      if (outcome.kind === "skip") {
        raiseHandleSupportedVersion(handle, outcome.observedVersion);
      } else {
        raiseHandleSupportedVersion(handle, entry.version);
        expectedVersion = entry.version;
        appliedVersions.push(entry.version);
      }
      break;
    }
  }

  return { fromVersion: initialFromVersion, toVersion: targetVersion, appliedVersions, backup };
}
