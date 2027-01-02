import { createHmac } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { QuotaResetEvent, QuotaWindowObservation } from "../../../quota/reset-detector";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  isForbiddenPropertyKey,
  isPlainObject,
  normalizeDeadlineMs,
  normalizeTimestampMs,
  nullProtoRecord,
  readStateDoc,
  readStateDocOnDb,
  upsertStateDocOnDb,
} from "./doc-codec";
import {
  QUOTA_TAG_SALT_FILENAME,
  loadOrCreateExternalSecretString,
  quotaTagSaltPath,
  readExternalSecretString,
} from "./external-secret";

export const QUOTA_RESET_STATE_STORE_ID = "quota-reset-state";
export const QUOTA_RESET_CLAIM_MAX_AGE_MS = 90 * 24 * 60 * 60_000;
export const QUOTA_RESET_MAX_CLAIMS = 512;
export const QUOTA_RESET_HARD_MAX_CLAIMS = 1024;
export const QUOTA_RESET_MAX_RING_EVENTS = 100;
export const QUOTA_RESET_MAX_OBSERVED_SCOPES = 64;

const QUOTA_TAG_SALT_MIN_CHARS = 16;
const QUOTA_TAG_SALT_MAX_CHARS = 128;
const RESET_CLAIMS_KEY = "claims";
const RESET_EVENTS_KEY = "events";
const RESET_OBSERVED_KEY = "observed";

export class QuotaTagSaltMismatchError extends Error {
  readonly code = "OCX_QUOTA_TAG_SALT_MISMATCH";
  constructor(message = "external quota-tag.salt disagrees with legacy accountSalt") {
    super(message);
    this.name = "QuotaTagSaltMismatchError";
  }
}

export interface QuotaResetWriteOptions {
  readonly nowMs?: number;
  readonly engine?: OcxDbEngine;
}

export interface QuotaResetClaimRecord {
  readonly at: number;
  readonly resetAt?: number;
}

export function loadOrCreateQuotaTagSalt(homeDir: string, legacySalt?: string): string {
  const existing = readQuotaTagSalt(homeDir);
  if (existing !== null) {
    if (legacySalt !== undefined && existing !== legacySalt.trim()) {
      throw new QuotaTagSaltMismatchError();
    }
    return existing;
  }
  const created = loadOrCreateExternalSecretString(
    homeDir,
    QUOTA_TAG_SALT_FILENAME,
    QUOTA_TAG_SALT_MIN_CHARS,
    QUOTA_TAG_SALT_MAX_CHARS,
    legacySalt,
  );
  if (legacySalt !== undefined && created !== legacySalt.trim()) {
    throw new QuotaTagSaltMismatchError();
  }
  return created;
}

export function readQuotaTagSalt(homeDir: string): string | null {
  return readExternalSecretString(
    quotaTagSaltPath(homeDir),
    QUOTA_TAG_SALT_MIN_CHARS,
    QUOTA_TAG_SALT_MAX_CHARS,
  );
}

export function computeQuotaAccountTag(
  salt: string,
  scope: string,
  accountIdentity: string,
): string {
  if (salt.length < QUOTA_TAG_SALT_MIN_CHARS || salt.length > QUOTA_TAG_SALT_MAX_CHARS) {
    throw new RangeError("quota tag salt has invalid length");
  }
  return createHmac("sha256", salt)
    .update(`ocx/quota-tag/v1\0${scope}\0${accountIdentity}`)
    .digest("hex");
}

function readClaimsMapOnDb(db: Database): Map<string, QuotaResetClaimRecord> {
  const doc = readStateDocOnDb<{ claims?: unknown }>(db, QUOTA_RESET_STATE_STORE_ID, RESET_CLAIMS_KEY);
  const out = new Map<string, QuotaResetClaimRecord>();
  if (!doc || !isPlainObject(doc.payload.claims)) return out;
  for (const [key, value] of Object.entries(doc.payload.claims)) {
    if (isForbiddenPropertyKey(key) || !isPlainObject(value) || typeof value.at !== "number") continue;
    const at = normalizeTimestampMs(value.at, "claim.at");
    const resetAt =
      typeof value.resetAt === "number" && Number.isFinite(value.resetAt) && value.resetAt >= 0
        ? normalizeDeadlineMs(value.resetAt, "claim.resetAt")
        : undefined;
    out.set(key, { at, ...(resetAt !== undefined ? { resetAt } : {}) });
  }
  return out;
}

function pruneResetClaims(claims: Map<string, QuotaResetClaimRecord>, nowMs: number): void {
  for (const [key, record] of claims) {
    if (record.resetAt !== undefined && record.resetAt <= nowMs && nowMs - record.at > QUOTA_RESET_CLAIM_MAX_AGE_MS) {
      claims.delete(key);
    }
  }
  for (const [key, record] of claims) {
    if (record.resetAt === undefined && nowMs - record.at > QUOTA_RESET_CLAIM_MAX_AGE_MS) {
      claims.delete(key);
    }
  }
  if (claims.size <= QUOTA_RESET_MAX_CLAIMS) return;
  const settled = [...claims.entries()]
    .filter(([, record]) => record.resetAt === undefined || record.resetAt <= nowMs)
    .sort((a, b) => a[1].at - b[1].at);
  for (const [key] of settled) {
    if (claims.size <= QUOTA_RESET_MAX_CLAIMS) break;
    claims.delete(key);
  }
  if (claims.size <= QUOTA_RESET_HARD_MAX_CLAIMS) return;
  const live = [...claims.entries()].sort((a, b) => (b[1].resetAt ?? 0) - (a[1].resetAt ?? 0));
  for (const [key] of live) {
    if (claims.size <= QUOTA_RESET_HARD_MAX_CLAIMS) break;
    claims.delete(key);
  }
}

function writeClaimsMapOnDb(
  db: Database,
  claims: Map<string, QuotaResetClaimRecord>,
  nowMs: number,
  engine: OcxDbEngine,
): void {
  const payload = nullProtoRecord<QuotaResetClaimRecord>();
  for (const [key, value] of claims) {
    if (!isForbiddenPropertyKey(key)) payload[key] = value;
  }
  upsertStateDocOnDb(db, {
    storeId: QUOTA_RESET_STATE_STORE_ID,
    docKey: RESET_CLAIMS_KEY,
    payload: { claims: payload },
    updatedAtMs: nowMs,
    engine,
  });
}

export function claimQuotaResetDoc(
  handle: OcxDbHandle,
  key: string,
  atMs: number,
  options: QuotaResetWriteOptions & { readonly resetAtMs?: number } = {},
): boolean {
  if (!key || isForbiddenPropertyKey(key)) throw new RangeError("invalid quota reset claim key");
  const at = normalizeTimestampMs(atMs, "atMs");
  const resetAt =
    options.resetAtMs === undefined ? undefined : normalizeDeadlineMs(options.resetAtMs, "resetAtMs");
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";

  return withWriteTransaction(handle, db => {
    const claims = readClaimsMapOnDb(db);
    if (claims.has(key)) return false;
    claims.set(key, { at, ...(resetAt !== undefined ? { resetAt } : {}) });
    pruneResetClaims(claims, nowMs);
    if (!claims.has(key)) return false;
    writeClaimsMapOnDb(db, claims, nowMs, engine);
    return true;
  });
}

export function hasSeenQuotaResetDoc(handle: OcxDbHandle, key: string): boolean {
  if (!key || isForbiddenPropertyKey(key)) return false;
  return readClaimsMapOnDb(handle.db).has(key);
}

export function recordQuotaResetEventDoc(
  handle: OcxDbHandle,
  event: QuotaResetEvent,
  options: QuotaResetWriteOptions = {},
): void {
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  withWriteTransaction(handle, db => {
    const doc = readStateDocOnDb<{ events?: QuotaResetEvent[] }>(db, QUOTA_RESET_STATE_STORE_ID, RESET_EVENTS_KEY);
    const ring = Array.isArray(doc?.payload.events) ? [...doc.payload.events, event] : [event];
    upsertStateDocOnDb(db, {
      storeId: QUOTA_RESET_STATE_STORE_ID,
      docKey: RESET_EVENTS_KEY,
      payload: { events: ring.slice(-QUOTA_RESET_MAX_RING_EVENTS) },
      updatedAtMs: nowMs,
      engine,
    });
  });
}

export function listRecentQuotaResetEventsDoc(
  handle: OcxDbHandle,
  limit = QUOTA_RESET_MAX_RING_EVENTS,
): QuotaResetEvent[] {
  const doc = readStateDoc<{ events?: QuotaResetEvent[] }>(handle, QUOTA_RESET_STATE_STORE_ID, RESET_EVENTS_KEY);
  const events = Array.isArray(doc?.payload.events) ? doc.payload.events : [];
  const bounded = Math.max(1, Math.min(limit, QUOTA_RESET_MAX_RING_EVENTS));
  return [...events].reverse().slice(0, bounded);
}

export function swapObservedQuotaWindowsDoc(
  handle: OcxDbHandle,
  scope: string,
  accountTag: string,
  windows: readonly QuotaWindowObservation[],
  options: QuotaResetWriteOptions & {
    readonly retainAbsentShortWindow?: boolean;
    readonly retainUnknownWindows?: readonly { readonly window: string; readonly resetAt: number }[];
  } = {},
): QuotaWindowObservation[] | undefined {
  const key = `${scope}\0${accountTag}`;
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";

  return withWriteTransaction(handle, db => {
    const doc = readStateDocOnDb<{ entries?: Array<[string, QuotaWindowObservation[]]> }>(
      db,
      QUOTA_RESET_STATE_STORE_ID,
      RESET_OBSERVED_KEY,
    );
    const map = new Map<string, QuotaWindowObservation[]>(Array.isArray(doc?.payload.entries) ? doc.payload.entries : []);
    const previous = map.get(key);
    map.delete(key);
    const next = windows.map(w => ({ ...w }));
    if (options.retainAbsentShortWindow && !next.some(w => w.window === "5h")) {
      const priorShort = previous?.find(w => w.window === "5h");
      if (priorShort) next.push({ ...priorShort });
    }
    for (const unknown of options.retainUnknownWindows ?? []) {
      if (next.some(w => w.window === unknown.window)) continue;
      const prior = previous?.find(w => w.window === unknown.window && w.resetAt === unknown.resetAt);
      if (prior) next.push({ ...prior });
    }
    map.set(key, next);
    while (map.size > QUOTA_RESET_MAX_OBSERVED_SCOPES) {
      const oldest = map.keys().next();
      if (oldest.done || oldest.value === key) break;
      map.delete(oldest.value);
    }
    upsertStateDocOnDb(db, {
      storeId: QUOTA_RESET_STATE_STORE_ID,
      docKey: RESET_OBSERVED_KEY,
      payload: { entries: [...map.entries()] },
      updatedAtMs: nowMs,
      engine,
    });
    return previous;
  });
}

export function forgetObservedQuotaWindowsDoc(
  handle: OcxDbHandle,
  scope: string,
  accountTag?: string,
  options: QuotaResetWriteOptions = {},
): number {
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const doc = readStateDocOnDb<{ entries?: Array<[string, QuotaWindowObservation[]]> }>(
      db,
      QUOTA_RESET_STATE_STORE_ID,
      RESET_OBSERVED_KEY,
    );
    const map = new Map<string, QuotaWindowObservation[]>(Array.isArray(doc?.payload.entries) ? doc.payload.entries : []);
    let removed = 0;
    if (accountTag !== undefined) {
      if (map.delete(`${scope}\0${accountTag}`)) removed = 1;
    } else {
      const prefix = `${scope}\0`;
      for (const k of [...map.keys()]) {
        if (k.startsWith(prefix) && map.delete(k)) removed += 1;
      }
    }
    if (removed > 0) {
      upsertStateDocOnDb(db, {
        storeId: QUOTA_RESET_STATE_STORE_ID,
        docKey: RESET_OBSERVED_KEY,
        payload: { entries: [...map.entries()] },
        updatedAtMs: nowMs,
        engine,
      });
    }
    return removed;
  });
}

export function importLegacyQuotaResetStateJson(
  handle: OcxDbHandle,
  homeDir: string,
  rawJson: string,
  options: QuotaResetWriteOptions = {},
): { readonly importedClaims: number; readonly saltMigrated: boolean } {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed) || parsed.version !== 1) {
    throw new Error("invalid legacy quota-reset-state document");
  }
  let saltMigrated = false;
  if (typeof parsed.accountSalt === "string" && parsed.accountSalt.trim().length >= QUOTA_TAG_SALT_MIN_CHARS) {
    loadOrCreateQuotaTagSalt(homeDir, parsed.accountSalt);
    saltMigrated = true;
  }
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";

  const importedClaims = withWriteTransaction(handle, db => {
    const claims = readClaimsMapOnDb(db);
    let added = 0;
    if (isPlainObject(parsed.claims)) {
      for (const [key, value] of Object.entries(parsed.claims)) {
        if (isForbiddenPropertyKey(key) || !isPlainObject(value) || typeof value.at !== "number") continue;
        if (!claims.has(key)) added += 1;
        const at = normalizeTimestampMs(value.at, "claim.at");
        const resetAt =
          typeof value.resetAt === "number" && Number.isFinite(value.resetAt) && value.resetAt >= 0
            ? normalizeDeadlineMs(value.resetAt, "claim.resetAt")
            : undefined;
        claims.set(key, { at, ...(resetAt !== undefined ? { resetAt } : {}) });
      }
    }
    pruneResetClaims(claims, nowMs);
    writeClaimsMapOnDb(db, claims, nowMs, engine);

    if (Array.isArray(parsed.events)) {
      upsertStateDocOnDb(db, {
        storeId: QUOTA_RESET_STATE_STORE_ID,
        docKey: RESET_EVENTS_KEY,
        payload: { events: (parsed.events as QuotaResetEvent[]).slice(-QUOTA_RESET_MAX_RING_EVENTS) },
        updatedAtMs: nowMs,
        engine,
      });
    }
    if (isPlainObject(parsed.observed)) {
      const entries: Array<[string, QuotaWindowObservation[]]> = [];
      for (const [key, windows] of Object.entries(parsed.observed)) {
        if (!isForbiddenPropertyKey(key) && Array.isArray(windows)) {
          entries.push([key, windows as QuotaWindowObservation[]]);
        }
      }
      upsertStateDocOnDb(db, {
        storeId: QUOTA_RESET_STATE_STORE_ID,
        docKey: RESET_OBSERVED_KEY,
        payload: { entries: entries.slice(-QUOTA_RESET_MAX_OBSERVED_SCOPES) },
        updatedAtMs: nowMs,
        engine,
      });
    }
    return added;
  });
  return { importedClaims, saltMigrated };
}

export function exportLegacyQuotaResetStateJson(
  handle: OcxDbHandle,
  options: { readonly homeDir?: string; readonly includeExternalSalt?: boolean } = {},
): string {
  const claimsMap = readClaimsMapOnDb(handle.db);
  const claims = nullProtoRecord<QuotaResetClaimRecord>();
  for (const [k, v] of claimsMap) claims[k] = v;
  const eventsDoc = readStateDoc<{ events?: QuotaResetEvent[] }>(handle, QUOTA_RESET_STATE_STORE_ID, RESET_EVENTS_KEY);
  const observedDoc = readStateDoc<{ entries?: Array<[string, QuotaWindowObservation[]]> }>(
    handle,
    QUOTA_RESET_STATE_STORE_ID,
    RESET_OBSERVED_KEY,
  );
  const observed = nullProtoRecord<QuotaWindowObservation[]>();
  for (const [k, v] of observedDoc?.payload.entries ?? []) {
    if (!isForbiddenPropertyKey(k)) observed[k] = v;
  }
  const salt = options.includeExternalSalt && options.homeDir ? readQuotaTagSalt(options.homeDir) : null;
  return JSON.stringify({
    version: 1,
    claims,
    events: eventsDoc?.payload.events ?? [],
    observed,
    ...(salt !== null ? { accountSalt: salt } : {}),
  });
}
