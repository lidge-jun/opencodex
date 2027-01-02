import type { MainPolicyQuota, PoolShortWindowEvidence } from "../../../codex/quota-state";
import type { StoredAccountQuota } from "../../../codex/quota-types";
import {
  JEV_PACING_HISTORY_LIMITS,
  JEV_PACING_WINDOWS,
  type JevPacingPeriods,
  type JevPacingPoint,
  type JevPacingProvider,
  type JevPacingSeries,
} from "../../../combos/jev-quota-pacing-history";
import type {
  ClaudeProfileQuotaStatus,
  ClaudeUsageSnapshot,
} from "../../../providers/claude-cli-usage-state";
import type { KiroPersistedQuota, KiroPersistedVerdict } from "../../../providers/kiro-account-state-disk";
import type { ProviderQuota } from "../../../providers/quota-types";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  deleteCacheDocOnDb,
  deleteStateDocOnDb,
  isForbiddenPropertyKey,
  isHex64,
  listCacheDocsOnDb,
  listStateDocs,
  normalizeDeadlineMs,
  normalizeTimestampMs,
  nullProtoRecord,
  readCacheDocOnDb,
  readStateDoc,
  upsertCacheDocOnDb,
  upsertStateDocOnDb,
} from "./doc-codec";

export const CODEX_QUOTA_CACHE_NAMESPACE = "codex-quota-cache";
export const PROVIDER_ACCOUNT_QUOTA_CACHE_NAMESPACE = "provider-account-quota-cache";
export const JEV_PACING_HISTORY_NAMESPACE = "jev-quota-pacing-history";
export const CLAUDE_USAGE_ADMISSION_STORE_ID = "claude-usage-admission";
export const CLAUDE_PROFILE_QUOTAS_STORE_ID = "claude-cli-profile-quotas";

export const QUOTA_CACHE_MAX_AGE_MS = 6 * 60 * 60_000;
export const KIRO_VERDICT_TTL_MS = 10 * 60_000;

const CODEX_ACCOUNT_PREFIX = "account:";
const CODEX_MAIN_POLICY_KEY = "main-policy";
const CODEX_HISTORY_KEY = "history";
const PROVIDER_ROW_PREFIX = "row:";
const KIRO_VERDICT_PREFIX = "kiro-verdict:";
const CLAUDE_LATEST_KEY = "latest";
const CLAUDE_PROFILE_PREFIX = "profile:";

export interface QuotaWriteOptions {
  readonly nowMs?: number;
  readonly engine?: OcxDbEngine;
}

export interface CodexQuotaAccountEntry {
  readonly accountId: string;
  readonly quota: StoredAccountQuota;
  readonly shortWindowEvidence?: PoolShortWindowEvidence;
  readonly topologyUnknownAt?: number;
}

export interface ProviderAccountQuotaEntry {
  readonly key: string;
  readonly quota: ProviderQuota | KiroPersistedQuota;
  readonly anthropicCredentialKey?: string;
}

export interface JevPacingBucketRecord {
  readonly provider: JevPacingProvider;
  readonly accountId: string;
  readonly lineage: string;
  readonly series: JevPacingSeries;
  readonly periods: JevPacingPeriods;
}

export interface ClaudeProfileUsageDoc extends ClaudeUsageSnapshot {
  readonly profileName: string;
  readonly status?: ClaudeProfileQuotaStatus;
  readonly detail?: string;
}

export function saveCodexAccountQuotaDoc(
  handle: OcxDbHandle,
  entry: CodexQuotaAccountEntry,
  nowMs = Date.now(),
): void {
  if (!entry.accountId) throw new RangeError("codex quota accountId must be non-empty");
  const updatedAt = normalizeTimestampMs(entry.quota.updatedAt, "quota.updatedAt");
  const now = normalizeTimestampMs(nowMs, "nowMs");
  const expiresAtMs = normalizeDeadlineMs(updatedAt + QUOTA_CACHE_MAX_AGE_MS, "expiresAtMs");
  const normalized: CodexQuotaAccountEntry = {
    accountId: entry.accountId,
    quota: { ...entry.quota, updatedAt },
    ...(entry.shortWindowEvidence ? { shortWindowEvidence: entry.shortWindowEvidence } : {}),
    ...(entry.topologyUnknownAt !== undefined
      ? { topologyUnknownAt: normalizeTimestampMs(entry.topologyUnknownAt, "topologyUnknownAt") }
      : {}),
  };
  withWriteTransaction(handle, db => {
    upsertCacheDocOnDb(db, {
      namespace: CODEX_QUOTA_CACHE_NAMESPACE,
      docKey: `${CODEX_ACCOUNT_PREFIX}${entry.accountId}`,
      content: normalized,
      expiresAtMs,
      updatedAtMs: now,
    });
  });
}

export function listCodexAccountQuotaDocs(
  handle: OcxDbHandle,
  nowMs = Date.now(),
): CodexQuotaAccountEntry[] {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return listCacheDocsOnDb<CodexQuotaAccountEntry>(handle.db, CODEX_QUOTA_CACHE_NAMESPACE, {
    keyPrefix: CODEX_ACCOUNT_PREFIX,
    nowMs: cutoff,
  }).map(doc => doc.content);
}

export function deleteCodexAccountQuotaDoc(handle: OcxDbHandle, accountId: string): number {
  return withWriteTransaction(handle, db =>
    deleteCacheDocOnDb(db, CODEX_QUOTA_CACHE_NAMESPACE, `${CODEX_ACCOUNT_PREFIX}${accountId}`),
  );
}

export function saveCodexMainPolicyQuotaDoc(
  handle: OcxDbHandle,
  policy: MainPolicyQuota,
  nowMs = Date.now(),
): void {
  if (!isHex64(policy.identityKey)) throw new RangeError("mainPolicyQuota.identityKey must be 64-hex");
  const updatedAt = normalizeTimestampMs(policy.quota.updatedAt, "quota.updatedAt");
  const now = normalizeTimestampMs(nowMs, "nowMs");
  withWriteTransaction(handle, db => {
    // Policy evidence deliberately outlives the 6-hour rotation-cache TTL.
    upsertCacheDocOnDb(db, {
      namespace: CODEX_QUOTA_CACHE_NAMESPACE,
      docKey: CODEX_MAIN_POLICY_KEY,
      content: { identityKey: policy.identityKey, quota: { ...policy.quota, updatedAt } },
      expiresAtMs: null,
      updatedAtMs: now,
    });
  });
}

export function loadCodexMainPolicyQuotaDoc(handle: OcxDbHandle): MainPolicyQuota | null {
  return readCacheDocOnDb<MainPolicyQuota>(handle.db, CODEX_QUOTA_CACHE_NAMESPACE, CODEX_MAIN_POLICY_KEY)?.content ?? null;
}

export function saveCodexQuotaHistoryDoc(
  handle: OcxDbHandle,
  history: Record<string, unknown>,
  nowMs = Date.now(),
): void {
  const now = normalizeTimestampMs(nowMs, "nowMs");
  withWriteTransaction(handle, db => {
    upsertCacheDocOnDb(db, {
      namespace: CODEX_QUOTA_CACHE_NAMESPACE,
      docKey: CODEX_HISTORY_KEY,
      content: history,
      expiresAtMs: null,
      updatedAtMs: now,
    });
  });
}

export function loadCodexQuotaHistoryDoc(handle: OcxDbHandle): Record<string, unknown> | null {
  return readCacheDocOnDb<Record<string, unknown>>(handle.db, CODEX_QUOTA_CACHE_NAMESPACE, CODEX_HISTORY_KEY)?.content ?? null;
}

export function upsertProviderAccountQuotaDoc(
  handle: OcxDbHandle,
  entry: ProviderAccountQuotaEntry,
  nowMs = Date.now(),
): void {
  if (!entry.key || !entry.key.includes("\0")) {
    throw new RangeError("provider account quota key must use provider\\0accountId format");
  }
  if (entry.anthropicCredentialKey !== undefined && !isHex64(entry.anthropicCredentialKey)) {
    throw new RangeError("anthropicCredentialKey must be a 64-hex SHA-256 digest");
  }
  const updatedAt = normalizeTimestampMs(entry.quota.updatedAt, "quota.updatedAt");
  const now = normalizeTimestampMs(nowMs, "nowMs");
  if (entry.key.startsWith("kiro\0")) {
    const kiro = entry.quota as Partial<KiroPersistedQuota>;
    if (updatedAt > now || !isHex64(kiro.identity)) {
      throw new RangeError("kiro quota row requires 64-hex identity and non-future updatedAt");
    }
  }
  const expiresAtMs = normalizeDeadlineMs(updatedAt + QUOTA_CACHE_MAX_AGE_MS, "expiresAtMs");
  withWriteTransaction(handle, db => {
    upsertCacheDocOnDb(db, {
      namespace: PROVIDER_ACCOUNT_QUOTA_CACHE_NAMESPACE,
      docKey: `${PROVIDER_ROW_PREFIX}${entry.key}`,
      content: {
        key: entry.key,
        quota: { ...entry.quota, updatedAt },
        ...(entry.anthropicCredentialKey !== undefined ? { anthropicCredentialKey: entry.anthropicCredentialKey } : {}),
      },
      expiresAtMs,
      updatedAtMs: now,
    });
  });
}

export function listProviderAccountQuotaDocs(
  handle: OcxDbHandle,
  nowMs = Date.now(),
): ProviderAccountQuotaEntry[] {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return listCacheDocsOnDb<ProviderAccountQuotaEntry>(handle.db, PROVIDER_ACCOUNT_QUOTA_CACHE_NAMESPACE, {
    keyPrefix: PROVIDER_ROW_PREFIX,
    nowMs: cutoff,
  }).map(doc => doc.content);
}

export function upsertKiroQuotaVerdictDoc(
  handle: OcxDbHandle,
  key: string,
  verdict: KiroPersistedVerdict,
  nowMs = Date.now(),
): void {
  if (!key.startsWith("kiro\0") || !isHex64(verdict.identity)) {
    throw new RangeError("kiro verdict requires kiro\\0 key and 64-hex identity");
  }
  const observedAt = normalizeTimestampMs(verdict.observedAt, "observedAt");
  const now = normalizeTimestampMs(nowMs, "nowMs");
  if (observedAt > now) throw new RangeError("kiro verdict observedAt cannot be in the future");
  const resetAt = verdict.resetAt === undefined ? undefined : normalizeDeadlineMs(verdict.resetAt, "resetAt");
  const expiresAtMs = normalizeDeadlineMs(observedAt + KIRO_VERDICT_TTL_MS, "expiresAtMs");
  withWriteTransaction(handle, db => {
    upsertCacheDocOnDb(db, {
      namespace: PROVIDER_ACCOUNT_QUOTA_CACHE_NAMESPACE,
      docKey: `${KIRO_VERDICT_PREFIX}${key}`,
      content: {
        key,
        verdict: {
          exhausted: verdict.exhausted,
          identity: verdict.identity,
          observedAt,
          ...(resetAt !== undefined ? { resetAt } : {}),
        },
      },
      expiresAtMs,
      updatedAtMs: now,
    });
  });
}

export function listKiroQuotaVerdictDocs(
  handle: OcxDbHandle,
  nowMs = Date.now(),
): Array<{ readonly key: string; readonly verdict: KiroPersistedVerdict }> {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return listCacheDocsOnDb<{ key: string; verdict: KiroPersistedVerdict }>(
    handle.db,
    PROVIDER_ACCOUNT_QUOTA_CACHE_NAMESPACE,
    { keyPrefix: KIRO_VERDICT_PREFIX, nowMs: cutoff },
  ).map(doc => doc.content);
}

function newestJevBucketAt(bucket: JevPacingBucketRecord): number {
  let latest = 0;
  for (const name of JEV_PACING_WINDOWS) {
    const periodAt = bucket.periods[name]?.at ?? 0;
    const pointAt = bucket.series[name]?.at(-1)?.at ?? 0;
    if (periodAt > latest) latest = periodAt;
    if (pointAt > latest) latest = pointAt;
  }
  return latest;
}

function filterJevBucket(bucket: JevPacingBucketRecord, nowMs: number): JevPacingBucketRecord {
  const series: Partial<Record<(typeof JEV_PACING_WINDOWS)[number], JevPacingPoint[]>> = {};
  const periods: JevPacingPeriods = {};
  for (const name of JEV_PACING_WINDOWS) {
    const period = bucket.periods[name];
    if (
      period
      && period.at <= nowMs
      && period.resetAt > nowMs
      && period.resetAt - period.at <= JEV_PACING_HISTORY_LIMITS.maxPeriodMs
    ) {
      periods[name] = {
        at: normalizeTimestampMs(period.at, "period.at"),
        resetAt: normalizeDeadlineMs(period.resetAt, "period.resetAt"),
      };
    }
    const rawPoints = bucket.series[name];
    if (rawPoints) {
      const kept = rawPoints
        .filter(p => p.at <= nowMs && p.at >= nowMs - JEV_PACING_HISTORY_LIMITS.ageMs && p.resetAt > p.at)
        .slice(-JEV_PACING_HISTORY_LIMITS.pointsPerWindow)
        .map(p => ({
          at: normalizeTimestampMs(p.at, "point.at"),
          percent: p.percent,
          resetAt: normalizeDeadlineMs(p.resetAt, "point.resetAt"),
          ...(p.tier !== undefined ? { tier: p.tier } : {}),
          ...(p.modelKey !== undefined ? { modelKey: p.modelKey } : {}),
        }));
      if (kept.length > 0) series[name] = kept;
    }
  }
  return { provider: bucket.provider, accountId: bucket.accountId, lineage: bucket.lineage, series, periods };
}

export function saveJevPacingBucketDoc(
  handle: OcxDbHandle,
  bucket: JevPacingBucketRecord,
  nowMs = Date.now(),
): void {
  if (!bucket.accountId || bucket.accountId.length > 1024 || !bucket.lineage || bucket.lineage.length > 128) {
    throw new RangeError("invalid JEV pacing bucket accountId or lineage");
  }
  const now = normalizeTimestampMs(nowMs, "nowMs");
  const filtered = filterJevBucket(bucket, now);
  const docKey = `${bucket.provider}\0${bucket.accountId}`;
  withWriteTransaction(handle, db => {
    upsertCacheDocOnDb(db, {
      namespace: JEV_PACING_HISTORY_NAMESPACE,
      docKey,
      content: filtered,
      expiresAtMs: null,
      updatedAtMs: now,
    });
    const all = listCacheDocsOnDb<JevPacingBucketRecord>(db, JEV_PACING_HISTORY_NAMESPACE);
    if (all.length > JEV_PACING_HISTORY_LIMITS.accounts) {
      const candidates = all
        .filter(row => row.docKey !== docKey)
        .sort((a, b) => newestJevBucketAt(a.content) - newestJevBucketAt(b.content));
      for (const victim of candidates.slice(0, all.length - JEV_PACING_HISTORY_LIMITS.accounts)) {
        deleteCacheDocOnDb(db, JEV_PACING_HISTORY_NAMESPACE, victim.docKey);
      }
    }
  });
}

export function loadJevPacingBucketDoc(
  handle: OcxDbHandle,
  provider: JevPacingProvider,
  accountId: string,
  nowMs = Date.now(),
): JevPacingBucketRecord | null {
  const doc = readCacheDocOnDb<JevPacingBucketRecord>(
    handle.db,
    JEV_PACING_HISTORY_NAMESPACE,
    `${provider}\0${accountId}`,
  );
  return doc ? filterJevBucket(doc.content, normalizeTimestampMs(nowMs, "nowMs")) : null;
}

export function deleteJevPacingBucketDoc(
  handle: OcxDbHandle,
  provider: JevPacingProvider,
  accountId: string,
): number {
  return withWriteTransaction(handle, db =>
    deleteCacheDocOnDb(db, JEV_PACING_HISTORY_NAMESPACE, `${provider}\0${accountId}`),
  );
}

function normalizeClaudeSnapshot(snapshot: ClaudeUsageSnapshot): ClaudeUsageSnapshot {
  const checkedAt = normalizeTimestampMs(snapshot.checkedAt, "checkedAt");
  const refusalUntil =
    snapshot.refusalUntil === undefined ? undefined : normalizeDeadlineMs(snapshot.refusalUntil, "refusalUntil");
  let modelRefusals: Record<string, number> | undefined;
  if (snapshot.modelRefusals) {
    modelRefusals = nullProtoRecord<number>();
    for (const [family, until] of Object.entries(snapshot.modelRefusals)) {
      if (!isForbiddenPropertyKey(family)) {
        modelRefusals[family] = normalizeDeadlineMs(until, `modelRefusals.${family}`);
      }
    }
  }
  return {
    identity: snapshot.identity,
    checkedAt,
    ...(snapshot.quota !== undefined ? { quota: snapshot.quota } : {}),
    ...(refusalUntil !== undefined ? { refusalUntil } : {}),
    ...(modelRefusals && Object.keys(modelRefusals).length > 0 ? { modelRefusals } : {}),
  };
}

export function saveClaudeUsageAdmissionDoc(
  handle: OcxDbHandle,
  snapshot: ClaudeUsageSnapshot,
  options: QuotaWriteOptions = {},
): void {
  const normalized = normalizeClaudeSnapshot(snapshot);
  const nowMs = normalizeTimestampMs(options.nowMs ?? normalized.checkedAt, "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: CLAUDE_USAGE_ADMISSION_STORE_ID,
      docKey: CLAUDE_LATEST_KEY,
      payload: normalized,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
}

export function loadClaudeUsageAdmissionDoc(
  handle: OcxDbHandle,
  identity?: string,
): ClaudeUsageSnapshot | null {
  const row = readStateDoc<ClaudeUsageSnapshot>(handle, CLAUDE_USAGE_ADMISSION_STORE_ID, CLAUDE_LATEST_KEY)?.payload;
  if (!row) return null;
  if (identity !== undefined && row.identity !== identity) return null;
  return row;
}

export function saveClaudeProfileUsageDoc(
  handle: OcxDbHandle,
  profileName: string,
  snapshot: Omit<ClaudeProfileUsageDoc, "profileName">,
  options: QuotaWriteOptions = {},
): void {
  if (!profileName || isForbiddenPropertyKey(profileName)) {
    throw new RangeError("invalid Claude profile name");
  }
  const base = normalizeClaudeSnapshot(snapshot);
  const full: ClaudeProfileUsageDoc = {
    ...base,
    profileName,
    ...(snapshot.status !== undefined ? { status: snapshot.status } : {}),
    ...(snapshot.detail !== undefined ? { detail: snapshot.detail.trim().slice(0, 240) } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? base.checkedAt, "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: CLAUDE_PROFILE_QUOTAS_STORE_ID,
      docKey: `${CLAUDE_PROFILE_PREFIX}${profileName}`,
      payload: full,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
}

export function loadClaudeProfileUsageDoc(
  handle: OcxDbHandle,
  profileName: string,
): ClaudeProfileUsageDoc | null {
  if (!profileName || isForbiddenPropertyKey(profileName)) return null;
  return (
    readStateDoc<ClaudeProfileUsageDoc>(
      handle,
      CLAUDE_PROFILE_QUOTAS_STORE_ID,
      `${CLAUDE_PROFILE_PREFIX}${profileName}`,
    )?.payload ?? null
  );
}

export function listClaudeProfileUsageDocs(handle: OcxDbHandle): Record<string, ClaudeProfileUsageDoc> {
  const out = nullProtoRecord<ClaudeProfileUsageDoc>();
  for (const doc of listStateDocs<ClaudeProfileUsageDoc>(handle, CLAUDE_PROFILE_QUOTAS_STORE_ID, CLAUDE_PROFILE_PREFIX)) {
    if (!isForbiddenPropertyKey(doc.payload.profileName)) out[doc.payload.profileName] = doc.payload;
  }
  return out;
}

export function clearClaudeProfileUsageDoc(handle: OcxDbHandle, profileName: string): number {
  if (!profileName || isForbiddenPropertyKey(profileName)) return 0;
  return withWriteTransaction(handle, db =>
    deleteStateDocOnDb(db, CLAUDE_PROFILE_QUOTAS_STORE_ID, `${CLAUDE_PROFILE_PREFIX}${profileName}`),
  );
}
