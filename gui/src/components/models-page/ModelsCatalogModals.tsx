import type { ReactNode } from "react";
import type { TFn } from "../../i18n/translation-context";
import ErrorBoundary from "../ErrorBoundary";
import ModelDisplayNameDialog from "../ModelDisplayNameDialog";
import ModelPriceDialog from "../ModelPriceDialog";
import ModelSettingsDialog from "../ModelSettingsDialog";
import { CustomModelDialog } from "../models/CustomModelDialog";
import { ModelsV2HelpModal } from "../models/ModelsGlobalControls";
import type { useModelsCatalogState } from "./use-models-catalog-state";
import type { useModelsCatalogData } from "./use-models-catalog-data";

export function ModelsTabBoundary({
  pageName,
  t,
  children,
}: {
  pageName: string;
  t: TFn;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      pageName={pageName}
      title={t("errorBoundary.title")}
      message={t("errorBoundary.message")}
      detailsLabel={t("errorBoundary.details")}
      reloadLabel={t("errorBoundary.reload")}
    >
      {children}
    </ErrorBoundary>
  );
}

export function ModelsCatalogPanelModals({
  apiBase,
  catalogData,
  st,
  t,
  onFeedback,
}: {
  apiBase: string;
  catalogData: ReturnType<typeof useModelsCatalogData>;
  st: ReturnType<typeof useModelsCatalogState>;
  t: TFn;
  onFeedback: (ok: boolean, message: string) => void;
}) {
  return (
    <>
      {catalogData.v2HelpOpen && <ModelsV2HelpModal t={t} onClose={() => catalogData.setV2HelpOpen(false)} />}
      {st.customModalTarget && (
        <CustomModelDialog
          key={st.customModalTarget.mode === "add"
            ? `add:${st.customModalTarget.provider}`
            : `edit:${st.customModalTarget.model.customId ?? st.customModalTarget.model.namespaced}`}
          target={st.customModalTarget}
          apiBase={apiBase}
          models={catalogData.models}
          t={t}
          onSaved={async message => {
            st.closeCustomModal();
            onFeedback(true, message);
            await catalogData.load(true);
          }}
          onClose={st.closeCustomModal}
        />
      )}
    </>
  );
}

export function ModelsCatalogModals({
  apiBase,
  catalogData,
  st,
  onDisplayNameSave,
  onFeedback,
}: {
  apiBase: string;
  catalogData: ReturnType<typeof useModelsCatalogData>;
  st: ReturnType<typeof useModelsCatalogState>;
  onDisplayNameSave: (value: string | null | undefined) => void;
  onFeedback: (ok: boolean, message: string) => void;
}) {
  return (
    <>
      {st.displayNameModel && (
        <ModelDisplayNameDialog
          model={st.displayNameModel}
          saving={st.displayNameSaving}
          requestError={st.displayNameRequestError}
          currentNamePending={st.displayNameCurrentPending}
          mutationOutcomeUnknown={st.displayNameRecovery?.confirmed === false}
          onRetry={st.displayNameRecovery ? () => onDisplayNameSave(st.displayNameRecovery!.value) : undefined}
          onEdit={() => st.setDisplayNameRecovery(null)}
          onSave={value => onDisplayNameSave(value)}
          onReset={() => onDisplayNameSave(null)}
          onClose={st.closeDisplayNameEdit}
        />
      )}
      {st.priceModel && (
        <ModelPriceDialog
          key={`${apiBase}/${st.priceModel.namespaced}`}
          model={catalogData.models.find(row => row.namespaced === st.priceModel!.namespaced) ?? st.priceModel}
          apiBase={apiBase}
          onRefresh={signal => catalogData.load(true, signal)}
          onClose={st.closePriceEdit}
        />
      )}
      {st.settingsModel && (
        <ModelSettingsDialog
          key={`${apiBase}/${st.settingsModel.namespaced}`}
          row={catalogData.models.find(row => row.namespaced === st.settingsModel!.namespaced) ?? st.settingsModel}
          apiBase={apiBase}
          onRefresh={signal => catalogData.load(true, signal)}
          onFeedback={onFeedback}
          onClose={() => st.setSettingsModel(null)}
        />
      )}
    </>
  );
}
