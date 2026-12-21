import { mutatePersistedConfig } from "../config";
import { captureConfigGeneration, registerStateSweepAfterTick } from "../lib/state-store-sweeper";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { normalizeResetAt } from "../providers/quota-wire";
import { providerCodexAccountMode } from "../providers/registry";
import type { OcxConfig } from "../types";
import { isSelectableCodexPoolAccount } from "./account-id";
import { reconcileMainCodexAccountRuntimeState } from "./account-lifecycle";
import { isCodexAccountPaused } from "./account-pause";
import { isAccountNeedsReauth, markAccountNeedsReauth } from "./account-runtime-state";
import { capturePoolQuotaWriter, getValidCodexToken, isCodexAccountGenerationLive, readCodexAccountRecord } from "./account-store";
import { codexAccountLogLabel } from "./account-label";
import { getMainAccountToken, getValidMainAccountToken, MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { isMainAccountHardLocked } from "./main-account-hard-lock";
import { tryAcquireNativeMainProfileClaim } from "./native-main-admission";
import { withNativeMainSharedClaim } from "./native-main-claim";
import { resolveNativeProfileContext } from "./native-profile-store";
import { getMainQuotaCredentialGeneration, observeMainQuotaCredential } from "./main-account-cache";
import { applyAccountQuotaFromUpstreamHeaders, getAccountQuota, recentPoolActivationSamples, type StoredAccountQuota } from "./quota";
import { activationWindows, attemptKey, observedActivation } from "./quota-idle-activation";
import { CodexWarmupError, codexWarmupFailureReason, warmCodexAccount } from "./warmup";
import { codexAccountFetch } from "./account-egress-runtime";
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

/** Every enabled window needs a retained, uncompleted deadline, not fresh usage percentages. */
function hasScheduledWindows(config: OcxConfig, accountId: string): boolean {
  const setting = config.codexQuotaAutoRefresh?.[accountId];
  const scheduled = scheduledByAccount.get(accountId);
  return (!setting?.fiveHour || scheduled?.fiveHour !== undefined)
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
  completed = completedByAccount.get(accountId),
): CodexQuotaAutoRefreshWindows | null {
  const saved = config.codexQuotaAutoRefresh?.[accountId];
  const scheduled = scheduledByAccount.get(accountId) ?? (
    saved?.nextFiveHourResetAt !== undefined || saved?.nextWeeklyResetAt !== undefined
      ? { fiveHour: saved.nextFiveHourResetAt, weekly: saved.nextWeeklyResetAt } : undefined
  );
  const due: CodexQuotaAutoRefreshWindows = {};
  const shortResetAt = normalizeResetAt(scheduled ? scheduled.fiveHour : quota?.shortResetAt);
  const weeklyResetAt = normalizeResetAt(scheduled ? scheduled.weekly : quota?.weeklyResetAt);
  if (saved?.fiveHour === true
    && (scheduled?.fiveHour !== undefined || saved.nextFiveHourResetAt !== undefined
      || quota?.shortWindowSeconds === FIVE_HOUR_WINDOW_SECONDS)
    && shortResetAt !== undefined
    && shortResetAt <= now
    && shortResetAt > (normalizeResetAt(saved.lastFiveHourResetAt) ?? -1)
    && shortResetAt > (normalizeResetAt(completed?.fiveHour) ?? -1)) {
    due.fiveHour = shortResetAt;
  }
  if (saved?.weekly === true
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
  rearmed: CodexQuotaAutoRefreshWindows = {},
): void {
  const saved = config.codexQuotaAutoRefresh?.[accountId];
  if (!saved) return;
  const completed = completedByAccount.get(accountId);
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
    if (replacement !== undefined && (done === undefined || replacement > done)) next[window] = replacement;
    else if (candidates.length) next[window] = Math.min(...candidates);
  }
  scheduledByAccount.set(accountId, next);
  if (normalizeResetAt(saved.nextFiveHourResetAt) === next.fiveHour
    && normalizeResetAt(saved.nextWeeklyResetAt) === next.weekly) return;
  try {
    const outcome = mutatePersistedConfig(persisted => {
      const current = persisted.codexQuotaAutoRefresh?.[accountId];
      if (!current) return { changed: false, value: null };
      const setting = { ...current };
      // A settings change that raced this sweep remains authoritative.
      delete setting.nextFiveHourResetAt;
      delete setting.nextWeeklyResetAt;
      if (current.fiveHour && next.fiveHour !== undefined) setting.nextFiveHourResetAt = next.fiveHour;
      if (current.weekly && next.weekly !== undefined) setting.nextWeeklyResetAt = next.weekly;
      persisted.codexQuotaAutoRefresh = { ...persisted.codexQuotaAutoRefresh, [accountId]: setting };
      return { changed: true, value: setting };
    });
    if (outcome.status !== "unavailable" && outcome.value) {
      config.codexQuotaAutoRefresh = { ...config.codexQuotaAutoRefresh, [accountId]: outcome.value };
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
async function warmAccount(config: OcxConfig, accountId: string, beforeSend?: (writerLive: boolean) => boolean): Promise<void | false> {
  const writerGeneration = captureConfigGeneration();
  if (accountId !== MAIN_CODEX_ACCOUNT_ID) {
    if (readCodexAccountRecord(accountId)?.codexValidationPending) return false;
    const token = await getValidCodexToken(accountId);
    const record = readCodexAccountRecord(accountId);
    if (!record?.credential || record.deletedAt != null || record.codexValidationPending
      || record.generation !== token.generation) return false;
    if (isCodexAccountPaused(config, accountId) || isAccountNeedsReauth(accountId)) return false;
    const poolWriter = capturePoolQuotaWriter(accountId, token);
    if (beforeSend && !beforeSend(!!poolWriter)) return false;
    try {
      await warmCodexAccount({ ...token, transport: codexAccountFetch(accountId), onCompleted: headers => {
        if (isCodexAccountGenerationLive(accountId, token.generation)) {
          applyAccountQuotaFromUpstreamHeaders(accountId, headers, writerGeneration, undefined, { poolWriter, poolResponse: true });
        }
      } });
    } catch (error) {
      if (error instanceof CodexWarmupError && error.status === 401) {
        markAccountNeedsReauth(accountId, writerGeneration, token.generation);
      }
      throw error;
    }
    if (!isCodexAccountGenerationLive(accountId, token.generation)) return false;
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
): boolean {
  try {
    const outcome = mutatePersistedConfig(persisted => {
      const saved = persisted.codexQuotaAutoRefresh?.[accountId];
      if (!saved) return { changed: false, value: null };
      const next = {
        ...saved,
        ...(completed.fiveHour !== undefined ? { lastFiveHourResetAt: completed.fiveHour } : {}),
        ...(completed.weekly !== undefined ? { lastWeeklyResetAt: completed.weekly } : {}),
        ...(saved.fiveHour && rearmed.fiveHour !== undefined ? { nextFiveHourResetAt: rearmed.fiveHour } : {}),
        ...(saved.weekly && rearmed.weekly !== undefined ? { nextWeeklyResetAt: rearmed.weekly } : {}),
      };
      persisted.codexQuotaAutoRefresh = { ...persisted.codexQuotaAutoRefresh, [accountId]: next };
      return { changed: true, value: next };
    });
    if (outcome.status === "unavailable" || !outcome.value) return false;
    config.codexQuotaAutoRefresh = { ...config.codexQuotaAutoRefresh, [accountId]: outcome.value };
    return true;
  } catch {
    return false;
  }
}

/** Retry failed marker persistence without sending another billable warmup. */
function retryPendingMarkers(
  config: OcxConfig,
  persist: NonNullable<CodexQuotaAutoRefreshRunDeps["persistCompleted"]>,
): void {
  for (const [accountId, completed] of completedByAccount) {
    const saved = config.codexQuotaAutoRefresh?.[accountId];
    if (!saved) continue;
    if ((completed.fiveHour === undefined
      || normalizeResetAt(saved.lastFiveHourResetAt) === normalizeResetAt(completed.fiveHour))
      && (completed.weekly === undefined
        || normalizeResetAt(saved.lastWeeklyResetAt) === normalizeResetAt(completed.weekly))) continue;
    persist(config, accountId, completed);
  }
}

/** Recheck each window against the same policy snapshot. Only early starts need a reservation. */
function preparePoolStart(
  config: OcxConfig, id: string, due: CodexQuotaAutoRefreshWindows | null,
  start: CodexQuotaAutoRefreshWindows, now: number,
  generation: number,
  authorized: (candidate: OcxConfig) => boolean,
) {
  const expected = config.codexQuotaAutoRefresh?.[id];
  if (!expected) return;
  try {
    const outcome = mutatePersistedConfig(disk => {
      const current = disk.codexQuotaAutoRefresh?.[id];
      if (!current || !authorized(disk)) return { changed: false, value: null };
      const next = { ...current };
      const accepted: CodexQuotaAutoRefreshWindows = {};
      const early: CodexQuotaAutoRefreshWindows = {};
      for (const key of activationWindows) {
        if (!current[key] || !expected[key]) continue;
        const attempt = attemptKey(key);
        const saved = key === "weekly" ? "nextWeeklyResetAt" : "nextFiveHourResetAt";
        const last = key === "weekly" ? "lastWeeklyResetAt" : "lastFiveHourResetAt";
        if (current[saved] !== expected[saved] || current[last] !== expected[last]) continue;
        if (due?.[key] !== undefined) {
          accepted[key] = due[key];
          continue;
        }
        if (!start[key] || current[attempt]?.at !== expected[attempt]?.at
          || current[attempt]?.generation !== expected[attempt]?.generation) continue;
        next[attempt] = { at: now, generation };
        early[key] = start[key];
      }
      disk.codexQuotaAutoRefresh![id] = next;
      return { changed: !!(early.weekly || early.fiveHour), value: { next, accepted, early } };
    });
    if (outcome.status === "unavailable" || !outcome.value) return;
    config.codexQuotaAutoRefresh = { ...config.codexQuotaAutoRefresh, [id]: outcome.value.next };
    return outcome.value;
  } catch {
    return;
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
    retryPendingMarkers(config, persist);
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
        // Capture before WHAM can move an idle window's reset into the future.
        rememberWindows(config, accountId, quotaFor(accountId));
        const quota = quotaFor(accountId);
        // A known deadline remains actionable even when its usage snapshot is old.
        // Only discover missing windows; never poll merely to keep percentages fresh.
        if (hasScheduledWindows(config, accountId)) {
          quotaRefreshAfterByAccount.delete(accountId);
        } else if ((!quota || now - quota.updatedAt >= RETRY_MS)
          && (liveRetry(quotaRefreshAfterByAccount, accountId, credentialGeneration(accountId))?.after ?? 0) <= now) {
          deferRetry(quotaRefreshAfterByAccount, accountId, now, credentialGeneration(accountId));
          try { await refresh(config, accountId); } catch { /* Retry missing metadata with backoff. */ }
        }
        if (!eligible(accountId)) return;
        const current = quotaFor(accountId);
        const record = accountId === MAIN_CODEX_ACCOUNT_ID ? null : readCodexAccountRecord(accountId);
        const setting = config.codexQuotaAutoRefresh![accountId]!;
        const evidence = record ? recentPoolActivationSamples(accountId, record) : [];
        const decisionAt = clock();
        const { start, anchored } = observedActivation(evidence, record?.generation ?? -1, current,
          setting, scheduledByAccount.get(accountId) ?? {}, decisionAt);
        rememberWindows(config, accountId, current, anchored);
        // Backoff from a replaced credential is dropped here, so reauthenticating or rotating an
        // account never waits out the failures of the credential it replaced.
        const generation = credentialGeneration(accountId);
        if ((liveRetry(retryAfterByAccount, accountId, generation)?.after ?? 0) > now) return;
        let due = dueCodexQuotaAutoRefreshWindows(config, accountId, current, decisionAt);
        if (!due && !start.fiveHour && !start.weekly) return;
        let windows = { ...due };
        let early: CodexQuotaAutoRefreshWindows = {};
        // Token preparation can refresh credentials or race ordinary activity. Claim an
        // early start only after that await, and keep an independently due sibling live.
        const beforeSend = (writerLive: boolean) => {
          if (!record || !eligible(accountId)) return false;
          const at = clock();
          const live = readCodexAccountRecord(accountId);
          if (!live || live.generation !== record.generation) return false;
          const observed = quotaFor(accountId);
          const pair = recentPoolActivationSamples(accountId, live);
          const check = observedActivation(pair, live.generation, observed, config.codexQuotaAutoRefresh![accountId]!,
            scheduledByAccount.get(accountId) ?? {}, at);
          rememberWindows(config, accountId, observed, check.anchored);
          due = dueCodexQuotaAutoRefreshWindows(config, accountId, observed, at);
          const unchanged = (policy: OcxConfig) => eligible(accountId, policy)
            && credentialGeneration(accountId) === generation;
          const idle = writerLive && pair.at(-1) === evidence.at(-1)
            && activationWindows.every(key => start[key] === check.start[key]) ? start : {};
          const ready = preparePoolStart(config, accountId, due, idle, at, live.generation, unchanged);
          if (!ready) return false;
          due = ready.accepted.weekly || ready.accepted.fiveHour ? ready.accepted : null;
          windows = { ...due };
          early = ready.early;
          for (const key of activationWindows) if (early[key]) windows[key] = at;
          return !!(due || early.fiveHour || early.weekly);
        };
        const verify = record ? beforeSend : undefined;
        try {
          if (deps.warmAccount) {
            if (verify && !verify(true)) return;
            if (await deps.warmAccount(config, accountId) === false) return;
          } else if (await warmAccount(config, accountId, verify) === false) return;
          retryAfterByAccount.delete(accountId);
          const completed = { ...completedByAccount.get(accountId), ...windows };
          completedByAccount.set(accountId, completed);
          const after = quotaFor(accountId);
          const rearmed: CodexQuotaAutoRefreshWindows = {};
          for (const key of activationWindows) {
            const reset = normalizeResetAt(key === "weekly" ? after?.weeklyResetAt : after?.shortResetAt);
            if (early[key]) rearmed[key] = reset && reset > now ? reset : early[key];
          }
          persist(config, accountId, completed, rearmed);
          rememberWindows(config, accountId, after, rearmed);
        } catch (error) {
          // A failure that raced a credential replacement describes the old credential; the next
          // sweep evaluates the replacement on its own evidence.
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
