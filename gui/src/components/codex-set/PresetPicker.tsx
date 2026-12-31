import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/translation-context";
import { PRESETS } from "./presets";

export default function PresetPicker({
  onBlank,
  onPreset,
  disabled,
  presets = PRESETS,
}: {
  onBlank: () => void;
  onPreset: (body: string, title: string) => void;
  disabled: boolean;
  /** Injectable so the empty-list contract is testable without module mocking. */
  presets?: readonly (typeof PRESETS)[number][];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const expanded = open && !disabled;

  useEffect(() => {
    if (!expanded) return;
    const onDown = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [expanded]);

  const choose = (run: () => void) => {
    // Close first: the editor opens over this, and leaving the list expanded
    // behind a modal means it is still there when the modal closes.
    setOpen(false);
    run();
  };

  if (presets.length === 0) {
    return (
      <button
        type="button"
        className="btn btn-sm codex-set-custom__add"
        disabled={disabled}
        onClick={onBlank}
      >
        {t("codexSet.custom.add")}
      </button>
    );
  }

  return (
    <div className="codex-set-preset" ref={rootRef}>
      <button
        type="button"
        className="btn btn-sm codex-set-custom__add"
        aria-expanded={expanded}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        {t("codexSet.custom.add")}
      </button>
      {expanded && (
        <div className="codex-set-preset__menu">
          <button
            type="button"
            className="codex-set-preset__item"
            onClick={() => choose(onBlank)}
          >
            <span className="codex-set-preset__name">{t("codexSet.preset.blank")}</span>
          </button>
          {presets.map(preset => (
            <button
              key={preset.id}
              type="button"
              className="codex-set-preset__item"
              data-preset-id={preset.id}
              onClick={() => choose(() => onPreset(preset.body, t(preset.nameKey)))}
            >
              <span className="codex-set-preset__name">{t(preset.nameKey)}</span>
              <span className="codex-set-preset__desc">{t(preset.descriptionKey)}</span>
              {/*
                Provenance is shown, not buried. These are adaptations, and saying
                so is the difference between crediting a source and implying a copy.
              */}
              <span className="codex-set-preset__provenance">{t(preset.provenanceKey)}</span>
              <span className="codex-set-preset__preview">{preset.body}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
