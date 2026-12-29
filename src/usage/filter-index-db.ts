import { constants as sqliteConstants, Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES } from "../lib/private-sqlite-path";
import { hardenSecretPath } from "../lib/windows-secret-acl";
import {
  META_KEYS, META_TABLE, RETAINED_WAL_LIMIT_BYTES, SCHEMA_DDL, SQLITE_BUSY_TIMEOUT_MS,
  USAGE_FILTER_INDEX_SCHEMA_VERSION, UsageFilterIndexForeignError, usageFilterIndexPath,
  type IndexMeta, type UsageFilterIndexSnapshot, type UsageFilterIndexTestHooks,
} from "./filter-index-contract";
import { openUsageLedger, type UsageLedgerFile } from "./ledger-file";
import {
  readUsageLedgerRowsAtOffsets, usageLedgerBoundaryMatchesSync, UsageLedgerRebuildRequiredError,
} from "./ledger-scanner";
import {
  currentUsageLogRevision, reconcilePersistedUsageLogRevision, usageLogIdentityKey,
  usageLogRevisionKey, type UsageLogRevision,
} from "./log";

export interface PublishedProjection {
  db: Database;
  snapshot: UsageFilterIndexSnapshot;
}

export const filterIndexState = {
  ingestFlight: null as { path: string; promise: Promise<UsageFilterIndexSnapshot> } | null,
  ingestPassesByPath: new Map<string, number>(),
  rebuildRequestedPaths: new Set<string>(),
  /** Index paths whose kept sidecars this process has already registered for uninstall. */
  sidecarOwnershipChecked: new Set<string>(),
  testHooks: null as UsageFilterIndexTestHooks | null,
};

export const indexPathForCurrentHome = (): string => usageFilterIndexPath(getConfigDir());
export const ingestPassesFor = (path: string): number => filterIndexState.ingestPassesByPath.get(path) ?? 0;

export function bumpIngestPasses(path: string): number {
  const next = ingestPassesFor(path) + 1;
  filterIndexState.ingestPassesByPath.set(path, next);
  return next;
}

export function setUsageFilterIndexTestHooksForTests(hooks: UsageFilterIndexTestHooks | null): void {
  filterIndexState.testHooks = hooks;
}

/** Discard the projection on the next refresh; used when an offset no longer frames a row. */
export function requestUsageFilterIndexRebuild(): void {
  filterIndexState.rebuildRequestedPaths.add(indexPathForCurrentHome());
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code : undefined;
}

export function isBusyError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is locked|database table is locked/i.test(error instanceof Error ? error.message : "");
}

export function isCorruptError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB";
}

export function withWriteTransaction<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

export function withReadTransaction<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ }
    throw error;
  }
}

export function metaText(db: Database, key: string): string {
  const row = db.query(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(key) as { value: string } | undefined;
  return row?.value ?? "";
}

export function metaNumber(db: Database, key: string): number {
  const value = metaText(db, key);
  if (value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function setMeta(db: Database, key: string, value: string | number): void {
  db.query(`INSERT INTO ${META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(key, String(value));
}

function tornSuffixFrom(value: string): IndexMeta["tornSuffix"] {
  return value === "none" || value === "invalid" || value === "oversized" ? value : "unknown";
}

export function readMeta(db: Database): IndexMeta {
  const path = metaText(db, META_KEYS.sourcePath);
  const revision: UsageLogRevision | null = path
    ? {
        path,
        dev: metaText(db, META_KEYS.sourceDev),
        ino: metaText(db, META_KEYS.sourceIno),
        birthtimeMs: metaNumber(db, META_KEYS.sourceBirthtimeMs),
        size: metaNumber(db, META_KEYS.sourceSize),
        mtimeMs: metaNumber(db, META_KEYS.sourceMtimeMs),
        ctimeMs: metaNumber(db, META_KEYS.sourceCtimeMs),
      }
    : null;
  const minTimestamp = metaText(db, META_KEYS.minTimestamp);
  const maxTimestamp = metaText(db, META_KEYS.maxTimestamp);
  return {
    schemaVersion: metaNumber(db, META_KEYS.schemaVersion),
    generation: metaText(db, META_KEYS.generation),
    revision,
    indexedOffset: metaNumber(db, META_KEYS.indexedOffset),
    digest: metaText(db, META_KEYS.boundaryDigest),
    indexedRows: metaNumber(db, META_KEYS.indexedRows),
    invalidRows: metaNumber(db, META_KEYS.invalidRows),
    oversizedRows: metaNumber(db, META_KEYS.oversizedRows),
    minTimestamp: minTimestamp === "" ? null : Number(minTimestamp),
    maxTimestamp: maxTimestamp === "" ? null : Number(maxTimestamp),
    tornSuffix: tornSuffixFrom(metaText(db, META_KEYS.tornSuffix)),
  };
}

export function writeMetaStatements(db: Database, meta: IndexMeta): void {
  const entries: ReadonlyArray<readonly [string, string | number]> = [
    [META_KEYS.schemaVersion, meta.schemaVersion],
    [META_KEYS.generation, meta.generation],
    [META_KEYS.sourcePath, meta.revision?.path ?? ""],
    [META_KEYS.sourceDev, meta.revision?.dev ?? ""],
    [META_KEYS.sourceIno, meta.revision?.ino ?? ""],
    [META_KEYS.sourceBirthtimeMs, meta.revision?.birthtimeMs ?? 0],
    [META_KEYS.sourceSize, meta.revision?.size ?? 0],
    [META_KEYS.sourceMtimeMs, meta.revision?.mtimeMs ?? 0],
    [META_KEYS.sourceCtimeMs, meta.revision?.ctimeMs ?? 0],
    [META_KEYS.indexedOffset, meta.indexedOffset],
    [META_KEYS.boundaryDigest, meta.digest],
    [META_KEYS.indexedRows, meta.indexedRows],
    [META_KEYS.invalidRows, meta.invalidRows],
    [META_KEYS.oversizedRows, meta.oversizedRows],
    [META_KEYS.minTimestamp, meta.minTimestamp === null ? "" : meta.minTimestamp],
    [META_KEYS.maxTimestamp, meta.maxTimestamp === null ? "" : meta.maxTimestamp],
    [META_KEYS.tornSuffix, meta.tornSuffix],
  ];
  for (const [key, value] of entries) setMeta(db, key, value);
}

export function emptyMeta(generation: string): IndexMeta {
  return {
    schemaVersion: USAGE_FILTER_INDEX_SCHEMA_VERSION, generation, revision: null, indexedOffset: 0,
    digest: "", indexedRows: 0, invalidRows: 0, oversizedRows: 0, minTimestamp: null, maxTimestamp: null, tornSuffix: "none",
  };
}

export function snapshotFrom(meta: IndexMeta, ingestedRows: number, ingestPasses: number): UsageFilterIndexSnapshot {
  return {
    revision: meta.revision, identityKey: usageLogIdentityKey(meta.revision), generation: meta.generation,
    indexedOffset: meta.indexedOffset, processedThroughDigest: meta.digest, indexedRows: meta.indexedRows,
    invalidRows: meta.invalidRows, oversizedRows: meta.oversizedRows, tornSuffix: meta.tornSuffix,
    minTimestamp: meta.minTimestamp, maxTimestamp: meta.maxTimestamp, ingestPasses, ingestedRows,
  };
}

export const earlier = (left: number | null, right: number | null): number | null =>
  left === null ? right : right === null ? left : Math.min(left, right);
export const later = (left: number | null, right: number | null): number | null =>
  left === null ? right : right === null ? left : Math.max(left, right);

export function assertActiveGeneration(db: Database, expectedGeneration: string): IndexMeta {
  const meta = readMeta(db);
  if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION || meta.generation !== expectedGeneration) {
    throw new UsageLedgerRebuildRequiredError("content_changed");
  }
  return meta;
}

export function hasUnknownTornDiagnostics(meta: IndexMeta): boolean {
  return meta.tornSuffix === "unknown" && (meta.invalidRows > 0 || meta.oversizedRows > 0);
}

export function reconcileDriftedMeta(meta: IndexMeta, revision: UsageLogRevision): {
  reconciledRevision: UsageLogRevision | null;
  devDrifted: boolean;
  effectiveMeta: IndexMeta;
} {
  const reconciledRevision = reconcilePersistedUsageLogRevision(meta.revision, revision);
  const devDrifted = meta.revision !== null && reconciledRevision !== null && meta.revision.dev !== reconciledRevision.dev;
  return { reconciledRevision, devDrifted, effectiveMeta: devDrifted ? { ...meta, revision: reconciledRevision } : meta };
}

export function tableNames(db: Database): string[] {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  return rows.map(row => row.name);
}

/** `fresh` is an empty database, `ours` carries this projection's meta table, anything else is foreign. */
export function classifyDatabase(db: Database): "fresh" | "ours" | "foreign" {
  let names: string[];
  try { names = tableNames(db); } catch (error) { if (isBusyError(error)) throw error; return "foreign"; }
  if (names.length === 0) return "fresh";
  return names.includes(META_TABLE) && (names.includes("usage_rows") || names.includes("usage_attributions")) ? "ours" : "foreign";
}

function initializeEmptySchema(db: Database): void {
  db.exec(SCHEMA_DDL);
  const generation = randomUUID();
  writeMetaStatements(db, emptyMeta(generation));
  db.query("INSERT OR REPLACE INTO usage_filter_index_generations (generation, created_at) VALUES (?, ?)").run(generation, Date.now());
}

export function schemaIsCurrent(db: Database): boolean {
  const tables = new Set(tableNames(db));
  return metaNumber(db, META_KEYS.schemaVersion) === USAGE_FILTER_INDEX_SCHEMA_VERSION
    && tables.has("usage_rows") && tables.has("usage_attributions")
    && tables.has("usage_filter_index_writers") && tables.has("usage_filter_index_generations");
}

function createSchema(db: Database): void {
  withWriteTransaction(db, () => {
    const classification = classifyDatabase(db);
    if (classification === "foreign") throw new UsageFilterIndexForeignError();
    if (classification === "fresh") initializeEmptySchema(db);
  });
}

export function recreateSchema(db: Database, options: { onlyIfStale?: boolean } = {}): void {
  withWriteTransaction(db, () => {
    if (options.onlyIfStale && schemaIsCurrent(db)) return;
    for (const table of ["usage_rows", "usage_attributions", "usage_filter_index_writers", "usage_filter_index_generations", META_TABLE]) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    initializeEmptySchema(db);
  });
}

function ensureSchema(db: Database, classification: "fresh" | "ours"): void {
  if (classification === "fresh") createSchema(db);
  if (!schemaIsCurrent(db)) recreateSchema(db, { onlyIfStale: true });
}

/** Keep WAL/SHM sidecars after close to avoid Windows ACL churn; writers TRUNCATE before closing. */
function keepWalSidecars(db: Database): void {
  db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 1);
  db.exec(`PRAGMA journal_size_limit = ${RETAINED_WAL_LIMIT_BYTES}`);
}

function registerKeptSidecars(dir: string, path: string): void {
  if (filterIndexState.sidecarOwnershipChecked.has(path)) return;
  recordOwnedConfigPath(dir, path);
  let present = 0;
  for (const suffix of ["-wal", "-shm"] as const) {
    const sidecar = `${path}${suffix}`;
    if (!existsSync(sidecar)) continue;
    recordOwnedConfigPath(dir, sidecar);
    present += 1;
  }
  if (present === 2) filterIndexState.sidecarOwnershipChecked.add(path);
}

export function openIndexForWrite(dir: string, path: string): Database {
  const existed = existsSync(path);
  preparePrivateSqliteDatabase(path);
  const db = new Database(path, { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    const classification = classifyDatabase(db);
    if (classification === "foreign") throw new UsageFilterIndexForeignError();
    keepWalSidecars(db);
    if (!existed) {
      recordOwnedConfigPath(dir, path);
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sidecar = `${path}${suffix}`;
        if (!existsSync(sidecar)) recordOwnedConfigPath(dir, sidecar);
      }
      if (process.platform !== "win32") {
        try { chmodSync(path, 0o600); } catch { /* platform may ignore chmod */ }
      }
      hardenSecretPath(path, { required: false });
    }
    db.exec("PRAGMA journal_mode = WAL");
    registerKeptSidecars(dir, path);
    ensureSchema(db, classification);
    return db;
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }
}

export function hardenSidecars(path: string): void {
  if (process.platform === "win32") return;
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try { chmodSync(`${path}${suffix}`, 0o600); } catch { /* not created yet */ }
  }
}

export function openIndexForRead(path: string): Database {
  try {
    return new Database(path, { readonly: true });
  } catch (error) {
    if (!existsSync(path)) throw error;
    const db = new Database(path, { create: false });
    try {
      if (classifyDatabase(db) !== "ours") throw new UsageFilterIndexForeignError();
      keepWalSidecars(db);
      return db;
    } catch (inner) {
      try { db.close(); } catch { /* already closed */ }
      throw inner;
    }
  }
}

export function discardGeneration(db: Database, generation: string): void {
  for (const table of ["usage_rows", "usage_attributions", "usage_filter_index_writers", "usage_filter_index_generations"]) {
    db.query(`DELETE FROM ${table} WHERE generation = ?`).run(generation);
  }
}

export function hasPublishedRows(db: Database, generation: string): boolean {
  return db.query("SELECT 1 AS present FROM usage_rows WHERE generation = ? LIMIT 1").get(generation) !== null;
}

export function verifyDriftedBoundaryMatches(meta: IndexMeta, options: { requireExactRevision?: boolean } = {}): boolean {
  if (!meta.revision) return false;
  let ledger: UsageLedgerFile;
  try { ledger = openUsageLedger(meta.revision.path); } catch { return false; }
  try {
    const expectedIdentity = usageLogIdentityKey(meta.revision);
    const expectedRevision = options.requireExactRevision ? usageLogRevisionKey(meta.revision) : null;
    const matchesExpected = (candidate: UsageLogRevision | null): boolean =>
      candidate !== null && candidate.path === meta.revision!.path
      && usageLogIdentityKey(candidate) === expectedIdentity && candidate.size >= meta.revision!.size
      && (expectedRevision === null || usageLogRevisionKey(candidate) === expectedRevision);
    if (!matchesExpected(ledger.revision())) return false;
    if (!usageLedgerBoundaryMatchesSync(ledger, meta.indexedOffset, meta.digest)) return false;
    filterIndexState.testHooks?.afterDriftedBoundaryRead?.({ path: meta.revision.path });
    return matchesExpected(ledger.revision()) && matchesExpected(currentUsageLogRevision());
  } finally { ledger.close(); }
}

export async function verifyProjectionLedgerMatches(snapshot: UsageFilterIndexSnapshot): Promise<void> {
  await readUsageLedgerRowsAtOffsets({
    offsets: [],
    expectedIdentityKey: snapshot.identityKey,
    expectedRevisionKey: usageLogRevisionKey(snapshot.revision),
    expectedProcessedThroughBytes: snapshot.indexedOffset,
    expectedProcessedThroughDigest: snapshot.processedThroughDigest,
    expectedFileSize: snapshot.revision?.size,
  });
}
