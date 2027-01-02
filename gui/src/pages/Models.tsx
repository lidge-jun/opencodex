import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodexStaleBanner } from "../components/codex-stale-banner";
import { fetchCodexAppServerState, type AppServerStateOutcome } from "../codex-app-server-state";
import { ModelsReloadFocusBoundary } from "./models-reload-focus-boundary";
import { useCodexRestart } from "../use-codex-restart";
import { confirmAction } from "../action-dialogs";
import { Switch, Notice, Select, Tooltip, type NoticeTone } from "../ui";
import { IconChevron, IconInfo, IconRefresh, IconPencil } from "../icons";
import { useT } from "../i18n/translation-context";
import type { TFn, TKey } from "../i18n/translation-context";
import { providerDisplaySlug } from "../provider-icons";
import { readJsonOrThrow } from "../fetch-json";
import { IntegrationRefreshWarning } from "../components/integration-refresh-warning";
import { rowVisibilityTarget, savedRowVisible } from "../model-visibility-rows";
import { ModelsOverallPanel } from "./models-overall/ModelsOverallPanel";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { startVisibilityPoll } from "../visibility-poll";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import Combos from "./Combos";
import RoutingProfiles from "./RoutingProfiles";
import CompatibilityMatrix from "./CompatibilityMatrix";
import { ModelsTabStrip } from "./models-tab-strip";
import { modelsPanelDomId, modelsTabDomId } from "./models-tab";
import type { ProviderModelGroup } from "../models-groups";
import {
  activeModelOptions, CAP_OPTION_SET, CAP_OPTIONS, CUSTOM_OPTION, fmtK,
  NATIVE_CAP_OPTIONS, NATIVE_CAP_OPTION_SET, PAGE, discoveryFailureLabel,
  filterFreeModelRows, freeOnlyInForce, modelPricingKnown, routedModelOptions, normalizeV2Status,
  type ModelRow,
} from "./model-options";
import PlaintextV2ConsentModal from "../components/PlaintextV2ConsentModal";
import SubagentSurfaceWarningModal from "../components/SubagentSurfaceWarningModal";
import { SUBAGENT_SURFACE_GUIDE_URL, readSubagentSurfaceAdvisory, type SubagentSurfaceMode } from "../subagent-surface";
import { shadowCallModelOptions } from "./dashboard-settings";
import { ModelCatalogDelivery } from "./models-catalog-state";
import { useAutoReviewSettings } from "./use-auto-review-settings";
import { useShadowCallSettings } from "./use-shadow-call-settings";
import { Button } from "@/components/ui-v2/button";
import { ModelsAbout } from "../components/v2-models/models-about";
import { ModelsProviderRail } from "../components/v2-models/models-provider-rail";
import { ProviderMark } from "../components/v2-models/provider-mark";
import { ModelsActionToast, ModelsCollapseBar, ModelsEmptyCatalogState } from "../components/models/ModelsProviderFilters";
import { ProviderDiscoveryCard } from "./models-provider-hints";
import { useModelsPickerOrder } from "../components/models/use-models-picker-order";
import { computeContextWindowPatch, MODELS_SUBTITLE_TKEY, type CachedModelsPage } from "../components/models-page/models-catalog-api";
import { useModelsCatalogState, useModelsTabState } from "../components/models-page/use-models-catalog-state";
import { useModelsCatalogData } from "../components/models-page/use-models-catalog-data";
import { ModelsProviderCustomCapEditor, ModelsProviderRowsList } from "../components/models-page/ModelsProviderRowsList";
import { ModelsCatalogControls } from "../components/models-page/ModelsCatalogControls";
import { ModelsContextSettingsFields, ModelsContextSettingsModal } from "../components/models-page/ModelsContextSettingsModal";
import { ModelsCatalogModals, ModelsCatalogPanelModals, ModelsTabBoundary } from "../components/models-page/ModelsCatalogModals";

export default function Models({ apiBase, restartEpoch = 0, connected = false, catalogSyncedAt, reportRestart }: { apiBase: string; restartEpoch?: number; connected?: boolean; catalogSyncedAt?: string; reportRestart: (message: string, tone: NoticeTone) => void }) {
  const [appServerState, setAppServerState] = useState<AppServerStateOutcome["state"]>(null);
  const reloadHeadRef = useRef<HTMLButtonElement>(null), reloadBannerRef = useRef<HTMLButtonElement>(null);
  const appServerMounted = useRef(true);
  useEffect(() => { appServerMounted.current = true; return () => { appServerMounted.current = false; }; }, []);
  const appServerRead = useRef<BoundedFetch | null>(null);
  const appServerReadGeneration = useRef(0);
  const appServerReadBase = useRef(apiBase);
  const cancelAppServerRead = useCallback(() => {
    appServerReadGeneration.current++;
    appServerRead.current?.controller.abort();
    appServerRead.current?.clear();
    appServerRead.current = null;
  }, []);
  const reloadAppServerState = useCallback(async () => {
    if (!appServerMounted.current || appServerReadBase.current !== apiBase) return;
    cancelAppServerRead();
    const generation = appServerReadGeneration.current;
    const bounded = createBoundedFetch(15_000);
    appServerRead.current = bounded;
    try {
      const outcome = await fetchCodexAppServerState(apiBase, { signal: bounded.signal });
      if (bounded.signal.aborted || !appServerMounted.current
        || appServerReadBase.current !== apiBase || generation !== appServerReadGeneration.current
        || appServerRead.current !== bounded) return;
      setAppServerState(outcome.state);
    } finally {
      bounded.clear();
      if (appServerRead.current === bounded) appServerRead.current = null;
    }
  }, [apiBase, cancelAppServerRead]);
  const { restarting: codexRestarting, restart: handleCodexRestart } = useCodexRestart(apiBase, {
    onSettled: () => { void reloadAppServerState(); },
    restoreFocusFallback: previous => previous?.hasAttribute("data-models-reload-action") ? reloadBannerRef.current ?? reloadHeadRef.current : null,
    report: reportRestart,
  });
  useEffect(() => {
    appServerReadBase.current = apiBase;
    setAppServerState(null);
    void reloadAppServerState();
    return cancelAppServerRead;
  }, [apiBase, cancelAppServerRead, reloadAppServerState, restartEpoch]);

  const { tab, mounted, selectTab } = useModelsTabState();
  const catalogActive = tab === "catalog";
  const catalogDataActive = catalogActive || tab === "overall";
  const t: TFn = useT();
  const cacheKey = `ocx.models.catalog.v1:${apiBase}`;
  const [status, setStatus] = useState("");
  const [ok, setOk] = useState(false);
  const [feedbackGen, setFeedbackGen] = useState(0);
  const publishFeedback = useCallback((nextOk: boolean, message: string) => {
    setOk(nextOk);
    setStatus(message);
    setFeedbackGen(g => g + 1);
  }, []);
  // Reviewer override settings publish through the same toast channel.
  const { data: autoReview, saving: autoReviewSaving, load: loadAutoReview, save: saveAutoReview } = useAutoReviewSettings(apiBase, t, publishFeedback);
  const catalogData = useModelsCatalogData({ apiBase, cacheKey, t, publishFeedback, setOk, setStatus });
  const {
    models, providers, disabled, selectedModels, groups, contextCaps, contextCapValues, contextCapValue,
    busy, v2, setV2, presets, modelDiscovery, presetBusy, v2Busy, setPendingSurface, setCompatibilityCount,
    visibility, modelVisible, applyVisibility, load, loadV2,
  } = catalogData;
  const picker = useModelsPickerOrder({ apiBase, cacheKey, catalogActive, models, t, publishFeedback, reloadAppServerState });
  useEffect(() => { catalogData.setRefreshPicker(picker.refreshPicker); }, [catalogData, picker.refreshPicker]);
  useEffect(() => { if (!catalogActive) void loadAutoReview(); }, [apiBase, catalogActive, loadAutoReview]);
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(""), ok ? 6000 : 8000);
    return () => clearTimeout(timer);
  }, [status, ok, feedbackGen]);

  const { shadowCall, shadowCallSaving, loadShadowCall, saveShadowCall } = useShadowCallSettings({ apiBase, publishFeedback, t });
  const st = useModelsCatalogState({ apiBase, groups, t, publishFeedback });

  const shadowModelOptions = useMemo(() => activeModelOptions(models, disabled, selectedModels ?? {}, t), [models, disabled, selectedModels, t]);
  const shadowCallOptions = useMemo(() => {
    const activeNamespaced = new Set(shadowModelOptions.map(option => option.value));
    return shadowCallModelOptions(
      models.filter(model => activeNamespaced.has(model.namespaced)),
      shadowCall?.model,
      shadowCall?.sourceModels,
    );
  }, [models, shadowCall?.model, shadowCall?.sourceModels, shadowModelOptions]);
  const autoReviewOptions = useMemo(() => [{ value: "", label: "—" }, ...routedModelOptions(shadowModelOptions, models, autoReview?.model)], [models, shadowModelOptions, autoReview?.model]);

  const catalogResource = useDataSurface<CachedModelsPage>(
    cacheKey, [apiBase], catalogData.readCatalogForSurface,
    { isEmpty: () => false, pollMs: 10_000, initialData: catalogData.cached ?? undefined, enabled: catalogDataActive, deadlineMs: 60_000 },
  );
  const catalogState = catalogResource.state;

  const saveDisplayName = useCallback(async (displayName: string | null | undefined) => {
    const outcome = await catalogData.runDisplayNameSave(displayName, st);
    if (!outcome.ok) return;
    const { confirmed } = outcome;
    publishFeedback(true, confirmed
      ? t(displayName === null || (displayName === undefined && st.displayNameRecovery?.value === null)
        ? "models.displayNameResetDone" : "models.displayNameSaved")
      : t("models.displayNameReloaded"));
    st.finishDisplayNameEdit();
  }, [catalogData, st, publishFeedback, t]);

  useEffect(() => {
    if (!catalogActive) return;
    const timeout = window.setTimeout(() => {
      void loadShadowCall(); void loadAutoReview(); void loadV2(); void loadPresets(); void loadModelDiscovery();
    }, 0);
    const stop = startVisibilityPoll(() => { if (!catalogData.v2BusyRef.current) void loadV2(); }, 10_000);
    return () => { window.clearTimeout(timeout); stop(); };
    // oxlint-disable-next-line react/react-compiler -- existing exhaustive-deps exception is intentional
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadPresets is a plain async loader
    // like the rest of this file's; a useCallback wrapper trips PreserveManualMemo, and the
    // effect only ever needs the current closure. Verified 2026-08-27: converting both loaders
    // to useCallback and completing the dep array turns ONE warning into five react-compiler
    // errors - two PreserveManualMemo, two Immutability (they are declared ~430 lines below this
    // effect), and one EffectSetState - so the note above still holds against oxlint 1.78.
    // Both gates suppress this one rule for this one file by config rather than by comment:
    // gui/.oxlintrc.json (override) and gui/doctor.config.json (ignore.overrides). An in-file
    // react-doctor-disable comment was tried and removed - it changed nothing, and
    // react/react-compiler penalises a component for carrying suppressions at all.
  }, [catalogActive, loadShadowCall, loadAutoReview, loadV2]);

  const openContextSettings = st.openContextSettings;
  const saveContextSettings = async () => {
    if (!st.contextModalProvider) return;
    if (!groups.some(c => c.provider === st.contextModalProvider)) { st.setContextError(t("models.contextSaveFailed")); return; }
    const patch = computeContextWindowPatch({
      defaultDraft: st.contextDefaultDraft, defaultTouched: st.contextDefaultTouched,
      modelDrafts: st.contextModelDrafts, touchedModels: st.contextTouchedModels, snapshot: st.contextSnapshot, t,
    });
    if (patch.kind === "error") { st.setContextError(patch.message); return; }
    if (patch.kind === "unchanged") { st.setContextModalProvider(null); publishFeedback(true, t("models.contextUnchanged")); return; }
    st.setContextSaving(true); st.setContextError("");
    try {
      const body: Record<string, unknown> = {};
      if (patch.defaultChanged) body.contextWindow = patch.providerWindow;
      if (Object.keys(patch.modelWindows).length > 0) body.modelContextWindows = patch.modelWindows;
      const response = await fetch(`${apiBase}/api/providers?name=${encodeURIComponent(st.contextModalProvider)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      await readJsonOrThrow(response, t("models.contextSaveFailed"));
    } catch (error) {
      st.setContextError(error instanceof Error ? error.message : t("models.contextSaveFailed")); return;
    } finally { st.setContextSaving(false); }
    st.setContextModalProvider(null); publishFeedback(true, t("models.contextSaved")); await load(true);
  };

  const effectiveVisibleCount = useMemo(() => (
    !selectedModels ? 0 : models.filter(m => modelVisible(selectedModels, m.provider, m.id, m.native === true, disabled.has(m.namespaced))).length
  ), [disabled, modelVisible, models, selectedModels]);
  const tabMeta = useMemo(() => ({
    catalog: models.length > 0 || catalogState.data !== undefined ? t("models.active", { active: effectiveVisibleCount, total: models.length }) : undefined,
    combos: catalogData.comboCount === null ? undefined : String(catalogData.comboCount),
    routing: catalogData.routingCount === null ? undefined : String(catalogData.routingCount),
    compatibility: catalogData.compatibilityCount === null ? undefined : String(catalogData.compatibilityCount),
  }), [catalogState.data, catalogData.comboCount, catalogData.compatibilityCount, catalogData.routingCount, effectiveVisibleCount, models.length, t]);

  const onSelectProviderCap = (provider: string, raw: string) => catalogData.onSelectProviderCap(provider, raw, st);
  const putV2Setting = async (body: Record<string, unknown>) => {
    const data = await catalogData.runV2Setting(body);
    if (data) setV2(normalizeV2Status(data));
  };
  const setMultiAgentMode = async (mode: SubagentSurfaceMode) => {
    if (!v2 || v2.multiAgentMode === mode) return;
    if (mode === "v1") { await putV2Setting({ multiAgentMode: "v1" }); return; }
    if (mode === "v2-plaintext") { catalogData.setPlaintextConsent(apiBase); return; }
    setPendingSurface(mode);
  };
  const setKeepNativeChatGptOnV1 = async (next: boolean) => {
    if (!v2 || v2.keepNativeChatGptOnV1 === next) return;
    await putV2Setting({ keepNativeChatGptOnV1: next });
  };
  const putV2Threads = (value: number) => catalogData.runV2Threads(value);
  const loadPresets = () => catalogData.refreshPresets();
  const loadModelDiscovery = () => catalogData.refreshModelDiscovery();
  const applyPreset = async (provider: string, mode: "preset" | "all", replacing?: { presetCount: number }) => {
    if (replacing && !(await confirmAction({ message: t("models.presetConfirmReplace", { count: String(replacing.presetCount) }), tone: "danger" }))) return;
    await catalogData.runPresetApply(provider, mode);
  };

  const catalog = catalogState.data ?? catalogData.cached;
  const catalogColdFailure = catalogState.kind === "failed-cold" ? (catalogState.error instanceof Error ? catalogState.error.message : t("models.loadFail")) : null;
  const catalogCold = catalogState.showSkeleton && !catalog;
  const selectedModelMap = selectedModels ?? {};
  const { freeOnly, search, limit, providerCapCustomOpen, providerCapCustomDraft } = st;

  const renderGroup = (group: ProviderModelGroup<ModelRow>) => {
    const { provider, rows, nativeProviderGroup, liveModels, discovery } = group;
    const isCollapsed = st.collapsed.has(provider);
    const isVisible = (model: ModelRow) => modelVisible(selectedModelMap, provider, model.id, model.native === true, disabled.has(model.namespaced));
    const freeOnlyOn = freeOnly[provider] === true;
    const pricingKnown = modelPricingKnown(rows);
    const freeOnlyActive = freeOnlyInForce(freeOnlyOn, rows);
    const scoped = filterFreeModelRows(rows, freeOnlyActive);
    const activeCount = scoped.filter(isVisible).length;
    const recentForProvider = modelDiscovery?.recentArrivals[provider] ?? [];
    const recentIds = new Set(recentForProvider.map(row => row.id));
    const capOn = contextCaps[provider] !== undefined;
    const capDisplayValue = contextCaps[provider] ?? contextCapValues[provider] ?? contextCapValue;
    const capOptions = group.nativeProviderGroup ? NATIVE_CAP_OPTIONS : CAP_OPTIONS;
    const capOptionSet = group.nativeProviderGroup ? NATIVE_CAP_OPTION_SET : CAP_OPTION_SET;
    const discoveryFailure = liveModels && discovery?.status === "failed" ? discovery : undefined;
    const q = (search[provider] ?? "").trim().toLowerCase();
    const filtered = q ? scoped.filter(m => m.id.toLowerCase().includes(q)) : scoped;
    const sorted = filtered.toSorted((a, b) => Number(!isVisible(a)) - Number(!isVisible(b)));
    const shown = limit[provider] ?? PAGE;
    const visible = sorted.slice(0, shown);
    const remaining = filtered.length - visible.length;
    const hasRows = scoped.length > 0;
    const selectionPending = rows.some(model => model.initialSelectionPending);
    const allOn = !hasRows || scoped.every(isVisible);
    const allOff = !hasRows || scoped.every(m => !isVisible(m));
    const bulkToggle = (enable: boolean) => { if (!hasRows || selectionPending) return; void applyVisibility("provider", provider, scoped.map(m => ({ id: m.id, native: m.native === true })), enable); };
    const presetControl = (() => {
      const preset = presets[provider];
      if (!preset) return null;
      const busyHere = busy || presetBusy !== null;
      const stale = preset.mode === "custom" && preset.appliedVersion !== undefined && preset.appliedVersion < preset.availableVersion;
      return (
        <>
          <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.presetLabel")}>
            {(["preset", "all"] as const).map(mode => (
              <button key={mode} type="button" role="radio" aria-checked={preset.mode === mode}
                className={`btn btn-sm${preset.mode === mode ? " btn-primary" : " btn-ghost"}`}
                style={{ background: preset.mode === mode ? undefined : "transparent", color: preset.mode === mode ? undefined : "var(--muted)" }}
                disabled={busy || busyHere || selectionPending}
                onClick={e => { e.stopPropagation(); void applyPreset(provider, mode, mode === "preset" && preset.mode === "custom" ? preset : undefined); }}
              >{t(`models.presetMode_${mode}` as TKey)}</button>
            ))}
            {preset.mode === "custom" && <button type="button" role="radio" aria-checked className="btn btn-sm btn-primary" disabled>{t("models.presetMode_custom")}</button>}
          </div>
          {preset.mode === "preset" && <span className="muted mono text-label">{t("models.presetSummary", { count: String(preset.presetCount), total: String(preset.totalCount), version: String(preset.availableVersion) })}</span>}
          {stale && <span className="badge badge-amber" role="status">{t("models.presetUpdateAvailable", { version: String(preset.availableVersion) })}</span>}
        </>
      );
    })();
    return (
      <ProviderDiscoveryCard key={provider} discovery={discoveryFailure} retained={rows.length}>
        <div className={`row group-head models-provider-head${isCollapsed ? "" : " open"}`}>
          <button
            type="button"
            className="row models-provider-toggle"
            onClick={() => st.toggleCollapse(provider)}
            aria-expanded={!isCollapsed}
            style={{ flex: "1 1 auto", border: 0, background: "transparent", padding: 0, color: "inherit", cursor: "pointer", textAlign: "left" }}
          >
            <IconChevron style={{ width: 14, height: 14, color: "var(--muted)", transform: isCollapsed ? "none" : "rotate(90deg)", transition: "transform .12s" }} />
            <ProviderMark name={provider} />
            <span className="text-body font-semibold" title={providerDisplaySlug(provider)} style={{ whiteSpace: "nowrap" }}>{providerDisplaySlug(provider)}</span>
            {st.aliases.providers[provider] && <span className="models-chip models-chip--identifier mono text-caption">{st.aliases.providers[provider]}</span>}
            {nativeProviderGroup && <span className="models-chip muted mono text-caption">{t("models.nativeGroupLabel")}</span>}
            {discoveryFailure && <span className="badge badge-amber" role="status" title={discoveryFailureLabel(t, discoveryFailure)}>{t("models.discoveryFailedBadge")}</span>}
            <span className="muted mono text-label models-provider-count">{t("models.active", { active: activeCount, total: scoped.length })}</span>
            {recentForProvider.length > 0 && <span className="models-chip mono text-caption">{t("models.newCount", { count: recentForProvider.length })}</span>}
            {isCollapsed && capOn && <span className="models-chip muted mono text-caption">{t("models.contextCappedValue", { value: fmtK(capDisplayValue) })}</span>}
          </button>
          <div className="row models-provider-actions">
            {presetControl}
            <div className="models-bulk" role="group" aria-label={t("modelsV2.bulkLabel")}>
              <button type="button" className="btn btn-ghost btn-sm text-caption" disabled={(busy && !visibility.pending) || allOn || selectionPending} onClick={() => bulkToggle(true)}>{t("models.allOn")}</button>
              <button type="button" className="btn btn-ghost btn-sm text-caption" disabled={(busy && !visibility.pending) || allOff || selectionPending} onClick={() => bulkToggle(false)}>{t("models.allOff")}</button>
            </div>
          </div>
          {!isCollapsed && (
            <div className="row models-provider-actions models-provider-tools" role="group" aria-label={t("modelsV2.providerTools")}>
              <button type="button" className="btn btn-ghost btn-sm models-alias-edit" aria-label={t("models.editProviderAlias")} title={t("models.editProviderAlias")} onClick={() => void st.saveProviderAlias(provider)}><IconPencil style={{ width: 14, height: 14 }} /></button>
              <Switch on={st.aliases.defaults.providers[provider] ?? st.aliases.defaults.global} onClick={() => void st.setDefaultAliases(!(st.aliases.defaults.providers[provider] ?? st.aliases.defaults.global), provider)} label={t("models.useDefaultAliases")} showLabel />
              <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={e => { e.stopPropagation(); st.openCustomAdd(provider, e.currentTarget); }} aria-haspopup="dialog"><span aria-hidden="true">+</span> {t("models.customAdd")}</button>
              <div className="models-cap-cluster">
                <Switch on={capOn} onClick={() => catalogData.toggleProviderCap(provider)} disabled={busy} label={t("models.contextCapLabel")} showLabel />
                <Select value={providerCapCustomOpen[provider] ? CUSTOM_OPTION : String(capDisplayValue)}
                  options={[...(!capOptionSet.has(capDisplayValue) && !providerCapCustomOpen[provider] ? [{ value: String(capDisplayValue), label: fmtK(capDisplayValue) }] : []), ...capOptions.map(v => ({ value: String(v), label: fmtK(v) })), { value: CUSTOM_OPTION, label: t("models.custom") }]}
                  onChange={v => onSelectProviderCap(provider, v)} disabled={busy || !capOn} label={t("models.capValue", { value: fmtK(capDisplayValue) })} title={t("models.contextCapLabel")} />
                {capOn && providerCapCustomOpen[provider] && (
                  <ModelsProviderCustomCapEditor draft={providerCapCustomDraft[provider] ?? ""} busy={busy} t={t}
                    onChange={value => st.setProviderCapCustomDraft(prev => ({ ...prev, [provider]: value }))} onApply={() => catalogData.applyProviderCustomCap(provider, st)} />
                )}
                <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={() => openContextSettings(group)} aria-haspopup="dialog">{t("models.contextSettings")}</button>
              </div>
            </div>
          )}
        </div>
        {!isCollapsed && (
          <div className="models-provider-body">
            {nativeProviderGroup && <p className="muted text-label models-provider-hint">{t("models.nativeHint")}</p>}
            {freeOnlyActive && scoped.length === 0 && rows.length > 0 && (<p className="muted text-label" role="status">{t("models.noFreeMatch")}</p>)}
            <ModelsProviderRowsList group={group} providerSummary={providers.find(p => p.name === provider)} apiBase={apiBase} searchQuery={search[provider] ?? ""}
              freeOnlyOn={freeOnlyOn} pricingKnown={pricingKnown} scopedLength={scoped.length} filteredLength={filtered.length} shown={shown} visible={visible} remaining={remaining}
              recentIds={recentIds} catalogData={catalogData} st={st} t={t} isVisible={isVisible} publishFeedback={publishFeedback} />
          </div>
        )}
      </ProviderDiscoveryCard>
    );
  };

  const visibleGroups = catalogData.selectedProvider ? groups.filter(group => group.provider === catalogData.selectedProvider) : groups;
  const actionToast = <ModelsActionToast ok={ok} status={status} />;
  const v2KeepNativeSlot = (
    <>
        {v2 && v2.multiAgentMode === "v2" && (
          <div className="models-v2-keep-native-row">
            <div className="models-v2-keep-native">
              <span className="models-v2-keep-native-label text-caption">{t("models.keepNativeOnV1")}</span>
              <Switch on={v2.keepNativeChatGptOnV1 === true} onClick={() => void setKeepNativeChatGptOnV1(!v2.keepNativeChatGptOnV1)} disabled={v2Busy} label={t("models.keepNativeOnV1")} />
              <Tooltip content={t("models.keepNativeOnV1Hint")} side="top" maxWidth={360}>
                <span className="models-v2-keep-native-info" aria-label={t("models.keepNativeOnV1Hint")}><IconInfo width={13} height={13} aria-hidden="true" /></span>
              </Tooltip>
            </div>
          </div>
        )}
        {catalogData.pendingSurface && (
          <SubagentSurfaceWarningModal
            reason="selection" mode={catalogData.pendingSurface}
            docsUrl={readSubagentSurfaceAdvisory(v2?.multiAgentSurfaceAdvisory)?.docsUrl ?? SUBAGENT_SURFACE_GUIDE_URL}
            busy={v2Busy}
            onContinue={() => { const next = catalogData.pendingSurface!; setPendingSurface(null); void putV2Setting({ multiAgentMode: next, multiAgentSurfaceAdvisoryAcknowledged: true }); }}
            onChooseV1={() => { setPendingSurface(null); if (v2?.multiAgentMode !== "v1") void putV2Setting({ multiAgentMode: "v1", multiAgentSurfaceAdvisoryAcknowledged: true }); }}
            onDismiss={() => setPendingSurface(null)}
          />
        )}
        {catalogData.plaintextConsent === apiBase && (
          <PlaintextV2ConsentModal
            busy={v2Busy}
            onConfirm={() => void putV2Setting({ multiAgentMode: "v2-plaintext", plaintextAgentMessagesAcknowledged: true }).finally(() => catalogData.setPlaintextConsent(null))}
            onDismiss={() => catalogData.setPlaintextConsent(null)}
          />
        )}
    </>
  );

  const catalogPanel = (
    <div className="models-workspace-shell">
      {actionToast}
      {catalogState.showError && <Notice tone="err">{t("models.loadFail")}</Notice>}
      <IntegrationRefreshWarning failures={catalogData.integrationFailures} />
      <ModelsCatalogControls apiBase={apiBase} catalogActive={catalogActive} catalogData={catalogData} st={st}
        shadowCall={shadowCall} shadowCallSaving={shadowCallSaving} shadowCallOptions={shadowCallOptions} shadowModelOptions={shadowModelOptions}
        autoReview={autoReview} autoReviewSaving={autoReviewSaving} autoReviewOptions={autoReviewOptions} picker={picker} t={t}
        v2KeepNativeSlot={v2KeepNativeSlot} onSaveShadowCall={saveShadowCall} onSaveAutoReview={saveAutoReview}
        onSetMultiAgentMode={mode => void setMultiAgentMode(mode)} onApplyThreads={putV2Threads}
        onInvalidCap={() => publishFeedback(false, t("models.capSaveFailed"))} onRefreshCatalog={() => catalogResource.refresh()} />
      <div className="models-workspace-root" aria-busy={visibility.pending || catalogState.refreshing || undefined}>
        <ModelsProviderRail selected={catalogData.selectedProvider} onSelect={catalogData.setSelectedProvider} all={{ active: effectiveVisibleCount, total: models.length }}
          items={groups.map(({ provider, rows }) => ({ provider, total: rows.length, active: rows.filter(m => modelVisible(selectedModelMap, provider, m.id, m.native === true, disabled.has(m.namespaced))).length }))} />
        <section className="models-workspace-main" aria-label={t("models.workspace.mainAria")}>
          <ModelsCollapseBar busy={busy} customCount={models.filter(m => m.custom).length} t={t} onCollapseAll={() => st.setAllCollapsed(true)} onExpandAll={() => st.setAllCollapsed(false)} />
          <div className="models-provider-list">
            {
              // eslint-disable-next-line react-hooks/refs, react/react-compiler -- The hover ref is only read by row event handlers nested in this renderer.
              visibleGroups.map(group => renderGroup(group))
            }
          </div>
          {groups.length === 0 && <ModelsEmptyCatalogState t={t} />}
        </section>
      </div>
      <ModelsCatalogPanelModals apiBase={apiBase} catalogData={catalogData} st={st} t={t} onFeedback={publishFeedback} />
      {st.contextModalProvider && (
        <ModelsContextSettingsModal provider={st.contextModalProvider} saving={st.contextSaving} error={st.contextError} t={t}
          onClose={() => st.setContextModalProvider(null)} onSave={() => void saveContextSettings()}>
          <div className="models-context-fields">
            <ModelsContextSettingsFields models={st.contextModalModels} modelId={st.contextModelId} defaultDraft={st.contextDefaultDraft}
              modelDrafts={st.contextModelDrafts} saving={st.contextSaving} t={t}
              onDefaultDraftChange={v => { st.setContextDefaultDraft(v); st.setContextDefaultTouched(true); }}
              onSelectModel={st.setContextModelId}
              onModelDraftChange={(id, v) => { st.setContextModelDrafts(cur => ({ ...cur, [id]: v })); st.setContextTouchedModels(cur => new Set(cur).add(id)); }} />
          </div>
        </ModelsContextSettingsModal>
      )}
    </div>
  );

  return (
    <>
      <ModelsReloadFocusBoundary stale={appServerState === "stale"} headRef={reloadHeadRef} bannerRef={reloadBannerRef}>
        <div className="page-head">
          <div className="ui-v2 flex min-w-0 flex-col gap-1">
            <h2 className="m-0 text-title font-semibold tracking-[-0.025em] text-fg">{t("nav.models")}</h2>
            <p className="m-0 text-[14px] leading-5 text-fg-muted">{t(MODELS_SUBTITLE_TKEY[tab][0])}</p>
          </div>
          <div className="page-head-actions">
            {MODELS_SUBTITLE_TKEY[tab][1] && <ModelsAbout key={tab} text={t(MODELS_SUBTITLE_TKEY[tab][1])}>
              {tab === "catalog" && <ModelCatalogDelivery connected={connected} catalogSyncedAt={catalogSyncedAt} />}
            </ModelsAbout>}
            {appServerState !== "stale" && <Button data-models-reload-action ref={reloadHeadRef} variant="outline" size="sm" onClick={() => { void handleCodexRestart(); }} disabled={codexRestarting}>
              <span className={codexRestarting ? "inline-flex animate-spin" : "inline-flex"}><IconRefresh aria-hidden="true" /></span>
              {codexRestarting ? t("dash.codexRestarting") : t("dash.codexRestart")}
            </Button>}
          </div>
        </div>
        <CodexStaleBanner state={appServerState} actionRef={reloadBannerRef} controller={{ restarting: codexRestarting, restart: handleCodexRestart }} />
      </ModelsReloadFocusBoundary>
      <ModelsTabStrip tab={tab} onSelect={selectTab} meta={tabMeta} />

      <div className="models-tab-panel" role="tabpanel" id={modelsPanelDomId("catalog")} aria-labelledby={modelsTabDomId("catalog")} hidden={tab !== "catalog"}>
        <ModelsTabBoundary pageName={t("models.tab.catalog")} t={t}>
          {catalogCold ? <DataSurfaceSkeleton label={t("models.loading")} rows={5} />
            : catalogColdFailure !== null ? (<><Notice tone="err">{catalogColdFailure}</Notice><button type="button" className="btn btn-ghost btn-sm" onClick={() => catalogResource.refresh()}>{t("common.retry")}</button></>)
            : catalogPanel}
        </ModelsTabBoundary>
      </div>
      <div className="models-tab-panel" role="tabpanel" id={modelsPanelDomId("overall")} aria-labelledby={modelsTabDomId("overall")} hidden={tab !== "overall"}>
        {mounted.has("overall") && actionToast}
        {mounted.has("overall") && (
          <ModelsTabBoundary pageName={t("models.tab.overall")} t={t}>
            <ModelsOverallPanel rows={groups.flatMap(group => group.rows)} failures={catalogData.integrationFailures} loading={catalogCold} error={catalogColdFailure} stale={catalogState.showError}
              onRetry={() => catalogResource.refresh()} isOn={row => visibility.visible(row.provider, row.id, row.native === true, savedRowVisible(selectedModelMap, disabled, row))}
              switchDisabled={row => (busy && !visibility.pending) || row.initialSelectionPending === true}
              onToggle={(row, enable) => void applyVisibility("models", row.provider, [rowVisibilityTarget(row)], enable)} />
          </ModelsTabBoundary>
        )}
      </div>
      <div className="models-tab-panel models-tab-panel--fill" role="tabpanel" id={modelsPanelDomId("combos")} aria-labelledby={modelsTabDomId("combos")} hidden={tab !== "combos"}>
        {mounted.has("combos") && <ModelsTabBoundary pageName={t("models.tab.combos")} t={t}><Combos apiBase={apiBase} active={tab === "combos"} onCountChange={catalogData.setComboCount} /></ModelsTabBoundary>}
      </div>
      <div className="models-tab-panel" role="tabpanel" id={modelsPanelDomId("routing")} aria-labelledby={modelsTabDomId("routing")} hidden={tab !== "routing"}>
        {mounted.has("routing") && <ModelsTabBoundary pageName={t("models.tab.routing")} t={t}><RoutingProfiles apiBase={apiBase} active={tab === "routing"} onCountChange={catalogData.setRoutingCount} /></ModelsTabBoundary>}
      </div>
      <div className="models-tab-panel" role="tabpanel" id={modelsPanelDomId("compatibility")} aria-labelledby={modelsTabDomId("compatibility")} hidden={tab !== "compatibility"}>
        {mounted.has("compatibility") && <ModelsTabBoundary pageName={t("models.tab.compatibility")} t={t}><CompatibilityMatrix apiBase={apiBase} active={tab === "compatibility"} onCountChange={setCompatibilityCount} /></ModelsTabBoundary>}
      </div>
      <ModelsCatalogModals apiBase={apiBase} catalogData={catalogData} st={st} onDisplayNameSave={v => void saveDisplayName(v)} onFeedback={publishFeedback} />
    </>
  );
}
