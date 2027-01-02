import { withWriteTransaction, type OcxDbHandle } from "../connection";

export const OCX_CACHE_STORES = [
  "price-catalog",
  "reasoning-metadata",
  "azure-model-metadata",
  "kiro-model-catalog",
  "antigravity-wire-snapshot",
  "codex-discovered-models",
] as const;

export type OcxCacheStoreId = (typeof OCX_CACHE_STORES)[number];

export interface OcxCacheDocRow {
  readonly namespace: string;
  readonly docKey: string;
  readonly contentJson: string;
  readonly etag: string | null;
  readonly expiresAtMs: number | null;
  readonly updatedAtMs: number;
}

export interface OcxCacheDocPutInput {
  readonly namespace: string;
  readonly docKey: string;
  readonly contentJson: string;
  readonly etag?: string | null;
  readonly expiresAtMs?: number | null;
  readonly updatedAtMs?: number;
}

export interface OcxCacheDocReadOptions {
  readonly nowUnixMs?: number;
  readonly includeExpired?: boolean;
}

export interface OcxCacheEntry<T> {
  readonly namespace: OcxCacheStoreId;
  readonly docKey: string;
  readonly value: T;
  readonly etag: string | null;
  readonly expiresAtMs: number | null;
  readonly updatedAtMs: number;
}

export interface OcxCachePutOptions {
  readonly etag?: string | null;
  readonly expiresAtMs?: number | null;
  readonly updatedAtMs?: number;
}

export interface OcxCacheStoreDao<T> {
  readonly namespace: OcxCacheStoreId;
  get(docKey: string, options?: OcxCacheDocReadOptions): OcxCacheEntry<T> | null;
  put(docKey: string, value: T, options?: OcxCachePutOptions): OcxCacheEntry<T>;
  delete(docKey: string): boolean;
  list(options?: OcxCacheDocReadOptions): OcxCacheEntry<T>[];
  pruneExpired(nowUnixMs?: number): number;
  clear(): number;
}

export interface OcxCacheDao {
  get<T>(namespace: OcxCacheStoreId, docKey: string, options?: OcxCacheDocReadOptions): OcxCacheEntry<T> | null;
  put<T>(namespace: OcxCacheStoreId, docKey: string, value: T, options?: OcxCachePutOptions): OcxCacheEntry<T>;
  delete(namespace: OcxCacheStoreId, docKey: string): boolean;
  list<T>(namespace: OcxCacheStoreId, options?: OcxCacheDocReadOptions): OcxCacheEntry<T>[];
  pruneExpired(namespace?: OcxCacheStoreId, nowUnixMs?: number): number;
  clear(namespace: OcxCacheStoreId): number;
  store<T>(namespace: OcxCacheStoreId): OcxCacheStoreDao<T>;
}

export class OcxCacheSecretError extends Error {
  readonly code = "OCX_CACHE_SECRET_REJECTED";
  constructor(readonly fieldPath: string) {
    super(`refusing to store secret-bearing field in ocx.db cache_doc: ${fieldPath}`);
    this.name = "OcxCacheSecretError";
  }
}

interface RawCacheDocRow {
  namespace: string;
  doc_key: string;
  content_json: string;
  etag: string | null;
  expires_at_ms: number | null;
  updated_at_ms: number;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  "access_token", "accesstoken", "api_key", "apikey", "auth_token", "authtoken",
  "authorization", "bearer_token", "bearertoken", "client_secret", "clientsecret",
  "cookie", "credential", "credentials", "id_token", "idtoken", "password",
  "private_key", "privatekey", "refresh_token", "refreshtoken", "secret",
  "session_token", "sessiontoken", "set_cookie", "setcookie",
]);

const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

function mapRawRow(row: RawCacheDocRow): OcxCacheDocRow {
  return {
    namespace: row.namespace,
    docKey: row.doc_key,
    contentJson: row.content_json,
    etag: row.etag,
    expiresAtMs: row.expires_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function scanForSecrets(value: unknown, path: string, seen: Set<unknown>): void {
  if (typeof value === "string") {
    if (PEM_PRIVATE_KEY_PATTERN.test(value)) throw new OcxCacheSecretError(path || "$");
    return;
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) scanForSecrets(value[i], `${path}[${i}]`, seen);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_SECRET_KEYS.has(key.trim().toLowerCase().replaceAll("-", "_"))) {
      throw new OcxCacheSecretError(childPath);
    }
    scanForSecrets(child, childPath, seen);
  }
}

export function assertNoSecretCachePayload(value: unknown): void {
  scanForSecrets(value, "", new Set());
}

export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) out[key] = canonicalizeJsonValue(child);
  }
  return out;
}

export function canonicalCacheJson(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

export function assertCacheDocKey(label: string, value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`cache_doc ${label} must be a non-empty string`);
  }
}

export function normalizeCacheTimestamp(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new Error(`invalid cache_doc timestamp: ${resolved}`);
  }
  return resolved;
}

export function normalizeCacheExpiry(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`invalid cache_doc expires_at_ms: ${value}`);
  }
  return value;
}

export function getCacheDocRow(
  handle: OcxDbHandle,
  namespace: string,
  docKey: string,
  options: OcxCacheDocReadOptions = {},
): OcxCacheDocRow | null {
  assertCacheDocKey("namespace", namespace);
  assertCacheDocKey("doc_key", docKey);
  const row = handle.db
    .query<RawCacheDocRow, [string, string]>(
      `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
       FROM cache_doc WHERE namespace = ?1 AND doc_key = ?2`,
    )
    .get(namespace, docKey);
  if (!row) return null;
  const nowUnixMs = options.nowUnixMs ?? Date.now();
  if (!options.includeExpired && row.expires_at_ms !== null && row.expires_at_ms <= nowUnixMs) return null;
  return mapRawRow(row);
}

export function putCacheDocRow(handle: OcxDbHandle, input: OcxCacheDocPutInput): OcxCacheDocRow {
  assertCacheDocKey("namespace", input.namespace);
  assertCacheDocKey("doc_key", input.docKey);
  const etag = input.etag ?? null;
  const expiresAtMs = normalizeCacheExpiry(input.expiresAtMs);
  const updatedAtMs = normalizeCacheTimestamp(input.updatedAtMs, Date.now());

  return withWriteTransaction(handle, db => {
    db.query(
      `INSERT INTO cache_doc (namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(namespace, doc_key) DO UPDATE SET
         content_json = excluded.content_json,
         etag = excluded.etag,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms
       WHERE cache_doc.content_json IS NOT excluded.content_json
          OR cache_doc.etag IS NOT excluded.etag
          OR cache_doc.expires_at_ms IS NOT excluded.expires_at_ms`,
    ).run(input.namespace, input.docKey, input.contentJson, etag, expiresAtMs, updatedAtMs);

    const stored = db
      .query<RawCacheDocRow, [string, string]>(
        `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
         FROM cache_doc WHERE namespace = ?1 AND doc_key = ?2`,
      )
      .get(input.namespace, input.docKey);
    if (!stored) throw new Error(`cache_doc row missing after upsert: ${input.namespace}/${input.docKey}`);
    return mapRawRow(stored);
  });
}

export function putCacheDocBatch(
  handle: OcxDbHandle,
  namespace: string,
  puts: readonly Omit<OcxCacheDocPutInput, "namespace">[],
  deleteKeys: readonly string[] = [],
): void {
  assertCacheDocKey("namespace", namespace);
  const now = Date.now();
  const prepared = puts.map(item => {
    assertCacheDocKey("doc_key", item.docKey);
    return {
      docKey: item.docKey,
      contentJson: item.contentJson,
      etag: item.etag ?? null,
      expiresAtMs: normalizeCacheExpiry(item.expiresAtMs),
      updatedAtMs: normalizeCacheTimestamp(item.updatedAtMs, now),
    };
  });
  for (const key of deleteKeys) assertCacheDocKey("doc_key", key);

  withWriteTransaction(handle, db => {
    const upsert = db.query(
      `INSERT INTO cache_doc (namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(namespace, doc_key) DO UPDATE SET
         content_json = excluded.content_json,
         etag = excluded.etag,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms
       WHERE cache_doc.content_json IS NOT excluded.content_json
          OR cache_doc.etag IS NOT excluded.etag
          OR cache_doc.expires_at_ms IS NOT excluded.expires_at_ms`,
    );
    for (const item of prepared) {
      upsert.run(namespace, item.docKey, item.contentJson, item.etag, item.expiresAtMs, item.updatedAtMs);
    }
    const remove = db.query("DELETE FROM cache_doc WHERE namespace = ?1 AND doc_key = ?2");
    for (const key of deleteKeys) remove.run(namespace, key);
  });
}

export function deleteCacheDocRow(handle: OcxDbHandle, namespace: string, docKey: string): boolean {
  assertCacheDocKey("namespace", namespace);
  assertCacheDocKey("doc_key", docKey);
  return withWriteTransaction(handle, db =>
    db.query("DELETE FROM cache_doc WHERE namespace = ?1 AND doc_key = ?2").run(namespace, docKey).changes > 0,
  );
}

export function listCacheDocRows(
  handle: OcxDbHandle,
  namespace: string,
  options: OcxCacheDocReadOptions = {},
): OcxCacheDocRow[] {
  assertCacheDocKey("namespace", namespace);
  const nowUnixMs = options.nowUnixMs ?? Date.now();
  const rows = options.includeExpired
    ? handle.db
        .query<RawCacheDocRow, [string]>(
          `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
           FROM cache_doc WHERE namespace = ?1 ORDER BY doc_key ASC`,
        )
        .all(namespace)
    : handle.db
        .query<RawCacheDocRow, [string, number]>(
          `SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms
           FROM cache_doc WHERE namespace = ?1 AND (expires_at_ms IS NULL OR expires_at_ms > ?2)
           ORDER BY doc_key ASC`,
        )
        .all(namespace, nowUnixMs);
  return rows.map(mapRawRow);
}

export function pruneExpiredCacheDocs(
  handle: OcxDbHandle,
  options: { readonly namespace?: string; readonly nowUnixMs?: number } = {},
): number {
  const nowUnixMs = options.nowUnixMs ?? Date.now();
  return withWriteTransaction(handle, db =>
    options.namespace !== undefined
      ? db.query("DELETE FROM cache_doc WHERE namespace = ?1 AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?2")
          .run(options.namespace, nowUnixMs).changes
      : db.query("DELETE FROM cache_doc WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?1")
          .run(nowUnixMs).changes,
  );
}

export function clearCacheDocNamespace(handle: OcxDbHandle, namespace: string): number {
  assertCacheDocKey("namespace", namespace);
  return withWriteTransaction(handle, db =>
    db.query("DELETE FROM cache_doc WHERE namespace = ?1").run(namespace).changes,
  );
}

function parseTypedEntry<T>(namespace: OcxCacheStoreId, row: OcxCacheDocRow): OcxCacheEntry<T> | null {
  try {
    return {
      namespace,
      docKey: row.docKey,
      value: JSON.parse(row.contentJson) as T,
      etag: row.etag,
      expiresAtMs: row.expiresAtMs,
      updatedAtMs: row.updatedAtMs,
    };
  } catch {
    return null;
  }
}

export function createOcxCacheDao(handle: OcxDbHandle): OcxCacheDao {
  const dao: OcxCacheDao = {
    get<T>(namespace: OcxCacheStoreId, docKey: string, options?: OcxCacheDocReadOptions): OcxCacheEntry<T> | null {
      const row = getCacheDocRow(handle, namespace, docKey, options);
      return row ? parseTypedEntry<T>(namespace, row) : null;
    },
    put<T>(namespace: OcxCacheStoreId, docKey: string, value: T, options: OcxCachePutOptions = {}): OcxCacheEntry<T> {
      assertNoSecretCachePayload(value);
      const stored = putCacheDocRow(handle, {
        namespace,
        docKey,
        contentJson: canonicalCacheJson(value),
        etag: options.etag,
        expiresAtMs: options.expiresAtMs,
        updatedAtMs: options.updatedAtMs,
      });
      return {
        namespace,
        docKey: stored.docKey,
        value,
        etag: stored.etag,
        expiresAtMs: stored.expiresAtMs,
        updatedAtMs: stored.updatedAtMs,
      };
    },
    delete: (namespace, docKey) => deleteCacheDocRow(handle, namespace, docKey),
    list<T>(namespace: OcxCacheStoreId, options?: OcxCacheDocReadOptions): OcxCacheEntry<T>[] {
      const out: OcxCacheEntry<T>[] = [];
      for (const row of listCacheDocRows(handle, namespace, options)) {
        const entry = parseTypedEntry<T>(namespace, row);
        if (entry) out.push(entry);
      }
      return out;
    },
    pruneExpired: (namespace, nowUnixMs) => pruneExpiredCacheDocs(handle, { namespace, nowUnixMs }),
    clear: namespace => clearCacheDocNamespace(handle, namespace),
    store<T>(namespace: OcxCacheStoreId): OcxCacheStoreDao<T> {
      return {
        namespace,
        get: (docKey, options) => dao.get<T>(namespace, docKey, options),
        put: (docKey, value, options) => dao.put<T>(namespace, docKey, value, options),
        delete: docKey => dao.delete(namespace, docKey),
        list: options => dao.list<T>(namespace, options),
        pruneExpired: nowUnixMs => dao.pruneExpired(namespace, nowUnixMs),
        clear: () => dao.clear(namespace),
      };
    },
  };
  return dao;
}
