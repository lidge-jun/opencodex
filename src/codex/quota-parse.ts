import { bindRawCodexDecisionResets } from "../providers/quota-decision-publication";
import { decisionQuotaSinkActive } from "../lib/decision-quota-sink";
import { codexPlanKey, isThirtyDayOnlyCodexPlan } from "./plan";
import type { MainHardLockResetEvidence } from "./main-account-hard-lock-override";
import { validResetAtToMs, type StoredAccountQuota, type WhamUsageResponse, type WhamUsageWindow } from "./quota-types";

/** Fresh WHAM topology proof is consumed by the merge, never retained in a cache or DTO. */
export type MainPolicyQuotaObservation = Omit<StoredAccountQuota, "updatedAt"> & { shortWindowAbsent?: true; monthlyWindowAbsent?: true };

const MONTHLY_WINDOW_MIN_SECONDS = 28 * 24 * 60 * 60;
const WEEKLY_WINDOW_MIN_SECONDS = 24 * 60 * 60;
const MONTHLY_WINDOW_MIN_MINUTES = MONTHLY_WINDOW_MIN_SECONDS / 60;
const WEEKLY_WINDOW_MIN_MINUTES = WEEKLY_WINDOW_MIN_SECONDS / 60;

// Which usage window a plan reports in. This is the SINGLE rule shared by quota parsing, exhaustion,
// and recovery — they must not diverge.
export function codexQuotaWindowForPlan(plan?: unknown): "monthly" | "weekly" {
  return isThirtyDayOnlyCodexPlan(plan) ? "monthly" : "weekly";
}

export function finitePercent(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseFiniteUsagePercent(value: unknown): number | undefined {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : undefined;
  return typeof numeric === "number" && Number.isFinite(numeric) ? numeric : undefined;
}

export function normalizeUsagePercent(value: unknown): number | undefined {
  const numeric = parseFiniteUsagePercent(value);
  return numeric === undefined ? undefined : Math.max(0, Math.min(100, numeric));
}

/** Undefined marks an absent group reading. Null marks invalid evidence. */
export function parseGroupUsagePercent(value: unknown): number | null | undefined {
  if (value == null) return undefined;
  const percent = parseFiniteUsagePercent(value);
  return percent === undefined || percent < 0 || percent > 100 ? null : percent;
}

/** Reject numeric policy evidence before legacy clamping can fabricate a valid reading. */
export function isInvalidPolicyUsagePercent(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value) || value < 0 || value > 100;
  if (typeof value !== "string" || value.trim() === "") return false;
  const numeric = Number(value);
  // Non-numeric metadata stays unknown; explicit nonfinite spellings are invalid evidence.
  if (Number.isNaN(numeric)) return /^[+-]?(?:nan|infinity)$/i.test(value.trim());
  return !Number.isFinite(numeric) || numeric < 0 || numeric > 100;
}

export function normalizeResetAt(value: unknown): number | undefined {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : undefined;
  return validResetAtToMs(numeric) === undefined ? undefined : numeric;
}

export const RESET_AT_FIELDS = ["weeklyResetAt", "monthlyResetAt", "shortResetAt"] as const;

/** Preserve a quota reading while treating unrepresentable reset clocks as unknown. */
export function withoutInvalidResetTimes<T extends Omit<StoredAccountQuota, "updatedAt"> | StoredAccountQuota | null>(quota: T): T {
  if (!quota) return quota;
  let sanitized: Omit<StoredAccountQuota, "updatedAt"> | StoredAccountQuota = quota;
  for (const field of RESET_AT_FIELDS) {
    if (quota[field] === undefined || validResetAtToMs(quota[field]) !== undefined) continue;
    if (sanitized === quota) sanitized = { ...quota };
    delete sanitized[field];
  }
  return sanitized as T;
}

export function hasKnownQuotaValue(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return [quota.weeklyPercent, quota.monthlyPercent, quota.shortPercent]
    .some(value => typeof value === "number" && Number.isFinite(value))
    // Known short-window shape with unknown usage still selects that window for policy.
    || snapshotHasShort(quota)
    || !!quota.customWindows?.some(window => Number.isFinite(window.percent));
}

/** True only for a window that DECLARES a duration shorter than a day. */
export function isExplicitShortWindow(window: WhamUsageWindow | null | undefined): boolean {
  const seconds = window?.limit_window_seconds;
  return typeof seconds === "number"
    && Number.isFinite(seconds)
    && seconds > 0
    && seconds < WEEKLY_WINDOW_MIN_SECONDS;
}

export function isExplicitMonthlyWindow(window: WhamUsageWindow | null | undefined): boolean {
  const seconds = window?.limit_window_seconds;
  return typeof seconds === "number"
    && Number.isFinite(seconds)
    && seconds >= MONTHLY_WINDOW_MIN_SECONDS;
}

/** Same 24h short/long boundary as the parser; this includes a declared one-day window. */
export function isExplicitLongWindow(window: WhamUsageWindow | null | undefined): boolean {
  const seconds = window?.limit_window_seconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= WEEKLY_WINDOW_MIN_SECONDS;
}

function isExplicitMonthlyWindowMinutes(windowMinutes: unknown): boolean {
  const minutes = windowMinutes_(windowMinutes);
  return minutes !== undefined && minutes >= MONTHLY_WINDOW_MIN_MINUTES;
}

/** The header wire reports a window duration in MINUTES; WHAM reports it in seconds. */
function windowMinutes_(value: unknown): number | undefined {
  const minutes = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : undefined;
  return typeof minutes === "number" && Number.isFinite(minutes) ? minutes : undefined;
}

/** Minutes-domain twin of isExplicitShortWindow. Same strict `<`, same 24h discriminator. */
function isExplicitShortWindowMinutes(value: unknown): boolean {
  const minutes = windowMinutes_(value);
  return minutes !== undefined && minutes > 0 && minutes < WEEKLY_WINDOW_MIN_MINUTES;
}

export function snapshotHasWeekly(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return quota.weeklyPercent !== undefined || quota.weeklyResetAt !== undefined;
}

export function snapshotHasMonthly(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return quota.monthlyPercent !== undefined || quota.monthlyResetAt !== undefined;
}

export function snapshotHasShort(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return quota.shortPercent !== undefined
    || quota.shortResetAt !== undefined
    || quota.shortWindowSeconds !== undefined;
}

export function snapshotHasCustom(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return quota.customWindows !== undefined;
}

export function snapshotHasUsage(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return snapshotHasWeekly(quota) || snapshotHasMonthly(quota) || snapshotHasShort(quota) || snapshotHasCustom(quota);
}

export function snapshotHasCredits(quota: Omit<StoredAccountQuota, "updatedAt">): boolean {
  return quota.resetCredits !== undefined || quota.credits !== undefined;
}

/** Exact retired model evidence, including account/provider-qualified selectors. */
export function isRetiredCodexSparkModel(modelId: string | undefined): boolean {
  return modelId?.trim().toLowerCase().split("/").at(-1) === "gpt-5.3-codex-spark";
}

/** Tombstone old cache/DTO labels without changing unrelated custom windows or stores. */
export function withoutRetiredCodexQuota<T extends Omit<StoredAccountQuota, "updatedAt"> | null>(quota: T): T | null {
  if (!quota?.customWindows?.length) return quota;
  const kept = quota.customWindows.filter(window =>
    window.label !== "GPT-5.3-Codex-Spark 5h" && window.label !== "GPT-5.3-Codex-Spark Weekly");
  if (kept.length === quota.customWindows.length) return quota;
  const next = { ...quota };
  if (kept.length > 0) next.customWindows = kept;
  else delete next.customWindows;
  return snapshotHasUsage(next) || snapshotHasCredits(next) ? next as T : null;
}

export function parseUpstreamQuotaHeaders(headers: Headers, options?: { modelId?: string }): Omit<StoredAccountQuota, "updatedAt"> | null {
  if (isRetiredCodexSparkModel(options?.modelId)) return null;
  const primaryRaw = headers.get("x-codex-primary-used-percent");
  const secondaryRaw = headers.get("x-codex-secondary-used-percent");
  const tertiaryRaw = headers.get("x-codex-tertiary-used-percent");
  const primaryResetRaw = headers.get("x-codex-primary-reset-at");
  const secondaryResetRaw = headers.get("x-codex-secondary-reset-at");
  const tertiaryResetRaw = headers.get("x-codex-tertiary-reset-at");
  const primaryWindowMinutes = headers.get("x-codex-primary-window-minutes");

  const quota: Omit<StoredAccountQuota, "updatedAt"> = {};
  const primaryPercent = normalizeUsagePercent(primaryRaw);
  const secondaryPercent = normalizeUsagePercent(secondaryRaw);
  const tertiaryPercent = normalizeUsagePercent(tertiaryRaw);
  const primaryResetAt = normalizeResetAt(primaryResetRaw);
  const secondaryResetAt = normalizeResetAt(secondaryResetRaw);
  const tertiaryResetAt = normalizeResetAt(tertiaryResetRaw);
  const primaryIsMonthly = primaryRaw !== null && isExplicitMonthlyWindowMinutes(primaryWindowMinutes);
  // A declared sub-day primary leaves the secondary slot for weekly usage.
  const primaryIsShort = isExplicitShortWindowMinutes(primaryWindowMinutes);

  if (primaryIsMonthly) {
    if (primaryPercent !== undefined) {
      quota.monthlyPercent = primaryPercent;
      if (primaryResetAt !== undefined) quota.monthlyResetAt = primaryResetAt;
      quota.monthlyIsPrimaryWindow = true;
    }
    if (secondaryPercent !== undefined) {
      quota.weeklyPercent = secondaryPercent;
      if (secondaryResetAt !== undefined) quota.weeklyResetAt = secondaryResetAt;
    }
  } else if (primaryIsShort) {
    if (primaryPercent !== undefined) quota.shortPercent = primaryPercent;
    if (primaryResetAt !== undefined) quota.shortResetAt = primaryResetAt;
    const minutes = windowMinutes_(primaryWindowMinutes);
    if (minutes !== undefined) quota.shortWindowSeconds = Math.round(minutes * 60);
    if (secondaryPercent !== undefined) {
      quota.weeklyPercent = secondaryPercent;
      if (secondaryResetAt !== undefined) quota.weeklyResetAt = secondaryResetAt;
    }
  } else {
    const weeklyPercent = primaryPercent ?? secondaryPercent;
    const weeklyResetAt = primaryPercent !== undefined
      ? primaryResetAt
      : secondaryResetAt;
    if (weeklyPercent !== undefined) {
      quota.weeklyPercent = weeklyPercent;
      if (weeklyResetAt !== undefined) quota.weeklyResetAt = weeklyResetAt;
    }
  }

  if (tertiaryPercent !== undefined && quota.monthlyPercent === undefined) {
    quota.monthlyPercent = tertiaryPercent;
    if (tertiaryResetAt !== undefined) quota.monthlyResetAt = tertiaryResetAt;
  }

  if (decisionQuotaSinkActive()) bindRawCodexDecisionResets(quota, {
    short: primaryResetRaw,
    weekly: primaryIsMonthly || primaryIsShort || primaryPercent === undefined ? secondaryResetRaw : primaryResetRaw,
    monthly: primaryIsMonthly && primaryPercent !== undefined ? primaryResetRaw : tertiaryResetRaw,
  }, Date.now());
  return hasKnownQuotaValue(quota) ? quota : null;
}

type ResetEvidenceItem = { period?: "short" | "weekly" | "monthly"; resetAt: number };

/**
 * Attribute resets to the main account's governing windows by DECLARED window duration, never by
 * which usage percentages happened to be present: a reset-only observation still says which window
 * instance is current. Monthly governs only when no short or weekly window is present, matching the
 * lock's own topology. A reset whose window declares no duration stays unclassified.
 */
function toResetEvidence(items: readonly ResetEvidenceItem[]): MainHardLockResetEvidence[] {
  const monthlyGoverns = !items.some(item => item.period === "short" || item.period === "weekly");
  return items.flatMap((item): MainHardLockResetEvidence[] => {
    if (item.period === undefined) return [{ resetAt: item.resetAt }];
    if (item.period === "monthly") return monthlyGoverns ? [{ kind: "long", resetAt: item.resetAt }] : [];
    return [{ kind: item.period === "short" ? "short" : "long", resetAt: item.resetAt }];
  });
}

/** Per-window reset evidence from a WHAM usage payload, including the Business group spend limit. */
export function mainPolicyResetEvidenceFromWham(data: WhamUsageResponse): MainHardLockResetEvidence[] {
  const items: ResetEvidenceItem[] = [];
  for (const window of [data.rate_limit?.primary_window, data.rate_limit?.secondary_window, data.rate_limit?.tertiary_window]) {
    if (!window || typeof window !== "object") continue;
    const resetAt = normalizeResetAt(window.reset_at);
    if (resetAt === undefined) continue;
    const period = isExplicitShortWindow(window) ? "short" as const
      : isExplicitMonthlyWindow(window) ? "monthly" as const
        : isExplicitLongWindow(window) ? "weekly" as const : undefined;
    items.push(period ? { period, resetAt } : { resetAt });
  }
  const group = extractGroupBasedSpendControlLimit(data);
  const groupResetAt = group ? normalizeResetAt(group.reset_at) : undefined;
  if (groupResetAt !== undefined) items.push({ period: "monthly", resetAt: groupResetAt });
  return toResetEvidence(items);
}

/** Per-window reset evidence from `x-codex-*` headers; the tertiary window is monthly by the header contract. */
export function mainPolicyResetEvidenceFromHeaders(headers: Headers): MainHardLockResetEvidence[] {
  const items: ResetEvidenceItem[] = [];
  const add = (resetName: string, minutesName: string | undefined) => {
    const resetAt = normalizeResetAt(headers.get(resetName));
    if (resetAt === undefined) return;
    if (minutesName === undefined) { items.push({ period: "monthly", resetAt }); return; }
    const raw = headers.get(minutesName);
    const minutes = windowMinutes_(raw);
    const period = isExplicitShortWindowMinutes(raw) ? "short" as const
      : isExplicitMonthlyWindowMinutes(raw) ? "monthly" as const
        : minutes !== undefined && minutes >= WEEKLY_WINDOW_MIN_MINUTES ? "weekly" as const : undefined;
    items.push(period ? { period, resetAt } : { resetAt });
  };
  add("x-codex-primary-reset-at", "x-codex-primary-window-minutes");
  add("x-codex-secondary-reset-at", "x-codex-secondary-window-minutes");
  add("x-codex-tertiary-reset-at", undefined);
  return toResetEvidence(items);
}

/** Supplementary monthly bars are not governing policy evidence without plan/primary proof. */
export function filterMainPolicyMonthlyQuota(
  quota: Omit<StoredAccountQuota, "updatedAt"> | null,
  monthlyOnlyPlan = false,
): Omit<StoredAccountQuota, "updatedAt"> | null {
  if (!quota || monthlyOnlyPlan || quota.monthlyIsPrimaryWindow === true) return quota;
  const filtered = { ...quota };
  delete filtered.monthlyPercent;
  delete filtered.monthlyResetAt;
  delete filtered.monthlyIsPrimaryWindow;
  // Null retains the matching prior observation; an empty object would merge away evidence.
  return hasKnownQuotaValue(filtered) || snapshotHasCredits(filtered) ? filtered : null;
}

export function extractGroupBasedSpendControlLimit(data: WhamUsageResponse): Record<string, unknown> | null {
  const plan = codexPlanKey(data.plan_type);
  if (data.rate_limit || (plan !== "business" && plan !== "enterprise")) return null;
  const control = data.spend_control;
  if (!control || typeof control !== "object" || Array.isArray(control)) return null;
  const individualLimit = (control as Record<string, unknown>).individual_limit;
  if (!individualLimit || typeof individualLimit !== "object" || Array.isArray(individualLimit)) return null;
  const limitRecord = individualLimit as Record<string, unknown>;
  return limitRecord.source === "group_based_spend_controls" ? limitRecord : null;
}
