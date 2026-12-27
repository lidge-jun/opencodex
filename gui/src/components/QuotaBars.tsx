import { Fragment, type CSSProperties, type ReactNode } from "react";
import type { Locale, TFn } from "../i18n/shared";
import { useI18n } from "../i18n/shared";
import { IconAlert } from "../icons";
import { formatRemainingTime } from "../intl-formatters";
import { type AccountQuota, normalizeQuotaForPlan } from "../codex-quota-utils";
import {
  bcp47ForLocale,
  classifyQuotaTier,
  formatQuotaSharePercent,
  isModelQuotaWindow,
  isQuotaPercentExhausted,
  normalizeResetEpochMs,
  unifiedBarWidthPercent,
  type UnifiedQuotaDisplayMode,
} from "../quota/unified-model";

/* Helpers are co-located with QuotaBars for overview sorting / stacked layout. */
/* eslint-disable react-refresh/only-export-components */

export type QuotaWindowKey = "fiveHour" | "weekly" | "monthly";
export type QuotaBarRow = {
  id: string;
  windowKey?: QuotaWindowKey;
  creditPair?: { used: number; limit: number };
  customLabel?: string;
  modelScoped?: boolean;
  label: string;
  /** Presentation-only text; identity stays in customLabel. */
  displayLabel?: string;
  limitLabel: string;
  percent: number;
  resetAt?: number;
  /** Share of the weekly limit this model family may use, when upstream reports it. */
  weeklyAllowancePercent?: number;
  /** Upstream reports this limit as not the one in effect; it never gates routing. */
  notInEffect?: boolean;
};

/**
 * Window ordering is computed from RAW wire identities BEFORE localization
 * (ranking on translated labels breaks the moment a locale changes copy):
 * shorter windows first — 5h, weekly, cursor first-party, cursor API, monthly,
 * then subscription credits before other custom windows.
 */
function rawCustomWindowRank(rawLabel: string): number {
  if (rawLabel === "5h") return 0;
  if (rawLabel === "First-party models") return 2;
  if (rawLabel === "API usage") return 3;
  if (rawLabel === "Total subscription credits") return 4.5;
  return 5;
}

const SUBSCRIPTION_CREDITS_LABEL = "Total subscription credits";

function canonicalCustomWindowLabel(rawLabel: string): string {
  return rawLabel.trim().toLowerCase() === SUBSCRIPTION_CREDITS_LABEL.toLowerCase()
    ? SUBSCRIPTION_CREDITS_LABEL
    : rawLabel;
}

/** Coverage metadata carries raw labels, while subscription rows use a canonical identity. */
export function isCustomQuotaWindowIncomplete(
  customLabel: string | undefined,
  incompleteLabels?: ReadonlySet<string>,
): boolean {
  if (customLabel === undefined || !incompleteLabels) return false;
  const canonical = canonicalCustomWindowLabel(customLabel);
  for (const label of incompleteLabels) {
    if (canonicalCustomWindowLabel(label) === canonical) return true;
  }
  return false;
}

function localizeCustomQuotaLabel(rawLabel: string, t: TFn): string {
  switch (rawLabel) {
    case "First-party models":
      return t("quota.cursorFirstParty");
    case "API usage":
      return t("quota.cursorApiUsage");
    case "Total subscription credits":
      return t("quota.totalSubscriptionCredits");
    default:
      return rawLabel;
  }
}

export function buildQuotaRows(quota: AccountQuota | null, plan: string | null | undefined, t: TFn): QuotaBarRow[] {
  const displayQuota = normalizeQuotaForPlan(quota, plan);
  if (!displayQuota) return [];
  // Intrinsic ranks for the standard slots; custom windows rank on their RAW labels.
  const ranked: Array<{ rank: number; row: Omit<QuotaBarRow, "id"> & { id?: string } }> = [];
  if (typeof displayQuota.fiveHourPercent === "number") {
    ranked.push({
      rank: 0,
      row: {
        windowKey: "fiveHour",
        label: t("codexAuth.fiveHour"),
        limitLabel: t("quota.fiveHourLimit"),
        percent: displayQuota.fiveHourPercent,
        resetAt: displayQuota.fiveHourResetAt,
      },
    });
  }
  if (typeof displayQuota.weeklyPercent === "number") {
    ranked.push({
      rank: 1,
      row: {
        windowKey: "weekly",
        label: t("codexAuth.weekly"),
        limitLabel: t("quota.weeklyLimit"),
        percent: displayQuota.weeklyPercent,
        resetAt: displayQuota.weeklyResetAt,
      },
    });
  }
  if (typeof displayQuota.monthlyPercent === "number") {
    ranked.push({
      rank: 4,
      row: {
        windowKey: "monthly",
        label: t("codexAuth.monthly"),
        limitLabel: t("quota.monthlyLimit"),
        ...(displayQuota.kiroCreditPools?.total ? { creditPair: displayQuota.kiroCreditPools.total } : {}),
        percent: displayQuota.monthlyPercent,
        resetAt: displayQuota.monthlyResetAt,
      },
    });
  }
  for (const w of displayQuota.customWindows ?? []) {
    const modelScoped = isModelQuotaWindow(w);
    const customLabel = modelScoped ? w.label : canonicalCustomWindowLabel(w.label);
    const localized = modelScoped ? w.label : localizeCustomQuotaLabel(customLabel, t);
    const creditPair = modelScoped ? undefined
      : customLabel === "Bonus credits" ? displayQuota.kiroCreditPools?.bonus
      : customLabel === "Free trial" ? displayQuota.kiroCreditPools?.trial : undefined;
    ranked.push({
      rank: rawCustomWindowRank(customLabel),
      row: {
        id: JSON.stringify([w.modelId ?? null, w.label, w.resetAt ?? null]),
        customLabel,
        ...(modelScoped ? { modelScoped: true } : {}),
        label: localized,
        ...(creditPair ? { creditPair } : {}),
        ...(typeof w.displayLabel === "string" && w.displayLabel.trim() ? { displayLabel: w.displayLabel } : {}),
        limitLabel: localized,
        percent: w.percent,
        resetAt: w.resetAt,
        ...(w.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: w.weeklyAllowancePercent } : {}),
      },
    });
  }
  // Display-only limits (not in effect upstream) follow the routed rows they sit beside.
  for (const w of displayQuota.displayWindows ?? []) {
    const modelScoped = isModelQuotaWindow(w);
    const session = !modelScoped && w.label === "5h";
    // A measured 5h reading from response headers supersedes the display-only one.
    if (session && typeof displayQuota.fiveHourPercent === "number") continue;
    ranked.push({
      rank: session ? 0 : rawCustomWindowRank(w.label),
      row: {
        id: JSON.stringify(["display", w.label, w.resetAt ?? null]),
        customLabel: w.label,
        ...(modelScoped ? { modelScoped: true } : {}),
        label: session ? t("codexAuth.fiveHour") : w.label,
        limitLabel: session ? t("quota.fiveHourLimit") : w.label,
        percent: w.percent,
        resetAt: w.resetAt,
        ...(w.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: w.weeklyAllowancePercent } : {}),
        notInEffect: true,
      },
    });
  }
  if (displayQuota.creditsUsd && typeof displayQuota.creditsUsd.percent === "number") {
    const hasSubscriptionCreditsCustom = displayQuota.customWindows?.some(
      w => !isModelQuotaWindow(w) && canonicalCustomWindowLabel(w.label) === SUBSCRIPTION_CREDITS_LABEL,
    );
    if (!hasSubscriptionCreditsCustom) {
      const localized = localizeCustomQuotaLabel(SUBSCRIPTION_CREDITS_LABEL, t);
      ranked.push({
        rank: rawCustomWindowRank(SUBSCRIPTION_CREDITS_LABEL),
        row: {
          customLabel: SUBSCRIPTION_CREDITS_LABEL,
          label: localized,
          limitLabel: localized,
          percent: displayQuota.creditsUsd.percent,
          resetAt: displayQuota.creditsUsd.expiresAt,
        },
      });
    }
  }
  const identities = new Map<string, number>();
  return ranked.sort((a, b) => a.rank - b.rank).map(({ row }) => {
    const identity = row.id ?? row.windowKey ?? row.customLabel!;
    const ordinal = identities.get(identity) ?? 0;
    identities.set(identity, ordinal + 1);
    return { ...row, id: JSON.stringify([identity, ordinal]) };
  });
}

/** Max utilisation across known windows (for sorting providers by urgency). */
export function maxQuotaUtilisation(quota: AccountQuota | null): number {
  if (!quota) return -1;
  const vals = [quota.fiveHourPercent, quota.weeklyPercent, quota.monthlyPercent]
    .filter((n): n is number => typeof n === "number");
  for (const w of quota.customWindows ?? []) {
    if (isModelQuotaWindow(w)) continue;
    if (typeof w.percent === "number") vals.push(w.percent);
  }
  const hasSubscriptionCreditsCustom = quota.customWindows?.some(
    w => !isModelQuotaWindow(w) && canonicalCustomWindowLabel(w.label) === SUBSCRIPTION_CREDITS_LABEL,
  );
  if (!hasSubscriptionCreditsCustom && typeof quota.creditsUsd?.percent === "number") {
    vals.push(quota.creditsUsd.percent);
  }
  return vals.length ? Math.max(...vals) : -1;
}

function bcp47(locale: Locale): string {
  return bcp47ForLocale(locale);
}

/** Display-only exhaustion cutoff (adopted with rationale: rounding shows 100%). */
export function isQuotaExhausted(percent: number): boolean {
  return isQuotaPercentExhausted(percent);
}

/**
 * Threshold every provider quota surface warns at, so the table, the capacity card and
 * the pool settings cannot drift apart. Callers that track a per-account override pass
 * their own value to `isQuotaWarn` instead.
 */
export const QUOTA_WARN_THRESHOLD = 80;

export function isQuotaWarn(percent: number, threshold: number): boolean {
  return threshold > 0 && percent >= threshold;
}

export function quotaBarTone(percent: number, threshold: number): "bar-green" | "bar-warn" {
  return isQuotaWarn(percent, threshold) || isQuotaExhausted(percent) ? "bar-warn" : "bar-green";
}

/** Tiny usage still shows a visible bar (min ~4%) so 0–2% isn't invisible; 0 stays 0. */
export function barWidth(percent: number): number {
  return unifiedBarWidthPercent(percent, "used");
}

function barFillStyle(percent: number, displayMode: UnifiedQuotaDisplayMode): CSSProperties {
  return { ["--bar-scale" as string]: String(unifiedBarWidthPercent(percent, displayMode) / 100) };
}

/**
 * Warn state of one bar, always judged on the consumed share. The account's threshold can be
 * switched off or set near 100%, which would leave a nearly empty remaining bar green, so that
 * display also warns from the shared critical cutoff on.
 */
function isRowWarn(percent: number, threshold: number, displayMode: UnifiedQuotaDisplayMode): boolean {
  if (displayMode === "used") return isQuotaWarn(percent, threshold);
  return classifyQuotaTier(percent, { warnThreshold: threshold }) !== "normal";
}

/**
 * How long ago an observation was taken, bucketed.
 *
 * Coarse on purpose: a passively observed quota is only as precise as the moment it was
 * seen, and a to-the-second age would imply a freshness the number does not have.
 * Negative elapsed (clock skew between the proxy that wrote it and this browser) reads as
 * just-now rather than as a negative age.
 */
export function formatObservedAge(observedAt: number, t: TFn, now = Date.now()): string | null {
  const elapsed = now - observedAt;
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return null;
  // Units go through t(): the suffix is copy, and "m"/"h"/"d" do not survive translation.
  if (elapsed < 60 * 60_000) return t("quota.ageMinutes").replace("{n}", String(Math.floor(elapsed / 60_000)));
  if (elapsed < 24 * 60 * 60_000) return t("quota.ageHours").replace("{n}", String(Math.floor(elapsed / (60 * 60_000))));
  return t("quota.ageDays").replace("{n}", String(Math.floor(elapsed / (24 * 60 * 60_000))));
}

export default function QuotaBars({
  quota,
  plan,
  threshold,
  t,
  className,
  layout = "compact",
  pending = false,
  incompleteWindowKeys,
  incompleteCustomWindowLabels,
  observedAt,
  afterWeekly,
  displayMode = "used",
}: {
  quota: AccountQuota | null;
  plan?: string | null;
  threshold: number;
  t: TFn;
  className?: string;
  /** compact = classic one-line rows; stacked = overview cards with clear reset copy */
  layout?: "compact" | "stacked";
  /**
   * When quota is still null (soft /accounts before WHAM), reserve the compact
   * bar slot so deferred fill does not shove the page down.
   */
  pending?: boolean;
  /** Optional overview-only coverage status. Other quota surfaces remain unchanged when omitted. */
  incompleteWindowKeys?: ReadonlySet<QuotaWindowKey>;
  incompleteCustomWindowLabels?: ReadonlySet<string>;
  /**
   * When set, state how old these numbers are.
   *
   * Set ONLY for a passively observed quota, where the value arrives as a side effect of
   * a real request and nothing refreshes it. A probed provider re-reads on its own TTL,
   * so an age line there would be noise; here its absence would let a days-old reading
   * look live.
   */
  observedAt?: number;
  /** Compact-only slot after Week, or after the last row when Week is absent. */
  afterWeekly?: ReactNode;
  /** Label and fill show the consumed share (default) or what is left; severity never changes. */
  displayMode?: UnifiedQuotaDisplayMode;
}) {
  const { locale } = useI18n();
  const rows = buildQuotaRows(quota, plan, t);
  const unknownWindows = quota?.unknownBudgetWindows ?? [];
  const labelCounts = new Map<string, number>();
  const unknownRows = unknownWindows.map(window => {
    const occurrence = labelCounts.get(window.label) ?? 0;
    labelCounts.set(window.label, occurrence + 1);
    return (
      <div className="quota-stacked-row" key={`unknown-${window.label}-${occurrence}`}>
        <div className="quota-stacked-head">
          <span className="quota-stacked-limit">{window.label}</span>
          <span className="quota-stacked-reset muted">{formatResetFuture(window.resetAt, t, locale)}</span>
        </div>
        <span className="muted">{t("cws.quota.unknown")}</span>
      </div>
    );
  });
  // Rendered above the bars in both layouts. Null age (under a minute, or no observation)
  // renders nothing rather than "just now", which would be one more thing to read.
  const observedAge = observedAt === undefined ? null : formatObservedAge(observedAt, t);
  const observedLine = observedAge === null ? null : (
    <p className="quota-observed muted" title={t("quota.observedHint")}>
      {t("quota.observedAgo").replace("{age}", observedAge)}
    </p>
  );
  if (rows.length === 0 && unknownWindows.length === 0) {
    if (!pending) return layout === "compact" && afterWeekly ? (
      <div className={`codex-account-quota-slot quota-compact${className ? ` ${className}` : ""}`}>{afterWeekly}</div>
    ) : null;
    if (layout === "stacked") {
      return (
        <div className={`quota-stacked quota-stacked--pending${className ? ` ${className}` : ""}`} aria-busy="true" role="status">
          {Array.from({ length: 2 }, (_, index) => (
            <div key={index} className="quota-stacked-row quota-stacked-row--skeleton" aria-hidden="true">
              <div className="quota-stacked-head">
                <span className="quota-skel quota-skel--label" style={{ width: 72 }} />
                <span className="quota-skel quota-skel--time" style={{ width: 64 }} />
              </div>
              <div className="quota-stacked-bar-row">
                <span className="quota-skel quota-skel--bar" style={{ height: 6, flex: 1 }} />
                <span className="quota-skel quota-skel--val" style={{ width: 36 }} />
              </div>
            </div>
          ))}
          <span className="sr-only">{t("common.loading")}</span>
        </div>
      );
    }
    // Reserve one compact meter row until real bars paint. Extra windows add
    // height only after WHAM fills them; the default card stays three rows.
    return (
      <div
        className={`codex-account-quota-slot quota-compact quota-compact--pending${className ? ` ${className}` : ""}`}
        aria-busy="true"
        role="status"
      >
        <div className="quota-row quota-row--skeleton" aria-hidden="true">
          <span className="quota-skel quota-skel--label" />
          <span className="quota-skel quota-skel--reset" />
          <span className="quota-skel quota-skel--day" />
          <span className="quota-skel quota-skel--time" />
          <span className="quota-skel quota-skel--bar" />
          <span className="quota-skel quota-skel--val" />
        </div>
        <span className="sr-only">{t("common.loading")}</span>
      </div>
    );
  }
  if (layout === "stacked") {
    return (
      <div className={`quota-stacked${className ? ` ${className}` : ""}`}>
        {observedLine}
        {rows.map(row => (
          <StackedQuotaRow
            key={row.id}
            row={row}
            threshold={threshold}
            displayMode={displayMode}
            t={t}
            locale={locale}
            incomplete={row.windowKey
              ? incompleteWindowKeys?.has(row.windowKey) === true
              : isCustomQuotaWindowIncomplete(row.customLabel, incompleteCustomWindowLabels)}
          />
        ))}
        {unknownRows}
      </div>
    );
  }
  return (
    <div className={`codex-account-quota-slot quota-compact${displayMode === "remaining" ? " quota-compact--remaining" : ""}${className ? ` ${className}` : ""}`}>
      {observedLine}
      {rows.map(row => (
        <Fragment key={row.id}>
          <QuotaRow
            credits={!row.modelScoped && row.customLabel === SUBSCRIPTION_CREDITS_LABEL}
            hint={quotaRowNotes(row, t).join(" · ")}
            label={row.modelScoped && !row.notInEffect
              ? `${t("pws.col.model")} · ${row.displayLabel ?? row.label}`
              : row.displayLabel ?? row.label}
            percent={row.percent}
            resetAt={row.resetAt}
            threshold={threshold}
            displayMode={displayMode}
            t={t}
            locale={locale}
          />
          {row.windowKey === "weekly" && afterWeekly}
        </Fragment>
      ))}
      {unknownRows}
      {!rows.some(row => row.windowKey === "weekly") && afterWeekly}
    </div>
  );
}

/** The weekly share and the not-in-effect state, in display order; empty for an ordinary window. */
function quotaRowNotes(row: QuotaBarRow, t: TFn): string[] {
  return [
    ...(row.modelScoped && row.notInEffect ? [t("pws.col.model")] : []),
    ...(row.weeklyAllowancePercent !== undefined ? [weeklyShareText(row.weeklyAllowancePercent, t)] : []),
    ...(row.notInEffect ? [t("quota.notInEffect")] : []),
  ];
}

function weeklyShareText(allowance: number, t: TFn): string {
  return t("quota.weeklyShare", { pct: Math.round(allowance) });
}

function QuotaRow({ credits, hint, label, percent, resetAt, threshold, displayMode, t, locale }: {
  credits?: boolean;
  /** Extra context for the label tooltip, such as a model family's weekly share. */
  hint?: string;
  label: string;
  percent: number;
  resetAt?: number;
  threshold: number;
  displayMode: UnifiedQuotaDisplayMode;
  t: TFn;
  locale: Locale;
}) {
  const exhausted = isQuotaExhausted(percent);
  const warn = isRowWarn(percent, threshold, displayMode);
  const color = warn ? "bar-warn" : quotaBarTone(percent, threshold);
  const reset = formatResetAt(resetAt, t, locale);
  const resetTitle = reset.day || reset.time
    ? `${t("codexAuth.resets")} ${reset.day} ${reset.time}`.replace(/\s+/g, " ").trim()
    : undefined;
  const hasReset = reset.day !== "" || reset.time !== "";
  const remainingText = displayMode === "remaining"
    ? t("quota.remainingPercent", { pct: formatQuotaSharePercent(percent, { mode: "remaining" }) ?? 0 })
    : null;
  return (
    <div className={`quota-row${credits ? " quota-row--credits" : ""}${warn ? " quota-row--warn" : ""}${exhausted ? " quota-row--exhausted" : ""}`}>
      <span className="quota-label" title={[hint, resetTitle].filter(Boolean).join(" · ") || undefined}>{label}</span>
      <span className="quota-reset-label">{hasReset ? t("codexAuth.resets") : ""}</span>
      <span className="quota-reset-day">{reset.day}</span>
      <span className="quota-reset-time">{reset.time}</span>
      <div className="bar" title={resetTitle}><div className={`bar-fill ${color}`} style={barFillStyle(percent, displayMode)} /></div>
      <span
        className={`quota-val${warn ? " quota-val--warn" : ""}`}
        title={exhausted ? t("quota.limitReached") : resetTitle}
        aria-label={remainingText === null ? resetTitle : undefined}
      >
        {warn && <IconAlert width={12} height={12} aria-hidden="true" />}
        {remainingText ?? `${Math.round(percent)}%`}
        {exhausted ? ` · ${t("quota.limitReached")}` : ""}
      </span>
    </div>
  );
}

function StackedQuotaRow({ row, threshold, displayMode, t, locale, incomplete }: {
  row: QuotaBarRow;
  threshold: number;
  displayMode: UnifiedQuotaDisplayMode;
  t: TFn;
  locale: Locale;
  incomplete: boolean;
}) {
  const exhausted = isQuotaExhausted(row.percent);
  const warn = isRowWarn(row.percent, threshold, displayMode);
  const color = warn ? "bar-warn" : quotaBarTone(row.percent, threshold);
  const resetText = formatResetFuture(row.resetAt, t, locale);
  return (
    <div className={`quota-stacked-row${warn ? " quota-stacked-row--warn" : ""}${exhausted ? " quota-stacked-row--exhausted" : ""}`}>
      <div className="quota-stacked-head">
        <span className="quota-stacked-limit-group">
          {row.modelScoped && <span className="muted">{t("pws.col.model")}</span>}
          <span className="quota-stacked-limit">{row.displayLabel ?? row.limitLabel}</span>
          {incomplete && (
            <span
              className="quota-window-partial"
              role="note"
              aria-label={t("pws.capacity.windowPartialA11y", { window: row.limitLabel })}
              title={t("pws.capacity.windowPartialA11y", { window: row.limitLabel })}
            >
              {t("pws.capacity.windowPartial")}
            </span>
          )}
          {row.notInEffect && (
            <span className="quota-window-inactive muted" role="note" title={t("quota.notInEffectHint")}>
              {t("quota.notInEffect")}
            </span>
          )}
        </span>
        <span className="quota-stacked-reset muted">{resetText}</span>
      </div>
      {row.weeklyAllowancePercent !== undefined && (
        <span className="quota-window-share muted">{weeklyShareText(row.weeklyAllowancePercent, t)}</span>
      )}
      <div className="quota-stacked-bar-row">
        <div className="bar quota-stacked-bar">
          <div className={`bar-fill ${color}`} style={barFillStyle(row.percent, displayMode)} />
        </div>
        <span className={`quota-stacked-used${warn ? " quota-stacked-used--warn" : ""}`}>
          {displayMode === "remaining"
            ? t("quota.remainingPercent", { pct: formatQuotaSharePercent(row.percent, { mode: "remaining" }) ?? 0 })
            : t("quota.usedPercent", { pct: Math.round(row.percent) })}
          {row.creditPair && <span className="kiro-credit-pair">
            {" · "}{row.creditPair.used.toLocaleString(locale, { maximumFractionDigits: 4 })}
            {" / "}{row.creditPair.limit.toLocaleString(locale, { maximumFractionDigits: 4 })}
            {" "}{t("quotaSummary.credits")}
          </span>}
        </span>
      </div>
      {exhausted && (
        <div className="quota-stacked-limit-reached" role="status">
          <IconAlert width={12} height={12} aria-hidden="true" />
          {t("quota.limitReached")}
        </div>
      )}
    </div>
  );
}

/** Normalize seconds-or-milliseconds epochs and reject values outside JavaScript Date's range. */
function resetDate(resetAt: number | undefined): { date: Date; ms: number } | null {
  const ms = normalizeResetEpochMs(resetAt);
  if (ms === null) return null;
  return { date: new Date(ms), ms };
}

function formatResetAt(resetAt: number | undefined, t: TFn, locale: Locale): { day: string; time: string } {
  const normalized = resetDate(resetAt);
  if (!normalized) return { day: "", time: "" };
  const { date } = normalized;
  const now = new Date();
  const tag = bcp47(locale);
  const time = new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  const isToday = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (isToday) return { day: t("codexAuth.today"), time };
  const day = new Intl.DateTimeFormat(tag, { day: "numeric", month: "short" }).format(date);
  return { day, time };
}

/** Future-facing reset copy: today/tomorrow when close; include year when not this year. */
export function formatResetFuture(
  resetAt: number | undefined,
  t: TFn,
  locale: Locale = "en",
  now = Date.now(),
): string {
  const normalized = resetDate(resetAt);
  if (!normalized) return "";
  const { date, ms } = normalized;
  const tag = bcp47(locale);
  const time = new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  const nowDate = new Date(now);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);

  if (dayDiff === 1) {
    return t("quota.resetsTomorrow", { time });
  }

  const includeYear = date.getFullYear() !== nowDate.getFullYear();
  const dateStr = new Intl.DateTimeFormat(tag, {
    day: "numeric",
    month: "short",
    ...(includeYear ? { year: "numeric" as const } : {}),
  }).format(date);

  if (ms <= now) {
    return t("quota.resetsAt", { date: dateStr, time, when: `${dateStr}, ${time}` });
  }

  // Close resets read as a precise countdown ("2 Std. 59 Min."), never a rounded hour. The
  // window is unchanged: under an hour, or under about twelve hours on the same day.
  const minutes = Math.round((ms - now) / 60_000);
  const remaining = formatRemainingTime(ms, tag, now);
  if (remaining && (minutes < 60 || (Math.round(minutes / 60) < 12 && dayDiff === 0))) {
    return t("quota.resetsIn", { time: remaining });
  }
  if (dayDiff === 0) return t("quota.resetsToday", { time });

  return t("quota.resetsAt", { date: dateStr, time, when: `${dateStr}, ${time}` });
}
