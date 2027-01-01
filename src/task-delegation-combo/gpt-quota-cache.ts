import { join } from "node:path";
import type { OcxConfig } from "../types";
import { isSelectableCodexPoolAccount, MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import { isCodexAccountPlanExcluded } from "../codex/routing/selection";
import { configuredCodexMainDuplicate } from "../codex/collision-identity";
import { CODEX_EXHAUSTED_USAGE_PERCENT, isTerminalShortWindow, resetAtToMs, type StoredAccountQuota } from "../codex/quota-types";
import type { ProviderQuota } from "../providers/quota-types";
import type { ExternalGptQuotaSnapshot } from "./gpt-quota";

const DISK_QUOTA_MAX_AGE_MS = 6 * 60 * 60_000;
const CODEX_QUOTA_CACHE_FILE = "codex-quota-cache.json";
const PROVIDER_QUOTA_CACHE_FILE = "provider-account-quota-cache.json";
const AUTH_STORE_FILE = "auth.json";

function activeCodexQuotaPercent(quota: StoredAccountQuota, now: number): number | undefined {
  if (!quota || typeof quota.updatedAt !== "number" || !Number.isFinite(quota.updatedAt)) return undefined;
  const isFresh = (observedAt: unknown) => typeof observedAt === "number"
    && Number.isFinite(observedAt) && observedAt <= now && now - observedAt <= DISK_QUOTA_MAX_AGE_MS;
  if (!isFresh(quota.updatedAt)) return undefined;
  const candidates: Array<[unknown, unknown, unknown]> = [
    [
      typeof quota.shortPercent === "number"
        && quota.shortPercent >= CODEX_EXHAUSTED_USAGE_PERCENT
        && !isTerminalShortWindow(quota, now)
        ? undefined
        : quota.shortPercent,
      quota.shortResetAt,
      quota.shortObservedAt ?? quota.updatedAt,
    ],
    [quota.weeklyPercent, quota.weeklyResetAt, quota.updatedAt],
    [quota.monthlyPercent, quota.monthlyResetAt, quota.updatedAt],
  ];
  let worst: number | undefined;
  for (const [percentRaw, resetRaw, observedAt] of candidates) {
    if (!isFresh(observedAt)) continue;
    if (typeof percentRaw !== "number" || !Number.isFinite(percentRaw) || percentRaw < 0 || percentRaw > 100) continue;
    if (resetRaw !== undefined && resetRaw !== null) {
      const resetMs = resetAtToMs(resetRaw as number);
      if (resetMs !== undefined && Number.isFinite(resetMs) && resetMs <= now) continue;
    }
    if (worst === undefined || percentRaw > worst) worst = percentRaw;
  }
  return worst;
}

export function readCodexDiskQuotaSnapshot(
  config: OcxConfig,
  configDir: string,
  now: number,
  readDiskFile: (path: string) => string | null,
): ExternalGptQuotaSnapshot {
  const out: ExternalGptQuotaSnapshot = {};
  const raw = readDiskFile(join(configDir, CODEX_QUOTA_CACHE_FILE));
  if (!raw) return out;
  let parsed: { version?: unknown; quotas?: Record<string, StoredAccountQuota>; mainPolicyQuota?: { quota?: StoredAccountQuota } };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return out;
  }
  if (!parsed || parsed.version !== 1) return out;
  const paused = new Set(config.pausedCodexAccountIds ?? []);
  const selectableIds = new Set((config.codexAccounts ?? []).filter(isSelectableCodexPoolAccount).map(a => a.id));
  const aggregateIds = new Set([...selectableIds].filter(id =>
    !isCodexAccountPlanExcluded(config, id) && !configuredCodexMainDuplicate(config, id)));
  const includeMainInAggregate = config.codexPool?.poolOnly !== true;
  const samples: number[] = [];
  let mainSampleIndex: number | undefined;

  if (parsed.quotas && typeof parsed.quotas === "object") {
    for (const [id, quota] of Object.entries(parsed.quotas)) {
      if (paused.has(id)) continue;
      if (id !== MAIN_CODEX_ACCOUNT_ID && !selectableIds.has(id)) continue;
      const pct = activeCodexQuotaPercent(quota, now);
      if (pct !== undefined) {
        if (id === MAIN_CODEX_ACCOUNT_ID ? includeMainInAggregate : aggregateIds.has(id)) {
          samples.push(pct);
          if (id === MAIN_CODEX_ACCOUNT_ID) mainSampleIndex = samples.length - 1;
        }
        out[`codexAccount:${id}`] = {
          usedPercent: pct,
          exhausted: pct >= CODEX_EXHAUSTED_USAGE_PERCENT,
          source: "disk_cache",
        };
      }
    }
  }
  if (!paused.has(MAIN_CODEX_ACCOUNT_ID) && parsed.mainPolicyQuota?.quota) {
    const policyQuota = parsed.mainPolicyQuota.quota;
    const accountQuota = parsed.quotas?.[MAIN_CODEX_ACCOUNT_ID];
    const pct = activeCodexQuotaPercent(policyQuota, now);
    const accountIsNewer = typeof accountQuota?.updatedAt === "number"
      && Number.isFinite(accountQuota.updatedAt)
      && accountQuota.updatedAt <= now
      && accountQuota.updatedAt > policyQuota.updatedAt;
    if (pct !== undefined && !accountIsNewer) {
      out[`codexAccount:${MAIN_CODEX_ACCOUNT_ID}`] = {
        usedPercent: pct,
        exhausted: pct >= CODEX_EXHAUSTED_USAGE_PERCENT,
        source: "disk_cache",
      };
      if (includeMainInAggregate) {
        if (mainSampleIndex === undefined) samples.push(pct);
        else samples[mainSampleIndex] = pct;
      }
    }
  }
  if (samples.length === 0
    || (includeMainInAggregate && !paused.has(MAIN_CODEX_ACCOUNT_ID) && !out[`codexAccount:${MAIN_CODEX_ACCOUNT_ID}`])
    || [...aggregateIds].some(id => !paused.has(id) && !out[`codexAccount:${id}`])) return out;
  const best = Math.min(...samples);
  out.openai = {
    usedPercent: best,
    exhausted: samples.every(p => p >= CODEX_EXHAUSTED_USAGE_PERCENT),
    source: "disk_cache",
  };
  return out;
}

function activeProviderQuotaPercent(quota: ProviderQuota, now: number): number | undefined {
    let worst: number | undefined;
    const pairs: Array<[unknown, unknown]> = [
      [quota.fiveHourPercent, quota.fiveHourResetAt],
      [quota.weeklyPercent, quota.weeklyResetAt],
      [quota.monthlyPercent, quota.monthlyResetAt],
    ];
    for (const [pct, resetAt] of pairs) {
      if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) continue;
      if (typeof resetAt === "number" && Number.isFinite(resetAt) && resetAtToMs(resetAt) <= now) continue;
      if (worst === undefined || pct > worst) worst = pct;
    }
  return worst;
}

export function readProviderDiskQuotaSnapshot(
  config: OcxConfig,
  configDir: string,
  now: number,
  readDiskFile: (path: string) => string | null,
): ExternalGptQuotaSnapshot {
  const out: ExternalGptQuotaSnapshot = {};
  const authRaw = readDiskFile(join(configDir, AUTH_STORE_FILE));
  if (!authRaw) return out;
  let auth: Record<string, { accounts?: Array<{ id?: unknown; paused?: unknown; needsReauth?: unknown }> }>;
  try {
    auth = JSON.parse(authRaw) as typeof auth;
  } catch {
    return out;
  }
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return out;
  const raw = readDiskFile(join(configDir, PROVIDER_QUOTA_CACHE_FILE));
  if (!raw) return out;
  let parsed: { version?: unknown; rows?: Record<string, ProviderQuota> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return out;
  }
  if (!parsed || parsed.version !== 1 || !parsed.rows || typeof parsed.rows !== "object") return out;

  const eligibleCounts = new Map<string, number>();
  for (const [provider, set] of Object.entries(auth)) {
    const eligible = Array.isArray(set?.accounts)
      ? set.accounts.filter(account => account && typeof account.id === "string"
        && account.paused !== true && account.needsReauth !== true)
      : [];
    if (eligible.length > 0) eligibleCounts.set(provider, eligible.length);
  }
  const perProvider = new Map<string, { samples: number[]; sampledAccountIds: Set<string> }>();
  for (const [key, quota] of Object.entries(parsed.rows)) {
    const sep = key.indexOf("\0");
    if (sep <= 0) continue;
    const provider = key.slice(0, sep);
    const providerConfig = config.providers[provider];
    if (provider !== "openai" && providerConfig?.adapter !== "claude-cli" && providerConfig?.authMode !== "oauth") continue;
    const accountId = key.slice(sep + 1);
    const accounts = auth[provider]?.accounts;
    if (!Array.isArray(accounts) || !accounts.some(account => account?.id === accountId
      && account.paused !== true && account.needsReauth !== true)) continue;
    if (!quota || typeof quota.updatedAt !== "number" || !Number.isFinite(quota.updatedAt)) continue;
    if (quota.updatedAt > now || now - quota.updatedAt > DISK_QUOTA_MAX_AGE_MS) continue;
    const worst = activeProviderQuotaPercent(quota, now);
    if (worst !== undefined) {
      const aggregate = perProvider.get(provider) ?? { samples: [], sampledAccountIds: new Set<string>() };
      aggregate.samples.push(worst);
      aggregate.sampledAccountIds.add(accountId);
      perProvider.set(provider, aggregate);
    }
  }
  for (const [provider, aggregate] of perProvider) {
    if (aggregate.sampledAccountIds.size < (eligibleCounts.get(provider) ?? Number.POSITIVE_INFINITY)) continue;
    const { samples } = aggregate;
    out[provider] = {
      usedPercent: Math.min(...samples),
      exhausted: samples.every(p => p >= CODEX_EXHAUSTED_USAGE_PERCENT),
      source: "disk_cache",
    };
  }
  return out;
}
