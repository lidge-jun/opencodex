import type { CSSProperties } from "react";
import { useT } from "../../i18n/translation-context";
import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import {
  bcp47ForLocale,
  classifyQuotaTier,
  formatCompactCountdown,
  formatCountdownHms,
  remainingPercentFromUsed,
  formatResetClockTime,
  isModelQuotaWindow,
  normalizeResetEpochMs,
  type UnifiedQuotaWindowView,
} from "../../quota/unified-model";
import { useQuotaClock } from "../../quota/use-quota-clock";
import "./unified-quota.css";

interface QuotaBarRowProps {
  window: UnifiedQuotaWindowView;
  /** Current clock epoch ms (from shared `useQuotaClock`). */
  now?: number;
  /** Render live HH:MM:SS countdown instead of compact countdown (e.g. Muse MSP). */
  preciseCountdown?: boolean;
  /** Layout variant: `"card"` (default stacked card row) or `"table"` (compact account table cell). */
  variant?: "card" | "table";
  resetLabelOverride?: string;
  className?: string;
}

export function QuotaBarRow({
  window: win,
  now: overrideNow,
  preciseCountdown = false,
  variant = "card",
  resetLabelOverride,
  className,
}: QuotaBarRowProps) {
  const { locale, copy } = useUnifiedQuotaCopy();
  const t = useT();
  const now = useQuotaClock({
    tickMs: preciseCountdown ? 1000 : 30_000,
    enabled: overrideNow === undefined && win.resetAt !== undefined,
    overrideNow,
  });
  const label = win.displayLabel ?? win.label;
  const title = isModelQuotaWindow(win) ? `${t("pws.col.model")} · ${label}` : label;
  const resetMs = normalizeResetEpochMs(win.resetAt);

  let resetLabel = resetLabelOverride ?? "";
  if (resetLabelOverride === undefined && resetMs !== null) {
    if (preciseCountdown) {
      resetLabel = formatCountdownHms(resetMs, now);
    } else if (resetMs > now) {
      const compact = formatCompactCountdown(resetMs, now, locale);
      resetLabel = compact
        ? copy("resetsIn", { time: compact })
        : copy("resetsAtClock", { time: formatResetClockTime(resetMs, locale) });
    } else {
      resetLabel = copy("resetsAtClock", { time: formatResetClockTime(resetMs, locale) });
    }
  }

  const share = remainingPercentFromUsed(win.usedPercent);
  if (win.unknownBudget || share === null) {
    return (
      <div className={`uq-row${className ? ` ${className}` : ""}`} data-quota-tier="unknown">
        <div className="uq-row-head">
          <span className="uq-row-label-wrap">
            <span className="uq-row-label">{title}</span>
          </span>
          {resetLabel && <span className="uq-row-reset">{resetLabel}</span>}
        </div>
        <span className="uq-row-value uq-row-value--unknown">{copy("unknownBudget")}</span>
      </div>
    );
  }

  const tier = classifyQuotaTier(win.usedPercent);
  const shareText = t("quota.remainingPercent", { pct: share });
  const scale = share / 100;
  if (variant === "table") {
    return (
      <div
        className={`aqt-bar${className ? ` ${className}` : ""}`}
        data-quota-tier={tier}
        title={resetMs === null ? undefined : new Date(resetMs).toLocaleString()}
      >
        <span className="aqt-bar-label">{title}</span>
        <div
          className="bar"
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={share}
          aria-valuetext={shareText}
        >
          <div className={`bar-fill uq-fill--${tier}`} style={{ "--bar-scale": scale } as CSSProperties} />
        </div>
        <span className={`aqt-bar-value uq-row-value--${tier}`}>{shareText}</span>
        <span className="aqt-bar-reset">{resetLabel}</span>
      </div>
    );
  }

  const localeTag = bcp47ForLocale(locale);
  const creditSummary = win.creditPair
    ? copy("creditsPairSummary", {
        used: win.creditPair.used.toLocaleString(localeTag, { maximumFractionDigits: 4 }),
        limit: win.creditPair.limit.toLocaleString(localeTag, { maximumFractionDigits: 4 }),
      })
    : null;

  return (
    <div className={`uq-row${className ? ` ${className}` : ""}`} data-quota-tier={tier}>
      <div className="uq-row-head">
        <span className="uq-row-label-wrap">
          <span className="uq-row-label">{title}</span>
          {win.notInEffect && <span className="uq-row-meta">{copy("notInEffect")}</span>}
        </span>
        {resetLabel && <span className="uq-row-reset">{resetLabel}</span>}
      </div>
      {win.weeklyAllowancePercent !== undefined && (
        <span className="uq-row-meta">
          {copy("weeklyShare", { pct: Math.round(win.weeklyAllowancePercent) })}
        </span>
      )}
      <div className="uq-row-track-line">
        <div
          className="uq-track"
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={share}
          aria-valuetext={shareText}
        >
          <div
            className={`uq-fill uq-fill--${tier}`}
            style={{ "--uq-bar-scale": String(scale) } as CSSProperties}
          />
        </div>
        <span className={`uq-row-value uq-row-value--${tier}`}>
          {shareText}
        </span>
      </div>
      {creditSummary && <span className="uq-row-meta">{creditSummary}</span>}
    </div>
  );
}

export default QuotaBarRow;
