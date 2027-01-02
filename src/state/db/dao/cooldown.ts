import type { Database } from "bun:sqlite";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  COMBO_EXHAUSTION_ONLY_MARKER_PREFIX,
  decodeLegacyApiKeyCooldowns,
  decodeLegacyComboCooldowns,
  encodeLegacyApiKeyCooldowns,
  encodeLegacyComboCooldowns,
  isValidApiKeyGenerationFingerprint,
  type ApiKeyCooldownDaoRow,
  type ComboCooldownDaoRow,
} from "../legacy/cooldown";
import {
  deleteAllStateDocsOnDb,
  deleteStateDocOnDb,
  deleteStateDocsByPrefixOnDb,
  isForbiddenPropertyKey,
  isPlainObject,
  listStateDocs,
  listStateDocsOnDb,
  mergeExtraFields,
  normalizeDeadlineMs,
  normalizeNonNegativeInt,
  normalizeTimestampMs,
  nullProtoRecord,
  readStateDoc,
  readStateDocOnDb,
  sanitizeJsonValue,
  upsertStateDocOnDb,
} from "./doc-codec";

export const API_KEY_COOLDOWNS_STORE_ID = "api-key-cooldowns";
export const COMBO_COOLDOWNS_STORE_ID = "combo-cooldowns";
const META_DOC_KEY = "__meta__";
const ROW_DOC_PREFIX = "row:";

export interface ApiKeyCooldownCounters {
  readonly epochs: Record<string, number>;
  readonly allEpoch: number;
  readonly extraJson?: Record<string, unknown>;
}

export interface ApiKeyCooldownWriteInput {
  readonly provider: string;
  readonly keyId: string;
  readonly generation: string;
  readonly cooldownUntil: number;
  readonly quotaSpentUntil?: number;
  readonly extraJson?: Record<string, unknown>;
}

export interface CooldownDaoWriteOptions {
  readonly nowMs?: number;
  readonly engine?: OcxDbEngine;
}

function apiKeyRowDocKey(provider: string, keyId: string, generation: string): string {
  return `${ROW_DOC_PREFIX}${provider}\0${keyId}\0${generation}`;
}

function comboRowDocKey(key: string): string {
  return `${ROW_DOC_PREFIX}${key}`;
}

function readCountersOnDb(db: Database): ApiKeyCooldownCounters {
  const meta = readStateDocOnDb<{ epochs?: unknown; allEpoch?: unknown; extraJson?: unknown }>(
    db,
    API_KEY_COOLDOWNS_STORE_ID,
    META_DOC_KEY,
  );
  const epochs = nullProtoRecord<number>();
  if (meta && isPlainObject(meta.payload.epochs)) {
    for (const [provider, count] of Object.entries(meta.payload.epochs)) {
      if (isForbiddenPropertyKey(provider)) continue;
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
        epochs[provider] = count;
      }
    }
  }
  const allEpoch =
    meta && typeof meta.payload.allEpoch === "number" && Number.isSafeInteger(meta.payload.allEpoch) && meta.payload.allEpoch >= 0
      ? meta.payload.allEpoch
      : 0;
  const extraJson =
    meta && isPlainObject(meta.payload.extraJson)
      ? (sanitizeJsonValue(meta.payload.extraJson) as Record<string, unknown>)
      : undefined;
  return { epochs, allEpoch, ...(extraJson ? { extraJson } : {}) };
}

function writeCountersOnDb(
  db: Database,
  counters: ApiKeyCooldownCounters,
  nowMs: number,
  engine: OcxDbEngine,
): void {
  upsertStateDocOnDb(db, {
    storeId: API_KEY_COOLDOWNS_STORE_ID,
    docKey: META_DOC_KEY,
    payload: {
      epochs: counters.epochs,
      allEpoch: normalizeNonNegativeInt(counters.allEpoch, "allEpoch"),
      ...(counters.extraJson ? { extraJson: counters.extraJson } : {}),
    },
    updatedAtMs: nowMs,
    engine,
  });
}

function clampQuotaSpent(raw: number | undefined, cooldownUntil: number, nowMs: number): number | undefined {
  if (raw === undefined) return undefined;
  const ceiled = normalizeDeadlineMs(raw, "quotaSpentUntil");
  const clamped = Math.min(ceiled, cooldownUntil);
  return clamped > nowMs ? clamped : undefined;
}

function mergeApiKeyRow(
  prior: ApiKeyCooldownDaoRow | undefined,
  incoming: ApiKeyCooldownDaoRow,
  nowMs: number,
): ApiKeyCooldownDaoRow {
  const later = !prior || incoming.cooldownUntil >= prior.cooldownUntil ? incoming : prior;
  const earlier = later === incoming ? prior : incoming;
  const quotaMax = Math.max(prior?.quotaSpentUntil ?? 0, incoming.quotaSpentUntil ?? 0);
  const quotaSpentUntil = clampQuotaSpent(quotaMax > 0 ? quotaMax : undefined, later.cooldownUntil, nowMs);
  const mergedExtra =
    earlier?.extraJson || later.extraJson
      ? mergeExtraFields(later.extraJson ?? {}, earlier?.extraJson)
      : undefined;
  return {
    provider: later.provider,
    keyId: later.keyId,
    generation: later.generation,
    cooldownUntil: later.cooldownUntil,
    ...(quotaSpentUntil !== undefined ? { quotaSpentUntil } : {}),
    epoch: later.epoch,
    allEpoch: later.allEpoch,
    ...(mergedExtra && Object.keys(mergedExtra).length > 0 ? { extraJson: mergedExtra } : {}),
  };
}

export function getApiKeyCooldownCounters(handle: OcxDbHandle): ApiKeyCooldownCounters {
  return readCountersOnDb(handle.db);
}

export function recordApiKeyCooldownHold(
  handle: OcxDbHandle,
  hold: ApiKeyCooldownWriteInput,
  options: CooldownDaoWriteOptions = {},
): ApiKeyCooldownDaoRow {
  if (!hold.provider || isForbiddenPropertyKey(hold.provider) || !hold.keyId) {
    throw new RangeError("api-key cooldown requires valid provider and keyId");
  }
  if (!isValidApiKeyGenerationFingerprint(hold.generation)) {
    throw new RangeError("api-key cooldown generation must be a 16-64 hex fingerprint; raw API keys are forbidden");
  }
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  const cooldownUntil = normalizeDeadlineMs(hold.cooldownUntil, "cooldownUntil");
  const quotaSpentUntil = clampQuotaSpent(hold.quotaSpentUntil, cooldownUntil, 0);
  const sanitizedExtra = hold.extraJson
    ? (sanitizeJsonValue(hold.extraJson) as Record<string, unknown>)
    : undefined;

  return withWriteTransaction(handle, db => {
    const counters = readCountersOnDb(db);
    const epoch = counters.epochs[hold.provider] ?? 0;
    const allEpoch = counters.allEpoch;
    const docKey = apiKeyRowDocKey(hold.provider, hold.keyId, hold.generation);
    const existing = readStateDocOnDb<ApiKeyCooldownDaoRow>(db, API_KEY_COOLDOWNS_STORE_ID, docKey)?.payload;
    const validPrior =
      existing && existing.epoch === epoch && existing.allEpoch === allEpoch ? existing : undefined;
    const incoming: ApiKeyCooldownDaoRow = {
      provider: hold.provider,
      keyId: hold.keyId,
      generation: hold.generation,
      cooldownUntil,
      ...(quotaSpentUntil !== undefined ? { quotaSpentUntil } : {}),
      epoch,
      allEpoch,
      ...(sanitizedExtra && Object.keys(sanitizedExtra).length > 0 ? { extraJson: sanitizedExtra } : {}),
    };
    const merged = mergeApiKeyRow(validPrior, incoming, 0);
    upsertStateDocOnDb(db, {
      storeId: API_KEY_COOLDOWNS_STORE_ID,
      docKey,
      payload: merged,
      updatedAtMs: nowMs,
      engine,
    });
    return merged;
  });
}

export function listLiveApiKeyCooldowns(
  handle: OcxDbHandle,
  nowMs = Date.now(),
): ApiKeyCooldownDaoRow[] {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  const counters = readCountersOnDb(handle.db);
  const docs = listStateDocs<ApiKeyCooldownDaoRow>(handle, API_KEY_COOLDOWNS_STORE_ID, ROW_DOC_PREFIX);
  const out: ApiKeyCooldownDaoRow[] = [];
  for (const doc of docs) {
    const row = doc.payload;
    if (
      row.cooldownUntil <= cutoff
      || row.allEpoch !== counters.allEpoch
      || row.epoch !== (counters.epochs[row.provider] ?? 0)
    ) {
      continue;
    }
    const quotaSpentUntil = clampQuotaSpent(row.quotaSpentUntil, row.cooldownUntil, cutoff);
    out.push({
      provider: row.provider,
      keyId: row.keyId,
      generation: row.generation,
      cooldownUntil: row.cooldownUntil,
      ...(quotaSpentUntil !== undefined ? { quotaSpentUntil } : {}),
      epoch: row.epoch,
      allEpoch: row.allEpoch,
      ...(row.extraJson ? { extraJson: row.extraJson } : {}),
    });
  }
  return out;
}

export function clearApiKeyCooldownProvider(
  handle: OcxDbHandle,
  provider: string,
  options: CooldownDaoWriteOptions = {},
): number {
  if (!provider || isForbiddenPropertyKey(provider)) {
    throw new RangeError("invalid provider name for cooldown clear");
  }
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const counters = readCountersOnDb(db);
    counters.epochs[provider] = (counters.epochs[provider] ?? 0) + 1;
    writeCountersOnDb(db, counters, nowMs, engine);
    return deleteStateDocsByPrefixOnDb(db, API_KEY_COOLDOWNS_STORE_ID, `${ROW_DOC_PREFIX}${provider}\0`);
  });
}

export function clearApiKeyCooldownPrefix(
  handle: OcxDbHandle,
  providerPrefix: string,
  options: CooldownDaoWriteOptions = {},
): number {
  if (!providerPrefix) throw new RangeError("providerPrefix must be non-empty");
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const counters = readCountersOnDb(db);
    const matchedProviders = new Set<string>();
    for (const provider of Object.keys(counters.epochs)) {
      if (provider.startsWith(providerPrefix)) matchedProviders.add(provider);
    }
    const rows = listStateDocsOnDb<ApiKeyCooldownDaoRow>(db, API_KEY_COOLDOWNS_STORE_ID, ROW_DOC_PREFIX);
    let deleted = 0;
    for (const doc of rows) {
      if (doc.payload.provider.startsWith(providerPrefix)) {
        matchedProviders.add(doc.payload.provider);
        deleted += deleteStateDocOnDb(db, API_KEY_COOLDOWNS_STORE_ID, doc.docKey);
      }
    }
    for (const provider of matchedProviders) {
      if (!isForbiddenPropertyKey(provider)) {
        counters.epochs[provider] = (counters.epochs[provider] ?? 0) + 1;
      }
    }
    writeCountersOnDb(db, counters, nowMs, engine);
    return deleted;
  });
}

export function clearAllApiKeyCooldowns(
  handle: OcxDbHandle,
  options: CooldownDaoWriteOptions = {},
): number {
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const counters = readCountersOnDb(db);
    writeCountersOnDb(db, { ...counters, allEpoch: counters.allEpoch + 1 }, nowMs, engine);
    return deleteStateDocsByPrefixOnDb(db, API_KEY_COOLDOWNS_STORE_ID, ROW_DOC_PREFIX);
  });
}

export function importLegacyApiKeyCooldowns(
  handle: OcxDbHandle,
  rawJson: string,
  options: CooldownDaoWriteOptions = {},
): { readonly imported: number; readonly allEpoch: number } {
  const decoded = decodeLegacyApiKeyCooldowns(rawJson);
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const current = readCountersOnDb(db);
    const allEpoch = Math.max(current.allEpoch, decoded.allEpoch);
    const epochs = nullProtoRecord<number>();
    for (const [provider, count] of Object.entries(current.epochs)) epochs[provider] = count;
    for (const [provider, count] of Object.entries(decoded.epochs)) {
      epochs[provider] = Math.max(epochs[provider] ?? 0, count);
    }
    const mergedTopExtra =
      current.extraJson || decoded.extraJson
        ? mergeExtraFields(decoded.extraJson ?? {}, current.extraJson)
        : undefined;
    writeCountersOnDb(
      db,
      { epochs, allEpoch, ...(mergedTopExtra && Object.keys(mergedTopExtra).length > 0 ? { extraJson: mergedTopExtra } : {}) },
      nowMs,
      engine,
    );
    let imported = 0;
    for (const row of decoded.rows) {
      if (row.cooldownUntil <= nowMs || row.allEpoch !== allEpoch || row.epoch !== (epochs[row.provider] ?? 0)) {
        continue;
      }
      const docKey = apiKeyRowDocKey(row.provider, row.keyId, row.generation);
      const existing = readStateDocOnDb<ApiKeyCooldownDaoRow>(db, API_KEY_COOLDOWNS_STORE_ID, docKey)?.payload;
      const validPrior =
        existing && existing.epoch === row.epoch && existing.allEpoch === row.allEpoch ? existing : undefined;
      const merged = mergeApiKeyRow(validPrior, row, nowMs);
      upsertStateDocOnDb(db, {
        storeId: API_KEY_COOLDOWNS_STORE_ID,
        docKey,
        payload: merged,
        updatedAtMs: nowMs,
        engine,
      });
      imported += 1;
    }
    return { imported, allEpoch };
  });
}

export function exportLegacyApiKeyCooldowns(handle: OcxDbHandle, nowMs = Date.now()): string {
  const counters = readCountersOnDb(handle.db);
  const rows = listLiveApiKeyCooldowns(handle, nowMs);
  return encodeLegacyApiKeyCooldowns({
    rows,
    epochs: counters.epochs,
    allEpoch: counters.allEpoch,
    ...(counters.extraJson ? { extraJson: counters.extraJson } : {}),
  });
}

export function upsertComboCooldown(
  handle: OcxDbHandle,
  row: ComboCooldownDaoRow,
  options: CooldownDaoWriteOptions & { readonly forceReplace?: boolean } = {},
): ComboCooldownDaoRow {
  if (!row.key || isForbiddenPropertyKey(row.key) || row.key.startsWith(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX)) {
    throw new RangeError("invalid combo cooldown key");
  }
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  const cooldownUntil = normalizeDeadlineMs(row.cooldownUntil, "cooldownUntil");
  const status =
    row.status === undefined ? undefined : normalizeNonNegativeInt(row.status, "status");
  const extraJson = row.extraJson ? (sanitizeJsonValue(row.extraJson) as Record<string, unknown>) : undefined;
  const normalized: ComboCooldownDaoRow = {
    key: row.key,
    cooldownUntil,
    ...(status !== undefined ? { status } : {}),
    ...(row.quotaExhausted === true ? { quotaExhausted: true } : {}),
    ...(row.exhaustionOnly === true ? { exhaustionOnly: true } : {}),
    ...(extraJson && Object.keys(extraJson).length > 0 ? { extraJson } : {}),
  };

  return withWriteTransaction(handle, db => {
    const docKey = comboRowDocKey(row.key);
    const prior = options.forceReplace
      ? undefined
      : readStateDocOnDb<ComboCooldownDaoRow>(db, COMBO_COOLDOWNS_STORE_ID, docKey)?.payload;
    const chosen = prior && prior.cooldownUntil > normalized.cooldownUntil ? prior : normalized;
    upsertStateDocOnDb(db, {
      storeId: COMBO_COOLDOWNS_STORE_ID,
      docKey,
      payload: chosen,
      updatedAtMs: nowMs,
      engine,
    });
    return chosen;
  });
}

export function getComboCooldown(
  handle: OcxDbHandle,
  key: string,
  nowMs?: number,
): ComboCooldownDaoRow | null {
  if (!key || key.startsWith(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX)) return null;
  const doc = readStateDoc<ComboCooldownDaoRow>(handle, COMBO_COOLDOWNS_STORE_ID, comboRowDocKey(key));
  if (!doc) return null;
  if (nowMs !== undefined && doc.payload.cooldownUntil <= normalizeTimestampMs(nowMs, "nowMs")) return null;
  return doc.payload;
}

export function listLiveComboCooldowns(
  handle: OcxDbHandle,
  nowMs = Date.now(),
): ComboCooldownDaoRow[] {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return listStateDocs<ComboCooldownDaoRow>(handle, COMBO_COOLDOWNS_STORE_ID, ROW_DOC_PREFIX)
    .map(doc => doc.payload)
    .filter(row => row.cooldownUntil > cutoff);
}

export function deleteComboCooldownKeys(handle: OcxDbHandle, keys: Iterable<string>): number {
  return withWriteTransaction(handle, db => {
    let deleted = 0;
    for (const key of keys) {
      if (!key || key.startsWith(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX)) continue;
      deleted += deleteStateDocOnDb(db, COMBO_COOLDOWNS_STORE_ID, comboRowDocKey(key));
    }
    return deleted;
  });
}

export function clearComboCooldownPrefix(handle: OcxDbHandle, prefix: string): number {
  if (!prefix) throw new RangeError("prefix must be non-empty");
  return withWriteTransaction(handle, db =>
    deleteStateDocsByPrefixOnDb(db, COMBO_COOLDOWNS_STORE_ID, `${ROW_DOC_PREFIX}${prefix}`),
  );
}

export function clearAllComboCooldowns(handle: OcxDbHandle): number {
  return withWriteTransaction(handle, db => deleteAllStateDocsOnDb(db, COMBO_COOLDOWNS_STORE_ID));
}

export function pruneExpiredComboCooldowns(handle: OcxDbHandle, nowMs = Date.now()): number {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return withWriteTransaction(handle, db => {
    const docs = listStateDocsOnDb<ComboCooldownDaoRow>(db, COMBO_COOLDOWNS_STORE_ID, ROW_DOC_PREFIX);
    let pruned = 0;
    for (const doc of docs) {
      if (doc.payload.cooldownUntil <= cutoff) {
        pruned += deleteStateDocOnDb(db, COMBO_COOLDOWNS_STORE_ID, doc.docKey);
      }
    }
    return pruned;
  });
}

export function importLegacyComboCooldowns(
  handle: OcxDbHandle,
  rawJson: string,
  options: CooldownDaoWriteOptions = {},
): number {
  const rows = decodeLegacyComboCooldowns(rawJson);
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    let imported = 0;
    for (const row of rows) {
      if (row.cooldownUntil <= nowMs) continue;
      const docKey = comboRowDocKey(row.key);
      const prior = readStateDocOnDb<ComboCooldownDaoRow>(db, COMBO_COOLDOWNS_STORE_ID, docKey)?.payload;
      const chosen = prior && prior.cooldownUntil > row.cooldownUntil ? prior : row;
      upsertStateDocOnDb(db, {
        storeId: COMBO_COOLDOWNS_STORE_ID,
        docKey,
        payload: chosen,
        updatedAtMs: nowMs,
        engine,
      });
      imported += 1;
    }
    return imported;
  });
}

export function exportLegacyComboCooldowns(handle: OcxDbHandle, nowMs = Date.now()): string {
  return encodeLegacyComboCooldowns(listLiveComboCooldowns(handle, nowMs));
}
