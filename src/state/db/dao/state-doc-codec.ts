import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { isMissingPathError } from "../../../config/atomic-write";
import { hardenSecretDir } from "../../../lib/windows-secret-acl";
import type { OcxDbEngine, OcxStorePhase } from "../connection";

export class OcxDaoSecretError extends Error {
  readonly code = "OCX_DAO_SECRET_REJECTED";
  constructor(readonly fieldPath: string) {
    super(`refusing to store secret-bearing value in ocx.db: ${fieldPath}`);
    this.name = "OcxDaoSecretError";
  }
}

export interface StateDocRow {
  readonly storeId: string;
  readonly docKey: string;
  readonly schemaVersion: number;
  readonly generation: number;
  readonly payloadJson: string;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface StoreStateRow {
  readonly storeId: string;
  readonly phase: OcxStorePhase;
  readonly formatVersion: number;
  readonly minReaderVersion: number;
  readonly generation: number;
  readonly legacySha256: string | null;
  readonly sqliteSha256: string | null;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface StoreConflictInput {
  readonly storeId: string;
  readonly entityKey: string;
  readonly conflictKind: string;
  readonly expectedGeneration?: number | null;
  readonly observedGeneration?: number | null;
  readonly localSha256?: string | null;
  readonly remoteSha256?: string | null;
  readonly detail: Record<string, unknown>;
  readonly detectedAtMs: number;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  "accesstoken", "apikey", "apisecret", "authtoken", "authorization", "bearertoken",
  "clientsecret", "cookie", "credential", "credentials", "idtoken", "oauthtoken",
  "passphrase", "password", "privatekey", "privatekeypem", "proxyauthorization",
  "rawapikey", "rawkey", "rawsecret", "refreshtoken", "secret", "secretkey",
  "sessiontoken", "setcookie", "signingkey", "snapshotbytes", "snapshotcontent",
  "snapshottext", "sshprivatekey", "token", "xapikey",
]);

const FORBIDDEN_SECRET_KEY_PATTERN =
  /(?:apikey|apisecret|secretkey|secret|token|password|passphrase|privatekey|credential|authorization|cookie|signingkey|snapshottext|snapshotbytes|snapshotcontent)$|^(?:secret|privatekey|rawkey|rawsecret|xapikey|proxyauthorization)/;

const ALLOWED_KEY_REF_NAMES = new Set(["apikeyid", "hostkeyfingerprint", "keyfingerprint"]);

const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/,
  /\bocx_(?:sk|key|tok|secret|data|admin|session|device|proof|pair)_[A-Za-z0-9_-]{8,}/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
];

export function normalizeSecretKeyName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isForbiddenSecretKey(normalized: string): boolean {
  if (ALLOWED_KEY_REF_NAMES.has(normalized)) return false;
  return FORBIDDEN_SECRET_KEYS.has(normalized) || FORBIDDEN_SECRET_KEY_PATTERN.test(normalized);
}

function scanSecrets(value: unknown, path: string, seen: Set<unknown>): void {
  if (typeof value === "string") {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) throw new OcxDaoSecretError(path || "$");
    }
    return;
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) scanSecrets(value[i], `${path}[${i}]`, seen);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeSecretKeyName(key);
    const childPath = path ? `${path}.${key}` : key;
    if (isForbiddenSecretKey(normalized)) throw new OcxDaoSecretError(childPath);
    scanSecrets(entry, childPath, seen);
  }
}

export function assertNoSecretPayload(value: unknown, rootPath = "$"): void {
  scanSecrets(value, rootPath, new Set());
}

export function assertNoSymlinkSegments(homeDir: string, relativeSegments: readonly string[]): void {
  let cursor = homeDir;
  for (const segment of relativeSegments) {
    cursor = join(cursor, segment);
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`refusing symlink or non-directory path segment: ${segment}`);
      }
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
  }
}

export function assertNotSymlinkFile(filePath: string): void {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`refusing symlink or non-regular target file: ${filePath}`);
    }
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
}

export function ensureSafePrivateSubdir(
  homeDir: string,
  relativeSegments: readonly string[],
  options: { readonly hardenWindowsAcl?: boolean } = {},
): string {
  let cursor = homeDir;
  for (const segment of relativeSegments) {
    cursor = join(cursor, segment);
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`refusing symlink or non-directory path segment: ${segment}`);
      }
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      mkdirSync(cursor, { mode: 0o700 });
    }
    const verified = lstatSync(cursor);
    if (verified.isSymbolicLink() || !verified.isDirectory()) {
      throw new Error(`refusing symlink or non-directory path segment: ${segment}`);
    }
    if (process.platform === "win32") {
      if (options.hardenWindowsAcl) hardenSecretDir(cursor, { required: true });
    } else {
      chmodSync(cursor, 0o700);
    }
  }
  return cursor;
}

export function assertStrictTimestampMs(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  const ceiled = Math.ceil(value);
  if (!Number.isSafeInteger(ceiled) || ceiled < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return ceiled === 0 ? 0 : ceiled;
}

export function assertStrictSafeInt(value: number, label: string, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${label} must be a safe integer >= ${min}`);
  }
  return value === 0 ? 0 : value;
}

export function parseStrictIsoTimestampMs(iso: string, label: string): number {
  if (typeof iso !== "string") throw new RangeError(`${label} must be an ISO timestamp string`);
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) throw new RangeError(`${label} is not a valid timestamp`);
  return assertStrictTimestampMs(parsed, label);
}

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalizeNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeNode);
  if (value === null || typeof value !== "object") return value;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalizeNode(entry);
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeNode(value));
}

function cloneJsonNode(value: unknown, seen: Set<unknown>): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("non-finite number is not valid JSON");
    return value;
  }
  if (typeof value !== "object") throw new TypeError(`unsupported JSON value type: ${typeof value}`);
  if (seen.has(value)) throw new TypeError("cyclic structure is not valid JSON");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => cloneJsonNode(item, seen));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new TypeError(`unsafe object property: ${key}`);
      }
      if (entry !== undefined) out[key] = cloneJsonNode(entry, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function clonePlainJsonObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain JSON object`);
  }
  return cloneJsonNode(value, new Set()) as Record<string, unknown>;
}

export function ensureStoreState(db: Database, storeId: string, nowMs: number, engine: OcxDbEngine = "ts"): void {
  const ts = assertStrictTimestampMs(nowMs, "updated_at_ms");
  db.query(
    `INSERT OR IGNORE INTO store_state
       (store_id, phase, format_version, min_reader_version, generation, updated_at_ms, updated_by_engine)
     VALUES (?1, 'legacy', 1, 1, 0, ?2, ?3)`,
  ).run(storeId, ts, engine);
}

export function readStoreState(db: Database, storeId: string): StoreStateRow | null {
  const row = db.query<{
    store_id: string;
    phase: OcxStorePhase;
    format_version: number;
    min_reader_version: number;
    generation: number;
    legacy_sha256: string | null;
    sqlite_sha256: string | null;
    updated_at_ms: number;
    updated_by_engine: OcxDbEngine;
  }, [string]>(
    `SELECT store_id, phase, format_version, min_reader_version, generation,
            legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine
     FROM store_state WHERE store_id = ?1`,
  ).get(storeId);
  if (!row) return null;
  return {
    storeId: row.store_id,
    phase: row.phase,
    formatVersion: row.format_version,
    minReaderVersion: row.min_reader_version,
    generation: row.generation,
    legacySha256: row.legacy_sha256,
    sqliteSha256: row.sqlite_sha256,
    updatedAtMs: row.updated_at_ms,
    updatedByEngine: row.updated_by_engine,
  };
}

export function updateStoreStateDigests(
  db: Database,
  storeId: string,
  legacySha256: string | null,
  sqliteSha256: string | null,
  nowMs: number,
  engine: OcxDbEngine = "ts",
): void {
  const ts = assertStrictTimestampMs(nowMs, "updated_at_ms");
  ensureStoreState(db, storeId, ts, engine);
  db.query(
    `UPDATE store_state
     SET generation = generation + 1,
         legacy_sha256 = ?2,
         sqlite_sha256 = ?3,
         updated_at_ms = ?4,
         updated_by_engine = ?5
     WHERE store_id = ?1`,
  ).run(storeId, legacySha256, sqliteSha256, ts, engine);
}

interface RawStateDocRow {
  store_id: string;
  doc_key: string;
  schema_version: number;
  generation: number;
  payload_json: string;
  content_sha256: string;
  updated_at_ms: number;
  updated_by_engine: OcxDbEngine;
}

function mapStateDocRow(row: RawStateDocRow): StateDocRow {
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

export function getStateDoc(db: Database, storeId: string, docKey: string): StateDocRow | null {
  const row = db.query<RawStateDocRow, [string, string]>(
    `SELECT store_id, doc_key, schema_version, generation, payload_json,
            content_sha256, updated_at_ms, updated_by_engine
     FROM state_doc WHERE store_id = ?1 AND doc_key = ?2`,
  ).get(storeId, docKey);
  return row ? mapStateDocRow(row) : null;
}

export function listStateDocs(db: Database, storeId: string): StateDocRow[] {
  return db.query<RawStateDocRow, [string]>(
    `SELECT store_id, doc_key, schema_version, generation, payload_json,
            content_sha256, updated_at_ms, updated_by_engine
     FROM state_doc WHERE store_id = ?1 ORDER BY doc_key ASC`,
  ).all(storeId).map(mapStateDocRow);
}

export function listStateDocsByPrefix(db: Database, storeId: string, lowerInclusive: string, upperExclusive: string): StateDocRow[] {
  return db.query<RawStateDocRow, [string, string, string]>(
    `SELECT store_id, doc_key, schema_version, generation, payload_json,
            content_sha256, updated_at_ms, updated_by_engine
     FROM state_doc
     WHERE store_id = ?1 AND doc_key >= ?2 AND doc_key < ?3
     ORDER BY doc_key ASC`,
  ).all(storeId, lowerInclusive, upperExclusive).map(mapStateDocRow);
}

export function upsertStateDoc(
  db: Database,
  input: {
    readonly storeId: string;
    readonly docKey: string;
    readonly schemaVersion?: number;
    readonly generation?: number;
    readonly payloadJson: string;
    readonly updatedAtMs: number;
    readonly updatedByEngine?: OcxDbEngine;
  },
): { readonly generation: number; readonly contentSha256: string } {
  const schemaVersion = assertStrictSafeInt(input.schemaVersion ?? 1, "schema_version", 1);
  const updatedAtMs = assertStrictTimestampMs(input.updatedAtMs, "updated_at_ms");
  const engine: OcxDbEngine = input.updatedByEngine ?? "ts";
  const contentSha256 = sha256Utf8(input.payloadJson);
  const existing = getStateDoc(db, input.storeId, input.docKey);
  const nextGeneration = input.generation !== undefined
    ? assertStrictSafeInt(input.generation, "generation", 1)
    : (existing ? assertStrictSafeInt(existing.generation + 1, "generation", 1) : 1);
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
  ).run(input.storeId, input.docKey, schemaVersion, nextGeneration, input.payloadJson, contentSha256, updatedAtMs, engine);
  return { generation: nextGeneration, contentSha256 };
}

export function deleteStateDoc(db: Database, storeId: string, docKey: string): boolean {
  return db.query("DELETE FROM state_doc WHERE store_id = ?1 AND doc_key = ?2").run(storeId, docKey).changes > 0;
}

export function recordStoreConflict(db: Database, input: StoreConflictInput): number {
  const detectedAtMs = assertStrictTimestampMs(input.detectedAtMs, "detected_at_ms");
  const expectedGen = input.expectedGeneration === undefined || input.expectedGeneration === null
    ? null
    : assertStrictSafeInt(input.expectedGeneration, "expected_generation", 0);
  const observedGen = input.observedGeneration === undefined || input.observedGeneration === null
    ? null
    : assertStrictSafeInt(input.observedGeneration, "observed_generation", 0);
  const detailJson = JSON.stringify(clonePlainJsonObject(input.detail, "conflict detail"));
  const row = db.query<{ id: number }, [string, string, string, number | null, number | null, string | null, string | null, string, number]>(
    `INSERT INTO store_conflict
       (store_id, entity_key, conflict_kind, expected_generation, observed_generation,
        local_sha256, remote_sha256, detail_json, status, detected_at_ms)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', ?9)
     RETURNING id`,
  ).get(
    input.storeId,
    input.entityKey,
    input.conflictKind,
    expectedGen,
    observedGen,
    input.localSha256 ?? null,
    input.remoteSha256 ?? null,
    detailJson,
    detectedAtMs,
  );
  return row!.id;
}
