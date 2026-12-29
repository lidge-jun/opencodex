import type { ReactNode, SVGProps } from "react";
import { useT } from "../../i18n/shared";
import { Tooltip } from "../../ui";

export function QuestionIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M9.6 9.3a2.5 2.5 0 0 1 4.85.85c0 1.65-2.45 2.2-2.45 3.6" />
      <path d="M12 17h.01" />
    </svg>
  );
}

/**
 * A focusable "?" trigger that shows a short explanation on hover or focus.
 * Keeps a 24px minimum target size (WCAG 2.2 SC 2.5.8) and high-contrast focus ring.
 */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const t = useT();
  return (
    <span className="inline-flex shrink-0 items-center text-fg-subtle transition-colors hover:text-fg-muted">
      <Tooltip content={children}
        side="bottom"
        maxWidth={380}
        triggerClassName="size-6 items-center justify-center rounded-[6px] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-highlight"
        triggerStyle={{ display: "inline-flex" }}
      >
        <QuestionIcon width={15} height={15} aria-hidden="true" />
        <span className="sr-only">{t("subagentsV2.moreAbout", { label })}</span>
      </Tooltip>
    </span>
  );
}
