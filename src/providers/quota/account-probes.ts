import { isAnthropicInstanceId } from "../anthropic-instance";
import { fetchAnthropicAccountQuota } from "./anthropic-account-quota";
import { thrownQuotaFailure } from "./failure-codes";
import { getAccountCredential, getAccountSet } from "../../oauth/store";
import { captureConfigGeneration, sweepExpiredOnWrite } from "../../lib/state-store-sweeper";
import { ACCOUNT_QUOTA_TTL_MS } from "../quota-wire";
import {
  commitKiroAccountUsageState,
  fetchKiroUsageSnapshot,
  type KiroUsageSnapshot,
  kiroUsageContextForAccount,
} from "../kiro-usage";
import { mapQuotaRoster } from "../quota-key-accounts";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import type { ProviderQuota } from "../quota-types";
import type { QuotaFailureCode } from "../quota-types";
import {
  AUTHORITATIVE_EMPTY_QUOTA,
  LAST_GOOD_MAX_AGE_MS,
  TERMINAL_QUOTA_FAILURE,
  accountReportCurrent,
  type ProviderQuotaProbeResult,
} from "./report-cache";
import {
  accountCacheKey,
  accountQuotaCache,
  accountQuotaInflight,
  accountQuotaProbeSkip,
  explicitAccountEpoch,
  explicitAccountReader,
  explicitQuotaConfig,
  explicitQuotaDestination,
  explicitQuotaIdentity,
  getTokenForAccountQuotaProbe,
  hydrateAccountQuotaCache,
  mayCommitAccountQuotaKey,
  quotaCredentialIdentity,
  supportsPerAccountQuota,
  type AccountQuotaCacheEntry,
  type ProviderAccountQuota,
} from "./account-cache";
import { fetchCursorQuota, fetchKiroQuota, fetchXaiQuota } from "./vendor-probes-oauth";
import { fetchCommandCodeQuota, fetchKimiQuota } from "./vendor-probes-key";
import { antigravityQuotaDiagnosticIdentity, probeAntigravityUsageQuota } from "./antigravity";
import { persistKiroAccountState } from "../kiro-account-state";
import { kiroProbeCurrent, kiroProbeIdentity } from "./kiro-account-probe";

async function readExplicitAccountQuota(provider: string, accountId: string, configured?: OcxProviderConfig): Promise<{
  result: ProviderQuotaProbeResult;
  identity: string | undefined;
  isCurrent: () => boolean;
} | null> {
  const target = explicitQuotaConfig(provider, configured);
  if (!target || !explicitQuotaDestination(provider, target)) return null;
  const config = { ...target };
  const epoch = explicitAccountEpoch;
  const accessToken = await getTokenForAccountQuotaProbe(provider, accountId);
  const credential = getAccountCredential(provider, accountId);
  if (!credential || credential.access !== accessToken) return null;
  // Pair the post-renewal credential with the destination captured before renewal.
  const identity = quotaCredentialIdentity(provider, accountId, credential, config);
  const isCurrent = () => epoch === explicitAccountEpoch
    && identity === explicitQuotaIdentity(provider, accountId, configured);
  if (!isCurrent()) return null;
  let result: ProviderQuotaProbeResult;
  switch (provider) {
    case "xai": result = await fetchXaiQuota(provider, { accessToken, upstreamAccountId: credential.accountId }); break;
    case "cursor": result = await fetchCursorQuota(provider, accessToken); break;
    case "kimi": result = await fetchKimiQuota(provider, config, accessToken); break;
    case "command-code": result = await fetchCommandCodeQuota(provider, config, accessToken); break;
    case "devin": result = await (await import("./devin")).fetchDevinQuota(provider, accessToken, credential.apiBaseUrl, config.baseUrl); break;
    case "workbuddy-ai": result = await (await import("./workbuddy")).fetchWorkBuddyQuota(provider, credential); break;
    case "dsh-account": result = await (await import("./dsh-account")).fetchDshAccountQuota(provider, accessToken, { accountId, credential }); break;
    default: return null;
  }
  return { result, identity, isCurrent };
}
async function fetchExplicitAccountQuota(provider: string, accountId: string, force: boolean, configured?: OcxProviderConfig): Promise<AccountQuotaCacheEntry> {
  const key = accountCacheKey(provider, accountId);
  const identity = explicitQuotaIdentity(provider, accountId, configured);
  const previous = accountQuotaCache.get(key);
  const cached = identity && previous?.identity === identity && previous.isCurrent?.() ? previous : undefined;
  if (!force && cached && Date.now() - cached.ts < ACCOUNT_QUOTA_TTL_MS
    && (!cached.quota || Date.now() - cached.quota.updatedAt < LAST_GOOD_MAX_AGE_MS)) return cached;
  const flightKey = `${key}\u0000${identity ?? "missing"}`;
  const running = accountQuotaInflight.get(flightKey);
  if (running) return running;
  const epoch = explicitAccountEpoch;
  const lastGood = cached?.quota && Date.now() - cached.quota.updatedAt < LAST_GOOD_MAX_AGE_MS ? cached.quota : null;
  const flight = (async (): Promise<AccountQuotaCacheEntry> => {
    let read: Awaited<ReturnType<typeof readExplicitAccountQuota>> = null;
    try { read = await readExplicitAccountQuota(provider, accountId, configured); } catch { /* unavailable */ }
    const isCurrent = read?.isCurrent ?? (() => epoch === explicitAccountEpoch && !!identity
      && identity === explicitQuotaIdentity(provider, accountId, configured));
    const result = read?.result;
    const current = epoch === explicitAccountEpoch && isCurrent();
    const quota = current && result && typeof result !== "symbol" ? result.quota : null;
    const empty = result === AUTHORITATIVE_EMPTY_QUOTA;
    const retained = current && result !== TERMINAL_QUOTA_FAILURE && !empty
      && lastGood && Date.now() - lastGood.updatedAt < LAST_GOOD_MAX_AGE_MS ? lastGood : null;
    const entry: AccountQuotaCacheEntry = {
      ts: Date.now(),
      quota: quota ?? retained,
      quotaOwnerIsCurrent: quota ? isCurrent : retained ? cached?.quotaOwnerIsCurrent : undefined,
      ...(!current || (!quota && !empty) ? { unavailable: true as const } : {}),
      identity: read?.identity ?? identity,
      isCurrent: () => epoch === explicitAccountEpoch && isCurrent(),
    };
    if (entry.isCurrent?.()) accountQuotaCache.set(key, entry);
    return entry;
  })().finally(() => { if (accountQuotaInflight.get(flightKey) === flight) accountQuotaInflight.delete(flightKey); });
  accountQuotaInflight.set(flightKey, flight);
  return flight;
}
export async function fetchExplicitCurrentQuota(provider: string, config: OcxProviderConfig, liveConfig: OcxConfig): Promise<ProviderQuotaProbeResult> {
  const selection = getAccountSet(provider), id = selection?.activeAccountId;
  if (!id) return null;
  const read = await readExplicitAccountQuota(provider, id, config);
  if (!read) return null;
  // A switch away and back keeps the same active id, so the revision is what proves this caller's selection survived.
  const isCurrent = () => liveConfig.providers[provider] === config && read.isCurrent() && getAccountSet(provider)?.activeAccountId === id && getAccountSet(provider)?.selectionRevision === selection.selectionRevision;
  if (!isCurrent()) return TERMINAL_QUOTA_FAILURE;
  if (read.result && typeof read.result !== "symbol") accountReportCurrent.set(read.result, isCurrent);
  return read.result;
}
async function fetchAccountQuota(
  provider: string,
  accountId: string,
  forceRefresh: boolean,
  providerConfig?: OcxProviderConfig,
  liveConfig?: OcxConfig,
): Promise<AccountQuotaCacheEntry> {
  const skipped = accountQuotaProbeSkip(provider, accountId);
  if (skipped) return skipped;
  if (isAnthropicInstanceId(provider)) return fetchAnthropicAccountQuota(provider, accountId, forceRefresh, liveConfig);
  if (explicitAccountReader(provider)) return fetchExplicitAccountQuota(provider, accountId, forceRefresh, providerConfig);
  if (provider === "kiro") hydrateAccountQuotaCache();
  const key = accountCacheKey(provider, accountId);
  const writerGeneration = captureConfigGeneration();
  const kiroIdentity = provider === "kiro" ? kiroProbeIdentity(accountId) : undefined;
  const cachedCandidate = accountQuotaCache.get(key);
  const cached = (provider !== "kiro" || cachedCandidate?.identity === kiroIdentity)
    && cachedCandidate?.isCurrent?.() !== false ? cachedCandidate : undefined;
  if (!forceRefresh && cached && Date.now() - cached.ts < ACCOUNT_QUOTA_TTL_MS) {
    if (provider === "google-antigravity" && cached.quotaFailure && cached.quotaFailureIsCurrent?.() !== true) return { ...cached, quotaFailure: undefined };
    return cached;
  }
  const flightKey = key;
  const joinable = accountQuotaInflight.get(flightKey);
  if (joinable) {
    const joined = await joinable;
    const joinedCurrent = joined.isCurrent?.();
    if (joinedCurrent === false) return { ts: Date.now(), quota: null, unavailable: true };
    return provider !== "kiro" || joined.identity === kiroIdentity
      ? joined : fetchAccountQuota(provider, accountId, true, providerConfig);
  }
  const epoch = explicitAccountEpoch;
  const probe = (async (): Promise<AccountQuotaCacheEntry> => {
    let diagnosticIdentity: string | undefined;
    let quotaFailure: QuotaFailureCode | undefined;
    const quotaFailureIsCurrent = () => {
      try { return epoch === explicitAccountEpoch && diagnosticIdentity !== undefined && diagnosticIdentity === antigravityQuotaDiagnosticIdentity(accountId); }
      catch { return false; }
    };
    const antigravityIsCurrent = () => quotaFailureIsCurrent();
    const diagnosticFields = () => quotaFailure && quotaFailureIsCurrent() ? { quotaFailure, quotaFailureIsCurrent } : {};
    const unavailable = (): AccountQuotaCacheEntry => {
      const entry: AccountQuotaCacheEntry = {
        ts: Date.now(),
        quota: cached?.quota ?? null,
        quotaOwnerIsCurrent: cached?.quotaOwnerIsCurrent,
        unavailable: true,
        ...(provider === "kiro" ? { identity: kiroIdentity } : {}),
        ...(provider === "google-antigravity" ? { isCurrent: antigravityIsCurrent } : {}),
        ...diagnosticFields(),
      };
      if (entry.isCurrent?.() !== false && mayCommitAccountQuotaKey(key, writerGeneration)
        && (provider !== "kiro" || kiroProbeCurrent(accountId, kiroIdentity))) {
        accountQuotaCache.set(key, entry);
        if (provider === "kiro") persistKiroAccountState();
        sweepExpiredOnWrite(entry.ts);
      }
      return entry;
    };
    try {
      if (provider === "google-antigravity") diagnosticIdentity = antigravityQuotaDiagnosticIdentity(accountId);
      let quota: ProviderQuota | null;
      let kiroSnapshot: KiroUsageSnapshot | null = null;
      if (provider === "kiro") {
        kiroSnapshot = await fetchKiroUsageSnapshot(await kiroUsageContextForAccount(accountId));
        quota = kiroSnapshot?.quota ?? null;
      } else {
        const token = await getTokenForAccountQuotaProbe(provider, accountId);
        if (provider === "google-antigravity") {
          // Per-account Gem/Cla windows (#1082). The project id is part of the stored
          // credential; without it the probe cannot be made, and that is "unavailable",
          // never 0%.
          const credential = getAccountCredential(provider, accountId);
          diagnosticIdentity = credential?.access === token ? antigravityQuotaDiagnosticIdentity(accountId, credential) : undefined;
          if (!diagnosticIdentity || !credential?.projectId) throw new Error("antigravity account unavailable");
          const result = await probeAntigravityUsageQuota(token, credential.projectId);
          quota = result.kind === "available" ? result.quota : null;
          if (result.kind === "unavailable") quotaFailure = result.failure;
        } else {
          return { ts: Date.now(), quota: null, unavailable: true };
        }
      }
      if (provider === "google-antigravity" && !antigravityIsCurrent()) return { ts: Date.now(), quota: null, unavailable: true };
      if (!quota) return unavailable();
      const entry: AccountQuotaCacheEntry = {
        ts: Date.now(), quota,
        ...(provider === "kiro" ? { identity: kiroIdentity } : {}),
        ...(provider === "google-antigravity" ? { isCurrent: antigravityIsCurrent, quotaOwnerIsCurrent: antigravityIsCurrent } : {}),
      };
      if (mayCommitAccountQuotaKey(key, writerGeneration)
        && entry.isCurrent?.() !== false
        && (provider !== "kiro" || kiroProbeCurrent(accountId, kiroIdentity))) {
        accountQuotaCache.set(key, entry);
        if (provider === "kiro") { commitKiroAccountUsageState(key, kiroSnapshot, kiroIdentity); persistKiroAccountState(); }
        sweepExpiredOnWrite(entry.ts);
      }
      return entry;
    } catch (error) {
      // The probe itself reports HTTP and transport failures as results; what throws here is the
      // credential side (missing/paused account, failed refresh, no project). A refresh that hit
      // its deadline is a timeout to retry, not an account the operator must re-sign.
      if (provider === "google-antigravity") quotaFailure = thrownQuotaFailure(error) === "timeout" ? "timeout" : "account_unavailable";
      return unavailable();
    }
  })().finally(() => {
    if (accountQuotaInflight.get(flightKey) === probe) accountQuotaInflight.delete(flightKey);
  });
  accountQuotaInflight.set(flightKey, probe);
  return probe;
}
/**
 * Per-account quota rows for a provider's logged-in accounts. Probes run in parallel; a
 * single failing account never blocks the others.
 */
export async function fetchProviderAccountQuotas(
  provider: string,
  forceRefresh = false,
  providerConfig?: OcxProviderConfig,
  liveConfig?: OcxConfig,
): Promise<ProviderAccountQuota[]> {
  if (!supportsPerAccountQuota(provider)) return [];
  const set = getAccountSet(provider);
  if (!set) return [];
  return mapQuotaRoster(set.accounts, async account => {
    const entry = await fetchAccountQuota(provider, account.id, forceRefresh, providerConfig, liveConfig);
    const { projectAccountQuotaRow } = await import("./account-row");
    return projectAccountQuotaRow(provider, account.id, entry, providerConfig);
  });
}
