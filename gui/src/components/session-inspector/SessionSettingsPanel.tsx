import { useState } from "react";
import { useI18n } from "../../i18n/translation-context";
import { Switch } from "../../ui";
import { IconTrash } from "../../icons";
import { card, cardHint, cardTitle, fieldControl, fieldLabel, quietButton } from "../v2-logs/classes";
import { formatBytesCompact, type SessionInspectorSettings, type SessionInspectorSettingsState } from "./api";

interface SessionSettingsPanelProps {
  state: SessionInspectorSettingsState;
  busy: boolean;
  retryClear?: boolean;
  onUpdate: (patch: Partial<SessionInspectorSettings>) => void;
  onClearAll: () => void;
}

export function SessionSettingsPanel({ state, busy, retryClear, onUpdate, onClearAll }: SessionSettingsPanelProps) {
  const { t } = useI18n();
  const { settings } = state;
  // Only proxies reporting snapshot presence can clear files outside the loaded list.
  const canClear = state.sessionCount > 0 ||
    (typeof state.hasStoredSnapshots === "boolean" && (state.hasStoredSnapshots || retryClear));
  const [maxSessionsDraft, setMaxSessionsDraft] = useState(String(settings.maxSessions));
  const [maxTurnsDraft, setMaxTurnsDraft] = useState(String(settings.maxTurnsPerSession));
  const [maxDiskDraft, setMaxDiskDraft] = useState(String(settings.maxDiskMb));

  const commitLimits = () => {
    const nextSessions = Number(maxSessionsDraft);
    const nextTurns = Number(maxTurnsDraft);
    const nextDisk = Number(maxDiskDraft);
    const patch: Partial<SessionInspectorSettings> = {};
    if (Number.isFinite(nextSessions) && nextSessions !== settings.maxSessions) patch.maxSessions = nextSessions;
    if (Number.isFinite(nextTurns) && nextTurns !== settings.maxTurnsPerSession) patch.maxTurnsPerSession = nextTurns;
    if (Number.isFinite(nextDisk) && nextDisk !== settings.maxDiskMb) patch.maxDiskMb = nextDisk;
    if (Object.keys(patch).length > 0) onUpdate(patch);
  };

  return (
    <section className={card} aria-labelledby="si-settings-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1">
          <h3 id="si-settings-heading" className={cardTitle}>{t("sessions.settingsTitle")}</h3>
          <p className={cardHint}>{t("sessions.settingsSubtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-fg-subtle tabular-nums">
            {t("sessions.storageSummary", {
              sessions: state.sessionCount,
              size: formatBytesCompact(state.storageBytes),
            })}
          </span>
          <button
            type="button"
            className={quietButton}
            disabled={busy || !canClear}
            onClick={onClearAll}
          >
            <IconTrash />
            <span>{t("sessions.clearAll")}</span>
          </button>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        <div className="flex min-w-0 items-center gap-3 rounded-[10px] bg-bg px-3 py-2.5 ring-1 ring-inset ring-line">
          <Switch
            on={state.effectiveEnabled}
            disabled={busy || state.envForced}
            label={t("sessions.settingCapture")}
            onClick={() => onUpdate({ enabled: !settings.enabled })}
          />
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">{t("sessions.settingCapture")}</div>
            <div className="text-[11.5px] text-fg-subtle">
              {state.envForced ? t("sessions.settingEnvForced") : t("sessions.settingCaptureHint")}
            </div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-3 rounded-[10px] bg-bg px-3 py-2.5 ring-1 ring-inset ring-line">
          <Switch
            on={settings.persistToDisk}
            disabled={busy}
            label={t("sessions.settingPersist")}
            onClick={() => onUpdate({ persistToDisk: !settings.persistToDisk })}
          />
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">{t("sessions.settingPersist")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("sessions.settingPersistHint")}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-3 rounded-[10px] bg-bg px-3 py-2.5 ring-1 ring-inset ring-line">
          <Switch
            on={settings.redactSecrets}
            disabled={busy}
            label={t("sessions.settingRedact")}
            onClick={() => onUpdate({ redactSecrets: !settings.redactSecrets })}
          />
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">{t("sessions.settingRedact")}</div>
            <div className="text-[11.5px] text-fg-subtle">{t("sessions.settingRedactHint")}</div>
          </div>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className={fieldLabel}>
          <span>{t("sessions.settingMaxSessions")}</span>
          <input
            type="number"
            min={5}
            max={500}
            className={fieldControl}
            value={maxSessionsDraft}
            onChange={e => setMaxSessionsDraft(e.target.value)}
            onBlur={commitLimits}
          />
        </label>
        <label className={fieldLabel}>
          <span>{t("sessions.settingMaxTurns")}</span>
          <input
            type="number"
            min={10}
            max={1000}
            className={fieldControl}
            value={maxTurnsDraft}
            onChange={e => setMaxTurnsDraft(e.target.value)}
            onBlur={commitLimits}
          />
        </label>
        <label className={fieldLabel}>
          <span>{t("sessions.settingMaxDiskMb")}</span>
          <input
            type="number"
            min={4}
            max={4096}
            className={fieldControl}
            value={maxDiskDraft}
            onChange={e => setMaxDiskDraft(e.target.value)}
            onBlur={commitLimits}
          />
        </label>
      </div>
    </section>
  );
}
