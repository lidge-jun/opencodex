import type { ReactNode } from "react";
import { useT } from "../../i18n/shared";
import { Notice } from "../../ui";
import { cn } from "@/lib/utils";

/**
 * Shared inline failure notice with a retry action. Uses `Notice` + `.btn-ghost.btn-sm`
 * in legacy/classic-safe mode so every surface (Home, Route, Subagents) renders consistent
 * error recovery without duplicating notice+retry wrappers.
 */
export function RetryNotice({
  message,
  onRetry,
  tone = "err",
  retryLabel,
  retryDisabled = false,
  inline = true,
  surface = "notice",
  className,
}: {
  message: ReactNode;
  onRetry: () => void;
  tone?: "err" | "warn";
  retryLabel?: string;
  retryDisabled?: boolean;
  /** When false, renders the retry button directly below the notice (matching cold-fail screens). */
  inline?: boolean;
  /**
   * `"notice"` renders inside `Notice` (`role="status"`). `"inline-alert"` renders a single
   * `role="alert"` container without nesting `.notice-err` (for cards like `.rb-suggest`).
   */
  surface?: "notice" | "inline-alert";
  className?: string;
}) {
  const t = useT();
  const label = retryLabel ?? t("common.retry");
  const button = (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      disabled={retryDisabled}
      onClick={onRetry}
    >
      {label}
    </button>
  );

  if (surface === "inline-alert") {
    return (
      <div className={className} role="alert">
        {message}{" "}{button}
      </div>
    );
  }

  if (!inline) {
    const content = (
      <>
        <Notice tone={tone}>{message}</Notice>
        {button}
      </>
    );
    return className ? <div className={className}>{content}</div> : content;
  }

  const notice = (
    <Notice tone={tone}>
      {message}{" "}{button}
    </Notice>
  );
  return className ? <div className={className}>{notice}</div> : notice;
}

/**
 * Quiet inline empty-state message for lists, cards, and sections.
 */
export function InlineEmptyState({
  children,
  variant = "v2",
  as = "p",
  className,
  role,
}: {
  children: ReactNode;
  variant?: "v2" | "legacy-box" | "legacy-sub";
  as?: "p" | "div" | "li";
  className?: string;
  role?: "status";
}) {
  const classes = variant === "legacy-box"
    ? cn("integration-empty", className)
    : variant === "legacy-sub"
      ? cn("page-sub", className)
      : cn("m-0 text-[14px] text-fg-muted", className);

  if (as === "li") return <li className={classes} role={role}>{children}</li>;
  if (as === "div") return <div className={classes} role={role}>{children}</div>;
  return <p className={classes} role={role}>{children}</p>;
}
