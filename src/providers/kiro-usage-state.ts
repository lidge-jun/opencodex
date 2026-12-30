import { kiroEvidenceIdentity } from "../oauth/generic-account-health-store";
import { getAccountSet } from "../oauth/store";
import type { ProviderAccount } from "../oauth/types";
import { normalizeKiroCreditPools, type ProviderQuota } from "./quota-types";
import { ACCOUNT_QUOTA_TTL_MS } from "./quota-wire";
import { accountCacheKey } from "./quota/quota-cache-store";

export { kiroEvidenceIdentity };

export interface KiroPersistedQuota extends ProviderQuota { identity: string; }

/** Keep only the closed set emitted by the Kiro parser when disk data is rewritten. */
export function sanitizeKiroQuota(quota: ProviderQuota): ProviderQuota {
  const pools = normalizeKiroCreditPools(quota.kiroCreditPools);
  const windows = (quota.customWindows ?? []).filter(window => (window.label === "Free trial"
    || window.label === "Bonus credits")
    && typeof window.percent === "number" && Number.isFinite(window.percent)
    && window.percent >= 0 && window.percent <= 100)
    .map(window => ({ label: window.label, percent: window.percent,
      ...(window.label === "Bonus credits" && typeof window.resetAt === "number" && Number.isFinite(window.resetAt)
        ? { resetAt: window.resetAt } : {}) }));
  return {
    ...(pools ? { kiroCreditPools: pools } : {}),
    monthlyPercent: quota.monthlyPercent,
    ...(typeof quota.kiroCreditsUsed === "number" && Number.isFinite(quota.kiroCreditsUsed)
      && quota.kiroCreditsUsed >= 0 ? { kiroCreditsUsed: quota.kiroCreditsUsed } : {}),
    ...(typeof quota.kiroCreditsLimit === "number" && Number.isFinite(quota.kiroCreditsLimit)
      && quota.kiroCreditsLimit > 0 ? { kiroCreditsLimit: quota.kiroCreditsLimit } : {}),
    ...(typeof quota.monthlyResetAt === "number" && Number.isFinite(quota.monthlyResetAt)
      && Number.isFinite(new Date(quota.monthlyResetAt).getTime())
      ? { monthlyResetAt: quota.monthlyResetAt } : {}),
    ...(windows.length > 0 ? { customWindows: windows } : {}),
    updatedAt: quota.updatedAt,
  };
}
export interface KiroPersistedVerdict {
  exhausted: boolean;
  resetAt?: number;
  observedAt: number;
  identity: string;
}

interface KiroUsageStateEntry {
  exhausted: boolean;
  nextResetAt?: number;
  observedAt: number;
  identity: string;
}

/** Exhaustion state, keyed exactly like the per-account quota cache in `quota.ts`. */
export const kiroUsageState = new Map<string, KiroUsageStateEntry>();

export function* kiroPersistableVerdicts(now = Date.now()): IterableIterator<[string, KiroPersistedVerdict]> {
  const live = new Map(getAccountSet("kiro")?.accounts.map(account =>
    [accountCacheKey("kiro", account.id), kiroEvidenceIdentity(account)]) ?? []);
  for (const [key, entry] of kiroUsageState) {
    if (live.get(key) !== entry.identity || entry.observedAt > now
      || now - entry.observedAt >= ACCOUNT_QUOTA_TTL_MS
      || (entry.nextResetAt !== undefined && entry.nextResetAt <= now)) continue;
    yield [key, { exhausted: entry.exhausted, observedAt: entry.observedAt, identity: entry.identity,
      ...(entry.nextResetAt !== undefined ? { resetAt: entry.nextResetAt } : {}) }];
  }
}

export function hydrateKiroUsageVerdict(key: string, verdict: KiroPersistedVerdict, account: ProviderAccount): void {
  if (kiroUsageState.has(key) || verdict.identity !== kiroEvidenceIdentity(account)) return;
  kiroUsageState.set(key, { exhausted: verdict.exhausted, observedAt: verdict.observedAt,
    identity: verdict.identity, ...(verdict.resetAt !== undefined ? { nextResetAt: verdict.resetAt } : {}) });
}

/** Drop rows for one provider prefix, or all of them. Mirrors clearAccountQuotaCache. */
export function clearKiroAccountUsageState(prefix?: string): void {
  if (!prefix) {
    kiroUsageState.clear();
    return;
  }
  for (const key of [...kiroUsageState.keys()]) {
    if (key.startsWith(prefix)) kiroUsageState.delete(key);
  }
}

/** Drop rows whose account no longer exists. Mirrors reconcileProviderAccountQuotaRows. */
export function reconcileKiroAccountUsageState(liveKeys: ReadonlySet<string>): number {
  let removed = 0;
  for (const key of [...kiroUsageState.keys()]) {
    if (liveKeys.has(key)) continue;
    kiroUsageState.delete(key);
    removed += 1;
  }
  return removed;
}
