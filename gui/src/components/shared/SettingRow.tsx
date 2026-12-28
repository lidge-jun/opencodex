import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SettingRowProps {
  label: ReactNode;
  hint?: ReactNode;
  hintId?: string;
  help?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
  className?: string;
  controlsClassName?: string;
  /**
   * When `false` on `variant="legacy"`, renders `control` as a direct child of
   * `.setting-row` rather than wrapping it in `.setting-controls` (matches pre-cutover
   * Switch/SettingToggle rows so mobile CSS never forces switches onto a full-width line).
   */
  wrapControl?: boolean;
  /**
   * `"v2"` uses the Tailwind settings-form row layout; `"legacy"` emits `.setting-row` /
   * `.setting-label` / `.setting-controls` so classic-shared surfaces keep identical styling
   * and test selectors.
   */
  variant?: "v2" | "legacy";
}

/**
 * Shared setting row: plain label and optional hint/help on the left, control on the right,
 * and optional detail/feedback content underneath.
 */
export function SettingRow({
  label,
  hint,
  hintId,
  help,
  control,
  children,
  className,
  controlsClassName,
  wrapControl = true,
  variant = "v2",
}: SettingRowProps) {
  if (variant === "legacy") {
    return (
      <div className={cn("setting-row", className)}>
        <div className="setting-label">
          <span className="title">{label}{help}</span>
          {hint && <span className="desc" id={hintId}>{hint}</span>}
          {children}
        </div>
        {control !== undefined && (
          wrapControl
            ? <div className={cn("setting-controls", controlsClassName)}>{control}</div>
            : control
        )}
      </div>
    );
  }

  return (
    <div className={cn("flex min-w-0 flex-col gap-2 px-4 py-3.5", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-[min(100%,12rem)] flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-1.5 text-[14px] leading-5 font-medium text-fg">
            {label}
            {help}
          </span>
          {hint && (
            <span id={hintId} className="text-[13px] leading-5 text-fg-muted">
              {hint}
            </span>
          )}
        </div>
        {control !== undefined && (
          <div className={cn("flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2", controlsClassName)}>
            {control}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}
