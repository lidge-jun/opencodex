import type { TFn } from "../../i18n/translation-context";
import type { ConfiguredProviderSummary, ProviderModelGroup } from "../../models-groups";
import { PAGE, type ModelRow } from "../../pages/model-options";
import { ModelCatalogRow } from "../models/ModelCatalogRow";
import { ModelsProviderFilters, ModelsSearchEmptyState } from "../models/ModelsProviderFilters";
import type { useModelsCatalogState } from "./use-models-catalog-state";
import type { useModelsCatalogData } from "./use-models-catalog-data";

export function ModelsProviderCustomCapEditor({
  draft,
  busy,
  t,
  onChange,
  onApply,
}: {
  draft: string;
  busy: boolean;
  t: TFn;
  onChange: (value: string) => void;
  onApply: () => void;
}) {
  return (
    <>
      <input
        className="input"
        style={{ width: 120 }}
        inputMode="numeric"
        placeholder={t("models.customPlaceholder")}
        value={draft}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") onApply(); }}
        disabled={busy}
        aria-label={t("models.customPlaceholder")}
      />
      <button type="button" onClick={onApply} disabled={busy} className="btn btn-ghost btn-sm">
        {t("models.customApply")}
      </button>
    </>
  );
}

export function ModelsProviderRowsList({
  group,
  providerSummary,
  apiBase,
  searchQuery,
  freeOnlyOn,
  pricingKnown,
  scopedLength,
  filteredLength,
  shown,
  visible,
  remaining,
  recentIds,
  catalogData,
  st,
  t,
  isVisible,
  publishFeedback,
}: {
  group: ProviderModelGroup<ModelRow>;
  providerSummary?: ConfiguredProviderSummary;
  apiBase: string;
  searchQuery: string;
  freeOnlyOn: boolean;
  pricingKnown: boolean;
  scopedLength: number;
  filteredLength: number;
  shown: number;
  visible: ModelRow[];
  remaining: number;
  recentIds: Set<string>;
  catalogData: ReturnType<typeof useModelsCatalogData>;
  st: ReturnType<typeof useModelsCatalogState>;
  t: TFn;
  isVisible: (model: ModelRow) => boolean;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const { provider, rows, nativeProviderGroup, liveModels, discovery } = group;
  const discoveryFailure = liveModels && discovery?.status === "failed" ? discovery : undefined;
  const q = searchQuery.trim();
  const { modelDiscovery, contextCapValue, busy, visibility, load, saveModelDiscovery, applyVisibility, deleteCustomModel } = catalogData;
  return (
    <>
      <ModelsProviderFilters
        rowCount={rows.length}
        searchInputRef={el => st.registerSearchInput(provider, el)}
        nativeProviderGroup={nativeProviderGroup}
        liveModels={liveModels}
        discovery={discovery}
        discoveryFailure={discoveryFailure}
        pricingKnown={pricingKnown}
        freeOnlyOn={freeOnlyOn}
        searchQuery={searchQuery}
        discoveryPolicy={modelDiscovery?.providers[provider]}
        hasDiscoveryState={modelDiscovery !== null}
        providerSummary={providerSummary}
        apiBase={apiBase}
        t={t}
        onSearchChange={value => st.setSearch(prev => ({ ...prev, [provider]: value }))}
        onToggleFreeOnly={() => st.setFreeOnly(prev => ({ ...prev, [provider]: !freeOnlyOn }))}
        onSaveDiscoveryPolicy={mode => void saveModelDiscovery(mode, provider)}
        onFastSaved={(saved, message) => { publishFeedback(saved, message); if (saved) void load(true); }}
      />
      {q && filteredLength === 0 && scopedLength > 0 && (
        <ModelsSearchEmptyState
          query={searchQuery}
          t={t}
          onClear={() => st.clearProviderSearch(provider)}
        />
      )}
      {visible.map(m => {
        const rowVisible = isVisible(m);
        return (
          <ModelCatalogRow
            key={m.namespaced}
            model={m}
            visible={rowVisible}
            alias={st.aliases.models[provider]?.[m.id]}
            isRecent={recentIds.has(m.id)}
            contextCapValue={contextCapValue}
            switchDisabled={(busy && !visibility.pending) || m.initialSelectionPending === true}
            tooltipRect={st.hoveredModel?.namespaced === m.namespaced ? st.hoveredModel.rect : null}
            t={t}
            onToggleVisible={() => void applyVisibility("models", provider, [{ id: m.id, native: m.native === true }], !rowVisible)}
            onRowEnter={el => st.onRowEnter(m.namespaced, el)}
            onRowFocus={el => st.onRowFocus(m.namespaced, el)}
            onRowLeave={st.onRowLeave}
            onKeepTipOpen={st.keepRowTipOpen}
            onClearTip={() => st.setHoveredModel(null)}
            onEditAlias={() => void st.saveModelAlias(provider, m.id)}
            onEditDisplayName={trigger => st.openDisplayNameEdit(m, trigger)}
            onEditPrice={trigger => st.openPriceEdit(m, trigger)}
            onEditSettings={() => st.setSettingsModel(m)}
            onEditCustom={trigger => st.openCustomEdit(m, trigger)}
            onDeleteCustom={() => {
              if (!m.customId) return;
              void deleteCustomModel(m.customId, m.displayName ?? m.id).finally(() => st.setHoveredModel(null));
            }}
          />
        );
      })}
      {remaining > 0 && (
        <button
          type="button"
          onClick={() => st.setLimit(prev => ({ ...prev, [provider]: shown + PAGE }))}
          className="btn btn-ghost btn-sm models-show-more"
        >
          {t("models.showMore", { n: remaining })}
        </button>
      )}
    </>
  );
}
