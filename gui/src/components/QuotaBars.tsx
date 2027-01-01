import { Fragment, type CSSProperties, type ReactNode } from "react";
import type { Locale, TFn } from "../i18n/translation-context";
import { useI18n } from "../i18n/translation-context";
import { IconAlert } from "../icons";
import type { AccountQuota } from "../codex-quota-scoring";
import { classifyQuotaTier, remainingPercentFromUsed } from "../quota/unified-model";
import {
  buildQuotaRows, formatObservedAge, formatResetAt, formatResetFuture, isCustomQuotaWindowIncomplete,
  SUBSCRIPTION_CREDITS_LABEL, type QuotaBarRow, type QuotaWindowKey,
} from "../quota/bar-model";
import "./quota/unified-quota.css";

function quotaMeter(percent: number, t: TFn) {
  const left = remainingPercentFromUsed(percent);
  if (left === null) return null;
  const tier = classifyQuotaTier(percent);
  return {
    left, tier, warn: tier !== "normal", exhausted: tier === "exhausted",
    text: t("quota.remainingPercent", { pct: left }),
  };
}

function Meter({ label, value, className = "bar", title }: {
  label: string; value: NonNullable<ReturnType<typeof quotaMeter>>; className?: string; title?: string;
}) {
  return (
    <div className={className} title={title} role="progressbar" aria-label={label}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={value.left} aria-valuetext={value.text}>
      <div className={`bar-fill uq-fill--${value.tier}`} style={{ "--bar-scale": value.left / 100 } as CSSProperties} />
    </div>
  );
}

export default function QuotaBars({
  quota,
  plan,
  t,
  className,
  layout = "compact",
  pending = false,
  incompleteWindowKeys,
  incompleteCustomWindowLabels,
  observedAt,
  afterWeekly,
}: {
  quota: AccountQuota | null;
  plan?: string | null;
  t: TFn;
  className?: string;
  /** compact = one-line rows; stacked = overview cards with clear reset copy */
  layout?: "compact" | "stacked";
  pending?: boolean;
  /** Optional overview-only coverage status. Other quota surfaces remain unchanged when omitted. */
  incompleteWindowKeys?: ReadonlySet<QuotaWindowKey>;
  incompleteCustomWindowLabels?: ReadonlySet<string>;
  observedAt?: number;
  /** Compact-only slot after Week, or after the last row when Week is absent. */
  afterWeekly?: ReactNode;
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
    <div className={`codex-account-quota-slot quota-compact quota-compact--remaining${className ? ` ${className}` : ""}`}>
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

function QuotaRow({ credits, hint, label, percent, resetAt, t, locale }: {
  credits?: boolean;
  /** Extra context for the label tooltip, such as a model family's weekly share. */
  hint?: string;
  label: string;
  percent: number;
  resetAt?: number;
  t: TFn;
  locale: Locale;
}) {
  const meter = quotaMeter(percent, t);
  if (!meter) return null;
  const { warn, exhausted } = meter;
  const reset = formatResetAt(resetAt, t, locale);
  const resetTitle = reset.day || reset.time
    ? `${t("codexAuth.resets")} ${reset.day} ${reset.time}`.replace(/\s+/g, " ").trim()
    : undefined;
  const hasReset = reset.day !== "" || reset.time !== "";
  return (
    <div className={`quota-row${credits ? " quota-row--credits" : ""}${warn ? " quota-row--warn" : ""}${exhausted ? " quota-row--exhausted" : ""}`}>
      <span className="quota-label" title={[hint, resetTitle].filter(Boolean).join(" · ") || undefined}>{label}</span>
      <span className="quota-reset-label">{hasReset ? t("codexAuth.resets") : ""}</span>
      <span className="quota-reset-day">{reset.day}</span>
      <span className="quota-reset-time">{reset.time}</span>
      <Meter label={label} value={meter} title={resetTitle} />
      <span
        className={`quota-val uq-row-value--${meter.tier}${warn ? " quota-val--warn" : ""}`}
        title={exhausted ? t("quota.limitReached") : resetTitle}
      >
        {warn && <IconAlert width={12} height={12} aria-hidden="true" />}
        {meter.text}
        {exhausted ? ` · ${t("quota.limitReached")}` : ""}
      </span>
    </div>
  );
}

function StackedQuotaRow({ row, t, locale, incomplete }: {
  row: QuotaBarRow;
  t: TFn;
  locale: Locale;
  incomplete: boolean;
}) {
  const meter = quotaMeter(row.percent, t);
  if (!meter) return null;
  const { warn, exhausted } = meter;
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
        <Meter className="bar quota-stacked-bar" label={row.displayLabel ?? row.limitLabel} value={meter} />
        <span className={`quota-stacked-used uq-row-value--${meter.tier}${warn ? " quota-stacked-used--warn" : ""}`}
          data-full-label={t("quota.remainingPercent", { pct: 100 })}>
          {meter.text}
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
