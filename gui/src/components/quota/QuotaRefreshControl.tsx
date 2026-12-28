import { useState } from "react";
import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import { IconRefresh } from "../../icons";
import { formatResetClockTime } from "../../quota/unified-model";
import { useQuotaPollingCadence } from "../../quota/use-quota-clock";
import "./unified-quota.css";

export interface QuotaRefreshControlProps {
  /** Async forced refresh callback; status updates only after the returned promise settles. */
  onRefresh?: () => Promise<boolean>;
  /** Last successful observation/update timestamp (epoch ms). */
  updatedAt?: number;
  /** Optional safety floor in seconds when displaying effective live cadence. */
  cadenceFloorSeconds?: number;
  /** Show the live cadence badge derived from `QuotaLiveRefreshSetting`. */
  showCadence?: boolean;
  /** Disable the button (e.g. unsupported provider). */
  disabled?: boolean;
  /** Optional localized copy overrides for caller-specific wording contracts. */
  labels?: {
    action?: string;
    refreshing?: string;
    succeeded?: string;
    failed?: string;
  };
  className?: string;
}

/**
 * Unified manual refresh trigger + live-cadence readout honoring `QuotaLiveRefreshSetting`.
 * Keeps its `role="status"` live region permanently mounted so assistive technologies reliably
 * announce transitions from idle to settled.
 */
export function QuotaRefreshControl({
  onRefresh,
  updatedAt,
  cadenceFloorSeconds,
  showCadence = true,
  disabled = false,
  labels,
  className,
}: QuotaRefreshControlProps) {
  const { locale, copy } = useUnifiedQuotaCopy();
  const pollMs = useQuotaPollingCadence({ floorSeconds: cadenceFloorSeconds });
  const [refreshing, setRefreshing] = useState(false);
  const [outcome, setOutcome] = useState<boolean | null>(null);

  const handleClick = async () => {
    if (!onRefresh || refreshing || disabled) return;
    setRefreshing(true);
    setOutcome(null);
    try {
      setOutcome(await onRefresh());
    } catch {
      setOutcome(false);
    } finally {
      setRefreshing(false);
    }
  };

  const cadenceText = pollMs !== undefined
    ? copy("liveCadence", { seconds: Math.round(pollMs / 1000) })
    : copy("livePaused");

  const updatedText = typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0
    ? copy("updatedAt", { time: formatResetClockTime(updatedAt, locale) })
    : null;

  const statusText = outcome === null
    ? ""
    : outcome
      ? (labels?.succeeded ?? copy("refreshSucceeded"))
      : (labels?.failed ?? copy("refreshFailed"));

  const statusClass = outcome === null
    ? "sr-only"
    : `uq-refresh-status ${outcome ? "uq-refresh-status--ok pws-status-ok" : "uq-refresh-status--warn pws-status-warn"}`;

  return (
    <div className={`uq-refresh${className ? ` ${className}` : ""}`}>
      {showCadence && (
        <span className="uq-refresh-cadence" data-quota-cadence={pollMs !== undefined ? String(Math.round(pollMs / 1000)) : "off"}>
          {cadenceText}
        </span>
      )}
      {updatedText && <span className="uq-refresh-updated">{updatedText}</span>}
      <span role="status" aria-live="polite" className={statusClass}>
        {statusText}
      </span>
      {onRefresh && (
        <button
          type="button"
          className="btn btn-ghost btn-sm uq-refresh-btn"
          disabled={refreshing || disabled}
          onClick={() => { void handleClick(); }}
        >
          <IconRefresh width={14} height={14} aria-hidden="true" />
          <span>{refreshing ? (labels?.refreshing ?? copy("refreshingAction")) : (labels?.action ?? copy("refreshAction"))}</span>
        </button>
      )}
    </div>
  );
}

export default QuotaRefreshControl;
