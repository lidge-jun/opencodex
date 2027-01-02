import { useEffect, useRef, type ReactNode } from "react";
import type { TFn } from "../../i18n/translation-context";
import { Notice, Select } from "../../ui";
import { formatProviderDisplayName } from "../../provider-icons";
import { ownRecordValue } from "../../own-record-value";

export function ModelsContextSettingsModal({
  provider,
  saving,
  error,
  t,
  onClose,
  onSave,
  children,
}: {
  provider: string;
  saving: boolean;
  error: string;
  t: TFn;
  onClose: () => void;
  onSave: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving]);

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t("models.contextSettings")}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} disabled={saving} onClick={() => { if (!saving) onClose(); }} />
      <div className="modal-card">
        <div className="modal-head">
          <h3>{t("models.contextSettingsTitle", { provider: formatProviderDisplayName(provider, t) })}</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} disabled={saving} aria-label={t("common.close")}>
            &times;
          </button>
        </div>
        {error && <Notice tone="err">{error}</Notice>}
        <p className="modal-desc leading-relaxed">{t("models.contextHint")}</p>
        {children}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={saving}>{t("common.cancel")}</button>
          <button type="button" className="btn btn-primary" onClick={onSave} disabled={saving}>
            {saving ? t("models.customSaving") : t("models.customApply")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ModelsContextSettingsFields({
  models,
  modelId,
  defaultDraft,
  modelDrafts,
  saving,
  t,
  onDefaultDraftChange,
  onSelectModel,
  onModelDraftChange,
}: {
  models: string[];
  modelId: string;
  defaultDraft: string;
  modelDrafts: Record<string, string>;
  saving: boolean;
  t: TFn;
  onDefaultDraftChange: (value: string) => void;
  onSelectModel: (modelId: string) => void;
  onModelDraftChange: (modelId: string, value: string) => void;
}) {
  const defaultInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    defaultInputRef.current?.focus();
  }, []);

  return (
    <>
      <label className="text-label models-field">
        {t("models.contextDefault")}
        <input
          ref={defaultInputRef}
          className="input"
          inputMode="numeric"
          value={defaultDraft}
          onChange={event => onDefaultDraftChange(event.target.value)}
          disabled={saving}
          placeholder={t("models.contextAutomatic")}
        />
      </label>

      {models.length > 0 && (
        <>
          <div className="text-label models-field">
            {t("models.contextModel")}
            <Select
              value={modelId}
              options={models.map(model => ({ value: model, label: model }))}
              onChange={onSelectModel}
              disabled={saving}
              label={t("models.contextModel")}
            />
          </div>
          <label className="text-label models-field">
            {t("models.contextModelOverride")}
            <input
              className="input"
              inputMode="numeric"
              value={ownRecordValue(modelDrafts, modelId) ?? ""}
              onChange={event => onModelDraftChange(modelId, event.target.value)}
              disabled={saving}
              placeholder={t("models.contextAutomatic")}
            />
          </label>
        </>
      )}
    </>
  );
}
