/**
 * quota-summary.ts — pure derivation for the header quota summary bar.
 *
 * Reads only what `/api/provider-quotas` already reports (each provider's own quota
 * endpoint, cached server-side). No usage estimation happens here: a provider without a
 * reported window simply has no row.
 *
 * Every severity cutoff (70% warn, 90% critical, 99.5% exhausted), floor rounding rule,
 * and reset timestamp normalization delegates directly to `./quota/unified-model`.
 * Every configured provider stays its own separate row (e.g. `google-antigravity` OAuth
 * and `agy-acp` CLI are never merged).
 */
import type { AccountQuota } from "./codex-quota-utils";
import type { TKey } from "./i18n/en";
import type { PassiveQuotaRow } from "./passive-quota-summary";
import { quotaWindows } from "./pages/tray-data";
import { accountQuotaFromReport, type ProviderQuotaReportView } from "./provider-workspace/report";
import { workBuddyExactRatio, type WorkBuddyCreditBalance } from "../../src/providers/workbuddy-credit-balance";
import {
  classifyQuotaTier,
  formatQuotaSharePercent,
  isModelQuotaWindow,
  isQuotaPercentExhausted,
  normalizeResetEpochMs,
  UNIFIED_QUOTA_CRITICAL_PERCENT,
  UNIFIED_QUOTA_WARN_PERCENT,
  type UnifiedQuotaTier,
} from "./quota/unified-model";

export const QUOTA_SUMMARY_WARN_PERCENT = UNIFIED_QUOTA_WARN_PERCENT;
export const QUOTA_SUMMARY_CRITICAL_PERCENT = UNIFIED_QUOTA_CRITICAL_PERCENT;

export type QuotaSummarySeverity = "normal" | "warn" | "critical";

export interface QuotaSummaryWindow {
  id: string;
  scope?: "model";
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
  tier: UnifiedQuotaTier;
}

export interface QuotaSummaryRow {
  /** A passively observed key rate limit, rendered instead of probe windows. */
  passive?: PassiveQuotaRow;
  provider: string;
  label: string;
  headline: QuotaSummaryWindow;
  windows: QuotaSummaryWindow[];
  /**
   * Compact summary windows rendered directly on the chip when `showAllWindows` is true.
   * For multi-family providers (Antigravity OAuth / ACP), this holds one worst-case window
   * per model family while `windows` retains the full breakdown (5h, weekly, model diagnostics).
   */
  chipWindows?: QuotaSummaryWindow[];
  updatedAt?: number;
  observed: boolean;
  severity: QuotaSummarySeverity;
  tier: UnifiedQuotaTier;
  /** A multi-window or multi-family probe whose chip renders every summary window rather than only the headline. */
  showAllWindows?: boolean;
  /** True for Antigravity multi-family providers (`google-antigravity` OAuth and `agy-acp` CLI). */
  multiFamily?: boolean;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const TIER_RANK: Record<UnifiedQuotaTier, number> = {
  unknown: 0,
  normal: 1,
  warn: 2,
  critical: 3,
  exhausted: 4,
};

function tierToSeverity(tier: UnifiedQuotaTier): QuotaSummarySeverity {
  if (tier === "critical" || tier === "exhausted") return "critical";
  if (tier === "warn") return "warn";
  return "normal";
}

function worstTier(tiers: readonly UnifiedQuotaTier[]): UnifiedQuotaTier {
  let worst: UnifiedQuotaTier = "normal";
  for (const tier of tiers) {
    if (TIER_RANK[tier] > TIER_RANK[worst]) worst = tier;
  }
  return worst;
}

export function quotaSeverity(percent: number | undefined): QuotaSummarySeverity {
  return tierToSeverity(classifyQuotaTier(percent));
}

// Aligned with unified-model: floors below 99.5% so displayed integers stay on the same side
// of the 70/90 severity thresholds as the color, and promotes >= 99.5% exhausted readings to 100%.
export function formatQuotaPercent(percent: number | undefined): string {
  const formatted = formatQuotaSharePercent(percent, { mode: "used", rounding: "floor" });
  return formatted !== null ? `${formatted}%` : "-";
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

/**
 * True for an Antigravity summary pool family window that carries a representative `modelId`
 * solely to exclude it from routing (`Argon` / `Argon (Weekly)` tagged with `gemini-4-argon`
 * by `retrieveUserQuotaSummary`), as opposed to per-model diagnostic rows from
 * `fetchAvailableModels` whose labels carry the model id itself.
 */
export function isAntigravityPoolFamilyWindow(window: Pick<QuotaSummaryWindow, "modelId" | "scope" | "label">): boolean {
  if (window.scope === "model" || window.modelId !== "gemini-4-argon") return false;
  const label = window.label?.trim() ?? "";
  return /^argon(?:\s*\((?:weekly|5h|five[- ]?hour)\))?$/i.test(label);
}

/** True when a window represents a provider/family summary quota rather than a per-model diagnostic row. */
export function isSummaryPoolWindow(window: Pick<QuotaSummaryWindow, "modelId" | "scope" | "label">, multiFamily = false): boolean {
  return !isModelQuotaWindow(window) || (multiFamily && isAntigravityPoolFamilyWindow(window));
}

/** Build reported quota windows with distinct IDs, including measured prepaid credits. */
function summaryWindows(quota: AccountQuota, options: { antigravity?: boolean } = {}): QuotaSummaryWindow[] {
  const windows: QuotaSummaryWindow[] = quotaWindows(quota).map(window => {
    const percent = finite(window.percent) ? window.percent : undefined;
    const resetMs = normalizeResetEpochMs(window.reset);
    const modelId = "modelId" in window ? window.modelId : undefined;
    const scope = "scope" in window ? window.scope : undefined;
    const label = "label" in window && typeof window.label === "string" ? window.label : undefined;
    const unknownBudget = "unknownBudget" in window && window.unknownBudget === true;
    const diagnosticOnly = !isSummaryPoolWindow({ scope, modelId, label }, options.antigravity === true);
    const tier = unknownBudget ? "unknown" : classifyQuotaTier(percent);
    return {
      id: window.id,
      ...(scope === "model" ? { scope } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...("key" in window && window.key ? { labelKey: window.key } : {}),
      ...(label !== undefined ? { label } : {}),
      ...("displayLabel" in window && typeof window.displayLabel === "string" && window.displayLabel.trim()
        ? { displayLabel: window.displayLabel }
        : {}),
      ...(percent !== undefined ? { percent } : {}),
      ...(unknownBudget ? { unknownBudget: true as const } : {}),
      ...(resetMs !== null ? { resetAt: resetMs } : {}),
      severity: diagnosticOnly ? "normal" : tierToSeverity(tier),
      tier,
    };
  });
  const credits = quota.creditsUsd;
  if (credits && credits.unlimited !== true && finite(credits.percent)) {
    const expiresMs = normalizeResetEpochMs(credits.expiresAt);
    const tier = classifyQuotaTier(credits.percent);
    windows.push({
      id: "quotaSummary.credits",
      labelKey: "quotaSummary.credits",
      percent: credits.percent,
      ...(expiresMs !== null ? { resetAt: expiresMs } : {}),
      severity: tierToSeverity(tier),
      tier,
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
      tier: "normal",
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
 * Whether a standard provider-wide window (5-hour, weekly, or 30-day monthly) is currently exhausted
 * (>= 99.5% per unified-model) and its reset time has not already passed. Vendor-specific custom
 * windows, per-model diagnostics, and credit balances are explicitly excluded so partial model/pool
 * limits never displace standard provider-wide headlines.
 */
export function isActiveFullStandardWindow(window: QuotaSummaryWindow, now: number): boolean {
  return !isModelQuotaWindow(window)
    && window.labelKey !== undefined
    && STANDARD_SUMMARY_WINDOW_KEYS.has(window.labelKey)
    && isQuotaPercentExhausted(window.percent)
    && !isExpiredWindow(window, now);
}

/** Only shared family pools can trigger an exhaustion warning on the provider. */
export function isActiveExhaustedFamilyWindow(window: QuotaSummaryWindow, now: number): boolean {
  return !isModelQuotaWindow(window)
    && isQuotaPercentExhausted(window.percent)
    && !isExpiredWindow(window, now);
}

/** True for Antigravity OAuth (`google-antigravity`) and Antigravity ACP CLI (`agy-acp`) reports. */
export function isAntigravityQuotaReport(provider: string, report: ProviderQuotaReportView): boolean {
  if (provider === "google-antigravity" || provider === "agy-acp") return true;
  const source = report.source ?? "";
  return source.startsWith("google-antigravity:") || source === "agy-acp:usage";
}

function antigravityFamilyKey(window: QuotaSummaryWindow): string {
  const raw = (window.label ?? window.id).trim();
  const base = raw.replace(/\s*\((?:weekly|5h|five[- ]?hour)\)\s*$/i, "").trim();
  return base || raw;
}

/**
 * Select the most urgent active window within a pool.
 * When multiple windows are simultaneously exhausted (>= 99.5% per unified-model), prefer the
 * one with the latest `resetAt` so the user sees the blocking reset (e.g. weekly over 5h).
 */
function pickWorstWindow(windows: readonly QuotaSummaryWindow[], now: number): QuotaSummaryWindow | undefined {
  if (windows.length === 0) return undefined;
  const active = windows.filter(window => !isExpiredWindow(window, now));
  const pool = active.length > 0 ? active : windows;
  let best = pool[0]!;
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i]!;
    const bestExhausted = isQuotaPercentExhausted(best.percent);
    const candidateExhausted = isQuotaPercentExhausted(candidate.percent);
    if (candidateExhausted !== bestExhausted) {
      if (candidateExhausted) best = candidate;
      continue;
    }
    if (candidateExhausted && bestExhausted) {
      const bestReset = best.resetAt ?? -1;
      const candidateReset = candidate.resetAt ?? -1;
      if (candidateReset !== bestReset) {
        if (candidateReset > bestReset) best = candidate;
        continue;
      }
    }
    const bestPct = best.percent ?? -1;
    const candidatePct = candidate.percent ?? -1;
    if (candidatePct > bestPct) best = candidate;
  }
  return best;
}

/** Normalize chip-level window severity when its reset time has already elapsed so chip color matches row severity. */
function effectiveChipWindow(window: QuotaSummaryWindow, now: number): QuotaSummaryWindow {
  if (!isExpiredWindow(window, now) || window.severity === "normal") return window;
  return { ...window, severity: "normal", tier: "normal" };
}

/**
 * Collapse Antigravity family buckets (e.g. `Gem`, `Gem (Weekly)`, `Cla`, `Cla (Weekly)`,
 * `Argon`, `Argon (Weekly)`) into one worst-case active window per model family so an exhausted
 * sibling family is never hidden behind a healthy sibling or drowned out by per-model diagnostics.
 */
function selectAntigravityFamilyChipWindows(windows: readonly QuotaSummaryWindow[], now: number): QuotaSummaryWindow[] {
  const familyBuckets = new Map<string, QuotaSummaryWindow[]>();
  for (const window of windows) {
    if (!isSummaryPoolWindow(window, true) || window.percent === undefined) continue;
    if (window.labelKey === "quotaSummary.credits" || window.labelKey === "quotaSummary.creditsUnavailable") continue;
    const family = antigravityFamilyKey(window);
    const list = familyBuckets.get(family);
    if (list) list.push(window);
    else familyBuckets.set(family, [window]);
  }
  const summary: QuotaSummaryWindow[] = [];
  for (const bucket of familyBuckets.values()) {
    // A representative Argon ID can label a chip, but cannot displace a shared reading.
    const shared = bucket.filter(window => !isModelQuotaWindow(window));
    const worst = pickWorstWindow(shared.length ? shared : bucket, now);
    if (worst) summary.push(worst);
  }
  return summary;
}

/** Critical credits displace the preferred regular window only when it is not critical. */
function pickHeadline(windows: QuotaSummaryWindow[], now: number): QuotaSummaryWindow | undefined {
  const measured = windows.filter(window => !isModelQuotaWindow(window) && window.percent !== undefined);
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
  const nonExpiredRegular = regularMeasured.filter(window => !(isQuotaPercentExhausted(window.percent) && isExpiredWindow(window, now)));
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
    const isAntigravity = isAntigravityQuotaReport(provider, report);
    const windows = summaryWindows(quota, { antigravity: isAntigravity });
    const antigravityFamilies = isAntigravity ? selectAntigravityFamilyChipWindows(windows, now) : [];
    const sharedFamilies = antigravityFamilies.filter(window => !isModelQuotaWindow(window));
    const headline = pickWorstWindow(sharedFamilies, now) ?? pickHeadline(windows, now);
    if (!headline) continue;
    // Budget probes (`mistral:budget`) and multi-family Antigravity probes (`google-antigravity`
    // and `agy-acp`) carry independent quotas where a single headline would hide an exhausted
    // sibling family or budget. Render each summary window and surface the worst tier/severity.
    const isMistralBudget = report.source === "mistral:budget";
    const multiFamily = sharedFamilies.length > 0;
    const showAllWindows = isMistralBudget || (multiFamily && antigravityFamilies.length > 1);
    const chipWindows = multiFamily
      ? antigravityFamilies.map(window => effectiveChipWindow(window, now))
      : isMistralBudget
        ? windows.filter(window => !isModelQuotaWindow(window)).map(window => effectiveChipWindow(window, now))
        : undefined;
    const tier = chipWindows && chipWindows.length > 0
      ? worstTier(chipWindows.filter(window => !isModelQuotaWindow(window)).map(window => window.tier))
      : headline.tier;
    const severity = tierToSeverity(tier);
    rows.push({
      provider,
      label: report.label?.trim() || displayName(provider),
      headline,
      windows,
      ...(chipWindows && chipWindows.length > 0 ? { chipWindows } : {}),
      ...(finite(report.updatedAt) ? { updatedAt: report.updatedAt } : {}),
      observed: report.observed === true,
      severity,
      tier,
      ...(showAllWindows ? { showAllWindows: true } : {}),
      ...(multiFamily ? { multiFamily: true } : {}),
    });
  }
  return rows;
}
