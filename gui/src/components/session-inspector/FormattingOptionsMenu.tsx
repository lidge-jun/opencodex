import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "../../i18n/translation-context";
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
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    setPopoverStyle(undefined);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  // Clamp popover inside viewport at all mobile/tablet widths regardless of header wrap line.
  useLayoutEffect(() => {
    if (!open) return;
    const update = (event?: Event) => {
      if (event?.type === "scroll" && popoverRef.current?.contains(event.target as Node)) return;
      const btn = triggerRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const pad = 16;
      const width = Math.min(310, Math.max(220, window.innerWidth - pad * 2));
      const left = Math.max(pad, Math.min(rect.right - width, window.innerWidth - width - pad));
      const top = Math.max(pad, Math.min(rect.bottom + 6, Math.max(pad, window.innerHeight - 220)));
      const maxHeight = Math.max(160, window.innerHeight - top - pad);
      setPopoverStyle(prev => {
        if (prev?.top === top && prev?.left === left && prev?.width === width && prev?.maxHeight === maxHeight) return prev;
        return { position: "fixed", top, left, right: "auto", width, maxHeight, overflowY: "auto" };
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  const activeCount = Number(options.markdown) + Number(options.syntaxHighlight) + Number(options.xmlTags);
  const allOff = activeCount === 0;
  const allOn = activeCount === 3;

  return (
    <div ref={rootRef} className="si-format-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={quietButton}
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
      >
        <IconCode className="size-3.5" aria-hidden />
        <span>{t("sessions.formattingButton")}</span>
        <span className="si-format-count" aria-hidden>{activeCount}/3</span>
      </button>

      {open && (
        <div ref={popoverRef} id={menuId} className="si-format-popover" role="dialog" aria-label={t("sessions.formattingTitle")} style={popoverStyle}>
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
