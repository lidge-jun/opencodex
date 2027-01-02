import { useId, type KeyboardEvent } from "react";
import { useT, type TKey } from "../i18n/translation-context";
import {
  LIMIT_KEYS, limitChanges, limitText, type LimitChanges, type LimitDrafts, type LimitKey, type PersistentView,
} from "./model-persistent-state";

const LIMIT_COPY: Record<LimitKey, { label: TKey; hint: TKey }> = {
  maxContinuations: { label: "models.persistent.continuations", hint: "models.persistent.continuationsHint" },
  budgetSeconds: { label: "models.persistent.minutes", hint: "models.persistent.minutesHint" },
  maxRequests: { label: "models.persistent.calls", hint: "models.persistent.callsHint" },
};

interface PersistentLimitsProps {
  view: PersistentView;
  drafts: LimitDrafts;
  disabled: boolean;
  busy: boolean;
  onDrafts: (drafts: LimitDrafts) => void;
  onSave: (changes: LimitChanges) => void;
}

/** One Save for all three, because each save rewrites the model list that Codex reads. */
export default function ModelPersistentLimits({ view, drafts, disabled, busy, onDrafts, onSave }: PersistentLimitsProps) {
  const t = useT();
  const id = useId();
  const { changes, invalid } = limitChanges(view, drafts);
  const dirty = Object.keys(changes).length > 0;
  const saved = LIMIT_KEYS.filter(key => view.limits[key].value !== view.limits[key].default);
  const save = () => {
    if (view.enabled && dirty && invalid.length === 0) onSave(changes);
  };
  const reset = () => {
    if (view.enabled && saved.length > 0) onSave(Object.fromEntries(saved.map(key => [key, null])));
    else onDrafts({});
  };
  // Without this, Enter would submit the dialog's own form.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    save();
  };

  return (
    <fieldset className="model-persistent-limits" disabled={disabled}>
      <legend className="text-label font-semibold">{t("models.persistent.limits")}</legend>
      {LIMIT_KEYS.map(key => {
        const limit = view.limits[key];
        const wrong = invalid.includes(key);
        const range = { value: limitText(key, limit.default), min: limitText(key, limit.min), max: limitText(key, limit.max) };
        const field = id + key;
        return (
          <div key={key} className="model-persistent-limit">
            <label className="text-label" htmlFor={field}>{t(LIMIT_COPY[key].label)}</label>
            <input
              id={field}
              className="input"
              type="number"
              inputMode="numeric"
              min={range.min}
              max={range.max}
              step={1}
              value={drafts[key] ?? limitText(key, limit.value)}
              readOnly={busy}
              aria-invalid={wrong}
              aria-describedby={field + "-hint"}
              onChange={event => onDrafts({ ...drafts, [key]: event.target.value })}
              onKeyDown={onKeyDown}
            />
            <p id={field + "-hint"} className="muted text-caption">
              {wrong ? <strong className="model-persistent-invalid">{t("models.persistent.limitInvalid", range)}</strong>
                : <><span>{t(LIMIT_COPY[key].hint)}</span> <span>{t("models.persistent.limitRange", range)}</span></>}
            </p>
          </div>
        );
      })}
      <div className="row model-persistent-actions">
        {view.enabled && (
          <button type="button" className="btn btn-primary btn-sm" disabled={!dirty || invalid.length > 0} onClick={save}>
            {t("models.persistent.limitsSave")}
          </button>
        )}
        {(saved.length > 0 || dirty || invalid.length > 0) && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={reset}>{t("models.persistent.limitsReset")}</button>
        )}
        {!view.enabled && dirty && <span className="muted text-caption">{t("models.persistent.limitsWithSwitch")}</span>}
      </div>
    </fieldset>
  );
}
