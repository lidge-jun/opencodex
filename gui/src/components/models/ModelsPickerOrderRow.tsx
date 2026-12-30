import type { TFn } from "../../i18n/translation-context";
import type { ModelPickerOrderMode, PickerOrderSaved, PickerOrderSettings } from "../../model-picker-order";
import type { ModelRow } from "../../pages/model-options";
import { InfoHint } from "../../pages/models-settings-panel";
import { Select } from "../../ui";
import ModelCatalogSettingsPanels from "../ModelCatalogSettingsPanels";

interface ModelsPickerOrderRowProps {
  apiBase: string;
  catalogActive: boolean;
  models: ModelRow[];
  pickerSettings: PickerOrderSettings | undefined;
  pickerMode: ModelPickerOrderMode;
  pickerBusy: boolean;
  pickerRefreshing: boolean;
  pickerShowError: boolean;
  t: TFn;
  onModeChange: (mode: ModelPickerOrderMode) => void;
  onSave: () => void;
  onRetry: () => void;
  onBusyChange: (busy: boolean) => void;
  onAcceptedCustom: (data: PickerOrderSaved & { catalogRefresh?: unknown }) => void;
  onSavedCatalog: () => void;
}

export function ModelsPickerOrderRow({
  apiBase,
  catalogActive,
  models,
  pickerSettings,
  pickerMode,
  pickerBusy,
  pickerRefreshing,
  pickerShowError,
  t,
  onModeChange,
  onSave,
  onRetry,
  onBusyChange,
  onAcceptedCustom,
  onSavedCatalog,
}: ModelsPickerOrderRowProps) {
  return (
    <>
      <div className="row models-cap-row" aria-busy={pickerBusy || pickerRefreshing}>
        <span className="muted text-control">{t("models.pickerOrder.label")}</span>
        <Select
          value={pickerMode}
          options={[
            { value: "default", label: t("models.pickerOrder.default") },
            { value: "alphabetical", label: t("models.pickerOrder.alphabetical") },
            { value: "provider", label: t("models.pickerOrder.provider") },
            { value: "most-used", label: t("models.pickerOrder.mostUsed") },
            { value: "custom", label: t("models.pickerOrder.custom") },
          ]}
          onChange={value => onModeChange(value as ModelPickerOrderMode)}
          disabled={pickerBusy || !pickerSettings || pickerShowError}
          label={t("models.pickerOrder.label")}
        />
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onSave}
          disabled={pickerBusy || !pickerSettings || pickerShowError || pickerMode === "custom"
            || (pickerMode !== "default" && pickerSettings.pickerAvailable.length === 0)}
        >
          {t(pickerBusy ? "models.pickerOrder.applying" : "models.pickerOrder.apply")}
        </button>
        {pickerShowError && (
          <>
            <span role="alert">{t("models.pickerOrder.loadFailed")}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>
              {t("models.pickerOrder.retry")}
            </button>
          </>
        )}
        <InfoHint text={t("models.pickerOrder.hint")} />
      </div>
      <ModelCatalogSettingsPanels
        showOrderEditor={pickerMode === "custom"}
        apiBase={apiBase}
        active={catalogActive}
        identities={models}
        onBusyChange={onBusyChange}
        onAccepted={onAcceptedCustom}
        onSaved={onSavedCatalog}
      />
    </>
  );
}
