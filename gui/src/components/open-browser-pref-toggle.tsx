import { useId, useState } from "react";
import { useT } from "../i18n/translation-context";
import { readOpenBrowserPref, writeOpenBrowserPref } from "../oauth-open-browser-pref";

export function OpenBrowserPrefToggle({ serverDefault = true }: { serverDefault?: boolean }) {
  const t = useT();
  const id = useId();
  const labelId = useId();
  const hintId = useId();
  const [choice, setChoice] = useState<boolean | undefined>(readOpenBrowserPref);
  const open = choice ?? serverDefault;

  return (
    <label className="open-browser-pref" htmlFor={id}>
      <span className="toggle">
        <input
          id={id}
          type="checkbox"
          role="switch"
          aria-checked={!open}
          aria-labelledby={labelId}
          aria-describedby={hintId}
          checked={!open}
          onChange={e => {
            const next = !e.target.checked;
            setChoice(next);
            writeOpenBrowserPref(next);
          }}
        />
        <span className="slider" aria-hidden="true" />
      </span>
      <span className="open-browser-pref-copy">
        <span id={labelId} className="text-label">{t("prov.dontOpenBrowser")}</span>
        <span id={hintId} className="muted text-label">{t("prov.dontOpenBrowserHint")}</span>
      </span>
    </label>
  );
}
