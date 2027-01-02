import type { Database } from "bun:sqlite";
import { STATE_STORE_FORMATS, type StateStoreFormat } from "../formats";
import {
  withWriteTransaction,
  type OcxDbEngine,
  type OcxDbHandle,
  type OcxStorePhase,
} from "./connection";
import { sha256Bytes } from "./store-fs";

export type OcxLogicalStorePhase = "legacy" | "shadow" | "db" | "db_only";

export const OCX_LOGICAL_STORE_PHASES = ["legacy", "shadow", "db", "db_only"] as const;

export interface OcxStoreStateRow {
  readonly storeId: string;
  readonly phase: OcxLogicalStorePhase;
  readonly dbPhase: OcxStorePhase;
  readonly formatVersion: number;
  readonly minReaderVersion: number;
  readonly generation: number;
  readonly legacySha256: string | null;
  readonly sqliteSha256: string | null;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface OcxStoreFileRow {
  readonly storeId: string;
  readonly relPath: string;
  readonly sha256: string;
  readonly byteLen: number;
  readonly mtimeMs: number;
  readonly observedAtMs: number;
}

export interface OcxStateDocRow {
  readonly storeId: string;
  readonly docKey: string;
  readonly schemaVersion: number;
  readonly generation: number;
  readonly payloadJson: string;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface OcxStoreConflictRow {
  readonly id: number;
  readonly storeId: string;
  readonly entityKey: string;
  readonly conflictKind: string;
  readonly expectedGeneration: number | null;
  readonly observedGeneration: number | null;
  readonly localSha256: string | null;
  readonly remoteSha256: string | null;
  readonly detailJson: string;
  readonly status: "open" | "resolved" | "dismissed";
  readonly detectedAtMs: number;
  readonly resolvedAtMs: number | null;
}

export class OcxStorePhaseError extends Error {
  readonly code = "OCX_STORE_PHASE_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "OcxStorePhaseError";
  }
}

export class OcxStoreSecretRefusalError extends Error {
  readonly code = "OCX_STORE_SECRET_REFUSED";
  constructor(readonly storeId: string) {
    super(`credential store "${storeId}" cannot enter ocx.db; secrets must remain outside SQLite and backups`);
    this.name = "OcxStoreSecretRefusalError";
  }
}

const STORE_FORMATS_BY_ID = new Map<string, StateStoreFormat>(
  STATE_STORE_FORMATS.map(entry => [entry.id, entry]),
);

const CREDENTIAL_STORE_IDS = new Set<string>(
  STATE_STORE_FORMATS.filter(entry => entry.kind === "credential").map(entry => entry.id),
);

export function isCredentialStoreId(storeId: string): boolean {
  return CREDENTIAL_STORE_IDS.has(storeId);
}

export function assertStoreAllowedInOcxDb(storeId: string): void {
  const trimmed = storeId.trim();
  if (!trimmed || trimmed !== storeId || /[\0\r\n/\\]/.test(trimmed)) {
    throw new OcxStorePhaseError(`invalid store id: ${JSON.stringify(storeId)}`);
  }
  if (isCredentialStoreId(trimmed)) {
    throw new OcxStoreSecretRefusalError(trimmed);
  }
}

export function lookupStateStoreFormat(storeId: string): StateStoreFormat | undefined {
  return STORE_FORMATS_BY_ID.get(storeId);
}

export function toDbStorePhase(phase: OcxLogicalStorePhase): OcxStorePhase {
  switch (phase) {
    case "legacy":
      return "legacy";
    case "shadow":
      return "shadow";
    case "db":
      return "sqlite_primary";
    case "db_only":
      return "sqlite_only";
  }
}

export function fromDbStorePhase(phase: string): OcxLogicalStorePhase {
  switch (phase) {
    case "legacy":
      return "legacy";
    case "shadow":
      return "shadow";
    case "dual_write":
    case "sqlite_primary":
    case "db":
      return "db";
    case "sqlite_only":
    case "db_only":
      return "db_only";
    default:
      throw new OcxStorePhaseError(`unknown store phase: ${phase}`);
  }
}

export function parseLogicalStorePhase(input: string): OcxLogicalStorePhase {
  return fromDbStorePhase(input.trim());
}

const ALLOWED_TRANSITIONS: Readonly<Record<OcxLogicalStorePhase, readonly OcxLogicalStorePhase[]>> = {
  legacy: ["legacy", "shadow"],
  shadow: ["legacy", "shadow", "db"],
  db: ["legacy", "shadow", "db", "db_only"],
  db_only: ["db", "db_only"],
};

export function isAllowedPhaseTransition(
  from: OcxLogicalStorePhase,
  to: OcxLogicalStorePhase,
): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

interface RawStoreStateRow {
  store_id: string;
  phase: OcxStorePhase;
  format_version: number;
  min_reader_version: number;
  generation: number;
  legacy_sha256: string | null;
  sqlite_sha256: string | null;
  updated_at_ms: number;
  updated_by_engine: OcxDbEngine;
}

function mapStoreStateRow(row: RawStoreStateRow): OcxStoreStateRow {
  return {
    storeId: row.store_id,
    phase: fromDbStorePhase(row.phase),
    dbPhase: row.phase,
    formatVersion: row.format_version,
    minReaderVersion: row.min_reader_version,
    generation: row.generation,
    legacySha256: row.legacy_sha256,
    sqliteSha256: row.sqlite_sha256,
    updatedAtMs: row.updated_at_ms,
    updatedByEngine: row.updated_by_engine,
  };
}

export function getStoreStateOnDb(db: Database, storeId: string): OcxStoreStateRow | null {
  const row = db
    .query<RawStoreStateRow, [string]>(
      `SELECT store_id, phase, format_version, min_reader_version, generation,
              legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine
       FROM store_state WHERE store_id = ?1`,
    )
    .get(storeId);
  return row ? mapStoreStateRow(row) : null;
}

export function getStoreState(handle: OcxDbHandle, storeId: string): OcxStoreStateRow | null {
  return getStoreStateOnDb(handle.db, storeId);
}

export function listStoreStatesOnDb(db: Database): OcxStoreStateRow[] {
  return db
    .query<RawStoreStateRow, []>(
      `SELECT store_id, phase, format_version, min_reader_version, generation,
              legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine
       FROM store_state ORDER BY store_id ASC`,
    )
    .all()
    .map(mapStoreStateRow);
}

export function listStoreStates(handle: OcxDbHandle): OcxStoreStateRow[] {
  return listStoreStatesOnDb(handle.db);
}

export interface SetStorePhaseOptions {
  readonly formatVersion?: number;
  readonly minReaderVersion?: number;
  readonly engine?: OcxDbEngine;
  readonly nowUnixMs?: number;
  readonly force?: boolean;
  readonly legacySha256?: string | null;
  readonly sqliteSha256?: string | null;
}

export interface SetStorePhaseResult {
  readonly previousPhase: OcxLogicalStorePhase;
  readonly state: OcxStoreStateRow;
}

export function setStorePhaseOnDb(
  db: Database,
  storeId: string,
  targetPhase: OcxLogicalStorePhase,
  options: SetStorePhaseOptions = {},
): SetStorePhaseResult {
  assertStoreAllowedInOcxDb(storeId);
  const existing = getStoreStateOnDb(db, storeId);
  const previousPhase: OcxLogicalStorePhase = existing?.phase ?? "legacy";
  if (!options.force && !isAllowedPhaseTransition(previousPhase, targetPhase)) {
    throw new OcxStorePhaseError(
      `invalid phase transition for store "${storeId}": ${previousPhase} -> ${targetPhase}`,
    );
  }

  const meta = lookupStateStoreFormat(storeId);
  const formatVersion = options.formatVersion ?? existing?.formatVersion ?? meta?.format ?? 1;
  const minReaderVersion = options.minReaderVersion ?? existing?.minReaderVersion ?? meta?.minReader ?? formatVersion;
  const now = options.nowUnixMs ?? Date.now();
  const engine: OcxDbEngine = options.engine ?? "ts";
  const dbPhase = toDbStorePhase(targetPhase);
  const nextGeneration = existing ? existing.generation + (previousPhase === targetPhase ? 0 : 1) : 1;
  const legacySha = options.legacySha256 !== undefined ? options.legacySha256 : (existing?.legacySha256 ?? null);
  const sqliteSha = options.sqliteSha256 !== undefined ? options.sqliteSha256 : (existing?.sqliteSha256 ?? null);

  db.query(
    `INSERT INTO store_state
       (store_id, phase, format_version, min_reader_version, generation,
        legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(store_id) DO UPDATE SET
       phase = excluded.phase,
       format_version = excluded.format_version,
       min_reader_version = excluded.min_reader_version,
       generation = excluded.generation,
       legacy_sha256 = excluded.legacy_sha256,
       sqlite_sha256 = excluded.sqlite_sha256,
       updated_at_ms = excluded.updated_at_ms,
       updated_by_engine = excluded.updated_by_engine`,
  ).run(storeId, dbPhase, formatVersion, minReaderVersion, nextGeneration, legacySha, sqliteSha, now, engine);

  const updated = getStoreStateOnDb(db, storeId);
  if (!updated) throw new OcxStorePhaseError(`failed to read updated store_state for ${storeId}`);
  return { previousPhase, state: updated };
}

export function setStorePhase(
  handle: OcxDbHandle,
  storeId: string,
  targetPhase: OcxLogicalStorePhase,
  options: SetStorePhaseOptions = {},
): SetStorePhaseResult {
  return withWriteTransaction(handle, db => setStorePhaseOnDb(db, storeId, targetPhase, options));
}

export function getStoreFileOnDb(
  db: Database,
  storeId: string,
  relPath: string,
): OcxStoreFileRow | null {
  const row = db
    .query<{
      store_id: string;
      rel_path: string;
      sha256: string;
      byte_len: number;
      mtime_ms: number;
      observed_at_ms: number;
    }, [string, string]>(
      `SELECT store_id, rel_path, sha256, byte_len, mtime_ms, observed_at_ms
       FROM store_file WHERE store_id = ?1 AND rel_path = ?2`,
    )
    .get(storeId, relPath);
  if (!row) return null;
  return {
    storeId: row.store_id,
    relPath: row.rel_path,
    sha256: row.sha256,
    byteLen: row.byte_len,
    mtimeMs: row.mtime_ms,
    observedAtMs: row.observed_at_ms,
  };
}

export function upsertStoreFileOnDb(
  db: Database,
  record: OcxStoreFileRow,
): void {
  assertStoreAllowedInOcxDb(record.storeId);
  db.query(
    `INSERT INTO store_file (store_id, rel_path, sha256, byte_len, mtime_ms, observed_at_ms)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(store_id, rel_path) DO UPDATE SET
       sha256 = excluded.sha256,
       byte_len = excluded.byte_len,
       mtime_ms = excluded.mtime_ms,
       observed_at_ms = excluded.observed_at_ms`,
  ).run(
    record.storeId,
    record.relPath,
    record.sha256,
    record.byteLen,
    record.mtimeMs,
    record.observedAtMs,
  );
}

export function getStateDocOnDb(
  db: Database,
  storeId: string,
  docKey: string,
): OcxStateDocRow | null {
  const row = db
    .query<{
      store_id: string;
      doc_key: string;
      schema_version: number;
      generation: number;
      payload_json: string;
      content_sha256: string;
      updated_at_ms: number;
      updated_by_engine: OcxDbEngine;
    }, [string, string]>(
      `SELECT store_id, doc_key, schema_version, generation, payload_json,
              content_sha256, updated_at_ms, updated_by_engine
       FROM state_doc WHERE store_id = ?1 AND doc_key = ?2`,
    )
    .get(storeId, docKey);
  if (!row) return null;
  return {
    storeId: row.store_id,
    docKey: row.doc_key,
    schemaVersion: row.schema_version,
    generation: row.generation,
    payloadJson: row.payload_json,
    contentSha256: row.content_sha256,
    updatedAtMs: row.updated_at_ms,
    updatedByEngine: row.updated_by_engine,
  };
}

export function upsertStateDocOnDb(
  db: Database,
  input: {
    readonly storeId: string;
    readonly docKey: string;
    readonly schemaVersion?: number;
    readonly payloadJson: string;
    readonly engine?: OcxDbEngine;
    readonly nowUnixMs?: number;
  },
): OcxStateDocRow {
  assertStoreAllowedInOcxDb(input.storeId);
  const existing = getStateDocOnDb(db, input.storeId, input.docKey);
  const generation = (existing?.generation ?? 0) + 1;
  const schemaVersion = input.schemaVersion ?? existing?.schemaVersion ?? 1;
  const contentSha256 = sha256Bytes(input.payloadJson);
  const now = input.nowUnixMs ?? Date.now();
  const engine: OcxDbEngine = input.engine ?? "ts";

  db.query(
    `INSERT INTO state_doc
       (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(store_id, doc_key) DO UPDATE SET
       schema_version = excluded.schema_version,
       generation = excluded.generation,
       payload_json = excluded.payload_json,
       content_sha256 = excluded.content_sha256,
       updated_at_ms = excluded.updated_at_ms,
       updated_by_engine = excluded.updated_by_engine`,
  ).run(input.storeId, input.docKey, schemaVersion, generation, input.payloadJson, contentSha256, now, engine);

  return {
    storeId: input.storeId,
    docKey: input.docKey,
    schemaVersion,
    generation,
    payloadJson: input.payloadJson,
    contentSha256,
    updatedAtMs: now,
    updatedByEngine: engine,
  };
}

export function recordStoreConflictOnDb(
  db: Database,
  input: {
    readonly storeId: string;
    readonly entityKey: string;
    readonly conflictKind: string;
    readonly expectedGeneration?: number | null;
    readonly observedGeneration?: number | null;
    readonly localSha256?: string | null;
    readonly remoteSha256?: string | null;
    readonly detail: Record<string, unknown>;
    readonly detectedAtMs?: number;
  },
): number {
  assertStoreAllowedInOcxDb(input.storeId);
  const detectedAtMs = input.detectedAtMs ?? Date.now();
  const result = db
    .query(
      `INSERT INTO store_conflict
         (store_id, entity_key, conflict_kind, expected_generation, observed_generation,
          local_sha256, remote_sha256, detail_json, status, detected_at_ms, resolved_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', ?9, NULL)`,
    )
    .run(
      input.storeId,
      input.entityKey,
      input.conflictKind,
      input.expectedGeneration ?? null,
      input.observedGeneration ?? null,
      input.localSha256 ?? null,
      input.remoteSha256 ?? null,
      JSON.stringify(input.detail),
      detectedAtMs,
    );
  return Number(result.lastInsertRowid);
}

export function listOpenConflictsOnDb(db: Database, storeId?: string): OcxStoreConflictRow[] {
  const sql = storeId
    ? `SELECT id, store_id, entity_key, conflict_kind, expected_generation, observed_generation,
              local_sha256, remote_sha256, detail_json, status, detected_at_ms, resolved_at_ms
       FROM store_conflict WHERE status = 'open' AND store_id = ?1 ORDER BY id ASC`
    : `SELECT id, store_id, entity_key, conflict_kind, expected_generation, observed_generation,
              local_sha256, remote_sha256, detail_json, status, detected_at_ms, resolved_at_ms
       FROM store_conflict WHERE status = 'open' ORDER BY id ASC`;
  const rows = (storeId ? db.query(sql).all(storeId) : db.query(sql).all()) as Array<{
    id: number;
    store_id: string;
    entity_key: string;
    conflict_kind: string;
    expected_generation: number | null;
    observed_generation: number | null;
    local_sha256: string | null;
    remote_sha256: string | null;
    detail_json: string;
    status: "open" | "resolved" | "dismissed";
    detected_at_ms: number;
    resolved_at_ms: number | null;
  }>;
  return rows.map(row => ({
    id: row.id,
    storeId: row.store_id,
    entityKey: row.entity_key,
    conflictKind: row.conflict_kind,
    expectedGeneration: row.expected_generation,
    observedGeneration: row.observed_generation,
    localSha256: row.local_sha256,
    remoteSha256: row.remote_sha256,
    detailJson: row.detail_json,
    status: row.status,
    detectedAtMs: row.detected_at_ms,
    resolvedAtMs: row.resolved_at_ms,
  }));
}
