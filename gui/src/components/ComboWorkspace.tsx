import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type ComboItem,
  comboModelId,
  emptyDraft,
  filterCombos,
  groupCombos,
  jevAutoDraft,
  jevDecisionProviderIssue,
} from "../combo-workspace-data";
import { IconChevron, IconPlus, IconSearch, IconShuffle } from "../icons";
import { useT } from "../i18n/translation-context";
import { AddComboModal } from "./combo-workspace-add-modal";
import { DetailPanel } from "./combo-workspace-detail-panel";
import { RemoveComboDialog, UnsavedLeaveDialog } from "./combo-workspace-dialogs";
import { OverviewPanel } from "./combo-workspace-overview-panel";
import type { ComboWorkspaceProps } from "./combo-workspace-types";
import { quotaComboDraft } from "./combo-draft";


export default function ComboWorkspace({
  apiBase,
  routingRevision,
  combos,
  providerQuotaStates,
  providers,
  accountNamespaces,
  models,
  capabilityModels = models,
  cataloguedComboIds,
  visionEnabled,
  loading,
  onRefresh,
  onSave,
  onRemove,
  onAdd,
  adding,
  addIntent,
  addDecisionProvider,
  onCloseAdd,
  onCreated,
  renderSuggestions,
  mutationBlocked = false,
  outcomeUnknown = false,
}: ComboWorkspaceProps) {
  const t = useT();
  const providerMap = useMemo(
    () => Object.fromEntries(providers.map((provider) => [provider.name, {
      disabled: provider.disabled,
      adapter: provider.adapter,
      baseUrl: provider.baseUrl,
      defaultModel: provider.defaultModel,
      models: provider.models,
    }])),
    [providers],
  );
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingSelect, setPendingSelect] = useState<string | null | undefined>(undefined);
  const [removing, setRemoving] = useState<{ id: string; revision?: string } | null>(null);
  const [localBaseline, setLocalBaseline] = useState<{ source: ComboItem; item: ComboItem } | null>(null);
  const firstComboDraft = useMemo(() => emptyDraft(), []);
  const jevAutoExists = useMemo(
    () => combos.some(combo => combo.id === "jev-auto" || combo.alias === "jev-auto"),
    [combos],
  );
  const jevTargetProviders = useMemo(
    () => new Set(providers
      .filter(provider => !provider.disabled
        && !provider.hiddenFromPicker
        && provider.adapter !== "jev-decision")
      .map(provider => provider.name)),
    [providers],
  );
  const quotaPresets = useMemo(() => ({
    "openai-first": quotaComboDraft("openai-first", providers, models),
    "claude-first": quotaComboDraft("claude-first", providers, models),
  }), [providers, models]);
  const addDraft = useMemo(() => {
    if (addIntent === "openai-first" || addIntent === "claude-first") return quotaPresets[addIntent];
    if (addIntent !== "jev-auto") return undefined;
    // A deep-linked row that is not a usable decision service falls back to TypeSafe.
    const usable = providers.length === 0
      || jevDecisionProviderIssue(addDecisionProvider, providerMap) === null;
    return jevAutoDraft(models, jevTargetProviders, usable ? addDecisionProvider : null);
  }, [addDecisionProvider, addIntent, jevTargetProviders, models, providerMap, providers.length, quotaPresets]);

  const filtered = useMemo(() => filterCombos(combos, query), [combos, query]);
  const sections = useMemo(() => groupCombos(filtered), [filtered]);
  const existingComboAliases = useMemo(
    () => combos.flatMap((combo) => combo.alias ? [combo.alias] : []),
    [combos],
  );
  const [lastSelected, setLastSelected] = useState<ComboItem | null>(null);
  const [detailDirty, setDetailDirty] = useState(false);
  const activeId = selectedId && (combos.some((c) => c.id === selectedId) || (detailDirty && lastSelected?.id === selectedId)) ? selectedId : null;
  const selected = combos.find((c) => c.id === activeId) ?? (detailDirty && lastSelected?.id === activeId ? lastSelected : null);
  const baseline = selected && localBaseline?.source === selected ? localBaseline.item : selected;

  const mainRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const previousSelection = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = previousSelection.current;
    previousSelection.current = activeId;
    if (!window.matchMedia?.("(max-width: 939px)").matches) return;
    if (activeId) {
      mainRef.current?.querySelector<HTMLElement>(".combos-workspace-detail-title")?.focus();
    } else if (previous) {
      const row = Array.from(railRef.current?.querySelectorAll<HTMLButtonElement>("[data-combo-id]") ?? [])
        .find(button => button.dataset.comboId === previous);
      row?.focus();
    }
  }, [activeId]);

  // Identity constraints for the detail editor: every OTHER combo's id (rename
  // collisions) and alias (public-name uniqueness), collected in one pass.
  const otherComboIds: string[] = [];
  const otherComboAliases: string[] = [];
  if (baseline) {
    for (const combo of combos) {
      if (combo.id === baseline.id) continue;
      otherComboIds.push(combo.id);
      if (combo.alias) otherComboAliases.push(combo.alias);
    }
  }

  const trySelect = useCallback((id: string | null) => {
    if (id === activeId) return;
    if (!detailDirty) {
      setSelectedId(id);
      setLocalBaseline(null);
      return;
    }
    setPendingSelect(id);
  }, [activeId, detailDirty]);

  const confirmDiscard = () => {
    if (pendingSelect === undefined) return;
    setSelectedId(pendingSelect);
    setLocalBaseline(null);
    setDetailDirty(false);
    setPendingSelect(undefined);
  };

  const cancelPending = () => setPendingSelect(undefined);

  const showUnsaved = pendingSelect !== undefined && detailDirty;
  const creatingFirstCombo = !loading && combos.length === 0 && !adding;
  const handleAdd = () => {
    if (creatingFirstCombo) {
      document.getElementById("cwi-edit-id")?.focus();
      return;
    }
    onAdd();
  };

  return (
    <>
    {renderSuggestions?.(detailDirty ? activeId : null)}
    <div className={`combos-workspace-root${creatingFirstCombo ? " combos-workspace-root--empty" : ""}`} data-detail={baseline ? "" : undefined}>
      <aside className="combos-workspace-rail" ref={railRef} aria-label={t("cws.railAria")}>
        <div className="combos-workspace-rail-header">
          <div className="combos-workspace-rail-heading">
            <div className="combos-workspace-rail-title">{t("nav.combos")}</div>
            <div className="combos-workspace-rail-count">{combos.length}</div>
          </div>
          <button type="button" className={`btn ${!baseline ? "btn-ghost" : "btn-primary"} btn-sm`} onClick={handleAdd} disabled={mutationBlocked} aria-label={t("cws.add")}>
            <IconPlus width={14} height={14} /> {t("cws.add")}
          </button>
        </div>
        <div className="cwi-jev-quick-action">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onAdd("jev-auto")}
            disabled={mutationBlocked || jevAutoExists}
            title={jevAutoExists ? t("cws.jev.exists") : t("cws.jev.setupHint")}
          >
            <IconShuffle width={14} height={14} /> {t("cws.jev.create")}
          </button>
          {jevAutoExists && <span className="muted">{t("cws.jev.exists")}</span>}
        </div>
        {quotaPresets["openai-first"] && (
          <div className="flex flex-wrap gap-1 px-2 pb-2">
            {(["openai-first", "claude-first"] as const).map(preset => (
              <button key={preset} type="button" className="btn btn-ghost btn-sm"
                disabled={mutationBlocked && !combos.some(combo => combo.id === preset || combo.alias === preset)}
                onClick={() => {
                  const saved = combos.find(combo => combo.id === preset || combo.alias === preset);
                  if (saved) trySelect(saved.id);
                  else onAdd(preset);
                }}>{t(`cws.quotaPreset.${preset}`)}</button>
            ))}
          </div>
        )}
        {/* Search has no decision value until at least one combo exists. */}
        {combos.length > 0 && (
        <div className="cwi-search-row">
          <div className="cwi-search-wrap">
            <IconSearch className="cwi-search-icon" aria-hidden="true" />
            <input
              className="input cwi-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("cws.searchPlaceholder")}
              aria-label={t("cws.searchPlaceholder")}
            />
          </div>
        </div>
        )}
        <div className="combos-workspace-rail-list">
          {creatingFirstCombo ? (
            <div className="combos-workspace-rail-empty"><strong>{t("cws.emptyTitle")}</strong><p>{t("cws.empty.createDesc")}</p></div>
          ) : filtered.length === 0 && combos.length > 0 ? (
            <p className="muted" style={{ padding: "16px" }}>{t("cws.noSearchResults")}</p>
          ) : (
            <>
              {([
                ["failover", sections.failover, "cws.group.failover"],
                ["round-robin", sections.roundRobin, "cws.group.roundRobin"],
                ["other", sections.other, "cws.group.other"],
              ] as const).map(([key, items, labelKey]) => (
                items.length > 0 ? (
                  <div key={key} className="combos-workspace-rail-group">
                    <div className="combos-workspace-rail-group-head">
                      <span className="pwi-dot" aria-hidden="true" />
                      {t(labelKey)}
                      <span className="combos-workspace-rail-count">{items.length}</span>
                    </div>
                    {items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`combos-workspace-rail-row${activeId === item.id ? " combos-workspace-rail-row--selected" : ""}`}
                        data-combo-id={item.id}
                        onClick={() => trySelect(item.id)}
                        aria-current={activeId === item.id ? "true" : undefined}
                      >
                        <span className="combos-workspace-rail-icon" aria-hidden="true">
                          <IconShuffle width={16} height={16} />
                        </span>
                        <span className="combos-workspace-rail-name" title={item.model}>{item.model}</span>
                        <span className="combos-workspace-rail-meta">
                          {item.targets.length === 1
                            ? t("cws.targetCountOne")
                            : t("cws.targetCount", { count: item.targets.length })}
                        </span>
                        <IconChevron className="combos-workspace-rail-chevron" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                ) : null
              ))}
            </>
          )}
        </div>
      </aside>

      <div className="combos-workspace-main" ref={mainRef}>
        {baseline && selected ? (
          <DetailPanel
            key={baseline.id}
            apiBase={apiBase}
            routingRevision={routingRevision}
            baseline={baseline}
            combos={combos.filter((c) => c.id !== baseline.id)}
            otherIds={otherComboIds}
            otherAliases={otherComboAliases}
            providerMap={providerMap}
            providerQuotaStates={providerQuotaStates}
            providers={providers}
            accountNamespaces={accountNamespaces}
            models={models}
            capabilityModels={capabilityModels}
            visionEnabled={visionEnabled}
            onBack={() => trySelect(null)}
            onSaved={(item) => {
              setDetailDirty(false);
              // A rename retires the old id: follow the combo to its new key so the
              // detail panel (keyed by id) remounts against the refreshed baseline.
              if (item.id !== baseline.id) {
                setSelectedId(item.id);
                setLocalBaseline(null);
              } else {
                setLocalBaseline({ source: selected, item });
              }
              onRefresh();
            }}
            onRequestRemove={() => setRemoving({
              id: baseline.id, revision: (combos.find((c) => c.id === baseline.id) ?? baseline).revision,
            })}
            onSave={onSave}
            mutationBlocked={mutationBlocked}
            onDirtyChange={(dirty) => { setDetailDirty(dirty); if (dirty) setLastSelected(selected); }}
            storedRemoved={!combos.some((c) => c.id === baseline.id)}
          />
        ) : creatingFirstCombo ? (
          <DetailPanel
            key="first-combo"
            apiBase={apiBase}
            routingRevision={routingRevision}
            baseline={firstComboDraft}
            isCreate
            otherIds={[]}
            otherAliases={[]}
            providerMap={providerMap}
            providerQuotaStates={providerQuotaStates}
            providers={providers}
            accountNamespaces={accountNamespaces}
            models={models}
            capabilityModels={capabilityModels}
            visionEnabled={visionEnabled}
            onSaved={(item) => {
              setDetailDirty(false);
              setSelectedId(item.id);
              setLocalBaseline(null);
              onCreated(item.id);
            }}
            onSave={onSave}
            mutationBlocked={mutationBlocked}
            onDirtyChange={setDetailDirty}
          />
        ) : (
          <OverviewPanel
            combos={combos}
            cataloguedComboIds={cataloguedComboIds}
            providerMap={providerMap}
            providerQuotaStates={providerQuotaStates}
            providers={providers}
            onSelect={(id) => trySelect(id)}
            onAdd={onAdd}
            addDisabled={mutationBlocked}
          />
        )}
      </div>

      {adding && (
        <AddComboModal
          key={`${addIntent ?? "blank"}:${addDraft?.decisionProvider ?? ""}`}
          apiBase={apiBase}
          routingRevision={routingRevision}
          combos={combos}
          existingIds={combos.map((c) => c.id)}
          existingAliases={existingComboAliases}
          providerMap={providerMap}
          providerQuotaStates={providerQuotaStates}
          providers={providers}
          accountNamespaces={accountNamespaces}
          models={models}
          capabilityModels={capabilityModels}
          initialDraft={addDraft}
          onClose={onCloseAdd}
          mutationBlocked={mutationBlocked}
          blockedMessage={t(outcomeUnknown ? "cws.saveOutcomeUnknownBanner" : "cws.loadFailed")}
          onVerify={onRefresh}
          onSubmit={async (item) => {
            if (mutationBlocked) return { ok: false, error: t("cws.saveOutcomeUnknown") };
            const res = await onSave(item, true, undefined, null);
            if (res.ok) {
              onCloseAdd();
              onCreated(item.id);
              setSelectedId(item.id);
              setLocalBaseline(null);
            }
            return res;
          }}
        />
      )}

      {removing && (
        <RemoveComboDialog
          model={combos.find((c) => c.id === removing.id)?.model ?? comboModelId(removing.id)}
          onCancel={() => setRemoving(null)}
          disabled={mutationBlocked}
          onConfirm={() => {
            void (async () => {
              const res = await onRemove(removing.id, removing.revision);
              setRemoving(null);
              if (res.ok) {
                if (activeId === removing.id) {
                  setSelectedId(null);
                  setLocalBaseline(null);
                }
                onRefresh();
              }
            })();
          }}
        />
      )}

      {showUnsaved && (
        <UnsavedLeaveDialog onKeep={cancelPending} onDiscard={confirmDiscard} />
      )}
    </div>
    </>
  );
}
