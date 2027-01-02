import { useId } from "react";
import "./model-persistent-section.css";
import { useT } from "../i18n/translation-context";
import { Notice, Select, Switch } from "../ui";
import {
  DEFAULT_EFFORT, persistentBlockText, persistentChoice, persistentEffortLabel, persistentLevelLabel, persistentLimitNote,
  PERSISTENT_AUTH_LABELS, type PersistentView,
} from "./model-persistent-state";
import ModelPersistentLimits from "./ModelPersistentLimits";
import { usePersistentSetting, type PersistentSettingOptions } from "./use-persistent-setting";

interface PersistentEffortProps {
  view: PersistentView;
  chosen: string;
  disabled: boolean;
  onChoose: (effort: string) => void;
}

function PersistentEffort({ view, chosen, disabled, onChoose }: PersistentEffortProps) {
  const t = useT();
  const hintId = useId();
  const noteId = useId();
  const note = persistentLimitNote(view, t);
  const defaultOnly = view.efforts.length === 1 && view.efforts[0]!.effort === DEFAULT_EFFORT;
  return (
    <>
      <div className="model-persistent-effort">
        <span className="text-label">{t("models.persistent.effort")}</span>
        {defaultOnly ? <span className="text-control">{persistentLevelLabel(DEFAULT_EFFORT, t)}</span> : <Select
          value={chosen}
          options={view.efforts.map(entry => ({
            value: entry.effort,
            label: persistentEffortLabel(entry.effort, entry.unavailable, t),
            disabled: entry.unavailable !== undefined,
          }))}
          onChange={onChoose}
          disabled={disabled}
          label={t("models.persistent.effort")}
          describedBy={note ? `${hintId} ${noteId}` : hintId}
          portal={false}
          align="right"
        />}
      </div>
      {note && <p id={noteId} className="text-label">{note}</p>}
      <p id={hintId} className="muted text-label">
        {!defaultOnly ? t("models.persistent.effortHint")
          : t(view.declareLevels ? "models.persistent.defaultDeclare" : "models.persistent.defaultOnly", {
            setting: t("models.customFieldReasoningOverride"),
          })}
      </p>
    </>
  );
}

function PersistentDestination({ destination }: Pick<PersistentView, "destination">) {
  const t = useT();
  return (
    <p className="muted text-label model-persistent-destination">
      {t(destination.headers ? "models.persistent.destinationHeaders" : "models.persistent.destination", {
        url: destination.baseUrl, auth: t(PERSISTENT_AUTH_LABELS[destination.auth]),
      })}
    </p>
  );
}

function PersistentSetting(options: PersistentSettingOptions) {
  const { row, disabled } = options;
  const t = useT();
  const titleId = useId();
  const aboutId = useId();
  const costId = useId();
  const customId = useId();
  const { phase, view, choice, setChoice, drafts, editLimits, typed, feedback, reloadable, reload, write } = usePersistentSetting(options);
  const { chosen, reason } = persistentChoice(view, choice);
  const busy = phase === "loading" || phase === "saving";
  const locked = disabled || phase === "unknown";

  // Right under the controls, so a saved limit is confirmed where it was saved.
  const notices = (
    <>
      {reason && <Notice tone="warn">{persistentBlockText(reason, t)}</Notice>}
      {feedback && (
        <Notice tone={feedback.tone}>
          {t(feedback.key, { model: row.namespaced, level: feedback.level ? persistentLevelLabel(feedback.level, t) : "" })}
        </Notice>
      )}
    </>
  );

  return (
    <section className="model-persistent" aria-labelledby={titleId} aria-busy={busy}>
      <div className="model-persistent-head">
        <h4 id={titleId} className="text-control font-semibold">{t("models.persistent.title")}</h4>
        {view && (
          <Switch
            on={view.enabled}
            onClick={() => void write(!view.enabled, chosen, view.enabled || !typed || Object.keys(typed.changes).length === 0 ? undefined : typed.changes)}
            disabled={locked || (!view.enabled && (reason !== undefined || !!typed?.invalid.length))}
            busy={busy}
            label={t("models.persistent.title")}
            describedBy={[aboutId, costId, ...(view.custom ? [customId] : [])].join(" ")}
          />
        )}
      </div>
      <p id={aboutId} className={view?.review === false ? "text-label" : "muted text-label"}>
        {t(view?.review === false ? "models.persistent.aboutNoReview" : "models.persistent.about")}
      </p>

      {view && (
        <>
          <PersistentEffort view={view} chosen={chosen} disabled={locked} onChoose={value => {
            if (busy || value === chosen) return;
            setChoice(value);
            if (view.enabled) void write(true, value);
          }} />
          <ModelPersistentLimits view={view} drafts={drafts} disabled={locked || reason !== undefined} busy={busy}
            onDrafts={editLimits} onSave={changes => void write(true, chosen, changes)} />
          {notices}
          <p id={costId} className="muted text-label">{t("models.persistent.cost")}</p>
          {view.custom && <p id={customId} className="text-label">{t("models.persistent.customLimits")}</p>}
          <PersistentDestination destination={view.destination} />
          <p className="muted text-label">{t("models.persistent.savesNow")}</p>
        </>
      )}

      {!view && notices}
      {phase === "loading" && !view && <p className="muted text-label" role="status">{t("common.loading")}</p>}
      {reloadable && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>{t("models.settingsReload")}</button>
      )}
    </section>
  );
}

/** Saves apart from Apply, because it confirms extra paid calls at the destination shown here. */
export default function ModelPersistentSection(options: PersistentSettingOptions) {
  const t = useT();
  const mode = options.row.persistentMode;
  if (!mode) return null;
  if (!mode.ineligible) return <PersistentSetting {...options} />;
  return (
    <div className="text-label models-field">
      {t("models.persistent.title")}
      <span className="muted text-caption">
        {t(mode.ineligible === "model" ? "models.persistent.ineligible.model" : "models.persistent.ineligible.connection")}
      </span>
    </div>
  );
}
