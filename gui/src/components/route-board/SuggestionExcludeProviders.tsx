import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n/translation-context";
import { formatProviderDisplayName } from "../../provider-icons";
import { ProviderBadge } from "../shared/ProviderBadge";

export function SuggestionExcludeProviders({
  providers,
  excluded,
  onChange,
}: {
  /** Provider names that can be left out, in display order. */
  providers: readonly string[];
  excluded: readonly string[];
  onChange: (provider: string, excluded: boolean) => Promise<boolean>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const node = rootRef.current;
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus();
      }
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, [open]);
  // An excluded provider that was since removed still lists, so it can be restored.
  const known = new Set(providers);
  const excludedNames = new Set(excluded);
  const names = [...providers, ...excluded.filter((name) => !known.has(name))];
  const label = (name: string) => formatProviderDisplayName(name, t);

  const toggle = async (name: string, exclude: boolean) => {
    setBusy(true);
    setFailed(false);
    const ok = await onChange(name, exclude);
    setBusy(false);
    if (!ok) setFailed(true);
  };

  return (
    <div ref={rootRef} className="rb-suggest-exclude">
      <button
        ref={toggleRef}
        type="button"
        className="btn btn-ghost btn-sm rb-suggest-exclude-toggle"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        {excluded.length > 0
          ? t("comboSuggest.exclude.active", { names: excluded.map(label).join(", ") })
          : t("comboSuggest.exclude.button")}
      </button>
      {open && (
        <fieldset id={panelId} className="rb-suggest-exclude-panel" disabled={busy}>
          <legend>{t("comboSuggest.exclude.head")}</legend>
          <p className="rb-suggest-hint">{t("comboSuggest.exclude.hint")}</p>
          <ul>
            {names.map((name) => {
              const on = excludedNames.has(name);
              return (
                <li key={name}>
                  <label>
                    <input type="checkbox" checked={on} onChange={(event) => void toggle(name, event.target.checked)} />
                    <ProviderBadge provider={name} size={16} />
                  </label>
                </li>
              );
            })}
          </ul>
          {failed && <p className="rb-row-message" role="alert">{t("comboSuggest.exclude.saveFailed")}</p>}
        </fieldset>
      )}
    </div>
  );
}
