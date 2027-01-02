import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { OcxDbEngine, OcxDbHandle } from "../connection";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEX_64_RE = /^[a-f0-9]{64}$/;

interface StateDocRecord<T> {
  readonly storeId: string;
  readonly docKey: string;
  readonly schemaVersion: number;
  readonly generation: number;
  readonly payload: T;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

interface CacheDocRecord<T> {
  readonly namespace: string;
  readonly docKey: string;
  readonly content: T;
  readonly etag: string | null;
  readonly expiresAtMs: number | null;
  readonly updatedAtMs: number;
}

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX_64_RE.test(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function nullProtoRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>;
}

export function isForbiddenPropertyKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

export function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => sanitizeJsonValue(item));
  const out = nullProtoRecord<unknown>();
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || item === undefined) continue;
    out[key] = sanitizeJsonValue(item);
  }
  return out;
}

export function extractExtraFields(
  source: Readonly<Record<string, unknown>>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const extra = nullProtoRecord<unknown>();
  let count = 0;
  for (const [key, value] of Object.entries(source)) {
    if (knownKeys.has(key) || FORBIDDEN_KEYS.has(key) || value === undefined) continue;
    extra[key] = sanitizeJsonValue(value);
    count += 1;
  }
  return count > 0 ? extra : undefined;
}

export function mergeExtraFields(
  base: Readonly<Record<string, unknown>>,
  extra?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out = nullProtoRecord<unknown>();
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (FORBIDDEN_KEYS.has(key) || value === undefined) continue;
      out[key] = sanitizeJsonValue(value);
    }
  }
  for (const [key, value] of Object.entries(base)) {
    if (FORBIDDEN_KEYS.has(key) || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

export function normalizeDeadlineMs(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number`);
  }
  const ceiled = Math.ceil(value);
  if (!Number.isSafeInteger(ceiled)) {
    throw new RangeError(`${field} exceeds safe integer range`);
  }
  return ceiled;
}

export function normalizeTimestampMs(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number`);
  }
  const floored = Math.floor(value);
  if (!Number.isSafeInteger(floored)) {
    throw new RangeError(`${field} exceeds safe integer range`);
  }
  return floored;
}

export function normalizeNonNegativeInt(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

interface RawStateDocRow {
  store_id: string;
  doc_key: string;
  schema_version: number;
  generation: number;
  payload_json: string;
  content_sha256: string;
  updated_at_ms: number;
  updated_by_engine: string;
}

function hydrateStateDocRow<T>(row: RawStateDocRow): StateDocRecord<T> {
  return {
    storeId: row.store_id,
    docKey: row.doc_key,
    schemaVersion: row.schema_version,
    generation: row.generation,
    payload: sanitizeJsonValue(JSON.parse(row.payload_json)) as T,
    contentSha256: row.content_sha256,
    updatedAtMs: row.updated_at_ms,
    updatedByEngine: row.updated_by_engine === "rust" ? "rust" : "ts",
  };
}

export function readStateDocOnDb<T>(
  db: Database,
  storeId: string,
  docKey: string,
): StateDocRecord<T> | null {
  const row = db
    .query<RawStateDocRow, [string, string]>(
      `SELECT store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine
       FROM state_doc
       WHERE store_id = ?1 AND doc_key = ?2`,
    )
    .get(storeId, docKey);
  return row ? hydrateStateDocRow<T>(row) : null;
}

export function readStateDoc<T>(
  handle: OcxDbHandle,
  storeId: string,
  docKey: string,
): StateDocRecord<T> | null {
  return readStateDocOnDb<T>(handle.db, storeId, docKey);
}

export function listStateDocsOnDb<T>(
  db: Database,
  storeId: string,
  keyPrefix?: string,
): StateDocRecord<T>[] {
  let rows: RawStateDocRow[];
  if (keyPrefix === undefined) {
    rows = db
      .query<RawStateDocRow, [string]>(
        `SELECT store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine
         FROM state_doc
         WHERE store_id = ?1
         ORDER BY doc_key ASC`,
      )
      .all(storeId);
  } else {
    const bound = nextPrefixBound(keyPrefix);
    rows = bound !== null
      ? db
        .query<RawStateDocRow, [string, string, string]>(
          `SELECT store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine
           FROM state_doc
           WHERE store_id = ?1 AND doc_key >= ?2 AND doc_key < ?3
           ORDER BY doc_key ASC`,
        )
        .all(storeId, keyPrefix, bound)
      : db
        .query<RawStateDocRow, [string, string]>(
          `SELECT store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine
           FROM state_doc
           WHERE store_id = ?1 AND doc_key >= ?2
           ORDER BY doc_key ASC`,
        )
        .all(storeId, keyPrefix);
  }
  return rows.map(row => hydrateStateDocRow<T>(row));
}

export function listStateDocs<T>(
  handle: OcxDbHandle,
  storeId: string,
  keyPrefix?: string,
): StateDocRecord<T>[] {
  return listStateDocsOnDb<T>(handle.db, storeId, keyPrefix);
}

function nextPrefixBound(prefix: string): string | null {
  const codePoints = Array.from(prefix);
  for (let i = codePoints.length - 1; i >= 0; i -= 1) {
    const cp = codePoints[i]!.codePointAt(0)!;
    if (cp < 0x10ffff) {
      const nextCp = cp === 0xd7ff ? 0xe000 : cp + 1;
      return `${codePoints.slice(0, i).join("")}${String.fromCodePoint(nextCp)}`;
    }
  }
  return null;
}

export function upsertStateDocOnDb(
  db: Database,
  params: {
    readonly storeId: string;
    readonly docKey: string;
    readonly schemaVersion?: number;
    readonly payload: unknown;
    readonly updatedAtMs: number;
    readonly engine?: OcxDbEngine;
  },
): { readonly generation: number; readonly contentSha256: string } {
  const schemaVersion = params.schemaVersion ?? 1;
  const updatedAtMs = normalizeTimestampMs(params.updatedAtMs, "updatedAtMs");
  const engine: OcxDbEngine = params.engine ?? "ts";
  const payloadJson = JSON.stringify(sanitizeJsonValue(params.payload));
  const contentSha256 = sha256Utf8(payloadJson);
  const row = db
    .query<{ generation: number }, [string, string, number, string, string, number, string]>(
      `INSERT INTO state_doc
         (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
       VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?7)
       ON CONFLICT(store_id, doc_key) DO UPDATE SET
         schema_version = excluded.schema_version,
         generation = state_doc.generation + 1,
         payload_json = excluded.payload_json,
         content_sha256 = excluded.content_sha256,
         updated_at_ms = excluded.updated_at_ms,
         updated_by_engine = excluded.updated_by_engine
       RETURNING generation`,
    )
    .get(params.storeId, params.docKey, schemaVersion, payloadJson, contentSha256, updatedAtMs, engine);
  return { generation: row?.generation ?? 1, contentSha256 };
}

export function deleteStateDocOnDb(db: Database, storeId: string, docKey: string): number {
  return db
    .query("DELETE FROM state_doc WHERE store_id = ?1 AND doc_key = ?2")
    .run(storeId, docKey).changes;
}

export function deleteStateDocsByPrefixOnDb(db: Database, storeId: string, prefix: string): number {
  const bound = nextPrefixBound(prefix);
  if (bound === null) {
    return db
      .query("DELETE FROM state_doc WHERE store_id = ?1 AND doc_key >= ?2")
      .run(storeId, prefix).changes;
  }
  return db
    .query("DELETE FROM state_doc WHERE store_id = ?1 AND doc_key >= ?2 AND doc_key < ?3")
    .run(storeId, prefix, bound).changes;
}

export function deleteAllStateDocsOnDb(db: Database, storeId: string): number {
  return db.query("DELETE FROM state_doc WHERE store_id = ?1").run(storeId).changes;
}

interface RawCacheDocRow {
  namespace: string;
  doc_key: string;
  content_json: string;
  etag: string | null;
  expires_at_ms: number | null;
  updated_at_ms: number;
}

function hydrateCacheDocRow<T>(row: RawCacheDocRow): CacheDocRecord<T> {
  return {
    namespace: row.namespace,
    docKey: row.doc_key,
    content: sanitizeJsonValue(JSON.parse(row.content_json)) as T,
    etag: row.etag,
    expiresAtMs: row.expires_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function readCacheDocOnDb<T>(
  db: Database,
  namespace: string,
  docKey: string,
  nowMs?: number,
): CacheDocRecord<T> | null {
  const row = db
    .query<RawCacheDocRow, [string, string]>(
      `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
       FROM cache_doc
       WHERE namespace = ?1 AND doc_key = ?2`,
    )
    .get(namespace, docKey);
  if (!row) return null;
  if (nowMs !== undefined && row.expires_at_ms !== null && row.expires_at_ms <= nowMs) return null;
  return hydrateCacheDocRow<T>(row);
}

export function listCacheDocsOnDb<T>(
  db: Database,
  namespace: string,
  options: { readonly keyPrefix?: string; readonly nowMs?: number } = {},
): CacheDocRecord<T>[] {
  let rows: RawCacheDocRow[];
  if (options.keyPrefix === undefined) {
    rows = db
      .query<RawCacheDocRow, [string]>(
        `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
         FROM cache_doc
         WHERE namespace = ?1
         ORDER BY doc_key ASC`,
      )
      .all(namespace);
  } else {
    const bound = nextPrefixBound(options.keyPrefix);
    rows = bound !== null
      ? db
        .query<RawCacheDocRow, [string, string, string]>(
          `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
           FROM cache_doc
           WHERE namespace = ?1 AND doc_key >= ?2 AND doc_key < ?3
           ORDER BY doc_key ASC`,
        )
        .all(namespace, options.keyPrefix, bound)
      : db
        .query<RawCacheDocRow, [string, string]>(
          `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
           FROM cache_doc
           WHERE namespace = ?1 AND doc_key >= ?2
           ORDER BY doc_key ASC`,
        )
        .all(namespace, options.keyPrefix);
  }
  const out: CacheDocRecord<T>[] = [];
  for (const row of rows) {
    if (options.nowMs !== undefined && row.expires_at_ms !== null && row.expires_at_ms <= options.nowMs) continue;
    out.push(hydrateCacheDocRow<T>(row));
  }
  return out;
}

export function upsertCacheDocOnDb(
  db: Database,
  params: {
    readonly namespace: string;
    readonly docKey: string;
    readonly content: unknown;
    readonly etag?: string | null;
    readonly expiresAtMs?: number | null;
    readonly updatedAtMs: number;
  },
): void {
  const contentJson = JSON.stringify(sanitizeJsonValue(params.content));
  const updatedAtMs = normalizeTimestampMs(params.updatedAtMs, "updatedAtMs");
  const expiresAtMs =
    params.expiresAtMs === undefined || params.expiresAtMs === null
      ? null
      : normalizeDeadlineMs(params.expiresAtMs, "expiresAtMs");
  db.query(
    `INSERT INTO cache_doc (namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(namespace, doc_key) DO UPDATE SET
       content_json = excluded.content_json,
       etag = excluded.etag,
       expires_at_ms = excluded.expires_at_ms,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(params.namespace, params.docKey, contentJson, params.etag ?? null, expiresAtMs, updatedAtMs);
}

export function deleteCacheDocOnDb(db: Database, namespace: string, docKey: string): number {
  return db
    .query("DELETE FROM cache_doc WHERE namespace = ?1 AND doc_key = ?2")
    .run(namespace, docKey).changes;
}
