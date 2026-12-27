import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type StatusPillTone = "ok" | "warn" | "err" | "err-outline" | "info" | "muted";

const V2_TONE_CLASS: Record<StatusPillTone, string> = {
  ok: "bg-success-soft text-success",
  warn: "bg-warning-soft text-warning",
  err: "bg-danger-soft text-danger",
  "err-outline": "bg-transparent text-danger ring-1 ring-inset ring-danger",
  info: "bg-highlight-soft text-highlight",
  muted: "bg-surface-2 text-fg-muted",
};

const LEGACY_TONE_CLASS: Record<StatusPillTone, string> = {
  ok: "badge badge-green",
  warn: "badge badge-amber",
  err: "badge integration-badge--danger",
  "err-outline": "badge integration-badge--danger-outline",
  info: "badge badge-muted",
  muted: "badge badge-muted",
};

interface StatusPillProps {
  tone: StatusPillTone;
  children: ReactNode;
  /**
   * `"v2"` uses Tailwind v2 pill tokens; `"legacy"` emits `.badge` classes so surfaces
   * shared with the classic build and integration selectors stay compatible.
   */
  surface?: "v2" | "legacy";
  id?: string;
  className?: string;
  /** Optional integration state hook (`data-integration-state`). */
  dataState?: string;
  /** Optional extra `data-*` attributes applied directly on the badge element. */
  dataAttrs?: Record<string, string | undefined>;
  /** When provided, renders an interactive `<button>` instead of a `<span>`. */
  onActivate?: () => void;
  title?: string;
  ariaLabel?: string;
  busy?: boolean;
}

export function StatusPill({
  tone,
  children,
  surface = "v2",
  id,
  className,
  dataState,
  dataAttrs,
  onActivate,
  title,
  ariaLabel,
  busy,
}: StatusPillProps) {
  const baseClass = surface === "legacy"
    ? LEGACY_TONE_CLASS[tone]
    : cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] leading-[18px] font-semibold", V2_TONE_CLASS[tone]);

  if (onActivate) {
    return (
      <button
        type="button"
        id={id}
        className={cn(
          baseClass,
          surface === "legacy"
            ? "integration-badge-action"
            : "min-h-6 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-highlight disabled:cursor-progress disabled:opacity-70",
          className,
        )}
        data-integration-state={dataState}
        {...dataAttrs}
        title={title}
        aria-label={ariaLabel}
        onClick={onActivate}
        disabled={busy}
      >
        {children}
      </button>
    );
  }

  return (
    <span
      id={id}
      className={cn(baseClass, className)}
      data-integration-state={dataState}
      {...dataAttrs}
      title={title}
    >
      {children}
    </span>
  );
}
