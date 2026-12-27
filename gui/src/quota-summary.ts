/**
 * quota-summary.ts — pure derivation for the header quota summary bar.
 *
 * Reads only what `/api/provider-quotas` already reports (each provider's own quota
 * endpoint, cached server-side). No usage estimation happens here: a provider without a
 * reported window simply has no row.
 */
import type { AccountQuota } from "./codex-quota-utils";
import type { TKey } from "./i18n/en";
import type { PassiveQuotaRow } from "./passive-quota-summary";
import { quotaWindows, resetTimestamp } from "./pages/tray-data";
import { accountQuotaFromReport, type ProviderQuotaReportView } from "./provider-workspace/report";
import { workBuddyExactRatio, type WorkBuddyCreditBalance } from "../../src/providers/workbuddy-credit-balance";
import {
  classifyQuotaTier,
  floorQuotaPercent,
  UNIFIED_QUOTA_CRITICAL_PERCENT,
  UNIFIED_QUOTA_WARN_PERCENT,
} from "./quota/unified-model";

export const QUOTA_SUMMARY_WARN_PERCENT = UNIFIED_QUOTA_WARN_PERCENT;
export const QUOTA_SUMMARY_CRITICAL_PERCENT = UNIFIED_QUOTA_CRITICAL_PERCENT;

export type QuotaSummarySeverity = "normal" | "warn" | "critical";

export interface QuotaSummaryWindow {
  id: string;
  modelId?: string;
  /** Fixed window label (5h / weekly / monthly / credits). */
  labelKey?: TKey;
  /** Provider-named window label, shown verbatim. */
  label?: string;
  /** Presentation text only (for example a measured amount and plan); identity stays in `label`. */
  displayLabel?: string;
  percent?: number;
  /** Entitlement was not reported; no percentage may be inferred. */
  unknownBudget?: true;
  resetAt?: number;
  severity: QuotaSummarySeverity;
}

export interface QuotaSummaryRow {
  /** A passively observed key rate limit, rendered instead of probe windows. */
  passive?: PassiveQuotaRow;
  provider: string;
  label: string;
  headline: QuotaSummaryWindow;
  windows: QuotaSummaryWindow[];
  updatedAt?: number;
  observed: boolean;
  severity: QuotaSummarySeverity;
  /** A budget probe that must show every window rather than only the headline. */
  showAllWindows?: boolean;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function quotaSeverity(percent: number | undefined): QuotaSummarySeverity {
  const tier = classifyQuotaTier(percent);
  if (tier === "critical" || tier === "exhausted") return "critical";
  if (tier === "warn") return "warn";
  return "normal";
}

// Flooring keeps the displayed number on the same side of the 70/90 thresholds as the color.
export function formatQuotaPercent(percent: number | undefined): string {
  return finite(percent) ? `${floorQuotaPercent(percent)}%` : "-";
}

/** Interpret the reported decimal numbers exactly when rounding an informational balance. */
function decimalRatio(value: number): [bigint, bigint] {
  const [coefficient, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = coefficient!.split(".");
  const digits = BigInt(`${whole}${fraction}`);
  const scale = fraction.length - Number(exponent);
  return scale >= 0 ? [digits, 10n ** BigInt(scale)] : [digits * 10n ** BigInt(-scale), 1n];
}

/** Unavailable share as a whole percent, rounding an exact half up, from exact ratios. */
function roundedUnavailablePercent([totalNumerator, totalDenominator]: [bigint, bigint], [remainingNumerator, remainingDenominator]: [bigint, bigint]): number {
  const denominator = totalNumerator * remainingDenominator;
  const numerator = (denominator - remainingNumerator * totalDenominator) * 100n;
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/** Unavailable share of a WorkBuddy balance, or undefined when it cannot be shown. */
function workBuddyUnavailablePercent(credits: WorkBuddyCreditBalance): number | undefined {
  const total = credits.exact && workBuddyExactRatio(credits.exact.total);
  const remaining = credits.exact && workBuddyExactRatio(credits.exact.remaining);
  if (total && remaining) {
    // Exact sums carry no roundoff, so a remaining balance above the total is contradictory.
    if (total[0] <= 0n || remaining[0] * total[1] > total[0] * remaining[1]) return undefined;
    return roundedUnavailablePercent(total, remaining);
  }
  // The provider can sum up to 512 packages; tolerate only their accumulated roundoff.
  if (!(credits.total > 0 && credits.remaining / credits.total <= 1 + Number.EPSILON * 1024)) return undefined;
  return roundedUnavailablePercent(decimalRatio(credits.total), decimalRatio(Math.min(credits.remaining, credits.total)));
}

/** Long windows first: weekly is the default headline, then monthly, then 5h, then custom. */
const HEADLINE_ORDER: TKey[] = ["quota.weeklyLimit", "quota.monthlyLimit", "quota.fiveHourLimit"];

/** Build reported quota windows with distinct IDs, including measured prepaid credits. */
function summaryWindows(quota: AccountQuota): QuotaSummaryWindow[] {
  const windows: QuotaSummaryWindow[] = quotaWindows(quota).map(window => {
    const percent = finite(window.percent) ? window.percent : undefined;
    const resetMs = resetTimestamp(window.reset);
    const modelId = "modelId" in window ? window.modelId : undefined;
    return {
      id: window.id,
      ...(modelId !== undefined ? { modelId } : {}),
      ...("key" in window && window.key ? { labelKey: window.key } : {}),
      ...("label" in window && typeof window.label === "string" ? { label: window.label } : {}),
      ...("displayLabel" in window && typeof window.displayLabel === "string" && window.displayLabel.trim()
        ? { displayLabel: window.displayLabel }
        : {}),
      ...(percent !== undefined ? { percent } : {}),
      ...("unknownBudget" in window && window.unknownBudget === true ? { unknownBudget: true as const } : {}),
      ...(resetMs !== null ? { resetAt: resetMs } : {}),
      severity: modelId === undefined ? quotaSeverity(percent) : "normal",
    };
  });
  const credits = quota.creditsUsd;
  if (credits && credits.unlimited !== true && finite(credits.percent)) {
    const expiresMs = resetTimestamp(credits.expiresAt);
    windows.push({
      id: "quotaSummary.credits",
      labelKey: "quotaSummary.credits",
      percent: credits.percent,
      ...(expiresMs !== null ? { resetAt: expiresMs } : {}),
      severity: quotaSeverity(credits.percent),
    });
  }
  const workbuddy = quota.workbuddyCredits;
  // Remaining is authoritative and includes frozen credits; the meter is informational.
  const percent = workbuddy && workBuddyUnavailablePercent(workbuddy);
  if (percent !== undefined) {
    windows.push({
      id: "quotaSummary.creditsUnavailable",
      labelKey: "quotaSummary.creditsUnavailable",
      percent,
      severity: "normal",
    });
  }
  // Credits are appended after provider windows, whose labels can equal any fixed id.
  const used = new Set<string>();
  return windows.map(window => {
    let id = window.id;
    let suffix = 1;
    while (used.has(id)) id = `${window.id}#${suffix++}`;
    used.add(id);
    return id === window.id ? window : { ...window, id };
  });
}

/** Standard provider-wide quota windows eligible for full-window headline precedence (includes 30-day monthly). */
const STANDARD_SUMMARY_WINDOW_KEYS: ReadonlySet<TKey> = new Set([
  "quota.fiveHourLimit",
  "quota.weeklyLimit",
  "quota.monthlyLimit",
]);

function isExpiredWindow(window: QuotaSummaryWindow, now: number): boolean {
  return window.resetAt !== undefined && window.resetAt <= now;
}

/**
 * Whether a standard provider-wide window (5-hour, weekly, or 30-day monthly) is currently at 100%
 * and its reset time has not already passed. Vendor-specific custom windows, per-model diagnostics,
 * and credit balances are explicitly excluded so partial model/pool limits never displace standard
 * provider-wide headlines.
 */
export function isActiveFullStandardWindow(window: QuotaSummaryWindow, now: number): boolean {
  return window.modelId === undefined
    && window.labelKey !== undefined
    && STANDARD_SUMMARY_WINDOW_KEYS.has(window.labelKey)
    && window.percent !== undefined
    && window.percent >= 100
    && !isExpiredWindow(window, now);
}

/** Critical credits displace the preferred regular window only when it is not critical. */
function pickHeadline(windows: QuotaSummaryWindow[], now: number): QuotaSummaryWindow | undefined {
  const measured = windows.filter(window => window.modelId === undefined && window.percent !== undefined);
  const regularMeasured = measured.filter(
    window => window.labelKey !== "quotaSummary.credits" && window.labelKey !== "quotaSummary.creditsUnavailable",
  );
  const pickOrdered = (pool: QuotaSummaryWindow[]): QuotaSummaryWindow | undefined => {
    const byKey = new Map<string, QuotaSummaryWindow>();
    for (const window of pool) {
      if (window.labelKey && !byKey.has(window.labelKey)) byKey.set(window.labelKey, window);
    }
    for (const key of HEADLINE_ORDER) {
      const hit = byKey.get(key);
      if (hit) return hit;
    }
    return pool[0];
  };
  const activeFullStandard = regularMeasured.filter(window => isActiveFullStandardWindow(window, now));
  const nonExpiredRegular = regularMeasured.filter(window => !(window.percent !== undefined && window.percent >= 100 && isExpiredWindow(window, now)));
  const regular = activeFullStandard.length > 0
    ? pickOrdered(activeFullStandard)
    : (pickOrdered(nonExpiredRegular) ?? pickOrdered(regularMeasured) ?? measured.find(window => window.labelKey !== "quotaSummary.credits"));
  const credits = measured.find(window => window.labelKey === "quotaSummary.credits");
  if (credits && credits.severity === "critical" && regular?.severity !== "critical") return credits;
  return regular ?? measured[0] ?? windows.find(window => window.unknownBudget);
}

/**
 * Build one summary row per provider that reported at least one measured window.
 * `reports` is the map produced by `freshQuotaReportsFromResponse`, so stale probes are
 * already dropped and response order is preserved.
 */
export function buildQuotaSummary(
  reports: Record<string, ProviderQuotaReportView>,
  displayName: (provider: string) => string,
  now = Date.now(),
): QuotaSummaryRow[] {
  const rows: QuotaSummaryRow[] = [];
  for (const [provider, report] of Object.entries(reports)) {
    const quota = accountQuotaFromReport(report);
    if (!quota) continue;
    const windows = summaryWindows(quota);
    const headline = pickHeadline(windows, now);
    if (!headline) continue;
    // A budget probe reports more than one meaningful window; its headline alone would hide
    // the window that actually ran out, so the row carries every window and the worst severity.
    const showAllWindows = report.source === "mistral:budget";
    const severity = showAllWindows && windows.some(window => window.severity === "critical") ? "critical"
      : showAllWindows && windows.some(window => window.severity === "warn") ? "warn" : headline.severity;
    rows.push({
      provider,
      label: report.label?.trim() || displayName(provider),
      headline,
      windows,
      ...(finite(report.updatedAt) ? { updatedAt: report.updatedAt } : {}),
      observed: report.observed === true,
      severity,
      ...(showAllWindows ? { showAllWindows: true } : {}),
    });
  }
  return rows;
}
