import type { Database } from "bun:sqlite";
import { StateStoreForwardFormatError } from "../format-guard";
import { closeWithoutCheckpoint } from "../sqlite-version-probe";

export const OCX_DB_FILENAME = "ocx.db";
export const OCX_APPLICATION_ID = 1329813572;
export const OCX_CURRENT_SCHEMA_VERSION = 2;
export const OCX_MIN_READER_VERSION = 1;
const OCX_BUSY_TIMEOUT_MS = 5000;

export const OCX_SCHEMA_V1_TABLES = [
  "cache_doc",
  "ocx_meta",
  "outbox",
  "schema_migration",
  "state_doc",
  "store_conflict",
  "store_file",
  "store_state",
] as const;

export const OCX_SCHEMA_TABLES = [
  "cache_doc",
  "hub_item",
  "hub_target",
  "ocx_meta",
  "outbox",
  "schema_migration",
  "state_doc",
  "store_conflict",
  "store_file",
  "store_state",
] as const;

export function requiredOcxSchemaTablesForVersion(userVersion: number): readonly string[] {
  return userVersion >= 2 ? OCX_SCHEMA_TABLES : OCX_SCHEMA_V1_TABLES;
}

export type OcxDbEngine = "ts" | "rust";
export type OcxStorePhase = "legacy" | "shadow" | "dual_write" | "sqlite_primary" | "sqlite_only";

export interface OcxDbVersionState {
  readonly applicationId: number;
  readonly userVersion: number;
  readonly hasSchemaObjects: boolean;
  readonly metaSchemaVersion: number | null;
  readonly metaMinReaderVersion: number | null;
}

export class OcxDbForeignDatabaseError extends Error {
  readonly code = "OCX_DB_FOREIGN_DATABASE";
  constructor(
    readonly foundApplicationId: number,
    readonly expectedApplicationId: number,
  ) {
    super(
      `ocx.db has unexpected application_id ${foundApplicationId} (expected ${expectedApplicationId}); left unchanged`,
    );
    this.name = "OcxDbForeignDatabaseError";
  }
}

export class OcxDbMigrationChecksumError extends Error {
  readonly code = "OCX_DB_MIGRATION_CHECKSUM";
  constructor(
    readonly version: number,
    readonly migrationName: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`migration ${version} (${migrationName}) SHA-256 mismatch: expected ${expected}, actual ${actual}`);
    this.name = "OcxDbMigrationChecksumError";
  }
}

export class OcxDbBackupError extends Error {
  readonly code = "OCX_DB_BACKUP_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "OcxDbBackupError";
  }
}

export class OcxDbReadOnlyError extends Error {
  readonly code = "OCX_DB_READ_ONLY";
  constructor() {
    super("write operation rejected on read-only ocx.db connection");
    this.name = "OcxDbReadOnlyError";
  }
}

export interface OcxDbHandle {
  readonly db: Database;
  readonly path: string;
  readonly backupDir: string;
  readonly readOnly: boolean;
  readonly supportedVersion: number;
  close(): void;
  closeWithoutCheckpoint(): void;
}

interface HandleInternalState {
  closed: boolean;
  refused: boolean;
  supportedVersion: number;
}

const handleStates = new WeakMap<OcxDbHandle, HandleInternalState>();
const openWritableHandles = new Set<OcxDbHandle>();
let exitGuardRegistered = false;

function registerExitGuard(): void {
  if (exitGuardRegistered) return;
  exitGuardRegistered = true;
  process.once("exit", () => {
    for (const handle of [...openWritableHandles]) {
      try {
        handle.close();
      } catch {
        handle.closeWithoutCheckpoint();
      }
    }
  });
}

export function raiseHandleSupportedVersion(handle: OcxDbHandle, version: number): void {
  const state = handleStates.get(handle);
  if (state && version > state.supportedVersion) state.supportedVersion = version;
}

export function markHandleRefused(handle: OcxDbHandle): void {
  const state = handleStates.get(handle);
  if (state) state.refused = true;
}

function needsCheckpointGuard(db: Database, state: HandleInternalState): boolean {
  if (state.refused) return true;
  try {
    assertOcxDbVersionSupported(readVersionOnConnection(db), state.supportedVersion);
    return false;
  } catch {
    return true;
  }
}

export function createOcxDbHandle(
  db: Database,
  path: string,
  backupDir: string,
  readOnly: boolean,
  supportedVersion: number,
): OcxDbHandle {
  const state: HandleInternalState = { closed: false, refused: false, supportedVersion };
  const handle: OcxDbHandle = {
    db,
    path,
    backupDir,
    readOnly,
    get supportedVersion(): number {
      return state.supportedVersion;
    },
    close(): void {
      if (state.closed) return;
      state.closed = true;
      openWritableHandles.delete(handle);
      if (!readOnly && needsCheckpointGuard(db, state)) {
        closeWithoutCheckpoint(db, path);
        return;
      }
      db.close();
    },
    closeWithoutCheckpoint(): void {
      if (state.closed) return;
      state.closed = true;
      state.refused = true;
      openWritableHandles.delete(handle);
      closeWithoutCheckpoint(db, path);
    },
  };
  handleStates.set(handle, state);
  if (!readOnly) {
    openWritableHandles.add(handle);
    registerExitGuard();
  }
  return handle;
}

export function configureOcxDbConnection(db: Database, readOnly: boolean): void {
  db.exec(`PRAGMA busy_timeout = ${OCX_BUSY_TIMEOUT_MS};`);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA temp_store = MEMORY;");
  if (!readOnly) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
}

function parseMetaInteger(key: string, value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`ocx_meta.${key} is not a valid integer: ${value}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`ocx_meta.${key} is out of safe integer range: ${value}`);
  }
  return parsed;
}

export function readVersionOnConnection(db: Database): OcxDbVersionState {
  const appRow = db.query<{ application_id: number }, []>("PRAGMA application_id").get();
  const userRow = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  const applicationId = appRow?.application_id ?? 0;
  const userVersion = userRow?.user_version ?? 0;

  const hasSchemaObjects =
    db.query<{ found: number }, []>("SELECT 1 AS found FROM sqlite_master LIMIT 1").get() !== null;

  const hasMeta = db
    .query<{ found: number }, []>(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'ocx_meta' LIMIT 1",
    )
    .get();

  let metaSchemaVersion: number | null = null;
  let metaMinReaderVersion: number | null = null;
  if (hasMeta) {
    const schemaRow = db
      .query<{ value: string }, [string]>("SELECT value FROM ocx_meta WHERE key = ?1")
      .get("schema_version");
    const minReaderRow = db
      .query<{ value: string }, [string]>("SELECT value FROM ocx_meta WHERE key = ?1")
      .get("min_reader_version");
    metaSchemaVersion = parseMetaInteger("schema_version", schemaRow?.value);
    metaMinReaderVersion = parseMetaInteger("min_reader_version", minReaderRow?.value);
  }

  return {
    applicationId,
    userVersion,
    hasSchemaObjects,
    metaSchemaVersion,
    metaMinReaderVersion,
  };
}

export function assertOcxDbVersionSupported(
  state: OcxDbVersionState,
  supportedVersion = OCX_CURRENT_SCHEMA_VERSION,
): void {
  const uninitializedEmpty =
    state.applicationId === 0 && state.userVersion === 0 && !state.hasSchemaObjects;
  if (!uninitializedEmpty && state.applicationId !== OCX_APPLICATION_ID) {
    throw new OcxDbForeignDatabaseError(state.applicationId, OCX_APPLICATION_ID);
  }
  const effectiveSchema =
    state.metaSchemaVersion === null
      ? state.userVersion
      : Math.max(state.userVersion, state.metaSchemaVersion);
  const minReader = state.metaMinReaderVersion ?? 0;
  if (effectiveSchema > supportedVersion || minReader > supportedVersion) {
    const found = Math.max(effectiveSchema, minReader);
    throw new StateStoreForwardFormatError("ocx-db", found, supportedVersion);
  }
}

export function runImmediateWrite<T>(
  handle: OcxDbHandle,
  supportedVersion: number,
  fn: (db: Database, state: OcxDbVersionState) => T,
): T {
  if (handle.readOnly) {
    throw new OcxDbReadOnlyError();
  }
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    let state: OcxDbVersionState;
    try {
      state = readVersionOnConnection(handle.db);
      assertOcxDbVersionSupported(state, supportedVersion);
    } catch (error) {
      markHandleRefused(handle);
      throw error;
    }
    const result = fn(handle.db, state);
    handle.db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      handle.db.exec("ROLLBACK");
    } catch {
      // Preserve the original failure when SQLite already aborted the transaction.
    }
    throw error;
  }
}

export function withWriteTransaction<T>(handle: OcxDbHandle, fn: (db: Database) => T): T {
  return runImmediateWrite(handle, handle.supportedVersion, db => fn(db));
}
