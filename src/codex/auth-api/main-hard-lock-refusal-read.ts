import type { OcxConfig } from "../../types";
import { MAIN_CODEX_ACCOUNT_ID } from "../account-id";
import { reconcileMainCodexAccountRuntimeState } from "../account-lifecycle";
import { isCodexAccountPaused } from "../account-pause";
import { isAccountNeedsReauth } from "../account-runtime-state";
import { getMainAccountHardLockStatus } from "../main-account-hard-lock";
import { getValidMainAccountToken, mainAccountTokenIsCurrent, mainAccountTokenQuotaWriter } from "../main-account";
import {
  captureMainAccountIdentityGeneration, captureMainQuotaDispatch, getMainQuotaCredentialGeneration, getObservedMainQuotaIdentityKey,
  isMainAccountIdentityGenerationLive, isMainQuotaDispatchLive, matchesMainQuotaCredential, observeMainQuotaCredential,
} from "../main-account-cache";
import { tryAcquireNativeMainProfileClaim } from "../native-main-admission";
import { isNativeMainTrafficBlocked } from "../native-profile-startup";
import { codexAccountFetch } from "../account-egress-runtime";
import { withWorkspaceCreditBalance } from "../workspace-credit-balance";
import {
  getMainPolicyUsageObservedAt, getMainPolicyWindowObservedAt, isValidWhamHistoryObservation, mainPolicyResetEvidenceFromWham, observeMainPolicyResetEvidence,
  parseMainPolicyUsageQuota, parseUsageQuota, setAccountQuotaFromParsed, type WhamUsageResponse,
} from "../quota";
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
    .every(window => { const at = getMainPolicyWindowObservedAt(window.period); return at !== undefined && at !== before.get(window.period); });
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
  const observedAt = getMainPolicyUsageObservedAt();
  if (observedAt !== undefined && now() - observedAt < MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS) return joinedFailed ? "failed" : "fresh-enough";
  const before = measuredAt();
  const outcome = await readMainUsageOnce(config, signal, caller, now);
  if (!blocked()) return "released";
  if (outcome === "published") return confirmed(before) ? "still-blocked" : "failed";
  return outcome === "failed" ? "failed" : "skipped";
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
      read = readMainUsage(config, lease).finally(() => lease.release());
    }
  } finally {
    if (!read) claim.finish(false);
  }
  const settled = read.catch(() => false).then(published => { claim.finish(published); return published; });
  return await abortable(settled, signal) ? "published" : "failed";
}

async function readMainUsage(config: OcxConfig, lease: AdmissionLease): Promise<boolean> {
  reconcileMainCodexAccountRuntimeState();
  const identityGeneration = captureMainAccountIdentityGeneration();
  // Refresh can need an exclusive credential claim, so obtain the token before WHAM's shared claim.
  const prepared = await getValidMainAccountToken({ preserveReauth: true });
  if (!prepared) return false;
  if (mainAccountTokenQuotaWriter(prepared)) {
    if (!mainAccountTokenIsCurrent(prepared)) return false;
  } else observeMainQuotaCredential(prepared.accessToken, prepared.chatgptAccountId);
  if (!isMainAccountIdentityGenerationLive(identityGeneration) || isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)) return false;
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
    if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
    // The main login may have changed while the read was in flight; never publish across it.
    const stillCurrent = () => isMainQuotaDispatchLive(dispatch)
      && matchesMainQuotaCredential(caller.bearer, caller.accountId)
      && writerGeneration === captureConfigGeneration() && isQuotaDispatchCurrent(sequence);
    if (!stillCurrent()) return false;
    const usage = await withWorkspaceCreditBalance(data, {
      accessToken: caller.bearer, chatgptAccountId: caller.accountId,
    }, codexAccountFetch(null), signal);
    if (!stillCurrent()) return false;
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(usage), dispatch.writer, writerGeneration);
    const quota = parseUsageQuota(usage);
    if (!quota) return false;
    const policyQuota = parseMainPolicyUsageQuota(usage);
    setAccountQuotaFromParsed(MAIN_CODEX_ACCOUNT_ID, quota, writerGeneration, dispatch.writer, policyQuota,
      undefined, false, false, isValidWhamHistoryObservation(usage) ? quota : null);
    publishQuotaDispatch(sequence);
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
