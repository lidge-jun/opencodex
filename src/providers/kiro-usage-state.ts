import { getAccountSet } from "../oauth/store";
import type { ProviderAccount } from "../oauth/types";
import { kiroEvidenceIdentity, type KiroPersistedVerdict } from "./kiro-account-state-disk";
import { accountCacheKey } from "./quota/account-cache-key";
import { ACCOUNT_QUOTA_TTL_MS } from "./quota-wire";
import type { KiroUsageSnapshot } from "./kiro-usage";

export interface KiroUsageStateEntry {
  exhausted: boolean;
  nextResetAt?: number;
  observedAt: number;
  identity: string;
}

/**
 * Exhaustion state, keyed exactly like the per-account quota cache in `quota.ts`.
 *
 * It is written only inside that cache's commit guard and cleared through the same
 * logout/reconcile paths, so a removed account cannot leave a verdict behind for whatever
 * account replaces it.
 */
const usageState = new Map<string, KiroUsageStateEntry>();

/** Record exhaustion for a probed account. Called from the quota cache's commit guard. */
export function commitKiroAccountUsageState(key: string, snapshot: KiroUsageSnapshot | null, identity?: string): void {
  if (!snapshot) {
    usageState.delete(key);
    return;
  }
  if (!identity) return;
  usageState.set(key, {
    exhausted: snapshot.exhausted,
    ...(snapshot.nextResetAt !== undefined ? { nextResetAt: snapshot.nextResetAt } : {}),
    observedAt: Date.now(), identity,
  });
}

export function* kiroPersistableVerdicts(now = Date.now()): IterableIterator<[string, KiroPersistedVerdict]> {
  const live = new Map(getAccountSet("kiro")?.accounts.map(account =>
    [accountCacheKey("kiro", account.id), kiroEvidenceIdentity(account)]) ?? []);
  for (const [key, entry] of usageState) {
    if (live.get(key) !== entry.identity || entry.observedAt > now
      || now - entry.observedAt >= ACCOUNT_QUOTA_TTL_MS
      || (entry.nextResetAt !== undefined && entry.nextResetAt <= now)) continue;
    yield [key, { exhausted: entry.exhausted, observedAt: entry.observedAt, identity: entry.identity,
      ...(entry.nextResetAt !== undefined ? { resetAt: entry.nextResetAt } : {}) }];
  }
}

export function hydrateKiroUsageVerdict(key: string, verdict: KiroPersistedVerdict, account: ProviderAccount): void {
  if (usageState.has(key) || verdict.identity !== kiroEvidenceIdentity(account)) return;
  usageState.set(key, { exhausted: verdict.exhausted, observedAt: verdict.observedAt,
    identity: verdict.identity, ...(verdict.resetAt !== undefined ? { nextResetAt: verdict.resetAt } : {}) });
}

/**
 * Is this account known to be out of allowance right now?
 *
 * Returns `null` (unknown) rather than a stale `true`: an expired reading, or one whose
 * reset time has already passed, must degrade to "try it again", never to "keep it parked".
 */
export function getKiroAccountExhaustion(
  key: string,
  account: ProviderAccount,
  now = Date.now(),
): { exhausted: boolean; nextResetAt?: number } | null {
  const entry = usageState.get(key);
  if (!entry || entry.identity !== kiroEvidenceIdentity(account)) return null;
  if (entry.observedAt > now || now - entry.observedAt >= ACCOUNT_QUOTA_TTL_MS) return null;
  if (entry.nextResetAt !== undefined && entry.nextResetAt <= now) return null;
  return {
    exhausted: entry.exhausted,
    ...(entry.nextResetAt !== undefined ? { nextResetAt: entry.nextResetAt } : {}),
  };
}

/** Drop rows for one provider prefix, or all of them. Mirrors clearAccountQuotaCache. */
export function clearKiroAccountUsageState(prefix?: string): void {
  if (!prefix) {
    usageState.clear();
    return;
  }
  for (const key of [...usageState.keys()]) {
    if (key.startsWith(prefix)) usageState.delete(key);
  }
}

/** Drop rows whose account no longer exists. Mirrors reconcileProviderAccountQuotaRows. */
export function reconcileKiroAccountUsageState(liveKeys: ReadonlySet<string>): number {
  let removed = 0;
  for (const key of [...usageState.keys()]) {
    if (liveKeys.has(key)) continue;
    usageState.delete(key);
    removed += 1;
  }
  return removed;
}

export function readKiroUsageState(key: string): KiroUsageStateEntry | undefined {
  return usageState.get(key);
}

export function writeKiroUsageState(key: string, entry: KiroUsageStateEntry): void {
  usageState.set(key, entry);
}
