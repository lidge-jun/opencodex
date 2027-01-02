import type { ReactNode } from "react";
import { StatusPill, type StatusPillTone } from "@/components/shared/StatusPill";
import { Button } from "@/components/ui-v2/button";
import { card, cardHint, cardTitle } from "@/components/v2-logs/classes";
import { Notice } from "../../ui";
import type { TFn } from "../../i18n/translation-context";
import type { CardState } from "./runtime-types";

interface EngineCardShellProps {
  title: string;
  description: string;
  state: CardState;
  badge?: { tone: StatusPillTone; label: string };
  icon?: ReactNode;
  footer?: ReactNode;
  onRetry?: () => void;
  t: TFn;
  children: ReactNode;
}

export function EngineCardShell({
  title,
  description,
  state,
  badge,
  icon,
  footer,
  onRetry,
  t,
  children,
}: EngineCardShellProps) {
  const pill = badge ?? (
    state === "loading" ? { tone: "muted" as const, label: t("engineV2.badgeLoading") }
      : state === "error" ? { tone: "err" as const, label: t("engineV2.badgeError") }
      : state === "unknown" ? { tone: "muted" as const, label: t("engineV2.badgeUnknown") }
      : { tone: "ok" as const, label: t("engineV2.badgeOk") }
  );

  return (
    <section className={card} aria-busy={state === "loading" || undefined}>
      <header className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          {icon && (
            <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-control bg-raised text-fg ring-1 ring-line [&_svg]:size-4">
              {icon}
            </span>
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            <h3 className={cardTitle}>{title}</h3>
            <p className={cardHint}>{description}</p>
          </div>
        </div>
        <StatusPill tone={pill.tone} className="shrink-0">{pill.label}</StatusPill>
      </header>

      {state === "loading" ? (
        <div className="flex flex-col gap-2 py-2" role="status" aria-live="polite">
          <span className="text-[13px] text-fg-muted">{t("engineV2.stateLoading")}</span>
          <div className="h-3 w-3/4 rounded bg-surface-2" aria-hidden="true" />
          <div className="h-3 w-1/2 rounded bg-surface-2" aria-hidden="true" />
        </div>
      ) : state === "error" ? (
        <div className="flex flex-col gap-3">
          <Notice tone="err" role="alert">{t("engineV2.stateError")}</Notice>
          {onRetry && (
            <div className="flex justify-start">
              <Button size="sm" variant="outline" onClick={onRetry}>{t("common.retry")}</Button>
            </div>
          )}
        </div>
      ) : state === "unknown" ? (
        <Notice tone="warn">{t("engineV2.stateUnknown")}</Notice>
      ) : (
        <div className="flex flex-col gap-3">{children}</div>
      )}

      {footer && <footer className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">{footer}</footer>}
    </section>
  );
}

export function MetricRow({
  label,
  value,
  mono = false,
  title,
}: {
  label: string;
  value: ReactNode;
  mono?: boolean;
  title?: string;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line/60 py-1.5 last:border-b-0">
      <dt className="text-[12.5px] text-fg-muted">{label}</dt>
      <dd className={mono ? "m-0 font-mono text-[12.5px] text-fg tabular-nums" : "m-0 text-[13px] font-medium text-fg"} title={title}>
        {value}
      </dd>
    </div>
  );
}
