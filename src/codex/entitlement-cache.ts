import { codexCredentialMutationEpoch } from "./credential-mutation-epoch";
import { resolveCodexEntitlementClientVersion, ultraFastEntitlementClientVersion } from "./entitlement-client-version";
import {
  type CodexModelEntitlementCredentialSnapshot,
  credentialFingerprint,
  currentCredentialIdentity,
  DIRECT_CALLER_ACCOUNT_PREFIX,
} from "./entitlement-credentials";
import { type CachedAccountModels, fetchAccountModels, MODEL_ROSTER_TTL_MS } from "./entitlement-roster";
import { currentMainBearerMatches, MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { tryAcquireNativeMainProfileClaim } from "./native-main-admission";

export const MODEL_ROSTER_CACHE_MAX = 64;
const MODEL_ROSTER_VERSIONS_PER_ACCOUNT_MAX = 4;
const MODEL_ROSTER_FLIGHTS_PER_ACCOUNT_MAX = 4;
// Charge distinct caller-selected versions so retries after a failure do not spend the allowance.
const MODEL_ROSTER_VERSION_MISSES_PER_ACCOUNT_MAX = 4;

interface AccountVersionMissBudget {
  credentialIdentity: string;
  /** Version -> when this version stops occupying the allowance. */
  versions: Map<string, number>;
}

const accountModelsMisses = new Map<string, AccountVersionMissBudget>();

const accountModelsCache = new Map<string, CachedAccountModels>();
const accountModelsFlights = new Map<string, Promise<CachedAccountModels>>();
// Weak ownership follows callers' snapshot lifetimes without retaining account history.
let retiredAccountModels = new WeakSet<CachedAccountModels>();

interface AccountModelsFlightFence {
  invalidationGeneration: number;
  pending: number;
}

// Retained only while an account has pending flights, never as an unbounded invalidation history.
const accountModelsFlightFences = new Map<string, AccountModelsFlightFence>();

function cacheKeyFor(accountId: string, clientVersion: string): string {
  return `${accountId}\u0000${clientVersion}`;
}

/** Account component of a cache key, for eviction budgets and per-account invalidation. */
function accountIdOfCacheKey(key: string): string {
  const separator = key.indexOf("\u0000");
  return separator === -1 ? key : key.slice(0, separator);
}

export function cachedAccountModels(accountId: string, clientVersion: string): CachedAccountModels | undefined {
  return accountModelsCache.get(cacheKeyFor(accountId, clientVersion));
}

export function* cachedAccountRosters(): IterableIterator<readonly [string, CachedAccountModels]> {
  for (const [key, entry] of accountModelsCache) yield [accountIdOfCacheKey(key), entry] as const;
}

export function isRetiredAccountRoster(result: CachedAccountModels): boolean {
  return retiredAccountModels.has(result);
}

/** Retire the exact evidence object, including snapshots that already captured it. */
function deleteCachedAccountModels(key: string): void {
  const entry = accountModelsCache.get(key);
  if (entry) retiredAccountModels.add(entry);
  accountModelsCache.delete(key);
}

/** An invalidated fetch is unknown to every consumer, not just absent from the cache. */
export function retiredAccountModelsResult(result: CachedAccountModels): CachedAccountModels {
  const unknown: CachedAccountModels = {
    credentialIdentity: result.credentialIdentity,
    clientVersion: result.clientVersion,
    expiresAt: 0,
    models: new Set(),
    confirmed: false,
  };
  retiredAccountModels.add(unknown);
  return unknown;
}

// Separate Direct and stored budgets keep caller-owned bearers from evicting catalog grants.
function boundedCacheSet(accountId: string, value: CachedAccountModels): void {
  const key = cacheKeyFor(accountId, value.clientVersion);
  if (accountModelsCache.get(key) !== value) deleteCachedAccountModels(key);
  accountModelsCache.set(key, value);
  const isDirect = (candidate: string): boolean =>
    accountIdOfCacheKey(candidate).startsWith(DIRECT_CALLER_ACCOUNT_PREFIX);

  // First, bound THIS account's versions, so a caller cycling client_version evicts only its
  // own older entries and never reaches another account's evidence.
  const ownKeys = [...accountModelsCache.keys()].filter(k => accountIdOfCacheKey(k) === accountId);
  const trusted = resolveCodexEntitlementClientVersion();
  const protectedKeys = new Set([cacheKeyFor(accountId, trusted), cacheKeyFor(accountId, ultraFastEntitlementClientVersion(trusted))]);
  while (ownKeys.length > MODEL_ROSTER_VERSIONS_PER_ACCOUNT_MAX) {
    const index = ownKeys.findIndex(key => !protectedKeys.has(key));
    deleteCachedAccountModels(ownKeys.splice(index < 0 ? 0 : index, 1)[0]!);
  }

  // Then bound the class by DISTINCT ACCOUNTS. Counting keys would let one account's versions
  // consume the budget; counting accounts keeps each account's share independent of how many
  // versions any other account is using.
  const evictClass = (direct: boolean): void => {
    const accountsInOrder: string[] = [];
    for (const key of accountModelsCache.keys()) {
      if (isDirect(key) !== direct) continue;
      const account = accountIdOfCacheKey(key);
      if (!accountsInOrder.includes(account)) accountsInOrder.push(account);
    }
    // Never evict the account just written, even if it is the least-recently-inserted.
    for (const victim of accountsInOrder.slice(0, Math.max(0, accountsInOrder.length - MODEL_ROSTER_CACHE_MAX))) {
      if (victim === accountId) continue;
      for (const key of [...accountModelsCache.keys()]) {
        if (accountIdOfCacheKey(key) === victim) deleteCachedAccountModels(key);
      }
    }
  };
  evictClass(accountId.startsWith(DIRECT_CALLER_ACCOUNT_PREFIX));
}

export async function modelsForCredential(
  credential: CodexModelEntitlementCredentialSnapshot,
  fetcher: typeof fetch,
  now: number,
  clientVersion: string,
  trustedClientVersion: string,
  credentialMutationEpoch?: number,
  exactFingerprint?: string,
): Promise<CachedAccountModels> {
  // A native-main token may rotate without changing its workspace ID. Distinguish
  // those bearers for cache hits and in-flight lookups, including ordinary catalog reads.
  const nativeMain = credential.accountId === MAIN_CODEX_ACCOUNT_ID;
  const requiredFingerprint = exactFingerprint ?? (nativeMain ? credentialFingerprint(credential) : undefined);
  const cached = cachedAccountModels(credential.accountId, clientVersion);
  if (
    cached
    && cached.credentialIdentity === credential.credentialIdentity
    && (!requiredFingerprint || cached.credentialFingerprint === requiredFingerprint)
    && cached.expiresAt > now
  ) return cached;

  const fence = accountModelsFlightFences.get(credential.accountId)
    ?? { invalidationGeneration: 0, pending: 0 };
  const invalidationGeneration = fence.invalidationGeneration;
  const flightKey = `${credential.accountId}\u0000${credential.credentialIdentity}\u0000${clientVersion}`
    + (credentialMutationEpoch === undefined ? "" : `\u0000${credentialMutationEpoch}`)
    + `\u0000${invalidationGeneration}` + (requiredFingerprint ? `\u0000${requiredFingerprint}` : "");
  const existing = accountModelsFlights.get(flightKey);
  if (existing) return existing;

  // Bound concurrency per account before opening another upstream request.
  let liveForAccount = 0;
  for (const key of accountModelsFlights.keys()) {
    if (accountIdOfCacheKey(key) === credential.accountId) liveForAccount += 1;
  }
  // Capacity refusals do not consume a version miss. Direct and trusted versions are exempt.
  if (liveForAccount >= MODEL_ROSTER_FLIGHTS_PER_ACCOUNT_MAX || (
    !credential.accountId.startsWith(DIRECT_CALLER_ACCOUNT_PREFIX)
    && clientVersion !== trustedClientVersion
    && !admitVersionMiss(credential, clientVersion, now)
  )) {
    return {
      credentialIdentity: credential.credentialIdentity,
      clientVersion,
      expiresAt: now,
      models: new Set(),
      confirmed: false,
    };
  }
  accountModelsFlightFences.set(credential.accountId, fence);
  fence.pending += 1;
  const flight = fetchAccountModels(credential, fetcher, now, clientVersion)
    .then(result => {
      if (accountModelsFlightFences.get(credential.accountId) !== fence
        || fence.invalidationGeneration !== invalidationGeneration) {
        return retiredAccountModelsResult(result);
      }
      if (credentialMutationEpoch !== undefined && codexCredentialMutationEpoch() !== credentialMutationEpoch) {
        return nativeMain ? retiredAccountModelsResult(result) : result;
      }
      if (nativeMain) {
        // A separate Codex process can replace auth.json without advancing this process's epoch.
        // Reacquire the short read fence at publication; never hold it across the roster request.
        const lease = tryAcquireNativeMainProfileClaim();
        try {
          const current = lease && credential.credentialIdentity === `main:${credential.chatgptAccountId}`
            && currentMainBearerMatches(credential.accessToken, credential.chatgptAccountId, Date.now());
          if (current) boundedCacheSet(credential.accountId, result);
          else return retiredAccountModelsResult(result);
        } finally { lease?.release(); }
      } else if (currentCredentialIdentity(credential.accountId) === credential.credentialIdentity) {
        boundedCacheSet(credential.accountId, result);
      }
      return result;
    })
    .finally(() => {
      if (accountModelsFlights.get(flightKey) === flight) accountModelsFlights.delete(flightKey);
      fence.pending -= 1;
      // Keep old flights in the concurrency budget until they settle. Retire their fence only
      // when none remain, so a post-invalidation flight cannot reuse an earlier generation.
      if (fence.pending === 0 && accountModelsFlightFences.get(credential.accountId) === fence) {
        accountModelsFlightFences.delete(credential.accountId);
      }
    });
  accountModelsFlights.set(flightKey, flight);
  return flight;
}

/** Whether this caller-selected version may open a new upstream request for the account. */
function admitVersionMiss(
  credential: CodexModelEntitlementCredentialSnapshot,
  clientVersion: string,
  now: number,
): boolean {
  const stored = accountModelsMisses.get(credential.accountId);
  const budget = stored && stored.credentialIdentity === credential.credentialIdentity
    ? stored
    : { credentialIdentity: credential.credentialIdentity, versions: new Map<string, number>() };
  for (const [version, expiresAt] of budget.versions) {
    if (expiresAt <= now) budget.versions.delete(version);
  }
  const alreadyCharged = budget.versions.has(clientVersion);
  const admitted = alreadyCharged
    || budget.versions.size < MODEL_ROSTER_VERSION_MISSES_PER_ACCOUNT_MAX;
  // A repeat keeps its ORIGINAL expiry. Refreshing it here would let a caller hold one version
  // open indefinitely, and it is the retry case this distinction exists to protect.
  if (admitted && !alreadyCharged) budget.versions.set(clientVersion, now + MODEL_ROSTER_TTL_MS);
  if (budget.versions.size === 0) accountModelsMisses.delete(credential.accountId);
  else accountModelsMisses.set(credential.accountId, budget);
  return admitted;
}

export function invalidateCodexModelEntitlementsForAccount(accountId: string | null | undefined): void {
  if (!accountId) return;
  const fence = accountModelsFlightFences.get(accountId);
  if (fence) fence.invalidationGeneration += 1;
  for (const key of [...accountModelsCache.keys()]) {
    if (accountIdOfCacheKey(key) === accountId) deleteCachedAccountModels(key);
  }
  accountModelsMisses.delete(accountId);
}

export function resetAccountRostersForTests(): void {
  accountModelsCache.clear();
  accountModelsFlights.clear();
  accountModelsFlightFences.clear();
  retiredAccountModels = new WeakSet();
  accountModelsMisses.clear();
}

export function seedCodexModelEntitlementsForTests(
  accountId: string,
  models: readonly string[],
  now = Date.now(),
  clientVersion = "0.146.0",
  credentialIdentity = `test:${accountId}`,
): void {
  boundedCacheSet(accountId, {
    credentialIdentity,
    clientVersion,
    expiresAt: now + MODEL_ROSTER_TTL_MS,
    models: new Set(models),
    confirmed: true,
  });
}
