import { constants as sqliteConstants, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
  preparePrivateSqliteDatabase,
  SQLITE_SIDECAR_SUFFIXES,
} from "../../lib/private-sqlite-path";
import { hardenSecretPath } from "../../lib/windows-secret-acl";
import { openUsageLedger, type UsageLogRevision } from "../ledger-file";

export const USAGE_INDEX_SCHEMA_VERSION = 1;
export const USAGE_INDEX_DB_FILENAME = "usage-index.sqlite";
const USAGE_INDEX_BUSY_TIMEOUT_MS = 250;
const USAGE_INDEX_RETAINED_WAL_LIMIT_BYTES = 4 * 1024 * 1024;
const USAGE_INDEX_POST_BULK_MARKER = "-- POST_BULK_INDEXES";

const USAGE_INDEX_META_KEYS = {
  schemaVersion: "schema_version",
  sourcePath: "source_path",
  sourceDev: "source_dev",
  sourceIno: "source_ino",
  sourceBirthtimeMs: "source_birthtime_ms",
  sourceSize: "source_size",
  sourceMtimeMs: "source_mtime_ms",
  sourceCtimeMs: "source_ctime_ms",
  indexedOffset: "indexed_offset",
  boundaryDigest: "boundary_digest",
  filterIndexedRows: "filter_indexed_rows",
  historyIndexedRows: "history_indexed_rows",
  invalidRows: "invalid_rows",
  oversizedRows: "oversized_rows",
  tornSuffix: "torn_suffix",
  minTimestamp: "min_timestamp",
  maxTimestamp: "max_timestamp",
  builtAtMs: "built_at_ms",
  lastError: "last_error",
  lastReadDay: "last_read_day",
} as const;

export type UsageIndexTornSuffix = "none" | "invalid" | "oversized" | "unknown";

export interface UsageIndexMeta {
  schemaVersion: number;
  revision: UsageLogRevision | null;
  indexedOffset: number;
  boundaryDigest: string;
  filterIndexedRows: number;
  historyIndexedRows: number;
  invalidRows: number;
  oversizedRows: number;
  tornSuffix: UsageIndexTornSuffix;
  minTimestamp: number | null;
  maxTimestamp: number | null;
  builtAtMs: number;
  lastError: string;
}

export interface UsageIndexMigration {
  schemaVersion: number;
  preBulkSql: string;
  postBulkIndexSql: string;
  fullSql: string;
  sha256: string;
}

export class UsageIndexForeignError extends Error {
  constructor() {
    super("usage index path holds a file this projection does not own");
    this.name = "UsageIndexForeignError";
  }
}

export class UsageIndexSourceError extends Error {
  constructor(readonly sourceError: unknown) {
    super("usage ledger could not be read for the unified usage index");
    this.name = "UsageIndexSourceError";
  }
}

export class UsageIndexMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageIndexMigrationError";
  }
}

export class UsageIndexCorruptError extends Error {
  readonly code = "SQLITE_CORRUPT";
  constructor(message = "unified usage index failed integrity validation") {
    super(message);
    this.name = "UsageIndexCorruptError";
  }
}

const REQUIRED_TABLES = [
  "schema_meta",
  "usage_providers",
  "usage_models",
  "usage_strings",
  "usage_rows",
  "usage_attributions",
  "usage_attempts",
] as const;

let cachedMigration: UsageIndexMigration | null = null;
const sidecarOwnershipChecked = new Set<string>();

export function usageIndexPath(configDir = getConfigDir()): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${USAGE_INDEX_DB_FILENAME}`;
}

function migrationDir(): string {
  return resolve(import.meta.dir, "../../../native/ocx-store/migrations/usage-index");
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function loadUsageIndexMigration(): UsageIndexMigration {
  if (cachedMigration) return cachedMigration;
  const dir = migrationDir();
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    schema?: unknown;
    store?: unknown;
    normalization?: unknown;
    migrations?: Array<{ version?: unknown; file?: unknown; sha256?: unknown }>;
  };
  if (manifest.schema !== 1 || manifest.store !== "usage-index" || manifest.normalization !== "lf") {
    throw new UsageIndexMigrationError("usage-index migration manifest header is invalid");
  }
  const entry = manifest.migrations?.find(item => item.version === USAGE_INDEX_SCHEMA_VERSION);
  if (!entry || typeof entry.file !== "string" || typeof entry.sha256 !== "string") {
    throw new UsageIndexMigrationError("usage-index migration manifest is missing schema 1");
  }
  const sqlPath = join(dir, entry.file);
  const fullSql = normalizeLf(readFileSync(sqlPath, "utf8"));
  const digest = createHash("sha256").update(fullSql, "utf8").digest("hex");
  if (digest !== entry.sha256) {
    throw new UsageIndexMigrationError(`usage-index migration checksum mismatch for ${entry.file}`);
  }
  const splitAt = fullSql.indexOf(USAGE_INDEX_POST_BULK_MARKER);
  if (splitAt < 0) {
    throw new UsageIndexMigrationError("usage-index migration is missing post-bulk index marker");
  }
  const preBulkSql = fullSql.slice(0, splitAt).trim();
  const postBulkIndexSql = fullSql.slice(splitAt + USAGE_INDEX_POST_BULK_MARKER.length).trim();
  if (!preBulkSql.includes("usage_row_request") || !postBulkIndexSql.includes("CREATE INDEX")) {
    throw new UsageIndexMigrationError("usage-index migration pre/post-bulk sections are incomplete");
  }
  cachedMigration = {
    schemaVersion: USAGE_INDEX_SCHEMA_VERSION,
    preBulkSql,
    postBulkIndexSql,
    fullSql,
    sha256: digest,
  };
  return cachedMigration;
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

export function isUsageIndexBusyError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is locked|database table is locked/i.test(error instanceof Error ? error.message : "");
}

export function isUsageIndexCorruptError(error: unknown): boolean {
  if (error instanceof UsageIndexCorruptError) return true;
  const code = errorCode(error);
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB";
}

export function withUsageIndexWriteTx<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* close releases lock */ }
    throw error;
  }
}

export function withUsageIndexReadTx<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

function readUsageIndexMetaValue(db: Database, key: string): string {
  const row = db.query("SELECT value FROM schema_meta WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? "";
}

function readMetaNumber(db: Database, key: string): number {
  const raw = readUsageIndexMetaValue(db, key);
  if (raw === "") return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function setUsageIndexMetaValue(db: Database, key: string, value: string | number): void {
  db.query("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, String(value));
}

function parseTornSuffix(value: string): UsageIndexTornSuffix {
  return value === "none" || value === "invalid" || value === "oversized" ? value : "unknown";
}

export function emptyUsageIndexMeta(): UsageIndexMeta {
  return {
    schemaVersion: USAGE_INDEX_SCHEMA_VERSION,
    revision: null,
    indexedOffset: 0,
    boundaryDigest: createHash("sha256").digest("hex"),
    filterIndexedRows: 0,
    historyIndexedRows: 0,
    invalidRows: 0,
    oversizedRows: 0,
    tornSuffix: "none",
    minTimestamp: null,
    maxTimestamp: null,
    builtAtMs: Date.now(),
    lastError: "",
  };
}

export function readUsageIndexMeta(db: Database): UsageIndexMeta {
  const sourcePath = readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.sourcePath);
  const revision: UsageLogRevision | null = sourcePath
    ? {
        path: sourcePath,
        dev: readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.sourceDev),
        ino: readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.sourceIno),
        birthtimeMs: readMetaNumber(db, USAGE_INDEX_META_KEYS.sourceBirthtimeMs),
        size: readMetaNumber(db, USAGE_INDEX_META_KEYS.sourceSize),
        mtimeMs: readMetaNumber(db, USAGE_INDEX_META_KEYS.sourceMtimeMs),
        ctimeMs: readMetaNumber(db, USAGE_INDEX_META_KEYS.sourceCtimeMs),
      }
    : null;
  const minRaw = readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.minTimestamp);
  const maxRaw = readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.maxTimestamp);
  return {
    schemaVersion: readMetaNumber(db, USAGE_INDEX_META_KEYS.schemaVersion),
    revision,
    indexedOffset: readMetaNumber(db, USAGE_INDEX_META_KEYS.indexedOffset),
    boundaryDigest: readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.boundaryDigest),
    filterIndexedRows: readMetaNumber(db, USAGE_INDEX_META_KEYS.filterIndexedRows),
    historyIndexedRows: readMetaNumber(db, USAGE_INDEX_META_KEYS.historyIndexedRows),
    invalidRows: readMetaNumber(db, USAGE_INDEX_META_KEYS.invalidRows),
    oversizedRows: readMetaNumber(db, USAGE_INDEX_META_KEYS.oversizedRows),
    tornSuffix: parseTornSuffix(readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.tornSuffix)),
    minTimestamp: minRaw === "" ? null : Number(minRaw),
    maxTimestamp: maxRaw === "" ? null : Number(maxRaw),
    builtAtMs: readMetaNumber(db, USAGE_INDEX_META_KEYS.builtAtMs),
    lastError: readUsageIndexMetaValue(db, USAGE_INDEX_META_KEYS.lastError),
  };
}

export function writeUsageIndexMeta(db: Database, meta: UsageIndexMeta): void {
  const entries: ReadonlyArray<readonly [string, string | number]> = [
    [USAGE_INDEX_META_KEYS.schemaVersion, meta.schemaVersion],
    [USAGE_INDEX_META_KEYS.sourcePath, meta.revision?.path ?? ""],
    [USAGE_INDEX_META_KEYS.sourceDev, meta.revision?.dev ?? ""],
    [USAGE_INDEX_META_KEYS.sourceIno, meta.revision?.ino ?? ""],
    [USAGE_INDEX_META_KEYS.sourceBirthtimeMs, meta.revision?.birthtimeMs ?? 0],
    [USAGE_INDEX_META_KEYS.sourceSize, meta.revision?.size ?? 0],
    [USAGE_INDEX_META_KEYS.sourceMtimeMs, meta.revision?.mtimeMs ?? 0],
    [USAGE_INDEX_META_KEYS.sourceCtimeMs, meta.revision?.ctimeMs ?? 0],
    [USAGE_INDEX_META_KEYS.indexedOffset, meta.indexedOffset],
    [USAGE_INDEX_META_KEYS.boundaryDigest, meta.boundaryDigest],
    [USAGE_INDEX_META_KEYS.filterIndexedRows, meta.filterIndexedRows],
    [USAGE_INDEX_META_KEYS.historyIndexedRows, meta.historyIndexedRows],
    [USAGE_INDEX_META_KEYS.invalidRows, meta.invalidRows],
    [USAGE_INDEX_META_KEYS.oversizedRows, meta.oversizedRows],
    [USAGE_INDEX_META_KEYS.tornSuffix, meta.tornSuffix],
    [USAGE_INDEX_META_KEYS.minTimestamp, meta.minTimestamp === null ? "" : meta.minTimestamp],
    [USAGE_INDEX_META_KEYS.maxTimestamp, meta.maxTimestamp === null ? "" : meta.maxTimestamp],
    [USAGE_INDEX_META_KEYS.builtAtMs, meta.builtAtMs],
    [USAGE_INDEX_META_KEYS.lastError, meta.lastError],
  ];
  for (const [key, value] of entries) setUsageIndexMetaValue(db, key, value);
}

function listUsageIndexTables(db: Database): string[] {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  return rows.map(row => row.name);
}

export function readLedgerPathRevision(ledgerPath: string): UsageLogRevision | null {
  try {
    const file = openUsageLedger(ledgerPath);
    try { return file.revision(); } finally { file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function classifyUsageIndexDatabase(db: Database): "fresh" | "ours" | "foreign" | "corrupt" {
  let names: string[];
  try {
    names = listUsageIndexTables(db);
  } catch (error) {
    if (isUsageIndexBusyError(error)) throw error;
    if (errorCode(error) === "SQLITE_CORRUPT") return "corrupt";
    return "foreign";
  }
  if (names.length === 0) return "fresh";
  const set = new Set(names);
  return set.has("schema_meta") && set.has("usage_rows") && set.has("usage_providers") ? "ours" : "foreign";
}

export function usageIndexSchemaIsCurrent(db: Database): boolean {
  const tables = new Set(listUsageIndexTables(db));
  if (!REQUIRED_TABLES.every(table => tables.has(table))) return false;
  return readMetaNumber(db, USAGE_INDEX_META_KEYS.schemaVersion) === USAGE_INDEX_SCHEMA_VERSION;
}

function keepWalSidecars(db: Database): void {
  db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 1);
  db.exec(`PRAGMA journal_size_limit = ${USAGE_INDEX_RETAINED_WAL_LIMIT_BYTES}`);
}

export function registerUsageIndexOwnership(configDir: string, dbPath: string): void {
  if (sidecarOwnershipChecked.has(dbPath)) return;
  recordOwnedConfigPath(configDir, dbPath);
  let present = 0;
  for (const suffix of ["-wal", "-shm"] as const) {
    const sidecar = `${dbPath}${suffix}`;
    if (!existsSync(sidecar)) continue;
    recordOwnedConfigPath(configDir, sidecar);
    present += 1;
  }
  if (present === 2) sidecarOwnershipChecked.add(dbPath);
}

export function hardenUsageIndexSidecars(dbPath: string): void {
  if (process.platform === "win32") return;
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try { chmodSync(`${dbPath}${suffix}`, 0o600); } catch { /* sidecar may not exist */ }
  }
}

export function openUsageIndexForWrite(configDir: string, dbPath = usageIndexPath(configDir)): Database {
  const existed = existsSync(dbPath);
  preparePrivateSqliteDatabase(dbPath);
  const db = new Database(dbPath, { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${USAGE_INDEX_BUSY_TIMEOUT_MS}`);
    const classification = classifyUsageIndexDatabase(db);
    if (classification === "foreign") throw new UsageIndexForeignError();
    if (classification === "corrupt") throw new UsageIndexCorruptError();
    keepWalSidecars(db);
    if (!existed) {
      recordOwnedConfigPath(configDir, dbPath);
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sidecar = `${dbPath}${suffix}`;
        if (!existsSync(sidecar)) recordOwnedConfigPath(configDir, sidecar);
      }
      if (process.platform !== "win32") {
        try { chmodSync(dbPath, 0o600); } catch { /* platform may ignore chmod */ }
      }
      hardenSecretPath(dbPath, { required: false });
    }
    db.exec("PRAGMA journal_mode = WAL");
    hardenUsageIndexSidecars(dbPath);
    registerUsageIndexOwnership(configDir, dbPath);
    if (classification === "fresh") {
      const migration = loadUsageIndexMigration();
      withUsageIndexWriteTx(db, () => {
        db.exec(migration.fullSql);
        writeUsageIndexMeta(db, emptyUsageIndexMeta());
      });
    }
    return db;
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }
}

export function openUsageIndexForRead(dbPath = usageIndexPath()): Database {
  let readonlyDb: Database | undefined;
  try {
    readonlyDb = new Database(dbPath, { readonly: true });
    // Probe page 1 immediately so WAL databases missing -shm on macOS fall back cleanly here instead of on caller query.
    readonlyDb.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return readonlyDb;
  } catch (error) {
    try { readonlyDb?.close(); } catch { /* already closed */ }
    if (!existsSync(dbPath)) throw error;
    assertPrivateSqliteEntryOrMissing(dbPath);
    assertPrivateSqliteSidecars(dbPath);
    const db = new Database(dbPath, { create: false });
    try {
      const classification = classifyUsageIndexDatabase(db);
      if (classification === "corrupt") throw new UsageIndexCorruptError();
      if (classification !== "ours") throw new UsageIndexForeignError();
      keepWalSidecars(db);
      return db;
    } catch (inner) {
      try { db.close(); } catch { /* already closed */ }
      throw inner;
    }
  }
}
