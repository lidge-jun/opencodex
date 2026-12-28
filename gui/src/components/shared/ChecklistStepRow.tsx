import { IconCheck } from "../../icons";
import { Button } from "../ui-v2/button";
import { StatusPill } from "./StatusPill";
import { cn } from "@/lib/utils";

export interface ChecklistStepItem {
  key: string;
  title: string;
  hint: string;
  /** undefined while the source has not answered: neither done nor to do yet. */
  done: boolean | undefined;
  showHint?: boolean;
  onOpen: () => void;
}

/**
 * Accessible progress bar shared by Home Getting Started and Setup Hub checklists.
 */
export function ChecklistProgressBar({
  labelledBy,
  doneCount,
  total,
  pending,
  heightClass = "h-1.5",
}: {
  labelledBy: string;
  doneCount: number;
  total: number;
  pending: boolean;
  heightClass?: string;
}) {
  return (
    <div
      className={cn(heightClass, "overflow-hidden rounded-full bg-surface-2")}
      role="progressbar"
      aria-labelledby={labelledBy}
      aria-valuemin={0}
      aria-valuemax={total}
      {...(pending ? {} : { "aria-valuenow": doneCount })}
    >
      {!pending && (
        <div
          className="h-full origin-left rounded-full bg-accent transition-transform duration-[600ms] ease-soft"
          style={{ transform: `scaleX(${total > 0 ? doneCount / total : 0})` }}
        />
      )}
    </div>
  );
}

/**
 * Unified checklist row for Home (`compact` whole-row button) and SetupHub (`detailed`
 * ruled row with status pill and action button). Preserves `li[data-step]` and full
 * keyboard + screen-reader completion semantics (never color/strikethrough only).
 */
export function ChecklistStepRow({
  step,
  index,
  current,
  variant,
  openLabel,
  doneLabel,
  todoLabel,
}: {
  step: ChecklistStepItem;
  index: number;
  current: boolean;
  variant: "compact" | "detailed";
  openLabel: string;
  doneLabel: string;
  todoLabel: string;
}) {
  const done = step.done === true;

  if (variant === "compact") {
    return (
      <li data-step={step.key}>
        <button
          type="button"
          onClick={step.onOpen}
          aria-current={current ? "step" : undefined}
          className={cn(
            "group flex w-full cursor-pointer items-center gap-3 rounded-control p-2.5 text-left transition-colors hover:bg-raised",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-highlight",
            current && "bg-raised shadow-sm ring-1 ring-line",
          )}
        >
          <span
            className={cn(
              "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold",
              done ? "bg-success text-on-accent" : current ? "bg-accent text-on-accent" : "bg-surface-2 text-fg-muted",
            )}
            aria-hidden="true"
          >
            {done ? "✓" : index + 1}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={cn("text-[14px] font-medium", done && "text-fg-subtle line-through")}>
              {step.title}
              {step.done !== undefined && (
                <span className="sr-only"> — {done ? doneLabel : todoLabel}</span>
              )}
            </span>
            {(step.done === false || step.showHint) && (
              <span className="text-[13px] text-fg-muted">{step.hint}</span>
            )}
          </span>
          {step.done === false && (
            <span className="text-[13px] font-medium text-highlight opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
              {openLabel} →
            </span>
          )}
        </button>
      </li>
    );
  }

  return (
    <li
      data-step={step.key}
      aria-current={current ? "step" : undefined}
      className={cn("flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5", current && "bg-surface")}
    >
      <span
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-semibold tabular-nums [&_svg]:size-3.5",
          done ? "bg-success-soft text-success" : current ? "bg-accent text-on-accent" : "bg-surface-2 text-fg-muted",
        )}
        aria-hidden="true"
      >
        {done ? <IconCheck strokeWidth={2.5} /> : index + 1}
      </span>
      <span className="flex min-w-0 flex-1 basis-[16rem] flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("text-[14px] leading-5 font-medium", done && "text-fg-muted")}>{step.title}</span>
          {step.done !== undefined && (
            <StatusPill tone={done ? "ok" : "muted"} className="px-1.5 font-medium">
              {done ? doneLabel : todoLabel}
            </StatusPill>
          )}
        </span>
        <span className="text-[13px] leading-5 text-fg-muted">{step.hint}</span>
      </span>
      <Button
        size="sm"
        variant={current ? "primary" : "outline"}
        onClick={step.onOpen}
        aria-label={`${step.title} — ${openLabel}`}
        className="max-sm:ml-11"
      >
        {openLabel}
      </Button>
    </li>
  );
}
