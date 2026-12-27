import { useUnifiedQuotaCopy, type UnifiedQuotaCopyKey } from "../../i18n/unified-quota-copy";
import type { UnifiedQuotaTier } from "../../quota/unified-model";
import "./unified-quota.css";

export type QuotaStatusPillVariant = UnifiedQuotaTier | "paused" | "reauth" | "observed";

const STATUS_COPY: Record<QuotaStatusPillVariant, UnifiedQuotaCopyKey> = {
  normal: "statusHealthy",
  warn: "statusWarn",
  critical: "statusCritical",
  exhausted: "statusExhausted",
  unknown: "statusUnknown",
  paused: "statusPaused",
  reauth: "statusReauth",
  observed: "statusObserved",
};

function pillToneClass(status: QuotaStatusPillVariant): string {
  switch (status) {
    case "normal": return "uq-pill--normal";
    case "warn":
    case "reauth": return "uq-pill--warn";
    case "critical":
    case "exhausted": return "uq-pill--critical";
    case "paused":
    case "observed": return "uq-pill--muted";
    case "unknown": return "uq-pill--unknown";
  }
}

export interface QuotaStatusPillProps {
  status: QuotaStatusPillVariant;
  /** Optional override text (must already be localized by the caller). */
  text?: string;
  /** Optional tooltip / hover title for the status pill. */
  title?: string;
  className?: string;
}

/** Calm, non-blinking status indicator pill shared by all quota surfaces. */
export function QuotaStatusPill({ status, text, title, className }: QuotaStatusPillProps) {
  const { copy } = useUnifiedQuotaCopy();
  const display = text ?? copy(STATUS_COPY[status]);
  return (
    <span
      className={`uq-pill ${pillToneClass(status)}${className ? ` ${className}` : ""}`}
      data-quota-status={status}
      title={title}
    >
      <span className="uq-pill-dot" aria-hidden="true" />
      <span>{display}</span>
    </span>
  );
}

export default QuotaStatusPill;
