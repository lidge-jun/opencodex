import type { CSSProperties } from "react";
import { useT } from "../../i18n/shared";
import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import {
  bcp47ForLocale,
  classifyQuotaTier,
  formatCompactCountdown,
  formatCountdownHms,
  formatQuotaSharePercent,
  formatResetClockTime,
  isModelQuotaWindow,
  normalizeResetEpochMs,
  unifiedBarWidthPercent,
  type UnifiedQuotaDisplayMode,
  type UnifiedQuotaWindowView,
} from "../../quota/unified-model";
import { useQuotaClock } from "../../quota/use-quota-clock";
import "./unified-quota.css";

export interface QuotaBarRowProps {
  window: UnifiedQuotaWindowView;
  /** Current clock epoch ms (from shared `useQuotaClock`). */
  now?: number;
  /** Whether to show used or remaining percentage. */
  displayMode?: UnifiedQuotaDisplayMode;
  /** Optional custom warn threshold (defaults to unified 70% / 90% 3-tier cutoffs). */
  warnThreshold?: number;
  /** Optional custom critical threshold (defaults to 90%). */
  criticalThreshold?: number;
  /** Render live HH:MM:SS countdown instead of compact countdown (e.g. Muse MSP). */
  preciseCountdown?: boolean;
  /** Layout variant: `"card"` (default stacked card row) or `"table"` (compact account table cell). */
  variant?: "card" | "table";
  /** Optional localized label overrides for table cells (e.g. from caller's `t()`). */
  usedLabelOverride?: string;
  resetLabelOverride?: string;
  className?: string;
}

/**
 * Single normalized quota progress bar row shared across cards, tables, and provider details.
 */
export function QuotaBarRow({
  window: win,
  now: overrideNow,
  displayMode = "used",
  warnThreshold,
  criticalThreshold,
  preciseCountdown = false,
  variant = "card",
  usedLabelOverride,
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

  if (variant === "table" && win.usedPercent !== undefined) {
    const tier = classifyQuotaTier(win.usedPercent, { warnThreshold, criticalThreshold });
    const share = formatQuotaSharePercent(win.usedPercent, { mode: displayMode }) ?? 0;
    const barTone = tier === "warn" || tier === "critical" || tier === "exhausted" ? "bar-warn" : "bar-green";
    const scale = share / 100;
    const shareText = usedLabelOverride
      ?? copy(displayMode === "remaining" ? "remainingPercent" : "usedPercent", { pct: share });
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
          <div className={`bar-fill ${barTone}`} style={{ "--bar-scale": scale } as CSSProperties} />
        </div>
        <span className="aqt-bar-value">{shareText}</span>
        <span className="aqt-bar-reset">{resetLabel}</span>
      </div>
    );
  }

  if (win.unknownBudget || win.usedPercent === undefined) {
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

  const tier = classifyQuotaTier(win.usedPercent, { warnThreshold, criticalThreshold });
  const share = formatQuotaSharePercent(win.usedPercent, { mode: displayMode }) ?? 0;
  const widthPct = unifiedBarWidthPercent(win.usedPercent, displayMode);
  const shareText = usedLabelOverride
    ?? (tier === "exhausted" && displayMode === "remaining"
      ? copy("statusExhausted")
      : copy(displayMode === "remaining" ? "remainingPercent" : "usedPercent", { pct: share }));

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
            style={{ "--uq-bar-scale": String(widthPct / 100) } as CSSProperties}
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
