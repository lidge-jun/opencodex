import { stampCodexQuotaUsageObservation } from "./quota-observation-freshness";
import { MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT, resetAtToMs, type StoredAccountQuota } from "./quota-types";
import {
  finitePercent, snapshotHasCredits, snapshotHasCustom, snapshotHasMonthly, snapshotHasShort, snapshotHasUsage,
  snapshotHasWeekly, withoutInvalidResetTimes, withoutRetiredCodexQuota, type MainPolicyQuotaObservation,
} from "./quota-parse";

function shortResetHasElapsed(resetAt: number | undefined, now: number): boolean {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return false;
  return resetAtToMs(resetAt) <= now;
}

function resetTicketWasRedeemed(
  incoming: Omit<StoredAccountQuota, "updatedAt">,
  existing: StoredAccountQuota | undefined,
): boolean {
  const previousCount = existing?.resetCredits;
  const nextCount = incoming.resetCredits;
  if (typeof previousCount !== "number" || !Number.isFinite(previousCount)) return false;
  if (typeof nextCount !== "number" || !Number.isFinite(nextCount)) return false;
  return nextCount < previousCount;
}

export function weeklyWindowRolledOver(
  incoming: Omit<StoredAccountQuota, "updatedAt">,
  existing: StoredAccountQuota | undefined,
  now: number,
): boolean {
  if (resetTicketWasRedeemed(incoming, existing)) return true;
  const previousReset = existing?.weeklyResetAt;
  if (typeof previousReset !== "number" || !Number.isFinite(previousReset) || previousReset <= 0) return false;
  return resetAtToMs(previousReset) <= now;
}

/** Display/rotation carry expires; a reset clock cannot retract blocking hard-lock evidence. */
export function assignCarriedShort(
  next: StoredAccountQuota,
  existing: StoredAccountQuota | undefined,
  now: number,
  policyEvidence = false,
): void {
  if (!existing) return;
  const existingShortPercent = existing.shortPercent;
  const preserveBlockingEvidence = policyEvidence
    && finitePercent(existingShortPercent)
    && existingShortPercent >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT
    && existingShortPercent <= 100;
  if (!preserveBlockingEvidence && shortResetHasElapsed(existing.shortResetAt, now)) return;
  if (existing.shortPercent !== undefined) next.shortPercent = existing.shortPercent;
  if (existing.shortObservedAt !== undefined) next.shortObservedAt = existing.shortObservedAt;
  if (existing.shortResetAt !== undefined) next.shortResetAt = existing.shortResetAt;
  if (existing.shortWindowSeconds !== undefined) next.shortWindowSeconds = existing.shortWindowSeconds;
}

/**
 * Merge a partial observation into the legacy or identity-bound policy snapshot.
 * Policy mode retains omitted blocking short usage unless this observation authorizes replacement;
 * the returned snapshot contains quota fields only, without the transient replacement marker.
 */
export function mergeAccountQuota(
  quota: MainPolicyQuotaObservation,
  existing: StoredAccountQuota | undefined,
  updatedAt: number,
  policyEvidence = false,
): StoredAccountQuota {
  quota = withoutInvalidResetTimes(withoutRetiredCodexQuota(quota)) ?? {};
  existing = withoutInvalidResetTimes(withoutRetiredCodexQuota(existing ?? null)) ?? undefined;
  const next: StoredAccountQuota = { updatedAt };
  const creditsOnly = snapshotHasCredits(quota) && !snapshotHasUsage(quota);
  // An explicit empty/invalid credits summary retracts the old balance. Partial headers
  // retain the original observation clock instead of extending its spending authority.
  const creditSource = quota.credits !== undefined ? quota : existing;
  if (creditSource?.credits !== undefined) next.credits = creditSource.credits;
  if (creditSource?.credits === null && creditSource.creditObservationUnavailable === true) {
    next.creditObservationUnavailable = true;
  }

  if (creditsOnly) {
    carryUsageForCredits(next, quota, existing, policyEvidence);
  } else {
    mergeWeekly(next, quota, existing, policyEvidence);
    mergeMonthly(next, quota, existing);
    mergeShort(next, quota, existing, policyEvidence);
  }

  if (!creditsOnly && snapshotHasCustom(quota)) next.customWindows = quota.customWindows;
  // Ordinary response headers omit model-specific windows reported by WHAM.
  // Absence is a partial update; an explicit list (including []) still replaces it.
  else if (existing?.customWindows !== undefined) next.customWindows = existing.customWindows;

  if (quota.resetCredits !== undefined) next.resetCredits = quota.resetCredits;
  else if (existing?.resetCredits !== undefined) next.resetCredits = existing.resetCredits;

  return stampCodexQuotaUsageObservation(next, quota, existing);
}

function carryUsageForCredits(
  next: StoredAccountQuota, quota: MainPolicyQuotaObservation, existing: StoredAccountQuota | undefined, policyEvidence: boolean,
): void {
  // A credits-only refresh cannot release a policy block, even after a predicted reset.
  const weeklyRolledOver = !policyEvidence && weeklyWindowRolledOver(quota, existing, next.updatedAt);
  if (existing?.weeklyPercent !== undefined && !weeklyRolledOver) next.weeklyPercent = existing.weeklyPercent;
  if (existing?.weeklyResetAt !== undefined && !weeklyRolledOver) next.weeklyResetAt = existing.weeklyResetAt;
  if (existing?.monthlyPercent !== undefined) next.monthlyPercent = existing.monthlyPercent;
  if (existing?.monthlyResetAt !== undefined) next.monthlyResetAt = existing.monthlyResetAt;
  if (existing?.monthlyIsPrimaryWindow === true) next.monthlyIsPrimaryWindow = true;
  assignCarriedShort(next, existing, next.updatedAt, policyEvidence);
}

function mergeWeekly(
  next: StoredAccountQuota, quota: MainPolicyQuotaObservation, existing: StoredAccountQuota | undefined, policyEvidence: boolean,
): void {
  const existingWeeklyPercent = existing?.weeklyPercent;
  const weeklyRolledOver = weeklyWindowRolledOver(quota, existing, next.updatedAt);
  // A reset-only weekly observation is not a lower reading. Policy mode keeps a blocking weekly
  // tuple whole, exactly like preserveKnownShort; a governing monthly-primary observation still
  // replaces it, so that release path does not depend on this guard.
  const preserveKnownWeekly = policyEvidence
    && quota.weeklyPercent === undefined
    && quota.monthlyIsPrimaryWindow !== true
    && finitePercent(existingWeeklyPercent)
    && existingWeeklyPercent >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT
    && existingWeeklyPercent <= 100;
  if (snapshotHasWeekly(quota) && !preserveKnownWeekly) {
    if (quota.weeklyPercent !== undefined) next.weeklyPercent = quota.weeklyPercent;
    if (quota.weeklyResetAt !== undefined) next.weeklyResetAt = quota.weeklyResetAt;
  } else if (snapshotHasMonthly(quota)
    && (!policyEvidence || quota.monthlyIsPrimaryWindow === true)) {
    // Only a governing monthly primary can retract a weekly policy block.
    return;
  } else if (existing?.weeklyPercent !== undefined
    && (policyEvidence || !weeklyRolledOver)) {
    // A predicted reset expires display usage. Policy waits for an explicit reading.
    next.weeklyPercent = existing.weeklyPercent;
    if (existing.weeklyResetAt !== undefined) next.weeklyResetAt = existing.weeklyResetAt;
  }
}

function mergeMonthly(next: StoredAccountQuota, quota: MainPolicyQuotaObservation, existing: StoredAccountQuota | undefined): void {
  if (snapshotHasMonthly(quota)) {
    if (quota.monthlyPercent !== undefined) next.monthlyPercent = quota.monthlyPercent;
    if (quota.monthlyResetAt !== undefined) next.monthlyResetAt = quota.monthlyResetAt;
    if (quota.monthlyIsPrimaryWindow === true) next.monthlyIsPrimaryWindow = true;
  } else if (quota.monthlyWindowAbsent !== true
      && (snapshotHasWeekly(quota) || snapshotHasShort(quota) || snapshotHasCustom(quota))
      && existing?.monthlyPercent !== undefined) {
    // A complete topology with no monthly-length window retires the carried tuple, so a plan
    // change away from a monthly primary (Free to Pro Lite) cannot keep its old exhausted reading.
    next.monthlyPercent = existing.monthlyPercent;
    if (existing.monthlyResetAt !== undefined) next.monthlyResetAt = existing.monthlyResetAt;
    if (existing.monthlyIsPrimaryWindow === true) next.monthlyIsPrimaryWindow = true;
  }
}

function mergeShort(
  next: StoredAccountQuota, quota: MainPolicyQuotaObservation, existing: StoredAccountQuota | undefined, policyEvidence: boolean,
): void {
  const existingShortPercent = existing?.shortPercent;
  const preserveKnownShort = policyEvidence
    && quota.shortPercent === undefined
    && finitePercent(existingShortPercent)
    && existingShortPercent >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT
    && existingShortPercent <= 100;
  if (snapshotHasShort(quota) && !preserveKnownShort) {
    if (quota.shortPercent !== undefined) {
      next.shortPercent = quota.shortPercent;
      if (Number.isFinite(quota.shortPercent)) next.shortObservedAt = next.updatedAt;
    }
    if (quota.shortResetAt !== undefined) next.shortResetAt = quota.shortResetAt;
    if (quota.shortWindowSeconds !== undefined) next.shortWindowSeconds = quota.shortWindowSeconds;
  } else if (quota.shortWindowAbsent !== true) {
    // Keep the whole tuple together so new metadata cannot change a carried reading’s deadline.
    assignCarriedShort(next, existing, next.updatedAt, policyEvidence);
  } else if (!policyEvidence) {
    next.shortWindowAbsent = true;
  }
}
