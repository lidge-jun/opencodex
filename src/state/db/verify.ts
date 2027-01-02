import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
} from "../../lib/private-sqlite-path";
import { readSqliteWithoutWriting } from "../sqlite-version-probe";
import {
  OCX_APPLICATION_ID,
  readVersionOnConnection,
  requiredOcxSchemaTablesForVersion,
  type OcxDbHandle,
} from "./connection";
import { loadOcxMigrations, type OcxMigrationEntry } from "./migrate";

export interface OcxAppliedMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly sha256: string;
  readonly appliedByEngine: string;
}

export interface OcxDbVerifyReport {
  readonly ok: boolean;
  readonly applicationId: number;
  readonly userVersion: number;
  readonly schemaVersion: number | null;
  readonly minReaderVersion: number | null;
  readonly journalMode: string;
  readonly quickCheck: readonly string[];
  readonly tables: readonly string[];
  readonly strictTables: readonly string[];
  readonly migrations: readonly OcxAppliedMigrationRecord[];
  readonly issues: readonly string[];
}

export interface OcxDbVerifyOptions {
  readonly migrations?: readonly OcxMigrationEntry[];
  readonly migrationsDir?: string;
}

function inspectTables(
  db: Database,
): { tables: string[]; strictTables: string[]; withoutRowidTables: string[] } {
  const rows = db
    .query<{ schema: string; name: string; type: string; wr: number; strict: number }, []>("PRAGMA table_list")
    .all();
  const tables: string[] = [];
  const strictTables: string[] = [];
  const withoutRowidTables: string[] = [];
  for (const row of rows) {
    if (row.schema !== "main" || row.type !== "table" || row.name.startsWith("sqlite_")) continue;
    tables.push(row.name);
    if (row.wr === 1) withoutRowidTables.push(row.name);
    if (row.strict === 1) strictTables.push(row.name);
  }
  tables.sort();
  strictTables.sort();
  withoutRowidTables.sort();
  return { tables, strictTables, withoutRowidTables };
}

function readAppliedMigrations(db: Database): OcxAppliedMigrationRecord[] {
  return db
    .query<{ version: number; name: string; sha256: string; applied_by_engine: string }, []>(
      "SELECT version, name, sha256, applied_by_engine FROM schema_migration ORDER BY version ASC",
    )
    .all()
    .map(row => ({
      version: row.version,
      name: row.name,
      sha256: row.sha256,
      appliedByEngine: row.applied_by_engine,
    }));
}

function verifyDatabaseConnection(
  db: Database,
  expectedMigrations: readonly OcxMigrationEntry[],
): OcxDbVerifyReport {
  const issues: string[] = [];
  const state = readVersionOnConnection(db);

  if (state.applicationId !== OCX_APPLICATION_ID) {
    issues.push(`application_id is ${state.applicationId} (expected ${OCX_APPLICATION_ID})`);
  }
  if (state.userVersion < 1) {
    issues.push(`user_version is ${state.userVersion} (expected >= 1)`);
  }
  if (state.metaSchemaVersion !== state.userVersion) {
    issues.push(
      `ocx_meta.schema_version ${state.metaSchemaVersion} disagrees with PRAGMA user_version ${state.userVersion}`,
    );
  }
  if (state.metaMinReaderVersion === null || state.metaMinReaderVersion < 1) {
    issues.push(`ocx_meta.min_reader_version ${state.metaMinReaderVersion} is missing or < 1`);
  }

  const journalMode =
    db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode ?? "";
  const quickCheck = db
    .query<{ quick_check: string }, []>("PRAGMA quick_check")
    .all()
    .map(row => row.quick_check);
  if (quickCheck.length !== 1 || quickCheck[0] !== "ok") {
    issues.push(`PRAGMA quick_check reported: ${JSON.stringify(quickCheck)}`);
  }

  const { tables, strictTables, withoutRowidTables } = inspectTables(db);
  const tableSet = new Set(tables);
  const strictSet = new Set(strictTables);
  const withoutRowidSet = new Set(withoutRowidTables);
  for (const required of requiredOcxSchemaTablesForVersion(state.userVersion)) {
    if (!tableSet.has(required)) {
      issues.push(`missing required table: ${required}`);
    } else if (!strictSet.has(required)) {
      issues.push(`table ${required} is not declared STRICT`);
    }
  }
  if (state.userVersion >= 2 && tableSet.has("hub_target") && !withoutRowidSet.has("hub_target")) {
    issues.push("table hub_target is not declared WITHOUT ROWID");
  }

  const migrations = tableSet.has("schema_migration") ? readAppliedMigrations(db) : [];
  const appliedByVersion = new Map(migrations.map(row => [row.version, row]));

  for (const expected of expectedMigrations) {
    if (expected.version > state.userVersion) continue;
    const applied = appliedByVersion.get(expected.version);
    if (!applied) {
      issues.push(`missing schema_migration ledger row for version ${expected.version}`);
      continue;
    }
    if (applied.sha256 !== expected.sha256) {
      issues.push(`migration ${expected.version} checksum ${applied.sha256} != expected ${expected.sha256}`);
    }
    if (applied.name !== expected.name) {
      issues.push(`migration ${expected.version} name ${applied.name} != expected ${expected.name}`);
    }
  }

  return {
    ok: issues.length === 0,
    applicationId: state.applicationId,
    userVersion: state.userVersion,
    schemaVersion: state.metaSchemaVersion,
    minReaderVersion: state.metaMinReaderVersion,
    journalMode,
    quickCheck,
    tables,
    strictTables,
    migrations,
    issues,
  };
}

export function verifyOcxDb(handle: OcxDbHandle, options: OcxDbVerifyOptions = {}): OcxDbVerifyReport {
  const expected = options.migrations ?? loadOcxMigrations(options.migrationsDir);
  return verifyDatabaseConnection(handle.db, expected);
}

export function verifyOcxDbPath(dbPath: string, options: OcxDbVerifyOptions = {}): OcxDbVerifyReport {
  assertPrivateSqliteEntryOrMissing(dbPath);
  assertPrivateSqliteSidecars(dbPath);
  const size = statSync(dbPath, { throwIfNoEntry: false })?.size;
  if (!size) throw new Error(`ocx.db does not exist at ${dbPath}`);
  const expected = options.migrations ?? loadOcxMigrations(options.migrationsDir);
  return readSqliteWithoutWriting(dbPath, db => verifyDatabaseConnection(db, expected));
}
