import { mutatePersistedConfig } from "../config";
import { idleQuotaStartReserved, matchesIdleQuotaStart } from "../config/mutation-lock";
import { captureConfigGeneration, registerStateSweepAfterTick } from "../lib/state-store-sweeper";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { normalizeResetAt } from "../providers/quota-wire";
import { providerCodexAccountMode } from "../providers/registry";
import type { OcxConfig } from "../types";
import { isSelectableCodexPoolAccount } from "./account-id";
import { isCodexAccountHeldForCredits } from "./account-credit-use";
import { reconcileMainCodexAccountRuntimeState } from "./account-lifecycle";
import { isCodexAccountPaused } from "./account-pause";
import { isAccountNeedsReauth, markAccountNeedsReauth } from "./account-runtime-state";
import { capturePoolQuotaWriter, getValidCodexToken, isCodexAccountGenerationLive, poolQuotaHistoryIdentityOf, readCodexAccountRecord } from "./account-store";
import { failedWith, noteCodexBearerAccepted, noteCodexWarmup401 } from "./refresh-grant-state";
import { codexAccountLogLabel } from "./account-label";
import { getMainAccountToken, getValidMainAccountToken, MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { isMainAccountHardLocked } from "./main-account-hard-lock";
import { tryAcquireNativeMainProfileClaim } from "./native-main-admission";
import { withNativeMainSharedClaim } from "./native-main-claim";
import { resolveNativeProfileContext } from "./native-profile-store";
import { getMainQuotaCredentialGeneration, observeMainQuotaCredential } from "./main-account-cache";
import {
  applyAccountQuotaFromUpstreamHeaders, getAccountQuota, hasCurrentMainShortWindowAbsence,
  hasCurrentPoolShortWindowAbsence, recentPoolActivationSamples, type StoredAccountQuota,
} from "./quota";
import { activationReading, activationWindows, adoptActivationSchedule, observedActivation, preparePoolStart, restoreRejectedStart, retryRejectedStart } from "./quota-idle-activation";
import { CodexWarmupError, codexWarmupFailureReason, warmCodexAccount } from "./warmup";
import { codexAccountFetch, CodexAccountRouteUnavailableError } from "./account-egress-runtime";
import {
  completedByAccount, retryAfterByAccount, scheduledByAccount, quotaRefreshAfterByAccount,
  resetCodexQuotaAutoRefreshStateForTests,
  type CodexQuotaAutoRefreshWindows, type CodexQuotaRetry,
} from "./quota-auto-refresh-state";
export type { CodexQuotaAutoRefreshWindows } from "./quota-auto-refresh-state";
export { forgetCodexQuotaAutoRefreshAccount } from "./quota-auto-refresh-state";

export const FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 60 * 60_000;
const CONCURRENCY = 4;

export interface CodexQuotaAutoRefreshStatus {
  fiveHourAvailable: boolean;
  weeklyAvailable: boolean;
  fiveHourEnabled: boolean;
  weeklyEnabled: boolean;
}

export interface CodexQuotaAutoRefreshRunDeps {
  clock?: () => number;
  getQuota?: (accountId: string) => StoredAccountQuota | null;
  refreshQuota?: (config: OcxConfig, accountId: string) => Promise<void>;
  /** Only false means skipped; existing void callbacks still report a successful warmup. */
  warmAccount?: (config: OcxConfig, accountId: string) => Promise<void | false>;
  persistCompleted?: (
    config: OcxConfig,
    accountId: string,
    completed: CodexQuotaAutoRefreshWindows,
    rearmed?: CodexQuotaAutoRefreshWindows,
    historyOwner?: string,
    now?: number,
  ) => boolean;
}

let inFlight: Promise<void> | null = null;

const LOCAL_BUSY_RETRY_MS = 60_000;

/** The native main profile was claimed locally, so no upstream request was sent. */
export class NativeMainBusyError extends Error {
  constructor() {
    super("native main busy");
    this.name = "NativeMainBusyError";
  }
}

/** The credential a retry record describes: main's quota generation, or the pool record's. */
function credentialGeneration(accountId: string): string {
  return accountId === MAIN_CODEX_ACCOUNT_ID
    ? `main:${getMainQuotaCredentialGeneration()}`
    : `pool:${readCodexAccountRecord(accountId)?.generation ?? "none"}`;
}

/** A retry recorded under a replaced credential is spent; drop it rather than hold the new one. */
function liveRetry(
  retries: Map<string, CodexQuotaRetry>,
  accountId: string,
  generation: string,
): CodexQuotaRetry | undefined {
  const retry = retries.get(accountId);
  if (retry && retry.generation !== generation) {
    retries.delete(accountId);
    return undefined;
  }
  return retry;
}

/** Back off unsuccessful discovery/activation without adding another timer. */
function deferRetry(
  retries: Map<string, CodexQuotaRetry>,
  accountId: string,
  now: number,
  generation: string,
): number {
  const delay = Math.min((liveRetry(retries, accountId, generation)?.delay ?? RETRY_MS / 2) * 2, MAX_RETRY_MS);
  retries.set(accountId, { after: now + delay, delay, generation });
  return delay;
}

function sameHistory(id: string, owner?: string): boolean {
  if (id === MAIN_CODEX_ACCOUNT_ID) return true;
  const record = readCodexAccountRecord(id);
  return owner ? poolQuotaHistoryIdentityOf(record) === owner : !record;
}

function ownerReplaced(id: string, owner?: string): boolean {
  if (id === MAIN_CODEX_ACCOUNT_ID) return false;
  const record = readCodexAccountRecord(id);
  return !!record && poolQuotaHistoryIdentityOf(record) !== owner;
}

/** A reused slot cannot inherit a failed write or a schedule derived from that receipt. */
function liveCompletion(id: string) {
  const entry = completedByAccount.get(id);
  // Missing evidence cannot retire a receipt. Disk writes still require a positive owner match.
  if (!entry || !ownerReplaced(id, entry.historyOwner)) return entry;
  completedByAccount.delete(id);
  scheduledByAccount.delete(id);
  return undefined;
}

/** Keep the saved deadline, but a current credential-bound absence takes precedence. */
function shortWindowAbsent(accountId: string, quota: StoredAccountQuota | null): boolean {
  if (!quota?.shortWindowAbsent) return false;
  return accountId === MAIN_CODEX_ACCOUNT_ID
    ? hasCurrentMainShortWindowAbsence()
    : hasCurrentPoolShortWindowAbsence(quota, readCodexAccountRecord(accountId));
}

function hasScheduledWindows(config: OcxConfig, accountId: string, quota: StoredAccountQuota | null): boolean {
  const setting = config.codexQuotaAutoRefresh?.[accountId];
  const scheduled = scheduledByAccount.get(accountId);
  return (!setting?.fiveHour || scheduled?.fiveHour !== undefined || shortWindowAbsent(accountId, quota))
    && (!setting?.weekly || scheduled?.weekly !== undefined);
}

/** Report upstream window availability separately from persisted spending intent. */
export function codexQuotaAutoRefreshStatus(
  config: OcxConfig,
  accountId: string,
  quota: StoredAccountQuota | null,
): CodexQuotaAutoRefreshStatus {
  const saved = config.codexQuotaAutoRefresh?.[accountId];
  return {
    fiveHourAvailable: quota?.shortWindowSeconds === FIVE_HOUR_WINDOW_SECONDS
      && typeof quota.shortResetAt === "number",
    weeklyAvailable: typeof quota?.weeklyResetAt === "number",
    fiveHourEnabled: saved?.fiveHour === true,
    weeklyEnabled: saved?.weekly === true,
  };
}

/** Select retained, enabled boundaries newer than both durable and in-memory completions. */
export function dueCodexQuotaAutoRefreshWindows(
  config: OcxConfig,
  accountId: string,
  quota: StoredAccountQuota | null,
  now: number,
  completed = liveCompletion(accountId)?.windows,
): CodexQuotaAutoRefreshWindows | null {
  const saved = config.codexQuotaAutoRefresh?.[accountId];
  const scheduled = scheduledByAccount.get(accountId) ?? (
    saved?.nextFiveHourResetAt !== undefined || saved?.nextWeeklyResetAt !== undefined
      ? { fiveHour: saved.nextFiveHourResetAt, weekly: saved.nextWeeklyResetAt } : undefined
  );
  const due: CodexQuotaAutoRefreshWindows = {};
  const holds = config.codexQuotaActivationHolds?.[accountId];
  const shortResetAt = normalizeResetAt(scheduled ? scheduled.fiveHour : quota?.shortResetAt);
  const weeklyResetAt = normalizeResetAt(scheduled ? scheduled.weekly : quota?.weeklyResetAt);
  if (saved?.fiveHour === true
    && !shortWindowAbsent(accountId, quota)
    && (holds?.fiveHour ?? 0) <= now
    && (scheduled?.fiveHour !== undefined || saved.nextFiveHourResetAt !== undefined
      || quota?.shortWindowSeconds === FIVE_HOUR_WINDOW_SECONDS)
    && shortResetAt !== undefined
    && shortResetAt <= now
    && shortResetAt > (normalizeResetAt(saved.lastFiveHourResetAt) ?? -1)
    && shortResetAt > (normalizeResetAt(completed?.fiveHour) ?? -1)) {
    due.fiveHour = shortResetAt;
  }
  if (saved?.weekly === true
    && (holds?.weekly ?? 0) <= now
    && weeklyResetAt !== undefined
    && weeklyResetAt <= now
    && weeklyResetAt > (normalizeResetAt(saved.lastWeeklyResetAt) ?? -1)
    && weeklyResetAt > (normalizeResetAt(completed?.weekly) ?? -1)) {
    due.weekly = weeklyResetAt;
  }
  return due.fiveHour === undefined && due.weekly === undefined ? null : due;
}

/** Retain the earliest uncompleted observation, including across process restarts. */
function rememberWindows(
  config: OcxConfig, accountId: string, quota: StoredAccountQuota | null,
  rearmed: CodexQuotaAutoRefreshWindows = {}, expectedOwner?: string, now = Date.now(),
): void {
  const saved = config.codexQuotaAutoRefresh?.[accountId];
  if (!saved) return;
  const completion = liveCompletion(accountId);
  if (expectedOwner && completion?.historyOwner !== expectedOwner) return;
  const completed = completion?.windows;
  const previous = scheduledByAccount.get(accountId) ?? {
    fiveHour: normalizeResetAt(saved.nextFiveHourResetAt),
    weekly: normalizeResetAt(saved.nextWeeklyResetAt),
  };
  const next: CodexQuotaAutoRefreshWindows = {};
  for (const window of ["fiveHour", "weekly"] as const) {
    if (!saved[window]) continue;
    const done = normalizeResetAt(completed?.[window]
      ?? (window === "fiveHour" ? saved.lastFiveHourResetAt : saved.lastWeeklyResetAt));
    const observed = normalizeResetAt(window === "fiveHour"
      ? quota?.shortWindowSeconds === FIVE_HOUR_WINDOW_SECONDS ? quota.shortResetAt : undefined
      : quota?.weeklyResetAt);
    const candidates = [normalizeResetAt(previous[window]), observed]
      .filter((value): value is number => value !== undefined && (done === undefined || value > done));
    const replacement = rearmed[window];
    const held = config.codexQuotaActivationHolds?.[accountId]?.[window];
    if (replacement !== undefined && (done === undefined || replacement > done)) next[window] = replacement;
    else if (held && held === previous[window] && (done === undefined || held > done)) next[window] = held;
    else if (candidates.length) next[window] = Math.min(...candidates);
  }
  scheduledByAccount.set(accountId, next);
  if (normalizeResetAt(saved.nextFiveHourResetAt) === next.fiveHour
    && normalizeResetAt(saved.nextWeeklyResetAt) === next.weekly) return;
  try {
    const outcome = mutatePersistedConfig(persisted => {
      const current = persisted.codexQuotaAutoRefresh?.[accountId];
      if (!current || (completion && !sameHistory(accountId, completion.historyOwner))) return { changed: false, value: null };
      const setting = { ...current };
      // A stale sweep cannot restore an old deadline over another worker's reservation.
      for (const key of activationWindows) {
        const dueKey = key === "weekly" ? "nextWeeklyResetAt" : "nextFiveHourResetAt";
        const lastKey = key === "weekly" ? "lastWeeklyResetAt" : "lastFiveHourResetAt";
        if (current[dueKey] !== saved[dueKey] || current[lastKey] !== saved[lastKey]
          || current[key] !== saved[key]) continue;
        // A legacy writer can keep the advanced deadline but drop the hold.
        // Do not shorten that exact, still-live reservation with older cached data.
        const deadline = current[dueKey];
        if (deadline && deadline > now && (next[key] ?? 0) < deadline && !persisted.codexQuotaActivationHolds?.[accountId]?.[key]
          && accountId !== MAIN_CODEX_ACCOUNT_ID) {
          const owner = poolQuotaHistoryIdentityOf(readCodexAccountRecord(accountId));
          if (!owner || (idleQuotaStartReserved(owner, key, now) && matchesIdleQuotaStart(owner, key, deadline, now))) continue;
        }
        if (current[key] && next[key] !== undefined) setting[dueKey] = next[key];
        else delete setting[dueKey];
      }
      persisted.codexQuotaAutoRefresh = { ...persisted.codexQuotaAutoRefresh, [accountId]: setting };
      const changed = setting.nextFiveHourResetAt !== current.nextFiveHourResetAt
        || setting.nextWeeklyResetAt !== current.nextWeeklyResetAt;
      return { changed, value: { setting, holds: persisted.codexQuotaActivationHolds?.[accountId] } };
    });
    if (outcome.status !== "unavailable" && outcome.value) {
      adoptActivationSchedule(config, accountId, outcome.value.setting, outcome.value.holds);
    }
  } catch {
    // Keep the in-memory deadline and retry its narrow persistence on the next tick.
  }
}

/** Load metadata recovery only when an opted-in account actually needs a probe. */
async function refreshQuota(config: OcxConfig, accountId: string): Promise<void> {
  const { refreshCodexQuotaForActivation } = await import("./auth-api");
  await refreshCodexQuotaForActivation(config, accountId);
}

/** Keep billable main-account work behind the current pause, reauth and hard-lock policy. */
function mainWarmupRestricted(config: OcxConfig): boolean {
  return isMainAccountHardLocked(config)
    || isCodexAccountPaused(config, MAIN_CODEX_ACCOUNT_ID)
    || isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
}

/** Warm the exact account and fence quota/reauth publication to the dispatched credential. */
async function warmAccount(config: OcxConfig, accountId: string, beforeSend?: (writerLive: boolean, generation: number) => false | "idle" | "due"): Promise<void | false> {
  const writerGeneration = captureConfigGeneration();
  if (accountId !== MAIN_CODEX_ACCOUNT_ID) {
    if (readCodexAccountRecord(accountId)?.codexValidationPending) return false;
    const token = await getValidCodexToken(accountId);
    const record = readCodexAccountRecord(accountId);
    if (!record?.credential || record.deletedAt != null || record.codexValidationPending
      || record.generation !== token.generation) return false;
    if (isCodexAccountPaused(config, accountId) || isAccountNeedsReauth(accountId)) return false;
    const poolWriter = capturePoolQuotaWriter(accountId, token);
    const mode = beforeSend?.(!!poolWriter, token.generation);
    if (!mode) return false;
    try {
      await warmCodexAccount({ ...token, account: { id: accountId, generation: token.generation }, allowModelFallback: mode === "due", transport: codexAccountFetch(accountId), onCompleted: headers => {
        if (isCodexAccountGenerationLive(accountId, token.generation)) {
          applyAccountQuotaFromUpstreamHeaders(accountId, headers, writerGeneration, undefined, { poolWriter, poolResponse: true });
        }
      } });
    } catch (error) {
      if (error instanceof CodexWarmupError && error.status === 401) {
        noteCodexWarmup401(accountId, token.generation, error);
        markAccountNeedsReauth(accountId, writerGeneration, token.generation, failedWith(accountId, token.generation, error));
      }
      throw error;
    }
    noteCodexBearerAccepted(accountId, token.generation);
    if (!isCodexAccountGenerationLive(accountId, token.generation)
      && (!poolWriter || !sameHistory(accountId, poolWriter.historyIdentity))) return false;
    return;
  }
  const lease = tryAcquireNativeMainProfileClaim();
  if (!lease) throw new NativeMainBusyError();
  try {
    reconcileMainCodexAccountRuntimeState();
    if (mainWarmupRestricted(config)) return false;
    // Refresh may need exclusive ownership. Finish it before the warmup's shared ownership.
    const prepared = await getValidMainAccountToken({ preserveReauth: true });
    if (!prepared) throw new Error("main account unavailable");
    return await withNativeMainSharedClaim(resolveNativeProfileContext(), async (): Promise<void | false> => {
      const token = getMainAccountToken();
      if (!token || token.accessToken !== prepared.accessToken
        || token.chatgptAccountId !== prepared.chatgptAccountId) return false;
      if (mainWarmupRestricted(config)) return false;
      const writer = observeMainQuotaCredential(token.accessToken, token.chatgptAccountId);
      const credentialGeneration = getMainQuotaCredentialGeneration();
      const credentialStillLive = () => {
        reconcileMainCodexAccountRuntimeState();
        const current = getMainAccountToken();
        return current?.accessToken === token.accessToken
          && current.chatgptAccountId === token.chatgptAccountId
          && getMainQuotaCredentialGeneration() === credentialGeneration;
      };
      try {
        await warmCodexAccount({ ...token, onCompleted: headers => {
          if (writer && credentialStillLive()) {
            applyAccountQuotaFromUpstreamHeaders(accountId, headers, writerGeneration, writer);
          }
        } });
      } catch (error) {
        if (error instanceof CodexWarmupError && error.status === 401
          && credentialStillLive()) {
          markAccountNeedsReauth(accountId, writerGeneration);
        }
        throw error;
      }
      if (!credentialStillLive()) return false;
    });
  } finally {
    lease.release();
  }
}

/** Patch completion markers without replacing concurrent account-setting changes. */
function persistCompleted(
  config: OcxConfig,
  accountId: string,
  completed: CodexQuotaAutoRefreshWindows,
  rearmed: CodexQuotaAutoRefreshWindows = {},
  historyOwner?: string,
  now = Date.now(),
): boolean {
  try {
    const outcome = mutatePersistedConfig(persisted => {
      const saved = persisted.codexQuotaAutoRefresh?.[accountId];
      if (!saved || !sameHistory(accountId, historyOwner)) return { changed: false, value: null };
      const next = { ...saved };
      let holds = persisted.codexQuotaActivationHolds?.[accountId];
      const receipt = completedByAccount.get(accountId);
      let complete = true;
      let changed = false;
      for (const key of activationWindows) {
        const done = completed[key];
        const last = key === "weekly" ? "lastWeeklyResetAt" : "lastFiveHourResetAt";
        const due = key === "weekly" ? "nextWeeklyResetAt" : "nextFiveHourResetAt";
        if (done === undefined || (normalizeResetAt(saved[last]) ?? -1) >= done) continue;
        const claim = receipt?.windows === completed ? receipt.claims?.[key] : undefined;
        if (claim && (!saved[key] || saved[due] !== claim.until || saved[last] !== claim.last)) {
          complete = false;
          continue;
        }
        if (claim && holds?.[key] === undefined) {
          if (!historyOwner || !matchesIdleQuotaStart(historyOwner, key, claim.until, now)) {
            complete = false;
            continue;
          }
          holds = { ...holds, [key]: claim.until };
          persisted.codexQuotaActivationHolds = { ...persisted.codexQuotaActivationHolds, [accountId]: holds };
        } else if (claim ? holds?.[key] !== claim.until
          : holds?.[key] !== config.codexQuotaActivationHolds?.[accountId]?.[key]
            && Math.max(holds?.[key] ?? 0, config.codexQuotaActivationHolds?.[accountId]?.[key] ?? 0) > now) {
          complete = false;
          continue;
        }
        changed = true;
        next[last] = done;
        if (saved[key] && rearmed[key] !== undefined && saved[due] === config.codexQuotaAutoRefresh?.[accountId]?.[due]) {
          next[due] = rearmed[key];
          if (holds) holds[key] = rearmed[key];
        }
      }
      persisted.codexQuotaAutoRefresh = { ...persisted.codexQuotaAutoRefresh, [accountId]: next };
      return { changed, value: { next, holds, complete } };
    });
    if (outcome.status === "unavailable" || !outcome.value) return false;
    adoptActivationSchedule(config, accountId, outcome.value.next, outcome.value.holds);
    return outcome.value.complete;
  } catch {
    return false;
  }
}

/** Retry failed marker persistence without sending another billable warmup. */
function retryPendingMarkers(
  config: OcxConfig,
  persist: NonNullable<CodexQuotaAutoRefreshRunDeps["persistCompleted"]>,
  now: number,
): void {
  for (const accountId of completedByAccount.keys()) {
    const receipt = liveCompletion(accountId);
    if (!receipt) continue;
    const completed = receipt.windows;
    const saved = config.codexQuotaAutoRefresh?.[accountId];
    if (!saved) continue;
    if ((completed.fiveHour === undefined
      || normalizeResetAt(saved.lastFiveHourResetAt) === normalizeResetAt(completed.fiveHour))
      && (completed.weekly === undefined
        || normalizeResetAt(saved.lastWeeklyResetAt) === normalizeResetAt(completed.weekly))) continue;
    persist(config, accountId, completed, receipt.rearmed, receipt.historyOwner, now);
  }
}

/** Coalesce sweeps, refresh stale metadata and activate due accounts with bounded concurrency. */
export async function runCodexQuotaAutoRefresh(
  config: OcxConfig,
  fixedNow?: number,
  deps: CodexQuotaAutoRefreshRunDeps = {},
): Promise<void> {
  const openai = config.providers[OPENAI_CODEX_PROVIDER_ID];
  if (!openai || openai.disabled === true || !isCanonicalOpenAiForwardProvider(openai)) return;
  if (providerCodexAccountMode(OPENAI_CODEX_PROVIDER_ID, openai) !== "pool") return;
  if (inFlight) return inFlight;
  const quotaFor = deps.getQuota ?? getAccountQuota;
  const clock = deps.clock ?? (() => fixedNow ?? Date.now());
  const now = clock();
  const persist = deps.persistCompleted ?? persistCompleted;
  const refresh = deps.refreshQuota ?? refreshQuota;
  inFlight = (async () => {
    retryPendingMarkers(config, persist, now);
    const accountIds = [
      MAIN_CODEX_ACCOUNT_ID,
      ...(config.codexAccounts ?? []).filter(isSelectableCodexPoolAccount).map(account => account.id),
    ];
    /** Recheck spending authorization after asynchronous metadata work. */
    const eligible = (accountId: string, policy = config): boolean => {
      const setting = policy.codexQuotaAutoRefresh?.[accountId];
      const provider = policy.providers[OPENAI_CODEX_PROVIDER_ID];
      return provider?.disabled !== true && isCanonicalOpenAiForwardProvider(provider)
        && providerCodexAccountMode(OPENAI_CODEX_PROVIDER_ID, provider) === "pool"
        && (accountId === MAIN_CODEX_ACCOUNT_ID || !!policy.codexAccounts?.some(
          account => account.id === accountId && isSelectableCodexPoolAccount(account)))
        && (setting?.fiveHour === true || setting?.weekly === true)
        && !(accountId !== MAIN_CODEX_ACCOUNT_ID && readCodexAccountRecord(accountId)?.codexValidationPending)
        && !isCodexAccountPaused(policy, accountId) && !isAccountNeedsReauth(accountId)
        && !(accountId === MAIN_CODEX_ACCOUNT_ID && isMainAccountHardLocked(policy));
    };
    for (let index = 0; index < accountIds.length; index += CONCURRENCY) {
      await Promise.all(accountIds.slice(index, index + CONCURRENCY).map(async accountId => {
        if (!eligible(accountId)) return;
        retryRejectedStart(config, accountId, now);
        // Capture before WHAM can move an idle window's reset into the future.
        rememberWindows(config, accountId, quotaFor(accountId), {}, undefined, now);
        const quota = quotaFor(accountId);
        // A known deadline remains actionable even when its usage snapshot is old.
        // Only discover missing windows; never poll merely to keep percentages fresh.
        if (hasScheduledWindows(config, accountId, quota)) {
          quotaRefreshAfterByAccount.delete(accountId);
        } else if ((!quota || now - quota.updatedAt >= RETRY_MS)
          && (liveRetry(quotaRefreshAfterByAccount, accountId, credentialGeneration(accountId))?.after ?? 0) <= now) {
          deferRetry(quotaRefreshAfterByAccount, accountId, now, credentialGeneration(accountId));
          try { await refresh(config, accountId); } catch { /* Retry missing metadata with backoff. */ }
        }
        if (!eligible(accountId)) return;
        const current = quotaFor(accountId);
        const record = accountId === MAIN_CODEX_ACCOUNT_ID ? null : readCodexAccountRecord(accountId);
        let historyOwner = poolQuotaHistoryIdentityOf(record);
        const setting = config.codexQuotaAutoRefresh![accountId]!;
        const evidence = recentPoolActivationSamples(accountId, historyOwner);
        const decisionAt = clock();
        const { start, anchored } = observedActivation(evidence, record?.generation ?? -1, current,
          setting, scheduledByAccount.get(accountId) ?? {}, decisionAt, config.codexQuotaActivationHolds?.[accountId],
          liveCompletion(accountId)?.readBefore);
        rememberWindows(config, accountId, current, anchored, undefined, decisionAt);
        // Backoff from a replaced credential is dropped here, so reauthenticating or rotating an
        // account never waits out the failures of the credential it replaced.
        let generation = credentialGeneration(accountId);
        if ((liveRetry(retryAfterByAccount, accountId, generation)?.after ?? 0) > now) return;
        let due = dueCodexQuotaAutoRefreshWindows(config, accountId, current, decisionAt);
        if (!due && !start.fiveHour && !start.weekly) return;
        let windows = { ...due };
        let early: CodexQuotaAutoRefreshWindows = {};
        let prior: CodexQuotaAutoRefreshWindows = {};
        let previous = setting;
        // Token preparation can refresh credentials or race ordinary activity. Claim an
        // early start only after that await, and keep an independently due sibling live.
        const beforeSend = (writerLive: boolean, preparedGeneration?: number): false | "idle" | "due" => {
          if (!record || !eligible(accountId)) return false;
          const at = clock();
          const live = readCodexAccountRecord(accountId);
          const owner = poolQuotaHistoryIdentityOf(live);
          if (!live || !owner || (historyOwner && owner !== historyOwner)
            || (preparedGeneration !== undefined && live.generation !== preparedGeneration)) return false;
          const rotated = live.generation !== record.generation;
          if (rotated && (!writerLive || !historyOwner)) return false;
          historyOwner = owner; // Capturing a writer can initialize an older record's identity.
          generation = `pool:${live.generation}`;
          const observed = quotaFor(accountId);
          const pair = recentPoolActivationSamples(accountId, owner);
          const check = observedActivation(pair, live.generation, observed, config.codexQuotaAutoRefresh![accountId]!,
            scheduledByAccount.get(accountId) ?? {}, at, config.codexQuotaActivationHolds?.[accountId],
            liveCompletion(accountId)?.readBefore);
          // A single header from the new generation cannot anchor a pair.
          // Retain its running reset so the next sweep cannot revive the old deadline.
          const latest = pair.at(-1);
          if (rotated && latest?.source === "response-header" && latest !== evidence.at(-1)
            && latest.credentialGeneration === live.generation && latest.observedAt <= at) {
            for (const key of activationWindows) {
              const reset = activationReading(latest, key)?.reset;
              if (reset && reset > at) check.anchored[key] = reset;
            }
          }
          rememberWindows(config, accountId, observed, check.anchored, undefined, at);
          due = dueCodexQuotaAutoRefreshWindows(config, accountId, observed, at);
          const unchanged = (policy: OcxConfig) => eligible(accountId, policy)
            && credentialGeneration(accountId) === generation
            && sameHistory(accountId, owner) && recentPoolActivationSamples(accountId, owner).at(-1) === latest
            && !isCodexAccountHeldForCredits(policy, accountId, observed,
              policy.codexAccounts?.find(account => account.id === accountId)?.plan, at);
          if (!unchanged(config)) return false;
          const idle: CodexQuotaAutoRefreshWindows = {};
          if (!rotated && writerLive && latest === evidence.at(-1)) {
            for (const key of activationWindows) {
              if (start[key] && start[key] === check.start[key]) idle[key] = start[key];
            }
          }
          let ready = preparePoolStart(config, accountId, due, idle, at, unchanged, historyOwner);
          if (!ready && due && (idle.weekly || idle.fiveHour)) {
            // No transport has started. An optional claim failure must not veto an
            // independent deadline. Check persisted authorization again without a claim.
            ready = preparePoolStart(config, accountId, due, {}, at, unchanged, historyOwner);
          }
          if (!ready) return false;
          due = ready.accepted.weekly || ready.accepted.fiveHour ? ready.accepted : null;
          windows = { ...due };
          early = ready.early;
          prior = ready.prior;
          previous = ready.previous;
          for (const key of activationWindows) if (early[key]) windows[key] = at;
          // A scheduled activation keeps its normal model fallback. The idle
          // sibling shares that request and never starts a second warmup.
          return due ? "due" : early.fiveHour || early.weekly ? "idle" : false;
        };
        const verify = record ? beforeSend : undefined;
        try {
          if (deps.warmAccount) {
            if (verify && !verify(true)) return;
            if (await deps.warmAccount(config, accountId) === false) return;
          } else if (await warmAccount(config, accountId, verify) === false) return;
          if (ownerReplaced(accountId, historyOwner)) return;
          retryAfterByAccount.delete(accountId);
          const priorReceipt = liveCompletion(accountId);
          const completed = { ...priorReceipt?.windows, ...windows };
          const claims = { ...priorReceipt?.claims };
          const readBefore = { ...priorReceipt?.readBefore };
          // The verified owner needs no further account read, which could fail here.
          const newestReading = recentPoolActivationSamples(accountId, historyOwner).at(-1)?.observedAt;
          const after = quotaFor(accountId);
          const rearmed: CodexQuotaAutoRefreshWindows = { ...priorReceipt?.rearmed };
          for (const key of activationWindows) {
            const reset = normalizeResetAt(key === "weekly" ? after?.weeklyResetAt : after?.shortResetAt);
            if (windows[key] !== undefined) {
              readBefore[key] = newestReading;
              delete claims[key];
              delete rearmed[key];
            }
            if (early[key]) {
              claims[key] = { until: early[key], last: key === "weekly" ? previous.lastWeeklyResetAt : previous.lastFiveHourResetAt };
              rearmed[key] = reset && reset > now ? reset : early[key];
            }
          }
          if (ownerReplaced(accountId, historyOwner)) return;
          completedByAccount.set(accountId, { windows: completed, historyOwner, rearmed, claims, readBefore });
          const finishedAt = clock();
          const saved = persist(config, accountId, completed, rearmed, historyOwner, finishedAt);
          if (saved || !historyOwner) {
            const active: CodexQuotaAutoRefreshWindows = {};
            for (const key of activationWindows) if (early[key]) active[key] = rearmed[key];
            rememberWindows(config, accountId, after, active, historyOwner, finishedAt);
          }
        } catch (error) {
          // The reservation belongs to a quota history. A token refresh can keep that
          // history even though backoff and authentication failures belong to the old token.
          if ((early.weekly || early.fiveHour) && error instanceof CodexWarmupError
            && ([400, 401, 403, 404, 429].includes(
              (error.code === "http_status" ? error.status : error.statusBeforeTimeout) ?? 0)
              || (error.code === "transport" && error.cause instanceof CodexAccountRouteUnavailableError))) {
            restoreRejectedStart(config, accountId, early, prior, historyOwner, previous, clock());
          }
          if (credentialGeneration(accountId) !== generation) return;
          // Only an attempted due activation owns the legacy account-wide retry timer.
          if (!due) {
            console.warn(`[codex-quota-auto-refresh] Idle start failed: ${codexWarmupFailureReason(error)}`);
            return;
          }
          if (error instanceof NativeMainBusyError) {
            // Local admission refused before any upstream request: retry soon, and keep the
            // upstream backoff where it was instead of doubling it.
            const previous = liveRetry(retryAfterByAccount, accountId, generation);
            retryAfterByAccount.set(accountId, {
              after: now + LOCAL_BUSY_RETRY_MS, delay: previous?.delay ?? RETRY_MS / 2, generation,
            });
            return;
          }
          const delay = deferRetry(retryAfterByAccount, accountId, now, generation);
          const account = config.codexAccounts?.find(candidate => candidate.id === accountId);
          const label = account ? codexAccountLogLabel(account) : "main";
          console.warn(`[codex-quota-auto-refresh] ${label}: ${codexWarmupFailureReason(error)}; ${
            isAccountNeedsReauth(accountId) ? "reauthentication required" : `retry in ${delay / 60_000} minutes`
          }`);
        }
      }));
    }
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/** Attach activation to the shared minute sweep and return its owner-scoped cleanup. */
export function registerCodexQuotaAutoRefreshWorker(config: OcxConfig): () => void {
  return registerStateSweepAfterTick({
    name: "codex-quota-auto-refresh",
    afterTick: () => { void runCodexQuotaAutoRefresh(config); },
  });
}

/** Clear scheduling and single-flight state between isolated test cases. */
export function resetCodexQuotaAutoRefreshForTests(): void {
  inFlight = null;
  resetCodexQuotaAutoRefreshStateForTests();
}
