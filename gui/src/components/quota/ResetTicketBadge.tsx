import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import { IconAlert, IconTicket } from "../../icons";
import "./unified-quota.css";

export interface ResetTicketBadgeProps {
  status: "loading" | "ready" | "error";
  /** Available reset tickets/grants/coupons when status === "ready". */
  count?: number;
  /** Highlight amber when at least one ticket can be redeemed right now. */
  spendable?: boolean;
  /** Optional localized accessible label override. */
  ariaLabel?: string;
  /** Optional data attribute value for provider-specific test selectors. */
  testAttr?: string;
  /** Optional extra data-* attributes forwarded to the rendered badge element. */
  dataAttributes?: Readonly<Record<string, string>>;
  onClick?: () => void;
  className?: string;
}

/**
 * Unified reset-ticket badge shared by Anthropic reset grants, Grok reset coupons,
 * and Codex reset credits. Reserves layout width while loading and never shifts rows.
 */
export function ResetTicketBadge({
  status,
  count = 0,
  spendable = false,
  ariaLabel,
  testAttr,
  dataAttributes,
  onClick,
  className,
}: ResetTicketBadgeProps) {
  const { copy } = useUnifiedQuotaCopy();

  if (status === "loading") {
    return (
      <span
        className={`badge badge-muted codex-ticket-badge-slot uq-ticket-badge${className ? ` ${className}` : ""}`}
        aria-hidden="true"
      >
        <IconTicket width={12} />0
      </span>
    );
  }

  const isError = status === "error";
  const label = ariaLabel
    ?? (isError ? copy("ticketErrorAria") : copy("ticketAvailableAria", { count: String(count) }));
  const toneClass = !isError && spendable ? "badge-amber" : "badge-muted";

  if (!onClick) {
    return (
      <span
        role="img"
        className={`badge ${toneClass} uq-ticket-badge${className ? ` ${className}` : ""}`}
        data-reset-ticket-badge={testAttr ?? (isError ? "error" : String(count))}
        {...dataAttributes}
        aria-label={label}
        title={label}
      >
        <IconTicket width={12} aria-hidden="true" />
        <span aria-hidden="true">{isError ? <IconAlert width={11} /> : count}</span>
        <span className="sr-only">{label}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className={`badge ${toneClass} badge-clickable uq-ticket-badge${className ? ` ${className}` : ""}`}
      data-reset-ticket-badge={testAttr ?? (isError ? "error" : String(count))}
      {...dataAttributes}
      onClick={event => {
        event.stopPropagation();
        onClick();
      }}
      aria-label={label}
      title={label}
    >
      <IconTicket width={12} aria-hidden="true" />
      {isError ? <IconAlert width={11} aria-hidden="true" /> : count}
    </button>
  );
}

export default ResetTicketBadge;
