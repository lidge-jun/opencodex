/**
 * Unified frontend quota model, formatting, and 3-tier threshold logic.
 *
 * Single source of truth for:
 * - Remaining vs. used percentage normalization and consistent rounding
 * - 3-tier severity thresholds (normal < 70%, warn 70..89%, critical >= 90%, exhausted >= 99.5%)
 * - Timestamp normalization (seconds vs. ms) and countdown formatting
 * - Runtime parsing of `GET /api/unified-quotas` (`ocx.unified-quotas/1`)
 * - Projection from legacy `ProviderQuotaReportView` into the unified card model
 */
import type { QuotaWindowReading } from "../codex-quota-utils";
import type { Locale } from "../i18n/shared";
import { OPENAI_PREPAID_PROVIDER_ID, parseOpenAiPrepaidBalance, type OpenAiPrepaidBalance } from "../../../src/providers/quota-unified/openai-prepaid-balance";
import { formatRemainingTime } from "../intl-formatters";
import { accountQuotaFromReport, capacityAggregationFromReport, type ProviderQuotaReportView } from "../provider-workspace/report";

export type UnifiedCapacityAggregationView = NonNullable<ReturnType<typeof capacityAggregationFromReport>>;

export const UNIFIED_QUOTA_SCHEMA = "ocx.unified-quotas/1" as const;

export const UNIFIED_QUOTA_WARN_PERCENT = 70;
export const UNIFIED_QUOTA_CRITICAL_PERCENT = 90;
export const UNIFIED_QUOTA_EXHAUSTED_PERCENT = 99.5;

export type UnifiedQuotaTier = "normal" | "warn" | "critical" | "exhausted" | "unknown";
export type UnifiedQuotaDisplayMode = "used" | "remaining";
export type UnifiedQuotaWindowKind =
  | "five_hour"
  | "weekly"
  | "monthly"
  | "credits"
  | "model_family"
  | "custom";
export type AntigravityModelFamilyId = "gemini" | "claude_gpt" | "other";

export interface UnifiedQuotaCreditsUsd {
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  expiresAt?: number;
  unlimited?: boolean;
}

export interface UnifiedQuotaWindowView {
  id: string;
  kind: UnifiedQuotaWindowKind;
  label: string;
  displayLabel?: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetAt?: number;
  scope?: "model";
  modelId?: string;
  weeklyAllowancePercent?: number;
  notInEffect?: boolean;
  unknownBudget?: boolean;
  rejected?: boolean;
  group?: AntigravityModelFamilyId;
  creditPair?: { used: number; limit: number };
}

export interface UnifiedAntigravityGroupView {
  id: AntigravityModelFamilyId;
  label: string;
  windows: UnifiedQuotaWindowView[];
}

export interface UnifiedProviderExtensionsView {
  antigravityGroups?: UnifiedAntigravityGroupView[];
  claudeExtraUsage?: "enabled" | "disabled" | "exhausted";
  codexWindows?: {
    fiveHour?: UnifiedQuotaWindowView;
    weekly?: UnifiedQuotaWindowView;
  };
  openaiPrepaidBalance?: OpenAiPrepaidBalance;
  grokCredits?: UnifiedQuotaCreditsUsd;
  museMsp?: {
    observedAt: number;
    resetAt: number;
    source: string;
  };
}

export interface UnifiedAccountQuotaView {
  accountId: string;
  label: string;
  plan?: string;
  active: boolean;
  paused: boolean;
  needsReauth: boolean;
  quotaMode: "probe" | "passive" | "unsupported";
  quotaUnavailable?: boolean;
  quotaFailure?: string;
  quotaReadAt?: number;
  updatedAt?: number;
  windows: UnifiedQuotaWindowView[];
}

export interface UnifiedPassiveKeyWindowView {
  dimension: "requests" | "tokens" | "input-tokens" | "output-tokens";
  window?: "minute" | "day" | "month";
  observedAt: number;
  limit?: number;
  remaining?: number;
  resetAt?: number;
  stale: boolean;
}

export interface UnifiedPassiveKeyLimitView {
  provider: string;
  keyId: string;
  model: string;
  windows: UnifiedPassiveKeyWindowView[];
}

export interface UnifiedProviderQuotaView {
  provider: string;
  label: string;
  adapter: string;
  authMode?: "key" | "oauth";
  source?: string;
  observed: boolean;
  updatedAt?: number;
  windows: UnifiedQuotaWindowView[];
  accounts: UnifiedAccountQuotaView[];
  passiveKeyLimits: UnifiedPassiveKeyLimitView[];
  aggregation?: UnifiedCapacityAggregationView;
  creditsUsd?: UnifiedQuotaCreditsUsd;
  claudeExtraUsage?: "enabled" | "disabled" | "exhausted";
  extensions?: UnifiedProviderExtensionsView;
}

export interface UnifiedQuotaSnapshotView {
  schema: typeof UNIFIED_QUOTA_SCHEMA;
  generatedAt: number;
  providers: UnifiedProviderQuotaView[];
  passiveKeyLimits: UnifiedPassiveKeyLimitView[];
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Canonical BCP-47 locale tag across all 12 dashboard locales. */
export function bcp47ForLocale(locale: Locale): string {
  switch (locale) {
    case "en": return "en-GB";
    case "de": return "de-DE";
    case "fr": return "fr-FR";
    case "es": return "es-ES";
    case "ko": return "ko-KR";
    case "zh": return "zh-CN";
    case "zh-TW": return "zh-TW";
    case "ru": return "ru-RU";
    case "ja": return "ja-JP";
    case "tr": return "tr-TR";
    case "vi": return "vi-VN";
    case "pt": return "pt-BR";
    default: {
      const _exhaustive: never = locale;
      return _exhaustive;
    }
  }
}

/** Clamp a raw utilization percentage into [0, 100]. */
export function clampQuotaPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/** Consistent whole-percent rounding used across quota bars and cards. */
export function roundQuotaPercent(value: number): number {
  return Math.round(clampQuotaPercent(value));
}

/** Threshold-aligned flooring used where chip color and displayed number must stay on the same side. */
export function floorQuotaPercent(value: number): number {
  return Math.floor(clampQuotaPercent(value));
}

/** Remaining share complementary to used percent so used + remaining stay aligned. */
export function remainingPercentFromUsed(usedPercent: number): number {
  return Math.max(0, Math.min(100, 100 - clampQuotaPercent(usedPercent)));
}

/** Display-only exhaustion cutoff (99.5%+ rounds to 100%). */
export function isQuotaPercentExhausted(usedPercent: number | undefined): boolean {
  return isFiniteNumber(usedPercent) && usedPercent >= UNIFIED_QUOTA_EXHAUSTED_PERCENT;
}

/**
 * Canonical 3-tier severity classification (normal / warn / critical) plus exhausted & unknown.
 * Optional per-account thresholds override the warn cutoff without weakening critical/exhausted.
 */
export function classifyQuotaTier(
  usedPercent: number | undefined,
  options: { warnThreshold?: number; criticalThreshold?: number } = {},
): UnifiedQuotaTier {
  if (!isFiniteNumber(usedPercent)) return "unknown";
  if (isQuotaPercentExhausted(usedPercent)) return "exhausted";
  const criticalThreshold = options.criticalThreshold ?? UNIFIED_QUOTA_CRITICAL_PERCENT;
  const warnThreshold = options.warnThreshold ?? UNIFIED_QUOTA_WARN_PERCENT;
  if (criticalThreshold > 0 && usedPercent >= criticalThreshold) return "critical";
  if (warnThreshold > 0 && usedPercent >= warnThreshold) return "warn";
  return "normal";
}

/**
 * Format a utilization share in either `"used"` or `"remaining"` mode so the displayed
 * integer always stays on the same side of the 70/90 severity thresholds as `classifyQuotaTier`
 * (e.g. 69.6% displays 69% normal rather than 70% green; >= 99.5% displays 100% used / 0% left).
 */
export function formatQuotaSharePercent(
  usedPercent: number | undefined,
  options: { mode?: UnifiedQuotaDisplayMode; rounding?: "round" | "floor" } = {},
): number | null {
  if (!isFiniteNumber(usedPercent)) return null;
  const clamped = clampQuotaPercent(usedPercent);
  const usedDisplay = isQuotaPercentExhausted(clamped)
    ? 100
    : options.rounding === "round"
      ? Math.round(clamped)
      : Math.floor(clamped);
  return options.mode === "remaining" ? Math.max(0, 100 - usedDisplay) : usedDisplay;
}

/**
 * Which share a provider's quota surfaces display. OpenAI (Codex login) shows what is left, as
 * Codex itself does (#10204); every other provider shows the consumed share. Severity always
 * follows the consumed share, so the mode never moves a warning.
 */
export function quotaDisplayModeForProvider(provider: string): UnifiedQuotaDisplayMode {
  return provider === "openai" ? "remaining" : "used";
}

/**
 * Visible bar width (0 stays 0; tiny positive usage gets a 4% floor so 1–2% stays legible).
 * `"remaining"` mode fills to the displayed integer, so bar and label always agree, and an
 * exhausted quota (>= 99.5% used) or a missing reading never paints a filled bar.
 */
export function unifiedBarWidthPercent(usedPercent: number, mode: UnifiedQuotaDisplayMode = "used"): number {
  const share = mode === "remaining"
    ? formatQuotaSharePercent(usedPercent, { mode }) ?? 0
    : clampQuotaPercent(usedPercent);
  if (share <= 0) return 0;
  return Math.max(4, Math.round(share));
}

/** Normalize seconds-or-milliseconds epoch timestamps and reject values outside JS Date range. */
export function normalizeResetEpochMs(resetAt: number | undefined): number | null {
  if (!isFiniteNumber(resetAt) || resetAt <= 0) return null;
  const ms = resetAt < 10_000_000_000 ? resetAt * 1000 : resetAt;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? ms : null;
}

/** Format remaining countdown as HH:MM:SS (e.g. Muse MSP window countdown). */
export function formatCountdownHms(resetAt: number | undefined, now = Date.now()): string {
  const ms = normalizeResetEpochMs(resetAt);
  if (ms === null) return "00:00:00";
  const totalSeconds = Math.max(0, Math.ceil((ms - now) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map(part => String(part).padStart(2, "0")).join(":");
}

/** Locale-aware countdown via `Intl.NumberFormat` (`formatRemainingTime`); empty once elapsed. */
export function formatCompactCountdown(
  resetAt: number | undefined,
  now = Date.now(),
  locale: Locale = "en",
): string {
  const ms = normalizeResetEpochMs(resetAt);
  if (ms === null) return "";
  return formatRemainingTime(ms, bcp47ForLocale(locale), now) ?? "";
}

/** Format an epoch timestamp as a localized clock time (24h). */
export function formatResetClockTime(timestampMs: number, locale: Locale): string {
  const ms = normalizeResetEpochMs(timestampMs);
  if (ms === null) return "";
  const tag = bcp47ForLocale(locale);
  try {
    return new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);
  } catch {
    return new Date(ms).toTimeString().slice(0, 5);
  }
}

/** Format USD currency balance with locale-aware formatting. */
export function formatUsdBalance(amount: number, locale: Locale, languageTag = bcp47ForLocale(locale)): string {
  if (!Number.isFinite(amount)) return "$0.00";
  try {
    return new Intl.NumberFormat(languageTag, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

/** A family allowance can be model-specific even when the provider supplies no exact ID. */
export function isModelQuotaWindow(window: Pick<UnifiedQuotaWindowView, "scope" | "modelId">): boolean {
  return window.scope === "model" || window.modelId !== undefined;
}

/** Highest utilization percent across provider-wide windows (excludes model-diagnostic rows). */
export function peakWindowUsedPercent(windows: readonly UnifiedQuotaWindowView[]): number | undefined {
  let peak: number | undefined;
  for (const window of windows) {
    if (isModelQuotaWindow(window) || window.notInEffect || !isFiniteNumber(window.usedPercent)) continue;
    if (peak === undefined || window.usedPercent > peak) peak = window.usedPercent;
  }
  return peak;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseCreditsUsd(raw: unknown): UnifiedQuotaCreditsUsd | undefined {
  const obj = asRecord(raw);
  if (!obj || !isFiniteNumber(obj.used) || !isFiniteNumber(obj.limit)
    || !isFiniteNumber(obj.remaining) || !isFiniteNumber(obj.percent)) return undefined;
  return {
    used: obj.used,
    limit: obj.limit,
    remaining: obj.remaining,
    percent: obj.percent,
    ...(isFiniteNumber(obj.expiresAt) ? { expiresAt: obj.expiresAt } : {}),
    ...(obj.unlimited === true ? { unlimited: true } : {}),
  };
}

function parseWindow(raw: unknown): UnifiedQuotaWindowView | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj.id !== "string" || typeof obj.label !== "string") return null;
  const kind = obj.kind === "five_hour" || obj.kind === "weekly" || obj.kind === "monthly"
    || obj.kind === "credits" || obj.kind === "model_family" || obj.kind === "custom"
    ? obj.kind
    : "custom";
  const usedPercent = isFiniteNumber(obj.usedPercent) ? clampQuotaPercent(obj.usedPercent) : undefined;
  const remainingPercent = isFiniteNumber(obj.remainingPercent)
    ? clampQuotaPercent(obj.remainingPercent)
    : usedPercent !== undefined ? remainingFromUsed(usedPercent) : undefined;
  const creditPairObj = asRecord(obj.creditPair);
  const creditPair = creditPairObj && isFiniteNumber(creditPairObj.used) && isFiniteNumber(creditPairObj.limit)
    ? { used: creditPairObj.used, limit: creditPairObj.limit }
    : undefined;
  return {
    id: obj.id,
    kind,
    label: obj.label,
    ...(typeof obj.displayLabel === "string" && obj.displayLabel.trim() ? { displayLabel: obj.displayLabel } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(isFiniteNumber(obj.resetAt) ? { resetAt: obj.resetAt } : {}),
    ...(obj.scope === "model" ? { scope: "model" } : {}),
    ...(typeof obj.modelId === "string" ? { modelId: obj.modelId } : {}),
    ...(isFiniteNumber(obj.weeklyAllowancePercent) ? { weeklyAllowancePercent: obj.weeklyAllowancePercent } : {}),
    ...(obj.notInEffect === true ? { notInEffect: true } : {}),
    ...(obj.unknownBudget === true ? { unknownBudget: true } : {}),
    ...(obj.rejected === true ? { rejected: true } : {}),
    ...(obj.group === "gemini" || obj.group === "claude_gpt" || obj.group === "other" ? { group: obj.group } : {}),
    ...(creditPair ? { creditPair } : {}),
  };
}

function parseExtensions(raw: unknown, provider: string): UnifiedProviderExtensionsView | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const ext: UnifiedProviderExtensionsView = {};
  let hasAny = false;
  if (Array.isArray(obj.antigravityGroups)) {
    const groups: UnifiedAntigravityGroupView[] = [];
    for (const item of obj.antigravityGroups) {
      const g = asRecord(item);
      if (!g || (g.id !== "gemini" && g.id !== "claude_gpt" && g.id !== "other")
        || typeof g.label !== "string" || !Array.isArray(g.windows)) continue;
      const windows = g.windows.map(parseWindow).filter((w): w is UnifiedQuotaWindowView => w !== null);
      if (windows.length > 0) groups.push({ id: g.id, label: g.label, windows });
    }
    if (groups.length > 0) { ext.antigravityGroups = groups; hasAny = true; }
  }
  if (obj.claudeExtraUsage === "enabled" || obj.claudeExtraUsage === "disabled" || obj.claudeExtraUsage === "exhausted") {
    ext.claudeExtraUsage = obj.claudeExtraUsage;
    hasAny = true;
  }
  const codexObj = asRecord(obj.codexWindows);
  if (codexObj) {
    const fiveHour = parseWindow(codexObj.fiveHour);
    const weekly = parseWindow(codexObj.weekly);
    if (fiveHour || weekly) {
      ext.codexWindows = { ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) };
      hasAny = true;
    }
  }
  // The balance belongs to the OpenAI API key provider alone, whatever another row carries.
  const openaiPrepaid = provider === OPENAI_PREPAID_PROVIDER_ID ? parseOpenAiPrepaidBalance(obj.openaiPrepaidBalance) : undefined;
  if (openaiPrepaid) { ext.openaiPrepaidBalance = openaiPrepaid; hasAny = true; }
  const grokCredits = parseCreditsUsd(obj.grokCredits);
  if (grokCredits) { ext.grokCredits = grokCredits; hasAny = true; }
  const museObj = asRecord(obj.museMsp);
  if (museObj && isFiniteNumber(museObj.observedAt) && isFiniteNumber(museObj.resetAt) && typeof museObj.source === "string") {
    ext.museMsp = { observedAt: museObj.observedAt, resetAt: museObj.resetAt, source: museObj.source };
    hasAny = true;
  }
  return hasAny ? ext : undefined;
}

/** Parse and validate a `GET /api/unified-quotas` response payload. */
export function parseUnifiedQuotaSnapshot(raw: unknown): UnifiedQuotaSnapshotView | null {
  const root = asRecord(raw);
  if (!root || root.schema !== UNIFIED_QUOTA_SCHEMA || !isFiniteNumber(root.generatedAt)
    || !Array.isArray(root.providers)) {
    return null;
  }
  const providers: UnifiedProviderQuotaView[] = [];
  for (const item of root.providers) {
    const p = asRecord(item);
    if (!p || typeof p.provider !== "string" || typeof p.label !== "string" || typeof p.adapter !== "string") continue;
    const windows = Array.isArray(p.windows)
      ? p.windows.map(parseWindow).filter((w): w is UnifiedQuotaWindowView => w !== null)
      : [];
    const accounts: UnifiedAccountQuotaView[] = [];
    if (Array.isArray(p.accounts)) {
      for (const accRaw of p.accounts) {
        const a = asRecord(accRaw);
        if (!a || typeof a.accountId !== "string" || typeof a.label !== "string") continue;
        accounts.push({
          accountId: a.accountId,
          label: a.label,
          ...(typeof a.plan === "string" ? { plan: a.plan } : {}),
          active: a.active === true,
          paused: a.paused === true,
          needsReauth: a.needsReauth === true,
          quotaMode: a.quotaMode === "probe" || a.quotaMode === "passive" || a.quotaMode === "unsupported"
            ? a.quotaMode
            : "unsupported",
          ...(a.quotaUnavailable === true ? { quotaUnavailable: true } : {}),
          ...(typeof a.quotaFailure === "string" ? { quotaFailure: a.quotaFailure } : {}),
          ...(isFiniteNumber(a.quotaReadAt) ? { quotaReadAt: a.quotaReadAt } : {}),
          ...(isFiniteNumber(a.updatedAt) ? { updatedAt: a.updatedAt } : {}),
          windows: Array.isArray(a.windows)
            ? a.windows.map(parseWindow).filter((w): w is UnifiedQuotaWindowView => w !== null)
            : [],
        });
      }
    }
    const creditsUsd = parseCreditsUsd(p.creditsUsd);
    const extensions = parseExtensions(p.extensions, p.provider);
    const aggregation = capacityAggregationFromReport({ aggregation: p.aggregation as ProviderQuotaReportView["aggregation"] }) ?? undefined;
    providers.push({
      provider: p.provider,
      label: p.label,
      adapter: p.adapter,
      ...(p.authMode === "key" || p.authMode === "oauth" ? { authMode: p.authMode } : {}),
      ...(typeof p.source === "string" ? { source: p.source } : {}),
      observed: p.observed === true,
      ...(isFiniteNumber(p.updatedAt) ? { updatedAt: p.updatedAt } : {}),
      windows,
      accounts,
      passiveKeyLimits: Array.isArray(p.passiveKeyLimits) ? p.passiveKeyLimits as UnifiedPassiveKeyLimitView[] : [],
      ...(aggregation ? { aggregation } : {}),
      ...(creditsUsd ? { creditsUsd } : {}),
      ...(p.claudeExtraUsage === "enabled" || p.claudeExtraUsage === "disabled" || p.claudeExtraUsage === "exhausted"
        ? { claudeExtraUsage: p.claudeExtraUsage }
        : {}),
      ...(extensions ? { extensions } : {}),
    });
  }
  return {
    schema: UNIFIED_QUOTA_SCHEMA,
    generatedAt: root.generatedAt,
    providers,
    passiveKeyLimits: Array.isArray(root.passiveKeyLimits)
      ? root.passiveKeyLimits as UnifiedPassiveKeyLimitView[]
      : [],
  };
}

/** Project a legacy `ProviderQuotaReportView` into a `UnifiedProviderQuotaView` for shared cards. */
export function unifiedProviderFromReport(
  provider: string,
  label: string,
  report: ProviderQuotaReportView,
  adapter = "",
): UnifiedProviderQuotaView {
  const quota = accountQuotaFromReport(report);
  const windows: UnifiedQuotaWindowView[] = [];
  if (quota) {
    if (isFiniteNumber(quota.fiveHourPercent)) {
      const used = clampQuotaPercent(quota.fiveHourPercent);
      windows.push({
        id: "five_hour", kind: "five_hour", label: "5h", usedPercent: used,
        remainingPercent: remainingFromUsed(used),
        ...(normalizeResetEpochMs(quota.fiveHourResetAt) !== null ? { resetAt: normalizeResetEpochMs(quota.fiveHourResetAt)! } : {}),
      });
    }
    if (isFiniteNumber(quota.weeklyPercent)) {
      const used = clampQuotaPercent(quota.weeklyPercent);
      windows.push({
        id: "weekly", kind: "weekly", label: "Weekly", usedPercent: used,
        remainingPercent: remainingFromUsed(used),
        ...(normalizeResetEpochMs(quota.weeklyResetAt) !== null ? { resetAt: normalizeResetEpochMs(quota.weeklyResetAt)! } : {}),
      });
    }
    if (isFiniteNumber(quota.monthlyPercent)) {
      const used = clampQuotaPercent(quota.monthlyPercent);
      windows.push({
        id: "monthly", kind: "monthly", label: "Monthly", usedPercent: used,
        remainingPercent: remainingFromUsed(used),
        ...(normalizeResetEpochMs(quota.monthlyResetAt) !== null ? { resetAt: normalizeResetEpochMs(quota.monthlyResetAt)! } : {}),
        ...(quota.kiroCreditPools?.total ? { creditPair: quota.kiroCreditPools.total } : {}),
      });
    }
    const addCustom = (custom: QuotaWindowReading, notInEffect: boolean) => {
      if (notInEffect && !isModelQuotaWindow(custom) && custom.label === "5h" && isFiniteNumber(quota.fiveHourPercent)) return;
      const used = clampQuotaPercent(custom.percent);
      const resetAt = normalizeResetEpochMs(custom.resetAt);
      windows.push({
        id: JSON.stringify([notInEffect ? "display" : "custom", custom.scope, custom.modelId, custom.label]),
        ...(notInEffect ? { notInEffect: true } : {}),
        kind: custom.scope === "model" ? "model_family" : "custom",
        label: custom.label,
        ...(custom.displayLabel ? { displayLabel: custom.displayLabel } : {}),
        usedPercent: used,
        remainingPercent: remainingFromUsed(used),
        ...(resetAt !== null ? { resetAt } : {}),
        ...(custom.scope === "model" ? { scope: custom.scope } : {}),
        ...(custom.modelId !== undefined ? { modelId: custom.modelId } : {}),
        ...(isFiniteNumber(custom.weeklyAllowancePercent) ? { weeklyAllowancePercent: custom.weeklyAllowancePercent } : {}),
      });
    };
    for (const custom of quota.customWindows ?? []) addCustom(custom, false);
    for (const display of quota.displayWindows ?? []) addCustom(display, true);
    for (const unknown of quota.unknownBudgetWindows ?? []) {
      const resetAt = normalizeResetEpochMs(unknown.resetAt);
      windows.push({
        id: `unknown:${unknown.label}`,
        kind: "custom",
        label: unknown.label,
        unknownBudget: true,
        ...(resetAt !== null ? { resetAt } : {}),
      });
    }
    if (quota.creditsUsd && quota.creditsUsd.unlimited !== true && isFiniteNumber(quota.creditsUsd.percent)) {
      const used = clampQuotaPercent(quota.creditsUsd.percent);
      const resetAt = normalizeResetEpochMs(quota.creditsUsd.expiresAt);
      windows.push({
        id: "credits:usd",
        kind: "credits",
        label: "Credits",
        usedPercent: used,
        remainingPercent: remainingFromUsed(used),
        ...(resetAt !== null ? { resetAt } : {}),
      });
    }
  }
  const aggregation = capacityAggregationFromReport(report) ?? undefined;
  const rawQuota = asRecord(report.quota);
  const claudeExtraUsage = rawQuota?.claudeExtraUsage === "enabled"
    || rawQuota?.claudeExtraUsage === "disabled"
    || rawQuota?.claudeExtraUsage === "exhausted"
    ? rawQuota.claudeExtraUsage
    : undefined;
  return {
    provider,
    label: report.label?.trim() || label,
    adapter,
    ...(report.source ? { source: report.source } : {}),
    observed: report.observed === true,
    ...(isFiniteNumber(report.updatedAt) ? { updatedAt: report.updatedAt } : {}),
    windows,
    accounts: [],
    passiveKeyLimits: [],
    ...(aggregation ? { aggregation } : {}),
    ...(quota?.creditsUsd ? { creditsUsd: quota.creditsUsd } : {}),
    ...(claudeExtraUsage ? { claudeExtraUsage } : {}),
  };
}

function remainingFromUsed(usedPercent: number): number {
  return Math.max(0, Math.min(100, Math.round((100 - clampQuotaPercent(usedPercent)) * 100) / 100));
}
