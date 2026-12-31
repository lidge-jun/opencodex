import type { ReactNode } from "react";
import type { TFn, TKey } from "../../i18n/translation-context";
import { Select, Switch, Tooltip } from "../../ui";
import { IconInfo } from "../../icons";
import { subagentSurfaceModes, type SubagentSurfaceMode } from "../../subagent-surface";
import { ShadowCallSettingsRow } from "../../pages/shadow-call-settings-row";
import { ModelsSettingsPanel, SettingsRow } from "../../pages/models-settings-panel";
import { modelsSettingsSummary } from "../../pages/models-settings-summary";
import type { useAutoReviewSettings } from "../../pages/use-auto-review-settings";
import type { useShadowCallSettings } from "../../pages/use-shadow-call-settings";
import type { useModelsPickerOrder } from "../models/use-models-picker-order";
import {
  ModelsAliasesCard,
  ModelsGlobalCapRow,
  ModelsV2ThreadsRow,
} from "../models/ModelsGlobalControls";
import { ModelsPickerOrderRow } from "../models/ModelsPickerOrderRow";
import type { useModelsCatalogData } from "./use-models-catalog-data";
import type { useModelsCatalogState } from "./use-models-catalog-state";

export function ModelsCatalogControls({
  apiBase,
  catalogActive,
  catalogData,
  st,
  shadowCall,
  shadowCallSaving,
  shadowCallOptions,
  shadowModelOptions,
  autoReview,
  autoReviewSaving,
  autoReviewOptions,
  picker,
  t,
  v2KeepNativeSlot,
  onSaveShadowCall,
  onSaveAutoReview,
  onSetMultiAgentMode,
  onApplyThreads,
  onInvalidCap,
  onRefreshCatalog,
}: {
  apiBase: string;
  catalogActive: boolean;
  catalogData: ReturnType<typeof useModelsCatalogData>;
  st: ReturnType<typeof useModelsCatalogState>;
  shadowCall: ReturnType<typeof useShadowCallSettings>["shadowCall"];
  shadowCallSaving: boolean;
  shadowCallOptions: Array<{ value: string; label: string }>;
  shadowModelOptions: Array<{ value: string; label: string }>;
  autoReview: ReturnType<typeof useAutoReviewSettings>["data"];
  autoReviewSaving: boolean;
  autoReviewOptions: Array<{ value: string; label: string }>;
  picker: ReturnType<typeof useModelsPickerOrder>;
  t: TFn;
  v2KeepNativeSlot: ReactNode;
  onSaveShadowCall: ReturnType<typeof useShadowCallSettings>["saveShadowCall"];
  onSaveAutoReview: ReturnType<typeof useAutoReviewSettings>["save"];
  onSetMultiAgentMode: (mode: SubagentSurfaceMode) => void;
  onApplyThreads: (value: number) => Promise<boolean>;
  onInvalidCap: () => void;
  onRefreshCatalog: () => void;
}) {
  const {
    models, modelDiscovery, v2, v2Loading, v2Busy, v2Note, v2ThreadsChildren,
    contextCapValue, allCapped, busy,
  } = catalogData;
  const { aliases, showAliases } = st;
  const onSaveModelDiscovery = (policy: "on" | "off" | "admit") => void catalogData.saveModelDiscovery(policy);
  const onSetDefaultAliases = (enabled: boolean) => void st.setDefaultAliases(enabled);
  const onToggleShowAliases = () => st.setShowAliases(v => !v);
  const onOpenV2Help = () => catalogData.setV2HelpOpen(true);
  const onSetGlobalCap = catalogData.setGlobalCap;
  const onToggleAllCap = () => { void catalogData.putCap({ setAll: !allCapped }); };
  const onEditModelAlias = (provider: string, model: string) => void st.saveModelAlias(provider, model);
  return (
    <ModelsSettingsPanel
      title={t("models.settingsPanel.title")}
      attentionLabel={t("models.settingsPanel.attention")}
      warn={!!(v2?.enabled && v2.agentsMaxThreadsConflict) || v2Note !== "" || picker.pickerShowError}
      summary={modelsSettingsSummary(t, {
        multiAgentMode: v2?.multiAgentMode,
        v2Threads: v2ThreadsChildren,
        keepNativeOnV1: v2?.keepNativeChatGptOnV1 === true,
        shadowEnabled: shadowCall?.enabled === true,
        shadowModel: shadowCall?.model,
        windowOn: allCapped,
        windowValue: contextCapValue,
        newModelsOff: modelDiscovery?.policy === "off",
        aliasesOn: aliases.defaults.global,
        autoReviewEnabled: autoReview?.enabled === true,
        autoReviewModel: autoReview?.model,
        pickerMode: picker.savedPickerMode,
      })}
    >
      <div className="models-control-top-row">
        {modelDiscovery && (
          <SettingsRow label={t("models.newPolicyGlobal")}>
            <Switch
              on={modelDiscovery.policy === "off"}
              onClick={() => onSaveModelDiscovery(modelDiscovery.policy === "off" ? "on" : "off")}
              label={t("models.newPolicyGlobal")}
            />
          </SettingsRow>
        )}
        <SettingsRow label={t("models.useDefaultAliasesGlobal")}>
          <Switch
            on={aliases.defaults.global}
            onClick={() => onSetDefaultAliases(!aliases.defaults.global)}
            label={t("models.useDefaultAliasesGlobal")}
          />
          <button type="button" className="btn btn-ghost btn-sm" onClick={onToggleShowAliases}>
            {t("models.aliases")}
          </button>
        </SettingsRow>
        <ShadowCallSettingsRow
          shadowCall={shadowCall}
          saving={shadowCallSaving}
          modelOptions={shadowCallOptions}
          followModels={models}
          followModelOptions={shadowModelOptions}
          onSave={patch => void onSaveShadowCall(patch)}
        />
        <SettingsRow
          label={t("models.autoReviewOverride")}
          hint={
            <Tooltip content={t("models.autoReviewOverrideHint")} side="top" maxWidth={320}>
              <span style={{ cursor: "help" }} aria-label={t("models.autoReviewOverrideHint")}>ⓘ</span>
            </Tooltip>
          }
          busy={!autoReview}
        >
          <Switch
            on={autoReview?.enabled ?? false}
            onClick={() => void onSaveAutoReview({ enabled: !autoReview?.enabled })}
            disabled={!autoReview || autoReviewSaving}
            label={t("models.autoReviewOverride")}
          />
          <div className="models-shadow-model-slot">
            <Select
              value={autoReview?.model ?? ""}
              options={autoReviewOptions}
              onChange={v => void onSaveAutoReview({ model: v })}
              disabled={!autoReview || autoReviewSaving || !autoReview.enabled}
              label={t("models.autoReviewOverride")}
            />
          </div>
        </SettingsRow>
        {(v2Loading || v2) && (
          <SettingsRow label={t("models.v2Label")}>
            <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.v2Label")}>
              {subagentSurfaceModes(v2?.supportsPlaintextV2Mode === true).map(mode => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={(v2?.multiAgentMode ?? "default") === mode}
                  className={`btn btn-sm${(v2?.multiAgentMode ?? "default") === mode ? " btn-primary" : " btn-ghost"}`}
                  style={{
                    background: (v2?.multiAgentMode ?? "default") === mode ? undefined : "transparent",
                    color: (v2?.multiAgentMode ?? "default") === mode ? undefined : "var(--muted)",
                  }}
                  disabled={!v2 || v2Busy}
                  onClick={() => onSetMultiAgentMode(mode)}
                >
                  {t(`models.v2Mode_${mode}` as TKey)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ width: 24, height: 24, minWidth: 24, flex: "0 0 24px", padding: 0, borderRadius: "var(--radius-pill)", color: "var(--muted)" }}
              disabled={!v2}
              onClick={onOpenV2Help}
              aria-label={t("models.v2Label")}
              aria-haspopup="dialog"
            >
              <IconInfo width={14} height={14} aria-hidden="true" />
            </button>
          </SettingsRow>
        )}
        {v2KeepNativeSlot}
      </div>

      {v2 && (
        <ModelsV2ThreadsRow
          v2={v2}
          v2ThreadsChildren={v2ThreadsChildren}
          v2Busy={v2Busy}
          v2Note={v2Note}
          t={t}
          onApplyThreads={onApplyThreads}
        />
      )}

      <ModelsGlobalCapRow
        contextCapValue={contextCapValue}
        allCapped={allCapped}
        busy={busy}
        t={t}
        onSetGlobalCap={onSetGlobalCap}
        onToggleAll={onToggleAllCap}
        onInvalidCap={onInvalidCap}
      />

      <ModelsPickerOrderRow
        apiBase={apiBase}
        catalogActive={catalogActive}
        models={models}
        pickerSettings={picker.pickerSettings}
        pickerMode={picker.pickerMode}
        pickerBusy={picker.pickerBusy}
        pickerRefreshing={picker.pickerRefreshing}
        pickerShowError={picker.pickerShowError}
        t={t}
        onModeChange={picker.setPickerDraft}
        onSave={() => void picker.savePickerOrder()}
        onRetry={picker.refreshPicker}
        onBusyChange={picker.setPickerBusy}
        onAcceptedCustom={data => picker.acceptPickerOrder(data, true)}
        onSavedCatalog={onRefreshCatalog}
      />

      {showAliases && (
        <ModelsAliasesCard
          modelAliases={aliases.models}
          t={t}
          onEditModelAlias={onEditModelAlias}
        />
      )}
    </ModelsSettingsPanel>
  );
}
