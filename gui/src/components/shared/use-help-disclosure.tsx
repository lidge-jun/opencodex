import { useId, useState, type ReactNode } from "react";
import { useT } from "../../i18n/shared";
import { cn } from "@/lib/utils";
import { iconButton } from "./classes";
import { QuestionIcon } from "./HelpDisclosure";

/**
 * A "?" disclosure toggle for longer explanations. The text stays in the document while
 * closed (`hidden`), so it remains discoverable and testable while taking no space until opened.
 */
export function useHelpDisclosure(label: string, options?: { surface?: "panel" | "inset" }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const inset = options?.surface !== "panel";

  const button = (
    <button
      type="button"
      className={cn(
        iconButton,
        inset ? "size-6 text-fg-subtle" : "text-fg-subtle",
        open && "bg-surface-2 text-fg",
      )}
      aria-expanded={open}
      aria-controls={panelId}
      aria-label={t("subagentsV2.moreAbout", { label })}
      onClick={() => setOpen(value => !value)}
    >
      <QuestionIcon aria-hidden="true" />
    </button>
  );

  const panel = (children: ReactNode, className?: string) => (
    <div
      id={panelId}
      hidden={!open}
      className={cn(
        inset
          ? "rounded-[8px] bg-surface-2/60 px-3 py-2.5 text-[13px] leading-5 text-fg-muted [&_p]:m-0 [&_p+p]:mt-2"
          : "ui-v2 rounded-[8px] bg-surface px-3.5 py-3 text-[13px] leading-5 text-fg-muted [&_p]:m-0 [&_p+p]:mt-2",
        className,
      )}
    >
      {children}
    </div>
  );

  return { open, button, panel };
}
