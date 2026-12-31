import type { TFn, TKey } from "../../i18n/translation-context";
import { IconAlert, IconBoxes, IconCheck, IconChevron } from "../../icons";
import type { ConfiguredProviderSummary, ProviderDiscoverySummary } from "../../models-groups";
import { ProviderFastRow } from "../../pages/models-fast-row";
import { DiscoveryDependencyHint, EmptyProviderHint } from "../../pages/models-provider-hints";
import { CustomModelsSummary, InfoHint } from "../../pages/models-settings-panel";
import { PAGE } from "../../pages/model-options";
import { EmptyState, Switch } from "../../ui";

interface ModelsProviderFiltersProps {
  rowCount: number;
  searchInputRef?: (el: HTMLInputElement | null) => void;
  nativeProviderGroup: boolean;
  liveModels: boolean;
  discovery?: ProviderDiscoverySummary;
  discoveryFailure?: ProviderDiscoverySummary;
  pricingKnown: boolean;
  freeOnlyOn: boolean;
  searchQuery: string;
  discoveryPolicy?: "on" | "off" | "admit" | "inherit";
  hasDiscoveryState: boolean;
  providerSummary?: ConfiguredProviderSummary;
  apiBase: string;
  t: TFn;
  onSearchChange: (value: string) => void;
  onToggleFreeOnly: () => void;
  onSaveDiscoveryPolicy: (mode: "off" | "on" | "admit") => void;
  onFastSaved: (saved: boolean, message: string) => void;
}

export function ModelsProviderFilters({
  rowCount,
  searchInputRef,
  nativeProviderGroup,
  liveModels,
  discovery,
  discoveryFailure,
  pricingKnown,
  freeOnlyOn,
  searchQuery,
  discoveryPolicy = "inherit",
  hasDiscoveryState,
  providerSummary,
  apiBase,
  t,
  onSearchChange,
  onToggleFreeOnly,
  onSaveDiscoveryPolicy,
  onFastSaved,
}: ModelsProviderFiltersProps) {
  const showFilterBar = rowCount > PAGE / 2 || pricingKnown || (!nativeProviderGroup && hasDiscoveryState);

  return (
    <>
      {rowCount === 0 && (
        <EmptyProviderHint liveModels={liveModels} discovery={discovery} showFailureBadge={false} />
      )}
      {rowCount > 0 && discoveryFailure && <DiscoveryDependencyHint />}
      {showFilterBar && (
        <div className="row models-provider-filters">
          {rowCount > PAGE / 2 && (
            <input
              ref={searchInputRef}
              className="input"
              placeholder={t("models.search")}
              value={searchQuery}
              onChange={event => onSearchChange(event.target.value)}
              aria-label={t("models.search")}
            />
          )}
          {pricingKnown && (
            <Switch
              on={freeOnlyOn}
              onClick={onToggleFreeOnly}
              label={t("models.freeOnly")}
              showLabel
            />
          )}
          {!nativeProviderGroup && hasDiscoveryState && (
            <div className="row models-provider-hint">
              <span className="muted text-label">{t("models.newPolicyProvider")}</span>
              <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.newPolicyProvider")}>
                {(["off", "on", "admit"] as const).map(mode => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={discoveryPolicy === mode}
                    className={`btn btn-sm${discoveryPolicy === mode ? " btn-primary" : " btn-ghost"}`}
                    onClick={() => onSaveDiscoveryPolicy(mode)}
                  >
                    {t(`models.newPolicy_${mode}` as TKey)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {!nativeProviderGroup && (
        <ProviderFastRow
          summary={providerSummary}
          apiBase={apiBase}
          onSaved={onFastSaved}
        />
      )}
    </>
  );
}

export function ModelsSearchEmptyState({
  query,
  t,
  onClear,
}: {
  query: string;
  t: TFn;
  onClear: () => void;
}) {
  return (
    <div className="models-search-empty" role="status">
      <span className="muted text-label">{t("modelsTopbar.searchNoMatch", { query })}</span>
      <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={onClear}>
        {t("modelsTopbar.clearSearch")}
      </button>
    </div>
  );
}

export function ModelsCollapseBar({
  busy,
  customCount,
  t,
  onCollapseAll,
  onExpandAll,
}: {
  busy: boolean;
  customCount: number;
  t: TFn;
  onCollapseAll: () => void;
  onExpandAll: () => void;
}) {
  return (
    <div className="row models-collapse-controls">
      <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={onCollapseAll} disabled={busy}>
        <IconChevron width={12} height={12} aria-hidden="true" /> {t("models.collapseAll")}
      </button>
      <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={onExpandAll} disabled={busy}>
        <IconChevron width={12} height={12} aria-hidden="true" style={{ transform: "rotate(90deg)" }} /> {t("models.expandAll")}
      </button>
      <InfoHint text={t("models.orderHint")} />
      <CustomModelsSummary count={customCount} label={t("models.customSummary", { count: customCount })} />
    </div>
  );
}

export function ModelsEmptyCatalogState({ t }: { t: TFn }) {
  return (
    <EmptyState icon={<IconBoxes />} title={t("models.noRouted")}>
      {t("models.noRoutedHint")}
    </EmptyState>
  );
}

export function ModelsActionToast({ ok, status }: { ok: boolean; status: string }) {
  if (!status) return null;
  return (
    <div className={`action-toast notice ${ok ? "notice-ok" : "notice-err"}`} role="status" aria-live="polite">
      {ok ? <IconCheck /> : <IconAlert />}
      <span>{status}</span>
    </div>
  );
}
