import { bindRawCodexDecisionResets } from "../providers/quota-decision-publication";
import { decisionQuotaSinkActive } from "../lib/decision-quota-sink";
import { parseCodexCredits, type CodexCredits } from "./credits";
import { isThirtyDayOnlyCodexPlan } from "./plan";
import { CODEX_EXHAUSTED_USAGE_PERCENT, type StoredAccountQuota, type WhamUsageResponse, type WhamUsageWindow } from "./quota-types";
import {
  codexQuotaWindowForPlan, extractGroupBasedSpendControlLimit, filterMainPolicyMonthlyQuota,
  hasKnownQuotaValue, isExplicitLongWindow, isExplicitMonthlyWindow, isExplicitShortWindow,
  isInvalidPolicyUsagePercent, normalizeResetAt, normalizeUsagePercent, parseGroupUsagePercent,
  snapshotHasCredits, type MainPolicyQuotaObservation,
} from "./quota-parse";

type UsageQuota = Omit<StoredAccountQuota, "updatedAt">;

// Keep topology metadata out of the public policy-observation shape.
const shortOnlyTopology = new WeakMap<object, boolean>();

export function shortOnlyObservationFor(quota: MainPolicyQuotaObservation | null): boolean | undefined {
  return quota ? shortOnlyTopology.get(quota) : undefined;
}

export function parseMainPolicyUsageQuota(data: WhamUsageResponse): MainPolicyQuotaObservation | null {
  const individualLimit = extractGroupBasedSpendControlLimit(data);
  const windows = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window, data.rate_limit?.tertiary_window];
  if (windows.some(window => isInvalidPolicyUsagePercent(window?.used_percent))
    || parseGroupUsagePercent(individualLimit?.used_percent) === null) return null;
  const quota = filterMainPolicyMonthlyQuota(parseUsageQuota(data), isThirtyDayOnlyCodexPlan(data.plan_type));
  return quota ? withWhamLongWindowAbsence(data, withWhamMonthlyWindowAbsence(data, withWhamShortWindowAbsence(data, quota))) : null;
}

/** Derive absence from complete WHAM topology without changing the display quota. */
export function withWhamShortWindowAbsence(
  data: WhamUsageResponse, quota: Omit<StoredAccountQuota, "updatedAt">,
): MainPolicyQuotaObservation {
  if (!data.rate_limit && extractGroupBasedSpendControlLimit(data) && quota.monthlyIsPrimaryWindow === true
    && typeof quota.monthlyPercent === "number" && Number.isFinite(quota.monthlyPercent)
    && quota.monthlyPercent >= 0 && quota.monthlyPercent <= 100) return { ...quota, shortWindowAbsent: true };
  const [primary, secondary, tertiary] = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window, data.rate_limit?.tertiary_window];
  // Missing usage never releases a block. An explicit allowed verdict distinguishes
  // a complete two-window response from a partial observation with no tertiary.
  if ((isMeasuredLongWindow(primary)
      || (primary === null && isMeasuredLongWindow(secondary) && quota.weeklyPercent !== undefined))
    && (secondary === null || isMeasuredLongWindow(secondary))
    && (tertiary === null || isMeasuredLongWindow(tertiary)
      || (tertiary === undefined && data.rate_limit?.allowed === true))) {
    return { ...quota, shortWindowAbsent: true };
  }
  return quota;
}

/** A denial cannot release a pool block even when the window readings are valid. */
export function poolWhamPolicyObservation(
  data: WhamUsageResponse, quota: Omit<StoredAccountQuota, "updatedAt"> | null,
): MainPolicyQuotaObservation | null {
  if (!quota || !isValidWhamHistoryObservation(data)) return null;
  if (data.rate_limit?.allowed === false || hasMalformedWhamReading(data)) {
    shortOnlyTopology.set(quota, false);
    return quota;
  }
  return withWhamLongWindowAbsence(data, withWhamMonthlyWindowAbsence(data, withWhamShortWindowAbsence(data, quota)));
}

/** Retirement releases a block, so a present reading that does not parse is not "unknown". */
function hasMalformedWhamReading(data: WhamUsageResponse): boolean {
  const readings = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window, data.rate_limit?.tertiary_window];
  for (const limit of Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : []) {
    if (limit && typeof limit === "object") readings.push(limit.rate_limit?.primary_window, limit.rate_limit?.secondary_window);
  }
  return readings.some(window => window?.used_percent != null
    && normalizeUsagePercent(window.used_percent) === undefined);
}

// A complete allowed observation can retire a previous plan’s monthly primary.
// Denials and malformed readings never provide that proof.
function withWhamMonthlyWindowAbsence(
  data: WhamUsageResponse, observation: MainPolicyQuotaObservation,
): MainPolicyQuotaObservation {
  if (data.rate_limit?.allowed === false) return observation;
  if (!isValidWhamHistoryObservation(data) || hasMalformedWhamReading(data)) return observation;
  const [primary, secondary, tertiary] = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window, data.rate_limit?.tertiary_window];
  // Plus reports a 5-hour primary beside the weekly secondary, which the short-absence
  // proof never covers; the same complete, allowed topology proves no monthly window either.
  const completeWithShort = data.rate_limit?.allowed === true && isMeasuredWindow(primary)
    && (secondary === null || isMeasuredWindow(secondary)) && tertiary == null;
  if (observation.shortWindowAbsent !== true && !completeWithShort) return observation;
  return !isExplicitMonthlyWindow(primary) && !isExplicitMonthlyWindow(secondary) && tertiary == null
    ? { ...observation, monthlyWindowAbsent: true }
    : observation;
}

function withWhamLongWindowAbsence(data: WhamUsageResponse, quota: MainPolicyQuotaObservation): MainPolicyQuotaObservation {
  const rate = data.rate_limit;
  const additional = data.additional_rate_limits;
  if (rate?.allowed === true && isExplicitShortWindow(rate.primary_window)
    && normalizeUsagePercent(rate.primary_window?.used_percent) !== undefined
    && rate.secondary_window === null && rate.tertiary_window === null
    && (additional === undefined || (Array.isArray(additional) && additional.length === 0))) {
    shortOnlyTopology.set(quota, true);
    return quota;
  }
  if (whamContradictsShortOnly(data)) shortOnlyTopology.set(quota, false);
  return quota;
}

export function whamContradictsShortOnly(data: WhamUsageResponse): boolean {
  const rate = data.rate_limit;
  const additional = data.additional_rate_limits;
  return rate?.allowed === false || isExplicitLongWindow(rate?.primary_window)
    || rate?.secondary_window != null || rate?.tertiary_window != null
    || (additional !== undefined && (!Array.isArray(additional) || additional.length > 0));
}

function isMeasuredLongWindow(window: WhamUsageWindow | null | undefined): boolean {
  return isExplicitLongWindow(window) && normalizeUsagePercent(window?.used_percent) !== undefined;
}

function isMeasuredWindow(window: WhamUsageWindow | null | undefined): boolean {
  return (isExplicitShortWindow(window) || isExplicitLongWindow(window)) && normalizeUsagePercent(window?.used_percent) !== undefined;
}

/** Absent/null controls impose no veto; a present control requires reached:false. */
function spendControlAllowsCredits(control: unknown): boolean | undefined {
  if (control === undefined || control === null) return undefined;
  return typeof control === "object" && !Array.isArray(control)
    && "reached" in control && control.reached === false;
}


export function parseWhamCredits(data: WhamUsageResponse): CodexCredits | null | undefined {
  const credits = parseCodexCredits(data.credits);
  if (!credits || (credits.balance !== undefined && Number.isFinite(Number(credits.balance)))) return credits;
  const raw = extractGroupBasedSpendControlLimit(data)?.remaining;
  const remaining = typeof raw === "number" ? raw
    : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : undefined;
  if (remaining === undefined || !Number.isFinite(remaining) || remaining < 0) return credits;
  // Keep a plain decimal in the DTO and preserve the number when the snapshot parses it back.
  credits.balance = Math.abs(remaining).toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 17 });
  return credits;
}

/**
 * Normalize WHAM windows into the display snapshot, preserving declared short-window shape.
 * Finite percentages are clamped for compatibility; policy callers must validate raw readings
 * separately. Return null when no usage window or credit observation/retraction is available.
 */
export function parseUsageQuota(data: WhamUsageResponse): Omit<StoredAccountQuota, "updatedAt"> | null {
  return parseObservedUsageQuota(data, Date.now());
}

/** A Team balance lookup can finish later than the WHAM windows it enriches. */
export function parseObservedUsageQuota(data: WhamUsageResponse, windowObservedAt: number): Omit<StoredAccountQuota, "updatedAt"> | null {
  const quota = readWhamCredits(data);
  if (!data.rate_limit) return readGroupQuota(data, quota, windowObservedAt);
  const { primary_window: primary, secondary_window: secondary, tertiary_window: tertiary } = data.rate_limit;
  const primaryPercent = normalizeUsagePercent(primary?.used_percent);
  const secondaryPercent = normalizeUsagePercent(secondary?.used_percent);
  const tertiaryPercent = normalizeUsagePercent(tertiary?.used_percent);
  const primaryReset = normalizeResetAt(primary?.reset_at);
  const secondaryReset = normalizeResetAt(secondary?.reset_at);
  const tertiaryReset = normalizeResetAt(tertiary?.reset_at);
  const monthlyPrimary = isExplicitMonthlyWindow(primary) && primaryPercent !== undefined;
  const shortPrimary = isExplicitShortWindow(primary);
  const weeklyPrimary = !shortPrimary && !monthlyPrimary && primaryPercent !== undefined;

  if (shortPrimary) {
    if (primaryPercent !== undefined) quota.shortPercent = primaryPercent;
    if (primaryReset !== undefined) quota.shortResetAt = primaryReset;
    quota.shortWindowSeconds = primary?.limit_window_seconds;
  }
  if (codexQuotaWindowForPlan(data.plan_type) !== "monthly") {
    const percent = weeklyPrimary ? primaryPercent : secondaryPercent;
    const resetAt = weeklyPrimary ? primaryReset : secondaryReset;
    if (percent !== undefined) {
      quota.weeklyPercent = percent;
      if (resetAt !== undefined) quota.weeklyResetAt = resetAt;
    }
  }
  const monthlyPercent = monthlyPrimary ? primaryPercent : tertiaryPercent;
  const monthlyResetAt = monthlyPrimary ? primaryReset : tertiaryReset;
  if (monthlyPercent !== undefined) {
    quota.monthlyPercent = monthlyPercent;
    if (monthlyResetAt !== undefined) quota.monthlyResetAt = monthlyResetAt;
  }
  if (monthlyPrimary) quota.monthlyIsPrimaryWindow = true;

  if (decisionQuotaSinkActive()) bindRawCodexDecisionResets(quota, {
    short: primary?.reset_at,
    weekly: weeklyPrimary ? primary?.reset_at : secondary?.reset_at,
    monthly: monthlyPrimary ? primary?.reset_at : tertiary?.reset_at,
  }, windowObservedAt);
  return hasKnownQuotaValue(quota) || snapshotHasCredits(quota) ? quota : null;
}

function readWhamCredits(data: WhamUsageResponse): UsageQuota {
  const resetCredits = typeof data.rate_limit_reset_credits?.available_count === "number"
    ? data.rate_limit_reset_credits.available_count
    : undefined;

  const quota: Omit<StoredAccountQuota, "updatedAt"> = {};
  const creditsAllowed = spendControlAllowsCredits(data.spend_control);
  if (resetCredits !== undefined) quota.resetCredits = resetCredits;
  if (data.credits !== undefined) {
    quota.credits = null;
    const parsed = parseWhamCredits(data);
    if (parsed) {
      const balance = parsed.balance === undefined ? undefined : Number(parsed.balance);
      quota.credits = {
        observedAt: Date.now(),
        ...(parsed.hasCredits !== undefined ? { hasCredits: parsed.hasCredits } : {}),
        ...(parsed.unlimited !== undefined ? { unlimited: parsed.unlimited } : {}),
        ...(parsed.overageLimitReached !== undefined ? { overageLimitReached: parsed.overageLimitReached } : {}),
        // Included-plan refusal is precisely when opted-in credits take over, not a credit veto.
        // A declared spending control permits credits only with an explicit unreached verdict.
        ...(creditsAllowed !== undefined ? { allowed: creditsAllowed } : {}),
        ...(balance !== undefined && Number.isFinite(balance) ? { balance } : {}),
      };
    }
  } else if (data.rate_limit?.allowed === false || creditsAllowed === false) quota.credits = null;
  // A missing/malformed summary retracts spending authority, but is re-observable.
  // Explicit spending vetoes and legacy unmarked null retain conservative retry advice.
  if (quota.credits === null && creditsAllowed !== false) quota.creditObservationUnavailable = true;
  return quota;
}

function readGroupQuota(data: WhamUsageResponse, quota: UsageQuota, windowObservedAt: number): UsageQuota | null {
  const individualLimit = extractGroupBasedSpendControlLimit(data);
  if (individualLimit) {
    // An out-of-range or malformed raw reading must not be clamped into a valid-looking bar;
    // leaving the monthly tuple unset lets the merge carry the stored reading forward.
    const usedPercent = parseGroupUsagePercent(individualLimit.used_percent);
    const monthlyPercent = usedPercent === undefined && (data.spend_control as Record<string, unknown>).reached === true
      ? CODEX_EXHAUSTED_USAGE_PERCENT : usedPercent;
    if (monthlyPercent != null) {
      quota.monthlyPercent = monthlyPercent;
      const resetAt = normalizeResetAt(individualLimit.reset_at);
      if (resetAt !== undefined) quota.monthlyResetAt = resetAt;
      quota.monthlyIsPrimaryWindow = true;
    }
    if (decisionQuotaSinkActive() && quota.monthlyPercent !== undefined) {
      bindRawCodexDecisionResets(quota, {
        short: undefined,
        weekly: undefined,
        monthly: individualLimit.reset_at,
      }, windowObservedAt);
    }
    return hasKnownQuotaValue(quota) || snapshotHasCredits(quota) ? quota : null;
  }
  return snapshotHasCredits(quota) ? quota : null;
}

/** Reject raw invalid readings before the compatibility parser clamps them into valid-looking bars. */
export function isValidWhamHistoryObservation(data: WhamUsageResponse): boolean {
  const individualLimit = extractGroupBasedSpendControlLimit(data);
  if (parseGroupUsagePercent(individualLimit?.used_percent) === null) return false;
  const windows = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window, data.rate_limit?.tertiary_window];
  for (const limit of Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : []) {
    if (limit && typeof limit === "object") windows.push(limit.rate_limit?.primary_window, limit.rate_limit?.secondary_window);
  }
  return !windows.some(window => isInvalidPolicyUsagePercent(window?.used_percent));
}
