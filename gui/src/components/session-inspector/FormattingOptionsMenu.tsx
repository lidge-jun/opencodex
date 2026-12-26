import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n/shared";
import { IconCode } from "../../icons";
import { Switch } from "../../ui";
import { quietButton } from "../v2-logs/classes";
import { DEFAULT_SESSION_FORMATTING, type SessionFormattingOptions } from "./formatting";

interface FormattingOptionsMenuProps {
  options: SessionFormattingOptions;
  onChange: (patch: Partial<SessionFormattingOptions>) => void;
}

export function FormattingOptionsMenu({ options, onChange }: FormattingOptionsMenuProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const activeCount = Number(options.markdown) + Number(options.syntaxHighlight) + Number(options.xmlTags);
  const allOff = activeCount === 0;
  const allOn = activeCount === 3;

  return (
    <div ref={rootRef} className="si-format-menu-wrap">
      <button
        type="button"
        className={quietButton}
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen(prev => !prev)}
      >
        <IconCode className="size-3.5" aria-hidden />
        <span>{t("sessions.formattingButton")}</span>
        <span className="si-format-count" aria-hidden>{activeCount}/3</span>
      </button>

      {open && (
        <div id={menuId} className="si-format-popover" role="dialog" aria-label={t("sessions.formattingTitle")}>
          <div className="si-format-popover-head">
            <span className="text-[12.5px] font-semibold text-fg">{t("sessions.formattingTitle")}</span>
            <button
              type="button"
              className="si-mini-btn"
              onClick={() =>
                onChange(
                  allOn
                    ? { markdown: false, syntaxHighlight: false, xmlTags: false }
                    : { ...DEFAULT_SESSION_FORMATTING },
                )
              }
            >
              {allOn ? t("sessions.formattingRawAll") : allOff ? t("sessions.formattingEnableAll") : t("sessions.formattingReset")}
            </button>
          </div>

          <div className="si-format-rows">
            <div className="si-format-row">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-fg">{t("sessions.formatMarkdown")}</div>
                <div className="text-[11px] leading-4 text-fg-subtle">{t("sessions.formatMarkdownHint")}</div>
              </div>
              <Switch
                on={options.markdown}
                label={t("sessions.formatMarkdown")}
                onClick={() => onChange({ markdown: !options.markdown })}
              />
            </div>

            <div className="si-format-row">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-fg">{t("sessions.formatSyntax")}</div>
                <div className="text-[11px] leading-4 text-fg-subtle">{t("sessions.formatSyntaxHint")}</div>
              </div>
              <Switch
                on={options.syntaxHighlight}
                label={t("sessions.formatSyntax")}
                onClick={() => onChange({ syntaxHighlight: !options.syntaxHighlight })}
              />
            </div>

            <div className="si-format-row">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-fg">{t("sessions.formatXmlTags")}</div>
                <div className="text-[11px] leading-4 text-fg-subtle">{t("sessions.formatXmlTagsHint")}</div>
              </div>
              <Switch
                on={options.xmlTags}
                label={t("sessions.formatXmlTags")}
                onClick={() => onChange({ xmlTags: !options.xmlTags })}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
