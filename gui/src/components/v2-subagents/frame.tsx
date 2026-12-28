/*
 * v2 building blocks for the Subagents page, after the React Bits Application UI settings
 * forms (`settings-form-1`, `settings-form-3`) and the editable plan list (`agent-plan-2`):
 * a quiet panel with a head, an inset body of ruled rows, and an optional foot for status
 * and actions. Explanations stay one line; the rest opens from a "?" next to the title.
 */
import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

interface FrameProps {
  id?: string;
  title: ReactNode;
  /** One line under the title. Longer text goes behind `help`. */
  lede?: ReactNode;
  /** Items beside the title: a count, a "?" button. */
  meta?: ReactNode;
  /** Controls on the right of the head. */
  actions?: ReactNode;
  /** Opened "?" panel, rendered under the head. */
  below?: ReactNode;
  children?: ReactNode;
  className?: string;
  headClassName?: string;
  busy?: boolean;
}

/** Panel with a head; children are the inset body and an optional foot. */
export function Frame({ id, title, lede, meta, actions, below, children, className, headClassName, busy }: FrameProps) {
  const titleId = useId();
  return (
    <section
      id={id}
      aria-labelledby={titleId}
      aria-busy={busy}
      className={cn("flex min-w-0 scroll-mt-[72px] flex-col rounded-[12px] bg-surface ring-1 ring-inset ring-line", className)}
    >
      <div className={cn("flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 px-4 pt-3.5 pb-3", headClassName)}>
        <div className="flex min-w-[min(100%,15rem)] flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <h3 id={titleId} className="m-0 truncate text-[14px] leading-5 font-semibold text-fg">{title}</h3>
            {meta}
          </div>
          {lede && <p className="m-0 text-[13px] leading-5 text-fg-muted">{lede}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2 max-sm:w-full">{actions}</div>}
      </div>
      {below && <div className="px-4 pb-3">{below}</div>}
      {children}
    </section>
  );
}

/** The inset body: a raised sheet one pixel in from the panel, rows ruled by hairlines. */
export function FrameBody({ children, className, as: Tag = "div" }: { children: ReactNode; className?: string; as?: "div" | "ol" | "ul" }) {
  return (
    <Tag
      className={cn(
        "m-1 mt-0 flex min-w-0 list-none flex-col divide-y divide-line overflow-hidden rounded-[8px] bg-raised p-0 shadow-sm ring-1 ring-line",
        "[&:has(+*)]:mb-0",
        className,
      )}
    >
      {children}
    </Tag>
  );
}

/** Status on the left, actions on the right. */
export function FrameFoot({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 text-[13px] text-fg-muted", className)}>
      {children}
    </div>
  );
}

/** Small neutral count pill beside a title. */
export function CountPill({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-full bg-surface-2 px-2 py-0.5 font-mono text-[11px] font-medium text-fg-muted tabular-nums">{children}</span>
  );
}
