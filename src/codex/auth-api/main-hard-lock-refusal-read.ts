import type { CodexAccountMode, OcxConfig } from "../../types";
import { MAIN_CODEX_ACCOUNT_ID } from "../account-id";
import { codexAccountUsesCreditsAfterLimit } from "../account-credit-use";
import { reconcileMainCodexAccountRuntimeState } from "../account-lifecycle";
import { isCodexAccountPaused } from "../account-pause";
import { isAccountNeedsReauth } from "../account-runtime-state";
import { getMainAccountHardLockStatus } from "../main-account-hard-lock";
import type { MainHardLockRefusalDetails } from "../main-account-hard-lock-message";
import { getValidMainAccountToken, mainAccountTokenIsCurrent, mainAccountTokenQuotaWriter, observedMainAccountPlan } from "../main-account";
import { extractChatgptPlanType } from "../plan";
import { nonEmptyPlan } from "./runtime-config";
import {
  captureMainAccountIdentityGeneration, captureMainQuotaDispatch, getMainQuotaCredentialGeneration, getObservedMainQuotaIdentityKey,
  isMainAccountIdentityGenerationLive, isMainQuotaDispatchLive, matchesMainQuotaCredential, observeMainQuotaCredential,
} from "../main-account-cache";
import { tryAcquireNativeMainProfileClaim } from "../native-main-admission";
import { isNativeMainTrafficBlocked } from "../native-profile-startup";
import { codexAccountFetch } from "../account-egress-runtime";
import { withWorkspaceCreditBalance } from "../workspace-credit-balance";
import {
  getMainPolicyQuota, getMainPolicyUsageObservedAt, getMainPolicyWindowObservedAt, isValidWhamHistoryObservation, mainPolicyResetEvidenceFromWham, observeMainPolicyResetEvidence,
  parseMainPolicyUsageQuota, parseObservedUsageQuota, setAccountQuotaFromParsed, type WhamUsageResponse,
} from "../quota";
import { CODEX_CREDITS_FRESHNESS_MS, hasSpendableCodexCredits } from "../quota-types";
import { mainCreditsHoldResetAt } from "../request-owned-main-pin";
import { fetchCodexUsage, nextCodexUsageQueryAt } from "../quota-query-backoff";
import { WHAM_REQUEST_TIMEOUT_MS } from "../quota-recovery-timing";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import type { AdmissionLease } from "../../lib/admission";
import { fetchMainAccountInfoAttempt } from "./main-account-probe";
import { claimMainUsageReadFlight, hasMainUsageObservation, joinMainUsageReadFlight, resetMainUsageReadFlightForTests } from "./main-usage-read-flight";
import { isQuotaDispatchCurrent, nextQuotaDispatchSequence, publishQuotaDispatch } from "./pool-quota-probe";

/** A hard-lock reading younger than this is current enough to refuse on (#8113). */
export const MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS = 60_000;
/** At most one refusal-triggered WHAM read per main identity in this window. */
export const MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS = 60_000;

// Last read per main identity, kept for the whole interval so an A→B→A switch cannot reset it.
const lastReadAt = new Map<string, number>();

/**
 * The caller's own credential when the refused request authenticates as the main login itself
 * (caller-owned Direct, or a request-scoped main bearer in Pool). Such a request may not read the
 * physical main credential, so its fresh read uses this bearer, which the lock already proved is
 * the observed main credential.
 */
export interface MainHardLockRefusalCaller {
  bearer: string;
  accountId: string;
}

/** Test-only: forget the per-identity pacing and any in-flight read claim. */
export function resetMainHardLockRefusalReadForTests(): void {
  lastReadAt.clear();
  resetMainUsageReadFlightForTests();
}

/**
 * Before a main hard-lock refusal, read WHAM once when the reading behind the lock is stale (#8113).
 *
 * A reset redeemed outside OpenCodex leaves the cached reading above the threshold until a later
 * observation replaces it, and the paced background recovery may not run for minutes. When the
 * cached reading is older than {@link MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS}, this reads usage once:
 * with the proxy-owned main credential and the native-main claim through the recovery probe, or,
 * for a caller-owned main request, with the caller's own bearer, published only while that bearer
 * still matches the observed main credential. Every main usage read shares one flight per identity
 * and credential (see main-usage-read-flight.ts), so a refusal joins a recovery read already in
 * flight instead of deciding on the old reading. Each main identity gets at most one read per
 * {@link MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS}. Server-advised usage backoff skips the read; a
 * paused main, reauthentication quarantine and native-main maintenance skip only the proxy-owned
 * read, because they describe the stored credential and a caller-owned read never uses it. The read
 * is passive: it never sets or clears the reauthentication quarantine.
 *
 * Returns `true` when the lock no longer blocks, so the caller may resolve the request again;
 * `false` keeps the refusal. A failed read keeps the existing policy observation.
 */
export async function refreshMainHardLockBeforeRefusal(
  config: OcxConfig,
  policy: Parameters<typeof getMainAccountHardLockStatus>[0] = config,
  signal?: AbortSignal,
  /** The caller-owned main credential; `null` when the request is caller-owned but unusable for a read. */
  caller?: MainHardLockRefusalCaller | null,
  now: () => number = Date.now,
): Promise<boolean> {
  return (await readMainHardLockBeforeRefusal(config, policy, signal, caller, now)) === "released";
}

/**
 * Whether main's cached credit evidence is missing, stale (> 5 min), or re-observable while the
 * operator opted into spending credits on `__main__`. Fresh (< 5 min) explicit negative verdicts
 * (zero balance, spend_control reached, overage, hasCredits: false) and explicit non-unavailable
 * retractions keep the refusal without re-reading WHAM on every request; once a negative verdict
 * ages past `CODEX_CREDITS_FRESHNESS_MS`, one paced WHAM read may discover newly added credits.
 */
export function mainCreditsRefusalReadNeeded(
  policy: Pick<OcxConfig, "creditCodexAccountIds">,
  now = Date.now(),
): boolean {
  if (!codexAccountUsesCreditsAfterLimit(policy, MAIN_CODEX_ACCOUNT_ID)) return false;
  const quota = getMainPolicyQuota();
  if (!quota || hasSpendableCodexCredits(quota, now)) return false;
  const credits = quota.credits;
  if (credits === undefined) return true;
  if (credits === null) return quota.creditObservationUnavailable === true;
  if (!Number.isFinite(credits.observedAt)) return true;
  const age = now - credits.observedAt;
  if (age < 0 || age > CODEX_CREDITS_FRESHNESS_MS) return true;
  if (credits.allowed === false || credits.overageLimitReached === true || credits.hasCredits === false) return false;
  if (credits.unlimited !== true && typeof credits.balance === "number"
    && Number.isFinite(credits.balance) && credits.balance <= 0) return false;
  return true;
}

export async function readMainHardLockBeforeRefusal(
  config: OcxConfig,
  policy: Parameters<typeof getMainAccountHardLockStatus>[0] = config,
  signal?: AbortSignal,
  caller?: MainHardLockRefusalCaller | null,
  now: () => number = Date.now,
): Promise<"released" | "still-blocked" | "fresh-enough" | "skipped" | "failed"> {
  const blocked = () => getMainAccountHardLockStatus(policy, now()).state === "blocked";
  // A published read confirms the block only when it re-measured every window that still blocks;
  // a partial answer leaves a retained blocker standing on the old reading.
  const measuredAt = () => new Map((["short", "weekly", "monthly"] as const).map(period => [period, getMainPolicyWindowObservedAt(period)]));
  const confirmed = (before: ReturnType<typeof measuredAt>) => getMainAccountHardLockStatus(policy, now()).windows
    .filter(window => window.state === "blocked")
    .every(window => {
      const at = getMainPolicyWindowObservedAt(window.period);
      if (at === undefined) return false;
      const age = now() - at;
      return at !== before.get(window.period) || (age >= 0 && age < MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS);
    });
  if (!blocked()) return "released";
  if (caller === null) return "skipped";
  // A read already in flight answers this refusal too, even when the cached reading still looks
  // fresh: a passed window's recheck may be about to publish lower usage.
  const joined = joinMainUsageReadFlight({ identity: captureMainAccountIdentityGeneration(), credential: getMainQuotaCredentialGeneration() });
  let joinedFailed = false;
  if (joined) {
    const before = measuredAt();
    const published = await abortable(joined, signal);
    if (!blocked()) return "released";
    // A published answer is this refusal's re-check; it confirms only if it re-measured every blocker.
    if (published) return confirmed(before) ? "still-blocked" : "failed";
    joinedFailed = true;
  }
  // The usage measurement's age, not the snapshot's write time: credits-only merges rewrite the latter.
  // When credits are opted in on __main__, fresh header usage still needs a WHAM read if credits are
  // missing, stale, or re-observable because response headers never carry credit balances.
  const observedAt = getMainPolicyUsageObservedAt();
  const usageFresh = observedAt !== undefined && now() - observedAt < MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS;
  if (usageFresh && !mainCreditsRefusalReadNeeded(policy, now())) return joinedFailed ? "failed" : "fresh-enough";
  const before = measuredAt();
  const outcome = await readMainUsageOnce(config, signal, caller, now);
  if (!blocked()) return "released";
  if (outcome === "published") return confirmed(before) ? "still-blocked" : "failed";
  return outcome === "failed" ? "failed" : "skipped";
}

export async function readMainCreditsBeforeRefusal(
  config: OcxConfig,
  policy: Pick<OcxConfig, "creditCodexAccountIds"> = config,
  signal?: AbortSignal,
  caller?: MainHardLockRefusalCaller | null,
  now: () => number = Date.now,
): Promise<"released" | "still-held" | "unchanged"> {
  if (!codexAccountUsesCreditsAfterLimit(policy, MAIN_CODEX_ACCOUNT_ID)) return "unchanged";
  const held = () => mainCreditsHoldResetAt(policy, now()) !== undefined;
  if (!held()) return "released";
  if (caller === null) return "unchanged";
  const joined = joinMainUsageReadFlight({
    identity: captureMainAccountIdentityGeneration(),
    credential: getMainQuotaCredentialGeneration(),
  });
  if (joined) {
    const published = await abortable(joined, signal);
    if (!held()) return "released";
    if (published) return "still-held";
  }
  if (!mainCreditsRefusalReadNeeded(policy, now())) return "unchanged";
  const outcome = await readMainUsageOnce(config, signal, caller, now);
  if (!held()) return "released";
  return outcome === "published" ? "still-held" : "unchanged";
}

/**
 * Before a main credits-off refusal on an opted-in account (e.g. when the 98% hard lock is
 * unlocked or disabled and usage reaches 100%), join any in-flight main usage read or perform one
 * paced WHAM read when credit evidence is missing, stale, or re-observable.
 */
export async function refreshMainCreditsBeforeRefusal(
  config: OcxConfig,
  policy: Pick<OcxConfig, "creditCodexAccountIds"> = config,
  signal?: AbortSignal,
  caller?: MainHardLockRefusalCaller | null,
  now: () => number = Date.now,
): Promise<boolean> {
  return (await readMainCreditsBeforeRefusal(config, policy, signal, caller, now)) === "released";
}

export type MainPolicyRefusalTarget =
  | { kind: "hard-lock"; error: { details: MainHardLockRefusalDetails; resetAt?: number }; mode: CodexAccountMode }
  | { kind: "credits-off" };

/** Shared refusal-time WHAM refresh for `resolveCodexAuthContext` (hard-lock and opted-in credits-off). */
export async function refreshMainPolicyBeforeRefusal(
  config: OcxConfig,
  policy: Parameters<typeof getMainAccountHardLockStatus>[0],
  target: MainPolicyRefusalTarget,
  signal?: AbortSignal,
  caller?: MainHardLockRefusalCaller | null,
  now: () => number = Date.now,
): Promise<"released" | "recheck-policy" | "keep"> {
  if (target.kind === "credits-off") {
    const outcome = await readMainCreditsBeforeRefusal(config, policy, signal, caller, now);
    return outcome === "released" ? "released" : outcome === "still-held" ? "recheck-policy" : "keep";
  }
  const outcome = await readMainHardLockBeforeRefusal(config, policy, signal, caller, now);
  target.error.details.mode = target.mode;
  if (outcome === "released") return "released";
  target.error.details.recheck = outcome === "fresh-enough" ? "not-needed" : outcome;
  const status = getMainAccountHardLockStatus(policy, now());
  const windows = status.windows.filter(window => window.state === "blocked");
  if (windows.length > 0) {
    target.error.details.windows = windows;
    target.error.resetAt = status.resetAt;
  }
  return "keep";
}

/**
 * One fresh usage read for a decision that needs current evidence even while the lock does not
 * block or the reading is young (an unlock that must learn its window's reset). Same flight, pacing,
 * backoff, pause, quarantine, maintenance and lease guards as the refusal read.
 */
export async function forceMainUsageRead(
  config: OcxConfig,
  options: { signal?: AbortSignal; caller?: MainHardLockRefusalCaller; now?: () => number } = {},
): Promise<void> {
  await readMainUsageOnce(config, options.signal, options.caller, options.now ?? Date.now);
}

async function readMainUsageOnce(
  config: OcxConfig, signal: AbortSignal | undefined, caller: MainHardLockRefusalCaller | undefined, now: () => number,
): Promise<"published" | "failed" | "skipped"> {
  signal?.throwIfAborted();
  const key = { identity: captureMainAccountIdentityGeneration(), credential: getMainQuotaCredentialGeneration() };
  // Join first: a read already in flight for this identity and credential answers this decision too.
  const joined = joinMainUsageReadFlight(key);
  if (joined) return await abortable(joined, signal) ? "published" : "failed";
  const claim = claimMainUsageReadFlight(key);
  if (!claim) return await abortable(joinMainUsageReadFlight(key) ?? Promise.resolve(false), signal) ? "published" : "failed";
  let read: Promise<boolean> | undefined;
  try {
    if (!caller && (isNativeMainTrafficBlocked() || isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)
      || isCodexAccountPaused(config, MAIN_CODEX_ACCOUNT_ID))) return "skipped";
    const identity = getObservedMainQuotaIdentityKey() ?? "";
    for (const [entry, at] of lastReadAt) {
      if (now() - at >= MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS) lastReadAt.delete(entry);
    }
    if (lastReadAt.has(identity)) return "skipped";
    const queryAfter = nextCodexUsageQueryAt(`main:${captureConfigGeneration()}:${getMainQuotaCredentialGeneration()}`);
    if (queryAfter !== undefined && queryAfter > now()) return "skipped";
    if (caller) {
      // Without a live proof for the caller's credential there is nothing to read; keep the minute.
      const dispatch = captureMainQuotaDispatch(caller.bearer, caller.accountId, captureConfigGeneration());
      if (!dispatch) return "skipped";
      lastReadAt.set(identity, now());
      read = readCallerMainUsage(caller, dispatch);
    } else {
      const lease = tryAcquireNativeMainProfileClaim();
      if (!lease) return "skipped";
      lastReadAt.set(identity, now());
      read = readMainUsage(config, lease, key.identity, claim.updateCredential).finally(() => lease.release());
    }
  } finally {
    if (!read) claim.finish(false);
  }
  const settled = read.catch(() => false).then(published => { claim.finish(published); return published; });
  return await abortable(settled, signal) ? "published" : "failed";
}

async function readMainUsage(
  config: OcxConfig,
  lease: AdmissionLease,
  claimedIdentity: number,
  updateFlightCredential?: (expectedIdentity: number, credential: number) => void,
): Promise<boolean> {
  reconcileMainCodexAccountRuntimeState();
  // Never proceed or update the flight under a replacement identity observed during reconciliation.
  if (!isMainAccountIdentityGenerationLive(claimedIdentity)) return false;
  // Refresh can need an exclusive credential claim, so obtain the token before WHAM's shared claim.
  const prepared = await getValidMainAccountToken({ preserveReauth: true });
  if (!prepared) return false;
  if (mainAccountTokenQuotaWriter(prepared)) {
    if (!mainAccountTokenIsCurrent(prepared)) return false;
  } else observeMainQuotaCredential(prepared.accessToken, prepared.chatgptAccountId);
  if (!isMainAccountIdentityGenerationLive(claimedIdentity) || isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)) return false;
  // First-time credential observation bumps credentialGeneration; keep the flight key aligned so
  // concurrent refusals join this in-flight WHAM read instead of missing the key and skipping.
  updateFlightCredential?.(claimedIdentity, getMainQuotaCredentialGeneration());
  // Paced in every account mode: a failed or Retry-After answer must defer the next read.
  const result = await fetchMainAccountInfoAttempt(true, 1, lease, false, false, false, config,
    { passive: true, preparedToken: prepared, paced: true });
  return result.mainUsagePublished === true;
}

/** Usage read with the caller's own main bearer: no physical credential read, no reauth state. */
async function readCallerMainUsage(
  caller: MainHardLockRefusalCaller, dispatch: NonNullable<ReturnType<typeof captureMainQuotaDispatch>>,
): Promise<boolean> {
  // The dispatch proof also fences credential commits (refresh, reauthentication) that advance the
  // mutation epoch before the observed credential itself changes.
  const writerGeneration = dispatch.configGeneration;
  // Ordered like the main probe: a response publishes only if no later dispatch already published.
  const sequence = nextQuotaDispatchSequence();
  const key = `main:${writerGeneration}:${dispatch.credentialGeneration}`;
  const signal = AbortSignal.timeout(WHAM_REQUEST_TIMEOUT_MS);
  const admission = await fetchCodexUsage(key, {
    headers: { Authorization: `Bearer ${caller.bearer}`, "ChatGPT-Account-Id": caller.accountId },
    signal,
  }, undefined, { pacingKey: key });
  // A joined read belongs to another owner, which publishes its own evidence.
  if (!admission || admission.kind === "joined") return false;
  let usable = false;
  try {
    if (!admission.response.ok) return false;
    const data = await admission.response.json() as WhamUsageResponse;
    const observedAt = Date.now();
    if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
    // The main login may have changed while the read was in flight; never publish across it.
    const stillCurrent = () => isMainQuotaDispatchLive(dispatch)
      && matchesMainQuotaCredential(caller.bearer, caller.accountId)
      && writerGeneration === captureConfigGeneration() && isQuotaDispatchCurrent(sequence);
    if (!stillCurrent()) return false;
    // An omitted plan must not skip the Team lookup, and this path cannot open the login file
    // to discover one. An explicit plan in the response stays as reported. The fallback is only
    // for that lookup: copying a cached free or go label into the parsed response drops the
    // weekly window the response itself reported.
    const responsePlan = nonEmptyPlan(data.plan_type);
    const lookupPlan = responsePlan
      ?? nonEmptyPlan(extractChatgptPlanType(undefined, caller.bearer))
      ?? nonEmptyPlan(observedMainAccountPlan());
    const enriched = await withWorkspaceCreditBalance(lookupPlan ? { ...data, plan_type: lookupPlan } : data, {
      accessToken: caller.bearer, chatgptAccountId: caller.accountId,
    }, codexAccountFetch(null), signal);
    if (!stillCurrent()) return false;
    const usage: WhamUsageResponse = enriched.credits !== data.credits
      ? { ...data, credits: enriched.credits }
      : data;
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(usage), dispatch.writer, writerGeneration);
    const quota = parseObservedUsageQuota(usage, observedAt);
    const policyQuota = parseMainPolicyUsageQuota(usage);
    setAccountQuotaFromParsed(MAIN_CODEX_ACCOUNT_ID, quota, writerGeneration, dispatch.writer, policyQuota,
      undefined, false, false, isValidWhamHistoryObservation(usage) ? quota : null, { data: usage, dispatchSequence: sequence });
    // Only a measurement supersedes earlier reads; a topology-only answer must not fence them out.
    if (!quota) return false;
    if (hasMainUsageObservation(quota)) publishQuotaDispatch(sequence);
    usable = true;
    return hasMainUsageObservation(policyQuota);
  } finally {
    admission.settle(usable);
  }
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
