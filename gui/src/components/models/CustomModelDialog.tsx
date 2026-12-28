import { useRef, useState } from "react";
import { readJsonOrThrow } from "../../fetch-json";
import type { TFn } from "../../i18n/shared";
import {
  CUSTOM_OPTION,
  fmtK,
  parseContextWindowDraft,
  REASONING_EFFORT_LEVELS,
  reasoningLevelChoices,
  reasoningLevelLabel,
  type ModelRow,
} from "../../pages/models-shared";
import { formatProviderDisplayName } from "../../provider-icons";
import { Notice, Select } from "../../ui";

export type CustomModelDialogTarget =
  | { mode: "add"; provider: string }
  | { mode: "edit"; model: ModelRow };

export interface CustomModelDialogProps {
  target: CustomModelDialogTarget;
  apiBase: string;
  models: readonly ModelRow[];
  t: TFn;
  onSaved: (message: string) => Promise<void>;
  onClose: () => void;
}

const CONTEXT_PRESET_VALUES = new Set([
  "", "100000", "128000", "200000", "256000", "352000", "500000", "1000000",
]);

/**
 * Add or edit a custom model definition for a provider, including context window,
 * input modalities, reasoning effort ladder override, and default reasoning effort.
 */
export function CustomModelDialog({
  target,
  apiBase,
  models,
  t,
  onSaved,
  onClose,
}: CustomModelDialogProps) {
  const isEdit = target.mode === "edit";
  const provider = isEdit ? target.model.provider : target.provider;
  const initialModel = isEdit ? target.model : null;
  const initialCtx = initialModel?.contextWindow ? String(initialModel.contextWindow) : "";
  const initialHasStoredReasoning = initialModel ? Array.isArray(initialModel.reasoningEfforts) : false;
  const initialLadder = initialModel?.reasoningEfforts ?? [];
  const initialDefaultEffort = initialHasStoredReasoning
    && initialModel?.defaultReasoningEffort
    && initialLadder.includes(initialModel.defaultReasoningEffort)
    ? initialModel.defaultReasoningEffort
    : "";

  const [modelId, setModelId] = useState(() => initialModel?.id ?? "");
  const [displayName, setDisplayName] = useState(() => initialModel?.displayName ?? "");
  const [contextWindow, setContextWindow] = useState(() => initialCtx);
  const [showCustomCtx, setShowCustomCtx] = useState(false);
  const [modalities, setModalities] = useState<string[]>(() => initialModel?.inputModalities ?? ["text"]);
  const [reasoning, setReasoning] = useState(() => initialHasStoredReasoning);
  const [reasoningEfforts, setReasoningEfforts] = useState<string[]>(() => [...initialLadder]);
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState(() => initialDefaultEffort);
  // Track whether the ladder has been seeded once: `[]` is a meaningful explicit "no reasoning"
  // override, so re-enabling preserves an explicit empty array rather than reseeding.
  const reasoningInitializedRef = useRef(initialHasStoredReasoning);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const advertisedRow = models.find(m => m.provider === provider && m.id === modelId);

  const handleToggleReasoning = (checked: boolean) => {
    setReasoning(checked);
    if (checked && !reasoningInitializedRef.current) {
      reasoningInitializedRef.current = true;
      const advertised = Array.isArray(advertisedRow?.reasoningEfforts)
        ? advertisedRow.reasoningEfforts
        : undefined;
      const seeded = advertised ?? [...REASONING_EFFORT_LEVELS];
      setReasoningEfforts(seeded);
    }
  };

  const handleToggleEffortLevel = (effort: string, checked: boolean) => {
    setReasoningEfforts(prev => (checked ? [...prev, effort] : prev.filter(level => level !== effort)));
    if (!checked && defaultReasoningEffort === effort) {
      setDefaultReasoningEffort("");
    }
  };

  const handleSubmit = async () => {
    const trimmedId = modelId.trim();
    if (!trimmedId) return;
    const trimmedName = displayName.trim();
    const parsedContextWindow = parseContextWindowDraft(contextWindow);
    if (parsedContextWindow === undefined) {
      setError(t("models.contextInvalid"));
      return;
    }

    const activeDefaultEffort = reasoning
      && defaultReasoningEffort
      && reasoningEfforts.includes(defaultReasoningEffort)
      ? defaultReasoningEffort
      : "";

    setSaving(true);
    setError("");
    try {
      const response = !isEdit
        ? await fetch(`${apiBase}/api/custom-models`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider,
            modelId: trimmedId,
            displayName: trimmedName || undefined,
            contextWindow: parsedContextWindow ?? undefined,
            inputModalities: modalities.length > 0 ? modalities : undefined,
            reasoningEfforts: reasoning ? reasoningEfforts : undefined,
            ...(activeDefaultEffort ? { defaultReasoningEffort: activeDefaultEffort } : {}),
          }),
        })
        : await fetch(`${apiBase}/api/custom-models/${encodeURIComponent(target.model.customId!)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            modelId: trimmedId,
            displayName: trimmedName,
            contextWindow: parsedContextWindow,
            inputModalities: modalities,
            reasoningEfforts: reasoning ? reasoningEfforts : null,
            defaultReasoningEffort: activeDefaultEffort || null,
          }),
        });
      try {
        await readJsonOrThrow(response, t("models.customSaveFailed"));
        await onSaved(t(isEdit ? "models.customUpdated" : "models.customAdded"));
      } catch (err) {
        setError(err instanceof Error && err.message ? err.message : t("models.customSaveFailed"));
      }
    } catch {
      setError(t("models.networkError"));
    } finally {
      setSaving(false);
    }
  };

  const title = isEdit
    ? t("models.customEditTitle", { provider: formatProviderDisplayName(provider, t) })
    : t("models.customAddTitle", { provider: formatProviderDisplayName(provider, t) });

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? title : t("models.customAdd")}
      onClick={() => { if (!saving) onClose(); }}
      onKeyDown={event => {
        if (event.key === "Escape" && !saving) onClose();
      }}
    >
      <div className="modal-card" aria-busy={saving || undefined} onClick={event => event.stopPropagation()}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={saving}
            aria-label={t("common.close")}
          >
            &times;
          </button>
        </div>

        {error && <Notice tone="err">{error}</Notice>}

        <div className="models-field-stack">
          <label className="text-label models-field">
            {t("models.customFieldModelId")}
            <input
              className="input"
              value={modelId}
              onChange={event => setModelId(event.target.value)}
              disabled={saving}
              placeholder={t("models.customFieldModelIdPlaceholder")}
              autoFocus
            />
          </label>

          <label className="text-label models-field">
            {t("models.customFieldDisplayName")}
            <input
              className="input"
              value={displayName}
              onChange={event => setDisplayName(event.target.value)}
              disabled={saving}
              placeholder={t("models.customFieldDisplayNamePlaceholder")}
            />
          </label>

          <label className="text-label models-field">
            {t("models.customFieldContext")}
            <div className="row models-field-row">
              <Select
                value={showCustomCtx ? CUSTOM_OPTION : contextWindow}
                options={[
                  { value: "", label: "—" },
                  ...(contextWindow && !CONTEXT_PRESET_VALUES.has(contextWindow) && !showCustomCtx
                    ? [{ value: contextWindow, label: fmtK(Number(contextWindow)) }] : []),
                  { value: "100000", label: "100k" },
                  { value: "128000", label: "128k" },
                  { value: "200000", label: "200k" },
                  { value: "256000", label: "256k" },
                  { value: "352000", label: "352k" },
                  { value: "500000", label: "500k" },
                  { value: "1000000", label: "1M" },
                  { value: CUSTOM_OPTION, label: t("models.custom") },
                ]}
                onChange={value => {
                  if (value === CUSTOM_OPTION) {
                    setShowCustomCtx(true);
                    return;
                  }
                  setShowCustomCtx(false);
                  setContextWindow(value);
                }}
                disabled={saving}
                label={t("models.customFieldContext")}
              />
              {showCustomCtx && (
                <input
                  className="input"
                  style={{ width: 120 }}
                  inputMode="numeric"
                  value={contextWindow}
                  onChange={event => setContextWindow(event.target.value)}
                  disabled={saving}
                  placeholder={t("models.customPlaceholder")}
                  aria-label={t("models.customFieldContext")}
                />
              )}
            </div>
          </label>

          <div className="text-label models-field">
            {t("models.customFieldModalities")}
            <div className="row models-field-row">
              {(["text", "image", "audio"] as const).map(mod => (
                <label key={mod} className="row models-modality-option">
                  <input
                    type="checkbox"
                    checked={modalities.includes(mod)}
                    onChange={event => {
                      const checked = event.target.checked;
                      setModalities(prev => (checked ? [...prev, mod] : prev.filter(m => m !== mod)));
                    }}
                    disabled={saving}
                  />
                  <span className="text-control">{mod}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="text-label models-field">
            {t("models.customFieldReasoning")}
            <div className="row models-field-row">
              <label className="row models-modality-option">
                <input
                  type="checkbox"
                  checked={reasoning}
                  onChange={event => handleToggleReasoning(event.target.checked)}
                  disabled={saving}
                />
                <span className="text-control">{t("models.customFieldReasoningOverride")}</span>
              </label>
            </div>
            {reasoning && (
              <div className="row models-field-row" style={{ flexWrap: "wrap" }}>
                {reasoningLevelChoices(advertisedRow?.reasoningEfforts, reasoningEfforts).map(({ level: effort, checked }) => (
                  <label key={effort} className="row models-modality-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={event => handleToggleEffortLevel(effort, event.target.checked)}
                      disabled={saving}
                    />
                    <span className="text-control">{reasoningLevelLabel(effort, t)}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {reasoning && reasoningEfforts.length > 0 && (
            <label className="text-label models-field">
              {t("models.settingsDefaultEffort")}
              <div className="row models-field-row">
                <Select
                  value={defaultReasoningEffort}
                  options={[
                    { value: "", label: "—" },
                    ...reasoningEfforts.map(level => ({ value: level, label: reasoningLevelLabel(level, t) })),
                  ]}
                  onChange={setDefaultReasoningEffort}
                  disabled={saving}
                  label={t("models.settingsDefaultEffort")}
                />
              </div>
              <span className="muted text-caption">{t("modelsTopbar.defaultEffortHint")}</span>
            </label>
          )}
        </div>

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || !modelId.trim()}
            onClick={() => void handleSubmit()}
          >
            {saving
              ? t("models.customSaving")
              : (isEdit ? t("models.customEditBtn") : t("models.customAddBtn"))}
          </button>
        </div>
      </div>
    </div>
  );
}
