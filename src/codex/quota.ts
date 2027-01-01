import { publishCodexDecisionQuota } from "../providers/quota-decision-publication";
import { clearDecisionAccountQuotas } from "../lib/decision-quota-sink";
import { forgetMainAccountUsage } from "./main-account-external-usage";
import { captureConfigGeneration, type GenerationContext } from "../lib/state-store-sweeper";
import { carryCodexQuotaUsageObservation, stampCodexQuotaUsageObservation } from "./quota-observation-freshness";
import { observeCodexLowQuota } from "./low-quota-observer";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { getObservedMainQuotaIdentityKey, mainDecisionQuotaWriterGeneration, isMainQuotaWriterLive, type MainQuotaWriter } from "./main-account-cache";
import { observeMainHardLockOverrideReading, type MainHardLockResetEvidence } from "./main-account-hard-lock-override";
import { QUOTA_HISTORY_LIMITS, type QuotaHistoryWindow, type ReadonlyQuotaHistorySample } from "./quota-history";
import { isPoolQuotaWriterLive, poolQuotaHistoryIdentity, poolQuotaHistoryIdentityOf } from "./account-store";
import type { CodexAccountCredentialRecord } from "../types";
import { detectWeeklyWindowConflicts, type WeeklyWindowConflict } from "./quota-window-conflict";
import {
  CODEX_EXHAUSTED_USAGE_PERCENT, hasSpendableCodexCredits, resetAtToMs,
  type PoolQuotaWriter, type StoredAccountQuota, type WhamUsageResponse,
} from "./quota-types";
import { generationAlreadyReconciled, generationWriterMayCommit } from "../lib/generation-fence";
import {
  codexQuotaWindowForPlan, filterMainPolicyMonthlyQuota, finitePercent, isInvalidPolicyUsagePercent,
  mainPolicyResetEvidenceFromHeaders, normalizeResetAt, normalizeUsagePercent, parseUpstreamQuotaHeaders,
  snapshotHasCredits, snapshotHasUsage, withoutInvalidResetTimes, withoutRetiredCodexQuota, type MainPolicyQuotaObservation,
} from "./quota-parse";
import { shortOnlyObservationFor, withWhamShortWindowAbsence } from "./quota-wham";
import { assignCarriedShort, mergeAccountQuota, weeklyWindowRolledOver } from "./quota-merge";
import {
  accountQuota, clearShortOnlyProofs, liveShortOnlyObservedAt, mainPolicyQuota, mainPolicyUsageObservation,
  mainShortWindowAbsenceIsCurrent, POLICY_USAGE_WINDOWS, quotaHistory, recordMainPolicyQuota, recordShortOnlyProof,
  recordWindowAbsence, replaceMainPolicyQuota, retractShortWindowAbsence, revokeShortOnlyProof,
  type PolicyUsageWindow, type QuotaObservationEvidence,
} from "./quota-state";
import { clearQuotaPersistence, invalidateQuotaSaves, hydrateAccountQuotasFromDisk, schedulePersistAccountQuotas, settleQuotaPersistenceForTests } from "./quota-persistence";

export { codexQuotaWindowForPlan, mainPolicyResetEvidenceFromHeaders, normalizeUsagePercent, parseUpstreamQuotaHeaders, withoutRetiredCodexQuota };
export { isRetiredCodexSparkModel, mainPolicyResetEvidenceFromWham } from "./quota-parse";
export {
  isValidWhamHistoryObservation, parseMainPolicyUsageQuota, parseObservedUsageQuota, parseUsageQuota,
  parseWhamCredits, poolWhamPolicyObservation,
} from "./quota-wham";
export { hasCurrentPoolShortWindowAbsence, poolQuotaRefreshObservedAt, type QuotaObservationEvidence } from "./quota-state";
export { settleQuotaPersistenceForTests, withWhamShortWindowAbsence };
export type { StoredAccountQuota, WhamUsageResponse } from "./quota-types";
export { CODEX_EXHAUSTED_USAGE_PERCENT } from "./quota-types";
export { resetAtToMs };

let lastReconciledGeneration = 0;
let liveAccountIds = new Set<string>();

function mayCommitAccountQuota(accountId: string, writerGeneration: number): boolean {
  return generationWriterMayCommit(writerGeneration, lastReconciledGeneration, () => liveAccountIds.has(accountId));
}

// Valid upstream percentages are normalized to 0..100. Keep "unknown" outside that domain so an
// actually exhausted account is still eligible for threshold rotation.
export const CODEX_UNKNOWN_USAGE_SCORE = 101;
export function isCodexQuotaExhausted(
  quota: Pick<StoredAccountQuota, "weeklyPercent" | "monthlyPercent" | "shortPercent" | "credits"> | null,
  plan?: unknown,
  allowCredits = false,
): boolean {
  if (!quota) return false;
  if (allowCredits && hasSpendableCodexCredits(quota)) return false;
  // The burst window counts on EVERY plan. It is upstream-enforced independently, so an
  // account at 100% there is blocked regardless of which longer window governs its plan;
  // omitting it would route traffic straight into a 429 (#1791).
  const values = codexQuotaWindowForPlan(plan) === "monthly"
    ? [quota.monthlyPercent, quota.shortPercent]
    : [quota.weeklyPercent, quota.monthlyPercent, quota.shortPercent];
  return values.some(value => typeof value === "number"
    && Number.isFinite(value)
    && value >= CODEX_EXHAUSTED_USAGE_PERCENT);
}

export function isCompleteCodexQuotaRecoverySnapshot(
  quota: Pick<StoredAccountQuota, "weeklyPercent" | "monthlyPercent" | "monthlyIsPrimaryWindow" | "shortPercent" | "credits"> | null,
  plan?: unknown,
  allowCredits = false,
): boolean {
  if (!quota || isCodexQuotaExhausted(quota, plan, allowCredits)) return false;
  // Recovery still fails closed on MISSING EVIDENCE — a credits-only or windowless payload
  // carries no usage reading at all and must never clear a cooldown. What it does not do is
  // fail closed on an unfamiliar plan NAME, which only ever meant "cooled forever".
  //
  // The parser classifies windows by DURATION, not by plan name: a Team response whose
  // primary window is explicitly monthly parses to monthlyPercent only (no secondary
  // window exists), so requiring weeklyPercent because the plan is not go/free would
  // strand exactly those accounts until their predicted expiry. Accept whichever window(s)
  // the parser actually wrote; Go/Free never carry a weekly value, so monthly-only is
  // required there.
  //
  // Audit correction: "the parser wrote monthlyPercent" is NOT by itself evidence for a
  // weekly-quota plan. A tertiary-only response also writes monthlyPercent, and it says
  // nothing about the weekly quota that actually gates a Team/Plus account — accepting it
  // would clear the cooldown on a reading of a different window. Only an explicitly-monthly
  // PRIMARY window is the governing reading, which is what `monthlyIsPrimaryWindow` records.
  if (codexQuotaWindowForPlan(plan) === "monthly") {
    return finitePercent(quota.monthlyPercent);
  }
  if (finitePercent(quota.weeklyPercent)) return true;
  return quota.monthlyIsPrimaryWindow === true && finitePercent(quota.monthlyPercent);
}

/**
 * Publish parsed display quota and separately validated policy evidence after writer checks.
 * A null policy observation retains only the matching main identity's previous evidence;
 * transient replacement markers are consumed during merging and never enter stored snapshots.
 * Returns whether a writer-validated WHAM topology contradiction was accepted, even without quota.
 */
export function setAccountQuotaFromParsed(
  accountId: string,
  quota: Omit<StoredAccountQuota, "updatedAt"> | null,
  writerGeneration = captureConfigGeneration(),
  mainWriter?: MainQuotaWriter,
  policyQuota: MainPolicyQuotaObservation | null = accountId === MAIN_CODEX_ACCOUNT_ID ? quota : null,
  historyEvidence?: QuotaObservationEvidence,
  // Pool responses carry their credential provenance separately from the optional history
  // writer: when capture failed before dispatch, an absent writer must fail closed instead
  // of reading as a writer-free legacy/login observation.
  poolRequest = false,
  decisionObservationPartial = true,
  // Advisory publication is explicit opt-in evidence: display or policy data never becomes it by default.
  decisionRaw: Omit<StoredAccountQuota, "updatedAt"> | null = null,
  // Topology can contradict short-only proof even when no percentage is readable.
  wham?: { data: WhamUsageResponse; poolWriter?: PoolQuotaWriter; dispatchSequence?: number },
): boolean {
  const shortOnlyObservation = shortOnlyObservationFor(policyQuota);
  if (!mayCommitAccountQuota(accountId, writerGeneration)) return false;
  const isMain = accountId === MAIN_CODEX_ACCOUNT_ID;
  if (isMain && mainWriter && !isMainQuotaWriterLive(mainWriter)) return false;
  const { acceptedTopology, mayRevokeTopology, predatesRevocation } =
    revokeShortOnlyProof(accountId, mainWriter, historyEvidence, poolRequest, wham);
  quota = withoutInvalidResetTimes(withoutRetiredCodexQuota(quota));
  policyQuota = withoutInvalidResetTimes(withoutRetiredCodexQuota(policyQuota));
  if (!quota || (!snapshotHasUsage(quota) && !snapshotHasCredits(quota))) {
    // A complete WHAM read with no usable figures still supersedes absence proof.
    // Keep the last usable usage without retaining its topology assertion.
    if (wham && mayRevokeTopology) {
      hydrateAccountQuotasFromDisk();
      if (retractShortWindowAbsence(accountId)) schedulePersistAccountQuotas();
    }
    return acceptedTopology;
  }
  hydrateAccountQuotasFromDisk();
  const legacyExisting = accountQuota.get(accountId);
  const updatedAt = Date.now();
  const livePoolEvidence = historyEvidence
    ? historyEvidence.writer.accountId === accountId && isPoolQuotaWriterLive(historyEvidence.writer)
    : !poolRequest;
  if (historyEvidence && livePoolEvidence) recordPoolObservation(accountId, historyEvidence, policyQuota, updatedAt);
  const mainDecisionGeneration = mainWriter && mainDecisionQuotaWriterGeneration(mainWriter);
  if (isMain && mainDecisionGeneration !== undefined && decisionRaw)
    publishCodexDecisionQuota(accountId, mainDecisionGeneration, decisionRaw, updatedAt, "codex-main", decisionObservationPartial);
  // Retiring a short tuple releases a routing block, so it needs the same writer proof as
  // history: a live main writer for main, a live captured pool writer for pool requests.
  const mayRetireShort = isMain ? mainWriter !== undefined : livePoolEvidence;
  // Monthly-window absence (#8067) comes from the same complete topology and needs the same proof.
  const displayQuota: MainPolicyQuotaObservation = {
    ...quota,
    shortWindowAbsent: mayRetireShort ? policyQuota?.shortWindowAbsent : undefined,
    ...(mayRetireShort && policyQuota?.monthlyWindowAbsent === true ? { monthlyWindowAbsent: true as const } : {}),
  };
  const next = mergeAccountQuota(displayQuota, legacyExisting, updatedAt);
  recordShortOnlyProof(accountId, next, {
    mainWriter, historyEvidence, mayRevokeTopology, mayRetireShort, predatesRevocation, shortOnlyObservation,
  });
  recordWindowAbsence(accountId, next, legacyExisting, quota, {
    mainWriter, historyEvidence, livePoolEvidence, wham, mayRevokeTopology,
  });
  accountQuota.set(accountId, next);
  if (isMain) recordMainPolicyQuota(mainWriter, policyQuota, updatedAt);
  schedulePersistAccountQuotas();
  // Credits carry the previous usage tuple; they must not refresh its observation clock.
  if (!(snapshotHasCredits(quota) && !snapshotHasUsage(quota))) {
    if (!isMain && policyQuota && livePoolEvidence) observeCodexLowQuota(accountId, policyQuota);
    notifyCodexQuotaSnapshot(accountId, next);
  }
  return acceptedTopology;
}

function recordPoolObservation(
  accountId: string, historyEvidence: QuotaObservationEvidence, policyQuota: MainPolicyQuotaObservation | null, updatedAt: number,
): void {
  publishCodexDecisionQuota(accountId, historyEvidence.writer.credentialGeneration, historyEvidence.raw, historyEvidence.observedAt, "codex", historyEvidence.source === "response-header");
  quotaHistory.append(historyEvidence.writer, { observedAt: historyEvidence.observedAt, source: historyEvidence.source,
    credentialGeneration: historyEvidence.writer.credentialGeneration, windows: historyWindows(historyEvidence.raw),
    ...(historyEvidence.source === "wham" && policyQuota?.shortWindowAbsent === true ? { shortWindowAbsent: true as const } : {}),
  }, updatedAt);
}

function historyWindows(quota: Omit<StoredAccountQuota, "updatedAt">): QuotaHistoryWindow[] {
  const windows: QuotaHistoryWindow[] = [];
  for (const window of ["short", "weekly", "monthly"] as const) {
    const percent = quota[`${window}Percent`];
    const reset = quota[`${window}ResetAt`];
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    windows.push({ family: "account", window, usedPercent: percent,
      ...(typeof reset === "number" && Number.isFinite(reset) && reset >= 0 ? { resetAtMs: resetAtToMs(reset) } : {}),
      ...(window === "short" && quota.shortWindowSeconds ? { windowSeconds: quota.shortWindowSeconds } : {}),
      ...(window === "monthly" && quota.monthlyIsPrimaryWindow ? { monthlyIsPrimaryWindow: true } : {}),
    });
  }
  // No observation path emits retired Spark custom windows any more: the header parser refuses the
  // retired model and the WHAM parser no longer derives its family, so recording one here could only
  // resurrect evidence `withoutRetiredCodexQuota` tombstones on the way in. The `spark` family stays
  // in the history schema so samples already persisted by older builds still parse.
  return windows;
}

/** Hand a committed snapshot to the optional quota-reset observer. */
let pendingObservation: Promise<void> = Promise.resolve();

function notifyCodexQuotaSnapshot(accountId: string, next: StoredAccountQuota): void {
  // Copy before the boundary: `next` is the live map value and the following write mutates
  // it, so an observation that read it after awaiting could see a later snapshot than the
  // one it was called for.
  const retained = withoutRetiredCodexQuota(next);
  if (!retained) return;
  const snapshot = { ...retained };
  pendingObservation = pendingObservation
    .then(async () => {
      const observer = await import("../quota/reset-observer");
      if (!observer.hasQuotaResetSink()) return;
      const { codexWindowObservations } = await import("../quota/window-mapping");
      observer.observeQuotaSnapshot({
        scope: "codex",
        accountKey: accountId,
        windows: codexWindowObservations(snapshot),
        retainAbsentShortWindow: true,
      });
    })
    .catch(() => {
      // Detection is best-effort: a quota write must never fail because of it. Swallowing
      // here also keeps the chain alive — a rejected link would poison every later one.
    });
}

/** Await the observation chain. Tests only: production never needs to join it. */
export function flushQuotaObservationsForTests(): Promise<void> {
  return pendingObservation;
}

export function observeMainPolicyResetEvidence(
  evidence: readonly MainHardLockResetEvidence[], writer: MainQuotaWriter | undefined, writerGeneration = captureConfigGeneration(),
): void {
  if (!writer || evidence.length === 0) return;
  if (!mayCommitAccountQuota(MAIN_CODEX_ACCOUNT_ID, writerGeneration) || !isMainQuotaWriterLive(writer)) return;
  observeMainHardLockOverrideReading(writer.identityKey, evidence, Date.now());
}

/** Apply upstream rate-limit headers for an account: publish display and policy quota and, only for a valid observation, the advisory decision evidence. */
export function applyAccountQuotaFromUpstreamHeaders(
  accountId: string,
  headers: Headers,
  writerGeneration = captureConfigGeneration(),
  mainWriter?: MainQuotaWriter,
  options?: { modelId?: string; poolWriter?: PoolQuotaWriter; poolResponse?: boolean },
): void {
  if (accountId === MAIN_CODEX_ACCOUNT_ID) observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromHeaders(headers), mainWriter, writerGeneration);
  const quota = parseUpstreamQuotaHeaders(headers, options);
  if (!quota) return;
  const policyQuota = [
    "x-codex-primary-used-percent", "x-codex-secondary-used-percent", "x-codex-tertiary-used-percent",
  ].some(name => isInvalidPolicyUsagePercent(headers.get(name))) ? null : filterMainPolicyMonthlyQuota(quota);
  const validHistory = !["x-codex-primary-used-percent", "x-codex-secondary-used-percent", "x-codex-tertiary-used-percent"]
    .some(name => isInvalidPolicyUsagePercent(headers.get(name)));
  setAccountQuotaFromParsed(accountId, quota, writerGeneration, mainWriter, policyQuota,
    options?.poolWriter && validHistory ? { writer: options.poolWriter, observedAt: Date.now(), source: "response-header", raw: quota } : undefined,
    options?.poolResponse === true, true, validHistory ? quota : null);
}

export function updateAccountQuota(
  accountId: string,
  weekly: unknown,
  weeklyResetAt?: unknown,
  monthly?: unknown,
  monthlyResetAt?: unknown,
  resetCredits?: number,
  writerGeneration = captureConfigGeneration(),
): void {
  if (!mayCommitAccountQuota(accountId, writerGeneration)) return;
  const nextWeekly = normalizeUsagePercent(weekly);
  const nextMonthly = normalizeUsagePercent(monthly);
  if (nextWeekly === undefined && nextMonthly === undefined && resetCredits === undefined) return;
  hydrateAccountQuotasFromDisk();
  const existing = accountQuota.get(accountId);
  // The WHAM/usage path carries the same staleness hazard as `mergeAccountQuota`: pre-seeding
  // from `existing` and only overwriting when a new value arrives replays an expired weekly
  // reading forever, because a caller that omits the weekly window never clears it. That is the
  // second half of the "weekly bar stuck at 98%" bug - the header path is fixed above, and
  // without this the WHAM path would keep the stale value alive on its own.
  const now = Date.now();
  const weeklyExpired = weeklyWindowRolledOver({}, existing, now);

  const quota: StoredAccountQuota = {
    ...(existing?.weeklyPercent !== undefined && !weeklyExpired ? { weeklyPercent: existing.weeklyPercent } : {}),
    ...(existing?.monthlyPercent !== undefined ? { monthlyPercent: existing.monthlyPercent } : {}),
    // Carry provenance with the value it describes. Dropping it here would downgrade a proven
    // explicit-primary reading to "unproven" on the next unrelated weekly update.
    ...(existing?.monthlyPercent !== undefined && existing.monthlyIsPrimaryWindow === true
      ? { monthlyIsPrimaryWindow: true }
      : {}),
    ...(existing?.weeklyResetAt !== undefined && !weeklyExpired ? { weeklyResetAt: existing.weeklyResetAt } : {}),
    ...(existing?.monthlyResetAt !== undefined ? { monthlyResetAt: existing.monthlyResetAt } : {}),
    ...(existing?.customWindows !== undefined ? { customWindows: existing.customWindows } : {}),
    ...(existing?.resetCredits !== undefined ? { resetCredits: existing.resetCredits } : {}),
    ...(existing?.credits !== undefined ? { credits: existing.credits } : {}),
    ...(existing?.credits === null && existing.creditObservationUnavailable === true
      ? { creditObservationUnavailable: true as const } : {}),
    updatedAt: now,
  };
  assignCarriedShort(quota, existing, quota.updatedAt);

  const nextWeeklyResetAt = normalizeResetAt(weeklyResetAt);
  const nextMonthlyResetAt = normalizeResetAt(monthlyResetAt);
  if (nextWeekly !== undefined) {
    quota.weeklyPercent = nextWeekly;
    if (nextWeeklyResetAt !== undefined) quota.weeklyResetAt = nextWeeklyResetAt;
    else if (weeklyResetAt !== undefined) delete quota.weeklyResetAt;
  }
  if (nextMonthly !== undefined) {
    quota.monthlyPercent = nextMonthly;
    if (nextMonthlyResetAt !== undefined) quota.monthlyResetAt = nextMonthlyResetAt;
    else if (monthlyResetAt !== undefined) delete quota.monthlyResetAt;
    // A caller-supplied monthly value arrives without window provenance, so it REPLACES the
    // proven reading and must not inherit its flag — otherwise an unproven number would be
    // treated as governing evidence.
    delete quota.monthlyIsPrimaryWindow;
  }
  if (resetCredits !== undefined) quota.resetCredits = resetCredits;

  stampCodexQuotaUsageObservation(quota, { weeklyPercent: nextWeekly, monthlyPercent: nextMonthly }, existing);
  accountQuota.set(accountId, quota);
  // This legacy writer has no physical credential provenance.
  if (accountId === MAIN_CODEX_ACCOUNT_ID) replaceMainPolicyQuota(null);
  schedulePersistAccountQuotas();
  // Observed like the other committed write. This function has no in-repo caller today, but it
  // is re-exported as public API through src/codex/auth-api.ts, so a future caller would
  // otherwise bypass detection AND leave a stale baseline that corrupts the next real diff.
  // The credits-only path at setAccountQuotaFromParsed deliberately does not notify; this one
  // writes window percentages and deadlines, so it must.
  if (accountId !== MAIN_CODEX_ACCOUNT_ID && nextWeekly !== undefined && !isInvalidPolicyUsagePercent(weekly)) observeCodexLowQuota(accountId, {
    weeklyPercent: nextWeekly, weeklyResetAt: nextWeeklyResetAt,
  });
  notifyCodexQuotaSnapshot(accountId, quota);
}

export function getAccountQuota(accountId: string): StoredAccountQuota | null {
  hydrateAccountQuotasFromDisk();
  const quota = accountQuota.get(accountId);
  if (!quota) return null;
  const observedAt = liveShortOnlyObservedAt(accountId);
  if (observedAt !== undefined) {
    return carryCodexQuotaUsageObservation({ ...quota, shortOnlyObservedAt: observedAt }, quota);
  }
  // A persisted snapshot alone cannot establish the current credential identity.
  return quota.shortOnlyObservedAt === undefined ? quota
    : carryCodexQuotaUsageObservation({ ...quota, shortOnlyObservedAt: undefined }, quota);
}

/** Main absence requires a WHAM observation in this process under the current credential. */
export function hasCurrentMainShortWindowAbsence(): boolean {
  hydrateAccountQuotasFromDisk();
  return mainShortWindowAbsenceIsCurrent();
}

/** No physical-auth reads; unrelated legacy quota consumers cannot mutate this evidence. */
export function getMainPolicyQuota(): StoredAccountQuota | null {
  hydrateAccountQuotasFromDisk();
  if (!mainPolicyQuota || mainPolicyQuota.identityKey !== getObservedMainQuotaIdentityKey()) return null;
  return structuredClone(mainPolicyQuota.quota);
}

/**
 * The oldest measurement time among the windows the observed main identity's policy reading
 * retains, or undefined when any of them was not measured in this process (for example a reading
 * restored from disk) (#8113). Any stale retained window therefore makes the whole reading stale.
 */
export function getMainPolicyUsageObservedAt(): number | undefined {
  hydrateAccountQuotasFromDisk();
  if (!mainPolicyQuota || mainPolicyQuota.identityKey !== getObservedMainQuotaIdentityKey()) return undefined;
  const observation = mainPolicyUsageObservation?.identityKey === mainPolicyQuota.identityKey
    ? mainPolicyUsageObservation.at : undefined;
  let oldest: number | undefined;
  for (const window of POLICY_USAGE_WINDOWS) {
    if (!finitePercent(mainPolicyQuota.quota[window])) continue;
    const at = observation?.[window];
    if (at === undefined) return undefined;
    oldest = oldest === undefined ? at : Math.min(oldest, at);
  }
  return oldest;
}

/** When the current main identity's policy reading last measured one window, if it ever did. */
export function getMainPolicyWindowObservedAt(period: "short" | "weekly" | "monthly"): number | undefined {
  hydrateAccountQuotasFromDisk();
  if (!mainPolicyQuota || mainPolicyQuota.identityKey !== getObservedMainQuotaIdentityKey()) return undefined;
  if (mainPolicyUsageObservation?.identityKey !== mainPolicyQuota.identityKey) return undefined;
  return mainPolicyUsageObservation.at[(period + "Percent") as PolicyUsageWindow];
}

/** An owned identity observation may retire legacy main quota only when its retained policy tag proves replacement. */
export function discardMismatchedMainQuota(): void {
  hydrateAccountQuotasFromDisk();
  const observedIdentity = getObservedMainQuotaIdentityKey();
  // Untagged/malformed snapshots and a matching identity retain their existing restrictions.
  if (observedIdentity !== undefined && mainPolicyQuota
    && mainPolicyQuota.identityKey !== observedIdentity) clearAccountQuota(MAIN_CODEX_ACCOUNT_ID);
}

export function listAccountQuotas(): IterableIterator<[string, StoredAccountQuota]> {
  hydrateAccountQuotasFromDisk();
  return accountQuota.entries();
}

/** Tell the observer to drop the baseline for a row that was deliberately cleared. */
function forgetCodexQuotaBaseline(accountId?: string): void {
  pendingObservation = pendingObservation
    .then(async () => {
      const observer = await import("../quota/reset-observer");
      observer.forgetQuotaBaseline({
        scope: "codex",
        ...(accountId !== undefined ? { accountKey: accountId } : {}),
      });
    })
    .catch(() => {
      // Best-effort; a failure can only cost a re-baseline.
    });
}

export function clearAccountQuota(accountId?: string): void {
  const pendingForHome = invalidateQuotaSaves(accountId);
  clearDecisionAccountQuotas("codex", accountId);
  if (!accountId || accountId === MAIN_CODEX_ACCOUNT_ID) clearDecisionAccountQuotas("codex-main");
  if (!accountId || accountId === MAIN_CODEX_ACCOUNT_ID) forgetMainAccountUsage();
  if (accountId) hydrateAccountQuotasFromDisk();
  quotaHistory.clear(accountId);
  if (accountId) {
    accountQuota.delete(accountId);
    clearShortOnlyProofs(accountId);
    if (accountId === MAIN_CODEX_ACCOUNT_ID) replaceMainPolicyQuota(null);
    if (!pendingForHome) schedulePersistAccountQuotas();
    forgetCodexQuotaBaseline(accountId);
    return;
  }
  accountQuota.clear();
  clearShortOnlyProofs();
  forgetCodexQuotaBaseline();
  replaceMainPolicyQuota(null);
  clearQuotaPersistence();
}

export function reconcileCodexQuotaAccounts(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  hydrateAccountQuotasFromDisk();
  let removed = quotaHistory.reconcile(context.codexAccountIds);
  for (const accountId of accountQuota.keys()) {
    if (context.codexAccountIds.has(accountId)) continue;
    accountQuota.delete(accountId);
    clearShortOnlyProofs(accountId);
    removed += 1;
  }
  liveAccountIds = new Set(context.codexAccountIds);
  lastReconciledGeneration = context.generation;
  if (removed > 0) schedulePersistAccountQuotas();
  return removed;
}

/** Cached pool observations only. An unavailable identity never authorizes publication or deletion. */
export function getAccountQuotaHistory(accountId: string, limit: number = QUOTA_HISTORY_LIMITS.perAccount) {
  hydrateAccountQuotasFromDisk();
  const result = quotaHistory.read(accountId, poolQuotaHistoryIdentity(accountId), Date.now(), limit);
  return { observations: result.samples.map(({ credentialGeneration: _generation, shortWindowAbsent: _absent, ...sample }) => sample),
    truncated: result.truncated, retention: { maxObservations: QUOTA_HISTORY_LIMITS.perAccount, maxAgeDays: 30 } };
}

/**
 * Where the newest stored reading for a pool account came from (a WHAM usage body or upstream
 * response headers), or undefined when no current history exists. Read-only: unlike
 * `getAccountQuotaHistory` it never prunes or clears a mismatched bucket.
 */
export function latestCodexQuotaObservationSource(accountId: string): "wham" | "response-header" | undefined {
  hydrateAccountQuotasFromDisk();
  return quotaHistory.peekLatestSource(accountId, poolQuotaHistoryIdentity(accountId));
}

/** No quota probe, pruning or generation stripping. Only the latest pair is needed. */
export function recentPoolActivationSamples(accountId: string, historyIdentity: string | undefined) {
  hydrateAccountQuotasFromDisk();
  return quotaHistory.peekSamples(accountId, historyIdentity).slice(-2);
}

/**
 * Live weekly windows the current credential generation has reported in contradiction (#8574),
 * read from the cached history only. Display evidence: admission, routing and credit consent
 * never read it.
 *
 * The caller passes the account's credential record, normally one entry of a single store
 * snapshot, so a roster listing costs no store read per account. The history is peeked, never
 * pruned or cleared, because a passive read (`/api/quota-pool`) reaches this.
 */
export function getAccountWeeklyQuotaConflicts(
  accountId: string,
  record: CodexAccountCredentialRecord | null | undefined,
  now = Date.now(),
): WeeklyWindowConflict[] {
  hydrateAccountQuotasFromDisk();
  const identity = poolQuotaHistoryIdentityOf(record);
  if (!identity || !record) return [];
  return detectWeeklyWindowConflicts(quotaHistory.peekSamples(accountId, identity), record.generation, now);
}

export function peekAccountQuotaHistory(
  accountId: string,
  record: CodexAccountCredentialRecord | null | undefined,
): readonly ReadonlyQuotaHistorySample[] {
  hydrateAccountQuotasFromDisk();
  const identity = poolQuotaHistoryIdentityOf(record);
  if (!identity || !record) return [];
  return quotaHistory.peekSamples(accountId, identity);
}
