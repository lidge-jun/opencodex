import { useCallback, useEffect, useRef, useState } from "react";
import type { TFn } from "../../i18n/translation-context";
import { readJsonIfOk } from "../../fetch-json";
import type { BoundedFetch } from "../../bounded-fetch";
import type { ProviderModelGroup } from "../../models-groups";
import { editModelAlias, editProviderAlias } from "../../pages/models-alias-editing";
import { readCollapsedProviders, writeCollapsedProviders, type ModelRow } from "../../pages/model-options";
import { readModelsTab, selectModelsTab, type ModelsTab } from "../../pages/models-tab";
import type { CustomModelDialogTarget } from "../models/CustomModelDialog";
import {
  buildContextModalInit,
  type AliasView,
  type ContextModalSnapshot,
  type DisplayNameRecoveryState,
} from "./models-catalog-api";

const EMPTY_ALIASES: AliasView = { providers: {}, models: {}, defaults: { global: false, providers: {} } };

export function useModelsTabState() {
  const [tab, setTab] = useState<ModelsTab>(readModelsTab);
  const [mounted, setMounted] = useState<ReadonlySet<ModelsTab>>(() => new Set([readModelsTab()]));

  const activateTab = useCallback((next: ModelsTab) => {
    setTab(next);
    setMounted(current => (current.has(next) ? current : new Set([...current, next])));
  }, []);

  useEffect(() => {
    const syncFromHash = () => activateTab(readModelsTab());
    window.addEventListener("hashchange", syncFromHash);
    window.addEventListener("popstate", syncFromHash);
    return () => {
      window.removeEventListener("hashchange", syncFromHash);
      window.removeEventListener("popstate", syncFromHash);
    };
  }, [activateTab]);

  const selectTab = useCallback((next: ModelsTab) => {
    selectModelsTab(next);
    activateTab(next);
  }, [activateTab]);

  return { tab, mounted, selectTab };
}

const EMPTY_COLLAPSED = new Set<string>();

export function useModelsCatalogState({
  apiBase,
  groups,
  t,
  publishFeedback,
}: {
  apiBase: string;
  groups: ProviderModelGroup<ModelRow>[];
  t: TFn;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const [search, setSearch] = useState<Record<string, string>>({});
  const [freeOnly, setFreeOnly] = useState<Record<string, boolean>>({});
  const [limit, setLimit] = useState<Record<string, number>>({});
  const [providerCapCustomOpen, setProviderCapCustomOpen] = useState<Record<string, boolean>>({});
  const [providerCapCustomDraft, setProviderCapCustomDraft] = useState<Record<string, string>>({});
  const [collapsedState, setCollapsedState] = useState<Set<string> | null>(() => readCollapsedProviders());
  const needsDefaultPersistRef = useRef(collapsedState === null);

  if (collapsedState === null && groups.length > 0) {
    setCollapsedState(new Set(groups.map(group => group.provider)));
  }

  const collapsed = collapsedState ?? EMPTY_COLLAPSED;

  useEffect(() => {
    if (!needsDefaultPersistRef.current || collapsedState === null) return;
    needsDefaultPersistRef.current = false;
    writeCollapsedProviders(collapsedState);
  }, [collapsedState]);

  const toggleCollapse = useCallback((provider: string) => {
    needsDefaultPersistRef.current = false;
    const next = new Set(collapsedState ?? EMPTY_COLLAPSED);
    if (next.has(provider)) next.delete(provider); else next.add(provider);
    writeCollapsedProviders(next);
    setCollapsedState(next);
  }, [collapsedState]);

  const setAllCollapsed = useCallback((collapse: boolean) => {
    needsDefaultPersistRef.current = false;
    const next = collapse ? new Set(groups.map(group => group.provider)) : new Set<string>();
    writeCollapsedProviders(next);
    setCollapsedState(next);
  }, [groups]);

  const [aliases, setAliases] = useState<AliasView>(EMPTY_ALIASES);
  const [showAliases, setShowAliases] = useState(false);
  const reloadAliases = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`${apiBase}/api/aliases`, { signal });
    const data = await readJsonIfOk<AliasView>(response);
    if (data && !signal?.aborted) setAliases(data);
  }, [apiBase]);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${apiBase}/api/aliases`, { signal: controller.signal })
      .then(response => readJsonIfOk<AliasView>(response))
      .then(data => { if (data && !controller.signal.aborted) setAliases(data); })
      .catch(() => {
        // Ignore aborted or failed initial alias lookup.
      });
    return () => controller.abort();
  }, [apiBase]);

  const saveProviderAlias = useCallback((provider: string) =>
    editProviderAlias(provider, aliases.providers[provider] ?? "", { apiBase, t, reloadAliases, publishFeedback }),
  [aliases.providers, apiBase, publishFeedback, reloadAliases, t]);

  const saveModelAlias = useCallback((provider: string, model: string) =>
    editModelAlias(provider, model, aliases.models[provider]?.[model]?.alias ?? "", { apiBase, t, reloadAliases, publishFeedback }),
  [aliases.models, apiBase, publishFeedback, reloadAliases, t]);

  const setDefaultAliases = useCallback(async (enabled: boolean, provider?: string) => {
    const response = await fetch(`${apiBase}/api/default-aliases`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled, ...(provider ? { provider } : {}) }),
    });
    if (response.ok) await reloadAliases();
  }, [apiBase, reloadAliases]);

  const [contextModalProvider, setContextModalProvider] = useState<string | null>(null);
  const [contextModalModels, setContextModalModels] = useState<string[]>([]);
  const [contextModelId, setContextModelId] = useState("");
  const [contextDefaultDraft, setContextDefaultDraft] = useState("");
  const [contextModelDrafts, setContextModelDrafts] = useState<Record<string, string>>({});
  const [contextSnapshot, setContextSnapshot] = useState<ContextModalSnapshot>({ contextWindow: null, modelContextWindows: {} });
  const [contextTouchedModels, setContextTouchedModels] = useState<Set<string>>(() => new Set());
  const [contextDefaultTouched, setContextDefaultTouched] = useState(false);
  const [contextSaving, setContextSaving] = useState(false);
  const [contextError, setContextError] = useState("");

  const openContextSettings = useCallback((group: ProviderModelGroup<ModelRow>) => {
    const init = buildContextModalInit(group);
    setContextModalProvider(init.provider);
    setContextModalModels(init.modelIds);
    setContextModelId(init.modelId);
    setContextDefaultDraft(init.defaultDraft);
    setContextModelDrafts(init.modelDrafts);
    setContextSnapshot(init.snapshot);
    setContextTouchedModels(new Set());
    setContextDefaultTouched(false);
    setContextError("");
  }, []);

  const [hoveredModel, setHoveredModel] = useState<{ namespaced: string; rect: DOMRect } | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
  }, []);

  const onRowEnter = useCallback((namespaced: string, el: HTMLElement) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      setHoveredModel({ namespaced, rect: el.getBoundingClientRect() });
    }, 300);
  }, []);
  const onRowFocus = useCallback((namespaced: string, el: HTMLElement) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    setHoveredModel({ namespaced, rect: el.getBoundingClientRect() });
  }, []);
  const onRowLeave = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => setHoveredModel(null), 120);
  }, []);
  const keepRowTipOpen = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
  }, []);

  const [customModalTarget, setCustomModalTarget] = useState<CustomModelDialogTarget | null>(null);
  const customModalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const providerSearchRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [priceModel, setPriceModel] = useState<ModelRow | null>(null);
  const priceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [settingsModel, setSettingsModel] = useState<ModelRow | null>(null);

  const [displayNameModel, setDisplayNameModel] = useState<ModelRow | null>(null);
  const [displayNameSaving, setDisplayNameSaving] = useState(false);
  const [displayNameRequestError, setDisplayNameRequestError] = useState<string | null>(null);
  const [displayNameRecovery, setDisplayNameRecovery] = useState<DisplayNameRecoveryState | null>(null);
  const [displayNameCurrentPending, setDisplayNameCurrentPending] = useState(false);
  const displayNameRequestRef = useRef<BoundedFetch | null>(null);
  const displayNameSavingRef = useRef(false);
  const displayNameTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => () => {
    displayNameRequestRef.current?.controller.abort();
    displayNameRequestRef.current?.clear();
    displayNameRequestRef.current = null;
  }, []);

  const finishDisplayNameEdit = useCallback(() => {
    const trigger = displayNameTriggerRef.current;
    setDisplayNameModel(null);
    setDisplayNameRequestError(null);
    setDisplayNameRecovery(null);
    setDisplayNameCurrentPending(false);
    window.setTimeout(() => { if (trigger?.isConnected) trigger.focus(); }, 0);
  }, []);

  const closeDisplayNameEdit = useCallback(() => {
    if (!displayNameSavingRef.current) finishDisplayNameEdit();
  }, [finishDisplayNameEdit]);

  const registerSearchInput = useCallback((provider: string, el: HTMLInputElement | null) => {
    providerSearchRefs.current[provider] = el;
  }, []);

  const clearProviderSearch = useCallback((provider: string) => {
    setSearch(prev => ({ ...prev, [provider]: "" }));
    window.setTimeout(() => {
      const input = providerSearchRefs.current[provider];
      if (input?.isConnected) input.focus();
    }, 0);
  }, []);

  const openDisplayNameEdit = useCallback((model: ModelRow, trigger: HTMLButtonElement) => {
    displayNameTriggerRef.current = trigger;
    setDisplayNameRequestError(null);
    setDisplayNameRecovery(null);
    setDisplayNameCurrentPending(false);
    setDisplayNameModel(model);
  }, []);

  const openPriceEdit = useCallback((model: ModelRow, trigger: HTMLButtonElement) => {
    priceTriggerRef.current = trigger;
    setPriceModel(model);
  }, []);

  const closePriceEdit = useCallback(() => {
    const trigger = priceTriggerRef.current;
    setPriceModel(null);
    window.setTimeout(() => { if (trigger?.isConnected) trigger.focus(); }, 0);
  }, []);

  const openCustomAdd = useCallback((provider: string, trigger: HTMLButtonElement) => {
    customModalTriggerRef.current = trigger;
    setCustomModalTarget({ mode: "add", provider });
  }, []);

  const openCustomEdit = useCallback((model: ModelRow, trigger: HTMLButtonElement) => {
    customModalTriggerRef.current = trigger;
    setCustomModalTarget({ mode: "edit", model });
  }, []);

  const closeCustomModal = useCallback(() => {
    const trigger = customModalTriggerRef.current;
    setCustomModalTarget(null);
    window.setTimeout(() => { if (trigger?.isConnected) trigger.focus(); }, 0);
  }, []);

  return {
    search, setSearch, freeOnly, setFreeOnly, limit, setLimit,
    providerCapCustomOpen, setProviderCapCustomOpen, providerCapCustomDraft, setProviderCapCustomDraft,
    collapsed, toggleCollapse, setAllCollapsed,
    aliases, showAliases, setShowAliases, saveProviderAlias, saveModelAlias, setDefaultAliases,
    contextModalProvider, setContextModalProvider, contextModalModels, contextModelId, setContextModelId,
    contextDefaultDraft, setContextDefaultDraft, contextModelDrafts, setContextModelDrafts,
    contextSnapshot, contextTouchedModels, setContextTouchedModels, contextDefaultTouched, setContextDefaultTouched,
    contextSaving, setContextSaving, contextError, setContextError, openContextSettings,
    hoveredModel, setHoveredModel, onRowEnter, onRowFocus, onRowLeave, keepRowTipOpen,
    customModalTarget, openCustomAdd, openCustomEdit, closeCustomModal,
    registerSearchInput, clearProviderSearch, priceModel, openPriceEdit, closePriceEdit,
    settingsModel, setSettingsModel,
    displayNameModel, setDisplayNameModel, displayNameSaving, setDisplayNameSaving,
    displayNameRequestError, setDisplayNameRequestError, displayNameRecovery, setDisplayNameRecovery,
    displayNameCurrentPending, setDisplayNameCurrentPending, displayNameRequestRef, displayNameSavingRef,
    openDisplayNameEdit, finishDisplayNameEdit, closeDisplayNameEdit,
  };
}
