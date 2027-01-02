import type { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER } from "../../../codex/routing/thread-affinity-store";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
} from "../../../lib/private-sqlite-path";
import { assertStoreFormatSupported } from "../../format-guard";
import { readSqliteWithoutWriting } from "../../sqlite-version-probe";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  deleteStateDocOnDb,
  deleteStateDocsByPrefixOnDb,
  isHex64,
  listStateDocs,
  listStateDocsOnDb,
  normalizeTimestampMs,
  readStateDoc,
  readStateDocOnDb,
  upsertStateDocOnDb,
} from "./doc-codec";
import {
  CODEX_AFFINITY_KEY_FILENAME,
  codexAffinityKeyPath,
  loadOrCreateExternalSecretBytes,
  readExternalSecretBytes,
} from "./external-secret";

export const CODEX_AFFINITY_STORE_ID = "codex-affinity";
export const CODEX_AFFINITY_HMAC_KEY_BYTES = 32;
export const CODEX_AFFINITY_TTL_MS = 24 * 60 * 60_000;
export const CODEX_AFFINITY_MAX_ROWS = 2048;

const CODEX_META_KEY = "__meta__";
const CODEX_THREAD_PREFIX = "t:";
const CODEX_ISSUER_PREFIX = "i:";
const CODEX_BASE_SCOPES: ReadonlySet<string> = new Set(["legacy", "shared", "reserve"]);
const CODEX_KEY_CHECK_DOMAIN = "opencodex/codex-affinity/key-check/v1";

export class CodexAffinityKeyMismatchError extends Error {
  readonly code = "OCX_CODEX_AFFINITY_KEY_MISMATCH";
  constructor(message = "codex affinity HMAC key does not match external key file") {
    super(message);
    this.name = "CodexAffinityKeyMismatchError";
  }
}

export interface CodexAffinityMeta {
  readonly clean: 0 | 1;
  readonly keyCheck: string;
}

export interface CodexAffinitySessionReceipt {
  readonly hmacKey: Buffer;
  readonly keyCheck: string;
  readonly discardedDirty: boolean;
  readonly prunedRows: number;
}

export interface CodexThreadAffinityRow {
  readonly rowKey: string;
  readonly scope: string;
  readonly accountId: string;
  readonly fence: string;
  readonly createdAtMs: number;
  readonly lastUsedAtMs: number;
}

export interface CodexIssuerAffinityRow {
  readonly rowKey: string;
  readonly accountId: string;
  readonly fence: string | null;
  readonly lastUsedAtMs: number;
}

export interface ResolvedCodexIssuerAffinity {
  readonly issuer: string;
  readonly storedAccountId: string;
  readonly storedFence: string | null;
  readonly lastUsedAtMs: number;
}

export interface LegacyCodexAffinityImportResult {
  readonly importedThreads: number;
  readonly importedIssuers: number;
  readonly discardedDirty: boolean;
  readonly adoptedExternalKey: boolean;
}

export interface CodexAffinityWriteOptions {
  readonly nowMs?: number;
  readonly engine?: OcxDbEngine;
}

export function loadOrCreateCodexAffinityHmacKey(homeDir: string): Buffer {
  return loadOrCreateExternalSecretBytes(homeDir, CODEX_AFFINITY_KEY_FILENAME, CODEX_AFFINITY_HMAC_KEY_BYTES);
}

export function readCodexAffinityHmacKey(homeDir: string): Buffer | null {
  return readExternalSecretBytes(codexAffinityKeyPath(homeDir), CODEX_AFFINITY_HMAC_KEY_BYTES, CODEX_AFFINITY_HMAC_KEY_BYTES);
}

export function deriveCodexAffinityRowKey(
  hmacKey: Uint8Array, kind: "conversation" | "issuer", family: string, thread: string,
): string {
  if (hmacKey.byteLength !== CODEX_AFFINITY_HMAC_KEY_BYTES) throw new RangeError("codex affinity HMAC key must be 32 bytes");
  return createHmac("sha256", hmacKey)
    .update(`opencodex/codex-affinity/${kind}/v1\0`)
    .update(family).update("\0").update(thread).digest("hex");
}

export function deriveCodexAffinityKeyCheck(hmacKey: Uint8Array): string {
  if (hmacKey.byteLength !== CODEX_AFFINITY_HMAC_KEY_BYTES) throw new RangeError("codex affinity HMAC key must be 32 bytes");
  return createHmac("sha256", hmacKey).update(CODEX_KEY_CHECK_DOMAIN).digest("hex");
}

export function isValidCodexAffinityScope(scope: string): boolean {
  if (CODEX_BASE_SCOPES.has(scope)) return true;
  const match = /^model-detour:([^:]+):(.+)$/s.exec(scope);
  return match !== null && CODEX_BASE_SCOPES.has(match[1]!) && Buffer.byteLength(match[2]!, "utf8") <= 512;
}

function threadDocKey(rowKey: string, scope: string): string {
  return `${CODEX_THREAD_PREFIX}${rowKey}\0${scope}`;
}

function issuerDocKey(rowKey: string): string {
  return `${CODEX_ISSUER_PREFIX}${rowKey}`;
}

function isThreadRowExpired(row: CodexThreadAffinityRow, nowMs: number): boolean {
  return row.createdAtMs > nowMs || row.lastUsedAtMs > nowMs || nowMs - row.lastUsedAtMs > CODEX_AFFINITY_TTL_MS;
}

function isIssuerRowExpired(row: CodexIssuerAffinityRow, nowMs: number): boolean {
  return row.lastUsedAtMs > nowMs || nowMs - row.lastUsedAtMs > CODEX_AFFINITY_TTL_MS;
}

function pruneCodexAffinityOnDb(db: Database, nowMs: number): number {
  let pruned = 0;
  const liveThreads: Array<{ docKey: string; row: CodexThreadAffinityRow }> = [];
  for (const doc of listStateDocsOnDb<CodexThreadAffinityRow>(db, CODEX_AFFINITY_STORE_ID, CODEX_THREAD_PREFIX)) {
    if (isThreadRowExpired(doc.payload, nowMs)) {
      pruned += deleteStateDocOnDb(db, CODEX_AFFINITY_STORE_ID, doc.docKey);
    } else {
      liveThreads.push({ docKey: doc.docKey, row: doc.payload });
    }
  }
  if (liveThreads.length > CODEX_AFFINITY_MAX_ROWS) {
    liveThreads.sort((a, b) => {
      const aDetour = a.row.scope.startsWith("model-detour:") ? 1 : 0;
      const bDetour = b.row.scope.startsWith("model-detour:") ? 1 : 0;
      if (aDetour !== bDetour) return aDetour - bDetour;
      if (b.row.lastUsedAtMs !== a.row.lastUsedAtMs) return b.row.lastUsedAtMs - a.row.lastUsedAtMs;
      return a.docKey.localeCompare(b.docKey);
    });
    for (const victim of liveThreads.slice(CODEX_AFFINITY_MAX_ROWS)) {
      pruned += deleteStateDocOnDb(db, CODEX_AFFINITY_STORE_ID, victim.docKey);
    }
  }
  const liveIssuers: Array<{ docKey: string; row: CodexIssuerAffinityRow }> = [];
  for (const doc of listStateDocsOnDb<CodexIssuerAffinityRow>(db, CODEX_AFFINITY_STORE_ID, CODEX_ISSUER_PREFIX)) {
    if (isIssuerRowExpired(doc.payload, nowMs)) {
      pruned += deleteStateDocOnDb(db, CODEX_AFFINITY_STORE_ID, doc.docKey);
    } else {
      liveIssuers.push({ docKey: doc.docKey, row: doc.payload });
    }
  }
  if (liveIssuers.length > CODEX_AFFINITY_MAX_ROWS) {
    liveIssuers.sort((a, b) => b.row.lastUsedAtMs - a.row.lastUsedAtMs || a.docKey.localeCompare(b.docKey));
    for (const victim of liveIssuers.slice(CODEX_AFFINITY_MAX_ROWS)) {
      pruned += deleteStateDocOnDb(db, CODEX_AFFINITY_STORE_ID, victim.docKey);
    }
  }
  return pruned;
}

export function openCodexAffinitySession(
  handle: OcxDbHandle,
  homeDir: string,
  options: CodexAffinityWriteOptions = {},
): CodexAffinitySessionReceipt {
  const hmacKey = loadOrCreateCodexAffinityHmacKey(homeDir);
  const keyCheck = deriveCodexAffinityKeyCheck(hmacKey);
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";

  const outcome = withWriteTransaction(handle, db => {
    const meta = readStateDocOnDb<CodexAffinityMeta>(db, CODEX_AFFINITY_STORE_ID, CODEX_META_KEY)?.payload;
    const isCleanAndMatching = meta?.clean === 1 && meta.keyCheck === keyCheck;
    let discardedDirty = false;
    let prunedRows = 0;
    if (!isCleanAndMatching) {
      const removedThreads = deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, CODEX_THREAD_PREFIX);
      const removedIssuers = deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, CODEX_ISSUER_PREFIX);
      prunedRows = removedThreads + removedIssuers;
      discardedDirty = prunedRows > 0 || (meta !== undefined && meta.clean !== 1);
    } else {
      prunedRows = pruneCodexAffinityOnDb(db, nowMs);
    }
    upsertStateDocOnDb(db, {
      storeId: CODEX_AFFINITY_STORE_ID,
      docKey: CODEX_META_KEY,
      payload: { clean: 0, keyCheck } satisfies CodexAffinityMeta,
      updatedAtMs: nowMs,
      engine,
    });
    return { discardedDirty, prunedRows };
  });

  return { hmacKey, keyCheck, ...outcome };
}

export function closeCodexAffinitySessionClean(
  handle: OcxDbHandle,
  options: CodexAffinityWriteOptions = {},
): number {
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const meta = readStateDocOnDb<CodexAffinityMeta>(db, CODEX_AFFINITY_STORE_ID, CODEX_META_KEY)?.payload;
    if (!meta || !isHex64(meta.keyCheck)) {
      throw new Error("cannot close codex affinity session cleanly without an open session metadata row");
    }
    const pruned = pruneCodexAffinityOnDb(db, nowMs);
    upsertStateDocOnDb(db, {
      storeId: CODEX_AFFINITY_STORE_ID,
      docKey: CODEX_META_KEY,
      payload: { clean: 1, keyCheck: meta.keyCheck } satisfies CodexAffinityMeta,
      updatedAtMs: nowMs,
      engine,
    });
    return pruned;
  });
}

export function bindCodexThreadAffinity(
  handle: OcxDbHandle,
  entry: CodexThreadAffinityRow,
  options: CodexAffinityWriteOptions = {},
): boolean {
  if (!isHex64(entry.rowKey) || !isValidCodexAffinityScope(entry.scope)) {
    throw new RangeError("invalid codex thread affinity rowKey or scope");
  }
  if (!entry.accountId || entry.accountId === "__main__" || !entry.fence) return false;
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const row: CodexThreadAffinityRow = {
    rowKey: entry.rowKey,
    scope: entry.scope,
    accountId: entry.accountId,
    fence: entry.fence,
    createdAtMs: normalizeTimestampMs(entry.createdAtMs, "createdAtMs"),
    lastUsedAtMs: normalizeTimestampMs(entry.lastUsedAtMs, "lastUsedAtMs"),
  };
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: CODEX_AFFINITY_STORE_ID,
      docKey: threadDocKey(row.rowKey, row.scope),
      payload: row,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return true;
}

export function touchCodexThreadAffinity(
  handle: OcxDbHandle,
  rowKey: string,
  scope: string,
  accountId: string,
  fence: string,
  lastUsedAtMs: number,
  options: CodexAffinityWriteOptions = {},
): boolean {
  if (!isHex64(rowKey) || !isValidCodexAffinityScope(scope) || !fence) return false;
  const touchedAt = normalizeTimestampMs(lastUsedAtMs, "lastUsedAtMs");
  const nowMs = normalizeTimestampMs(options.nowMs ?? touchedAt, "nowMs");
  return withWriteTransaction(handle, db => {
    const docKey = threadDocKey(rowKey, scope);
    const existing = readStateDocOnDb<CodexThreadAffinityRow>(db, CODEX_AFFINITY_STORE_ID, docKey)?.payload;
    if (!existing || existing.accountId !== accountId || existing.fence !== fence) return false;
    upsertStateDocOnDb(db, {
      storeId: CODEX_AFFINITY_STORE_ID,
      docKey,
      payload: { ...existing, lastUsedAtMs: Math.max(existing.lastUsedAtMs, touchedAt) },
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
    return true;
  });
}

export function getCodexThreadAffinityRows(
  handle: OcxDbHandle,
  rowKey: string,
  nowMs = Date.now(),
  scope?: string,
): CodexThreadAffinityRow[] {
  if (!isHex64(rowKey)) return [];
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  if (scope !== undefined) {
    if (!isValidCodexAffinityScope(scope)) return [];
    const row = readStateDoc<CodexThreadAffinityRow>(handle, CODEX_AFFINITY_STORE_ID, threadDocKey(rowKey, scope))?.payload;
    return row && !isThreadRowExpired(row, cutoff) ? [row] : [];
  }
  return listStateDocs<CodexThreadAffinityRow>(handle, CODEX_AFFINITY_STORE_ID, `${CODEX_THREAD_PREFIX}${rowKey}\0`)
    .map(doc => doc.payload)
    .filter(row => !isThreadRowExpired(row, cutoff))
    .sort((a, b) => b.lastUsedAtMs - a.lastUsedAtMs || a.scope.localeCompare(b.scope));
}

export function deleteCodexThreadAffinity(handle: OcxDbHandle, rowKey: string, scope?: string): number {
  if (!isHex64(rowKey)) return 0;
  return withWriteTransaction(handle, db =>
    scope === undefined
      ? deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, `${CODEX_THREAD_PREFIX}${rowKey}\0`)
      : deleteStateDocOnDb(db, CODEX_AFFINITY_STORE_ID, threadDocKey(rowKey, scope)),
  );
}

export function setCodexIssuerAffinity(
  handle: OcxDbHandle,
  entry: CodexIssuerAffinityRow,
  options: CodexAffinityWriteOptions = {},
): boolean {
  if (!isHex64(entry.rowKey)) throw new RangeError("invalid codex issuer affinity rowKey");
  if (!entry.accountId || entry.accountId === "__main__") return false;
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const row: CodexIssuerAffinityRow = {
    rowKey: entry.rowKey,
    accountId: entry.accountId,
    fence: entry.fence ? entry.fence : null,
    lastUsedAtMs: normalizeTimestampMs(entry.lastUsedAtMs, "lastUsedAtMs"),
  };
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: CODEX_AFFINITY_STORE_ID,
      docKey: issuerDocKey(row.rowKey),
      payload: row,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return true;
}

export function getCodexIssuerAffinity(
  handle: OcxDbHandle,
  rowKey: string,
  resolveFence: (accountId: string) => string | undefined,
  nowMs = Date.now(),
): ResolvedCodexIssuerAffinity | null {
  if (!isHex64(rowKey)) return null;
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  const row = readStateDoc<CodexIssuerAffinityRow>(handle, CODEX_AFFINITY_STORE_ID, issuerDocKey(rowKey))?.payload;
  if (!row || isIssuerRowExpired(row, cutoff)) return null;
  const issuer =
    row.fence && resolveFence(row.accountId) === row.fence
      ? row.accountId
      : CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER;
  return { issuer, storedAccountId: row.accountId, storedFence: row.fence, lastUsedAtMs: row.lastUsedAtMs };
}

export function clearAllCodexAffinities(handle: OcxDbHandle): number {
  return withWriteTransaction(handle, db => {
    const t = deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, CODEX_THREAD_PREFIX);
    const i = deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, CODEX_ISSUER_PREFIX);
    return t + i;
  });
}

interface LegacySqliteSnapshot {
  readonly secret: Buffer;
  readonly clean: number;
  readonly threads: CodexThreadAffinityRow[];
  readonly issuers: CodexIssuerAffinityRow[];
}

function readLegacyCodexAffinitySnapshot(legacySqlitePath: string): LegacySqliteSnapshot {
  if (!assertPrivateSqliteEntryOrMissing(legacySqlitePath)) {
    throw new Error("legacy codex affinity sqlite does not exist");
  }
  assertPrivateSqliteSidecars(legacySqlitePath);
  return readSqliteWithoutWriting(legacySqlitePath, db => {
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    assertStoreFormatSupported("codex-affinity", version);
    if (version !== 1) throw new Error(`unsupported legacy codex affinity version: ${version}`);
    const metaRows = db.query<{ name: string; value: unknown }, []>("SELECT name, value FROM meta").all();
    const secretVal = metaRows.find(r => r.name === "secret")?.value;
    const cleanVal = metaRows.find(r => r.name === "clean")?.value;
    if (!(secretVal instanceof Uint8Array) || secretVal.byteLength !== CODEX_AFFINITY_HMAC_KEY_BYTES) {
      throw new Error("legacy codex affinity sqlite has invalid HMAC secret metadata");
    }
    const clean = typeof cleanVal === "number" ? cleanVal : 0;
    if (clean !== 1) return { secret: Buffer.from(secretVal), clean, threads: [], issuers: [] };
    const threads = db
      .query<{ row_key: string; scope: string; account_id: string; fence: string; created_at: number; last_used_at: number }, []>(
        "SELECT row_key, scope, account_id, fence, created_at, last_used_at FROM threads",
      )
      .all()
      .filter(r => isHex64(r.row_key) && isValidCodexAffinityScope(r.scope) && r.account_id !== "__main__" && !!r.fence)
      .map(r => ({
        rowKey: r.row_key,
        scope: r.scope,
        accountId: r.account_id,
        fence: r.fence,
        createdAtMs: normalizeTimestampMs(r.created_at, "created_at"),
        lastUsedAtMs: normalizeTimestampMs(r.last_used_at, "last_used_at"),
      }));
    const issuers = db
      .query<{ row_key: string; account_id: string; fence: string | null; last_used_at: number }, []>(
        "SELECT row_key, account_id, fence, last_used_at FROM issuers",
      )
      .all()
      .filter(r => isHex64(r.row_key) && r.account_id !== "__main__")
      .map(r => ({
        rowKey: r.row_key,
        accountId: r.account_id,
        fence: r.fence ?? null,
        lastUsedAtMs: normalizeTimestampMs(r.last_used_at, "last_used_at"),
      }));
    return { secret: Buffer.from(secretVal), clean, threads, issuers };
  });
}

function resolveImportKey(
  homeDir: string,
  legacySecret: Buffer,
  adoptLegacyKeyIfMissing: boolean,
): { readonly activeKey: Buffer; readonly adoptedExternalKey: boolean } {
  const existingKey = readCodexAffinityHmacKey(homeDir);
  if (existingKey !== null) {
    if (!timingSafeEqual(existingKey, legacySecret)) {
      throw new CodexAffinityKeyMismatchError(
        "refusing legacy codex affinity import: external codex-affinity.key differs from legacy SQLite secret",
      );
    }
    return { activeKey: existingKey, adoptedExternalKey: false };
  }
  if (!adoptLegacyKeyIfMissing) {
    throw new CodexAffinityKeyMismatchError(
      "refusing legacy codex affinity import: no matching external codex-affinity.key exists",
    );
  }
  const activeKey = loadOrCreateExternalSecretBytes(
    homeDir,
    CODEX_AFFINITY_KEY_FILENAME,
    CODEX_AFFINITY_HMAC_KEY_BYTES,
    legacySecret,
  );
  if (!timingSafeEqual(activeKey, legacySecret)) {
    throw new CodexAffinityKeyMismatchError(
      "refusing legacy codex affinity import: concurrent external codex-affinity.key differs from legacy SQLite secret",
    );
  }
  return { activeKey, adoptedExternalKey: true };
}

export function importLegacyCodexAffinitySqlite(
  handle: OcxDbHandle,
  homeDir: string,
  legacySqlitePath: string,
  options: CodexAffinityWriteOptions & { readonly adoptLegacyKeyIfMissing?: boolean } = {},
): LegacyCodexAffinityImportResult {
  const legacy = readLegacyCodexAffinitySnapshot(legacySqlitePath);
  const { activeKey, adoptedExternalKey } = resolveImportKey(
    homeDir,
    legacy.secret,
    options.adoptLegacyKeyIfMissing === true,
  );
  const keyCheck = deriveCodexAffinityKeyCheck(activeKey);
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";

  return withWriteTransaction(handle, db => {
    const existingMeta = readStateDocOnDb<CodexAffinityMeta>(db, CODEX_AFFINITY_STORE_ID, CODEX_META_KEY)?.payload;
    if (existingMeta && existingMeta.keyCheck !== keyCheck) {
      throw new CodexAffinityKeyMismatchError("refusing legacy codex affinity import: ocx.db keyCheck mismatch");
    }
    if (legacy.clean !== 1) return { importedThreads: 0, importedIssuers: 0, discardedDirty: true, adoptedExternalKey };
    if (!existingMeta || existingMeta.clean !== 1) {
      deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, CODEX_THREAD_PREFIX);
      deleteStateDocsByPrefixOnDb(db, CODEX_AFFINITY_STORE_ID, CODEX_ISSUER_PREFIX);
    }
    let importedThreads = 0;
    for (const row of legacy.threads) {
      if (isThreadRowExpired(row, nowMs)) continue;
      upsertStateDocOnDb(db, { storeId: CODEX_AFFINITY_STORE_ID, docKey: threadDocKey(row.rowKey, row.scope), payload: row, updatedAtMs: nowMs, engine });
      importedThreads += 1;
    }
    let importedIssuers = 0;
    for (const row of legacy.issuers) {
      if (isIssuerRowExpired(row, nowMs)) continue;
      upsertStateDocOnDb(db, { storeId: CODEX_AFFINITY_STORE_ID, docKey: issuerDocKey(row.rowKey), payload: row, updatedAtMs: nowMs, engine });
      importedIssuers += 1;
    }
    pruneCodexAffinityOnDb(db, nowMs);
    upsertStateDocOnDb(db, { storeId: CODEX_AFFINITY_STORE_ID, docKey: CODEX_META_KEY, payload: { clean: 1, keyCheck } satisfies CodexAffinityMeta, updatedAtMs: nowMs, engine });
    return { importedThreads, importedIssuers, discardedDirty: false, adoptedExternalKey };
  });
}
