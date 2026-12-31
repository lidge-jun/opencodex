import { useCallback, useMemo, useRef, useState } from "react";
import type { TFn } from "../../i18n/translation-context";
import { readJsonIfOk } from "../../fetch-json";
import { readSessionListCache, writeSessionListCache } from "../../session-list-cache";
import { setClientResourceData } from "../../client-resource";
import { createBoundedFetch } from "../../bounded-fetch";
import { useModelVisibility } from "../../use-model-visibility";
import { buildProviderModelGroups, type ConfiguredProviderSummary } from "../../models-groups";
import {
  clientCatalogRefreshFailures,
  modelVisible as savedModelVisible,
  shouldApplyLoadGeneration,
  type ClientCatalogRefreshFailure,
  type ModelVisibilityScope,
  type ModelVisibilityTarget,
  type ProviderModelMap,
} from "../../model-visibility";
import {
  childCountToThreadLimit,
  CUSTOM_OPTION,
  normalizeV2Status,
  threadLimitToChildCount,
  type ModelPresetView,
  type ModelRow,
  type V2Status,
} from "../../pages/model-options";
import {
  applyModelPresetRequest,
  deleteCustomModelRequest,
  executeDisplayNameSave,
  fetchModelDiscovery,
  fetchModelPresets,
  fetchModelsCatalogData,
  putProviderContextCap,
  putV2SettingRequest,
  saveModelDiscoveryPolicy,
  type CachedModelsPage,
  type ModelDiscoveryView,
} from "./models-catalog-api";
import type { useModelsCatalogState } from "./use-models-catalog-state";

type CatalogDataOptions = {
  apiBase: string;
  cacheKey: string;
  t: TFn;
  publishFeedback: (ok: boolean, message: string) => void;
  setOk: (ok: boolean) => void;
  setStatus: (status: string) => void;
};

function useV2Settings({ apiBase, t, publishFeedback, setOk, setStatus }: Omit<CatalogDataOptions, "cacheKey">) {
  const [v2, setV2] = useState<V2Status | null>(null);
  const [v2Loading, setV2Loading] = useState(true);
  const [v2Busy, setV2Busy] = useState(false);
  const [v2Note, setV2Note] = useState("");
  const v2BusyRef = useRef(false);
  const v2ReadSeqRef = useRef(0);
  const v2WriteSeqRef = useRef(0);
  const [v2HelpOpen, setV2HelpOpen] = useState(false);
  const [pendingSurface, setPendingSurface] = useState<"default" | "v2" | null>(null);
  const [plaintextConsent, setPlaintextConsent] = useState<string | null>(null);

  const loadV2 = useCallback(async () => {
    if (v2BusyRef.current) return;
    const readSeq = ++v2ReadSeqRef.current;
    const writeSeq = v2WriteSeqRef.current;
    const fresh = () => readSeq === v2ReadSeqRef.current && writeSeq === v2WriteSeqRef.current;
    const bounded = createBoundedFetch(15_000);
    try {
      const r = await fetch(`${apiBase}/api/v2`, { signal: bounded.signal });
      if (!fresh()) return;
      if (!(r.headers.get("content-type") ?? "").includes("application/json")) { setV2(null); return; }
      const data = await readJsonIfOk<V2Status>(r);
      if (!fresh()) return;
      setV2(data && typeof data.enabled === "boolean" ? normalizeV2Status(data) : null);
    } catch {
      if (fresh()) setV2(null);
    } finally {
      bounded.clear();
      setV2Loading(false);
    }
  }, [apiBase]);

  const v2ThreadsChildren = v2?.maxConcurrentThreadsPerSession != null
    ? threadLimitToChildCount(v2.maxConcurrentThreadsPerSession, v2.enabled)
    : null;

  const runV2Setting = async (body: Record<string, unknown>) => {
    if (!v2 || v2BusyRef.current) return null;
    setV2Busy(true);
    v2BusyRef.current = true;
    v2WriteSeqRef.current++;
    setV2Note("");
    setStatus("");
    try {
      const result = await putV2SettingRequest(apiBase, body, t);
      if (!result.ok) { setOk(false); setStatus(result.message); return null; }
      setOk(true);
      setStatus(t("models.v2Applied"));
      setV2Note((result.data.warnings ?? []).join(" "));
      return result.data;
    } finally {
      setV2Busy(false);
      v2BusyRef.current = false;
    }
  };

  const runV2Threads = async (value: number): Promise<boolean> => {
    if (!v2 || v2BusyRef.current) return false;
    const threadLimit = childCountToThreadLimit(value, v2.enabled);
    if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(threadLimit)) {
      publishFeedback(false, t("models.v2ThreadsInvalid"));
      return false;
    }
    if (v2ThreadsChildren === value) return true;
    setV2Busy(true);
    v2BusyRef.current = true;
    v2WriteSeqRef.current++;
    setV2Note("");
    setStatus("");
    try {
      const result = await putV2SettingRequest(apiBase, { maxConcurrentThreadsPerSession: threadLimit }, t);
      if (!result.ok) { setOk(false); setStatus(result.message); return false; }
      setV2(normalizeV2Status(result.data));
      setOk(true);
      setStatus(t("models.v2ThreadsApplied"));
      return true;
    } finally {
      setV2Busy(false);
      v2BusyRef.current = false;
    }
  };

  return {
    v2, setV2, v2Loading, v2Busy, v2Note, v2BusyRef, loadV2,
    v2HelpOpen, setV2HelpOpen, pendingSurface, setPendingSurface, plaintextConsent, setPlaintextConsent,
    v2ThreadsChildren, runV2Setting, runV2Threads,
  };
}

function useModelDiscovery(apiBase: string, load: () => Promise<boolean>) {
  const [modelDiscovery, setModelDiscovery] = useState<ModelDiscoveryView | null>(null);

  const refreshModelDiscovery = useCallback(async () => {
    setModelDiscovery(await fetchModelDiscovery(apiBase));
  }, [apiBase]);

  const saveModelDiscovery = useCallback(async (policy: "on" | "off" | "admit", provider?: string) => {
    await saveModelDiscoveryPolicy(apiBase, policy, provider);
    await Promise.all([refreshModelDiscovery(), load()]);
  }, [apiBase, load, refreshModelDiscovery]);

  return { modelDiscovery, refreshModelDiscovery, saveModelDiscovery };
}

async function saveCatalogDisplayName(
  apiBase: string,
  t: TFn,
  setModels: (update: (current: ModelRow[]) => ModelRow[]) => void,
  load: (force: boolean, signal: AbortSignal) => Promise<boolean>,
  displayName: string | null | undefined,
  st: ReturnType<typeof useModelsCatalogState>,
): Promise<{ ok: true; confirmed: boolean } | { ok: false }> {
  const model = st.displayNameModel;
  if (!model || st.displayNameSavingRef.current) return { ok: false };
  const bounded = createBoundedFetch(60_000);
  st.displayNameRequestRef.current = bounded;
  st.displayNameSavingRef.current = true;
  st.setDisplayNameSaving(true);
  st.setDisplayNameRequestError(null);
  try {
    const outcome = await executeDisplayNameSave({
      apiBase,
      model,
      displayName,
      recovery: st.displayNameRecovery,
      bounded,
      t,
      onReceiptApplied: fields => {
        setModels(current => current.map(row => row.namespaced === model.namespaced ? { ...row, ...fields } : row));
        st.setDisplayNameModel({ ...model, ...fields });
        st.setDisplayNameCurrentPending(fields.displayName === undefined);
      },
      reloadCatalog: signal => load(true, signal),
    });
    if (st.displayNameRequestRef.current !== bounded) return { ok: false };
    if (outcome.ok) return { ok: true, confirmed: outcome.confirmed };
    if (outcome.unknownOutcome && !outcome.confirmed) st.setDisplayNameCurrentPending(true);
    st.setDisplayNameRecovery(outcome.nextRecovery);
    st.setDisplayNameRequestError(outcome.errorMessage);
    return { ok: false };
  } finally {
    bounded.clear();
    if (st.displayNameRequestRef.current === bounded) {
      st.displayNameRequestRef.current = null;
      st.displayNameSavingRef.current = false;
      st.setDisplayNameSaving(false);
    }
  }
}

export function useModelsCatalogData({
  apiBase,
  cacheKey,
  t,
  publishFeedback,
  setOk,
  setStatus,
}: CatalogDataOptions) {
  const cached = useMemo(() => readSessionListCache<CachedModelsPage>(cacheKey), [cacheKey]);
  const [models, setModels] = useState<ModelRow[]>(() => cached?.models ?? []);
  const [providers, setProviders] = useState<ConfiguredProviderSummary[]>(() => cached?.providers ?? []);
  const [disabled, setDisabled] = useState<Set<string>>(() => new Set(cached?.disabled ?? []));
  const [selectedModels, setSelectedModels] = useState<ProviderModelMap | null>(() => cached?.selectedModels ?? null);
  const [contextCaps, setContextCaps] = useState<Record<string, number>>(() => cached?.contextCaps ?? {});
  const [contextCapValues, setContextCapValues] = useState<Record<string, number>>(() => cached?.contextCapValues ?? {});
  const [contextCapValue, setContextCapValue] = useState(() => cached?.contextCapValue ?? 350_000);
  const [integrationFailures, setIntegrationFailures] = useState<ClientCatalogRefreshFailure[]>([]);
  const [comboCount, setComboCount] = useState<number | null>(null);
  const [routingCount, setRoutingCount] = useState<number | null>(null);
  const [compatibilityCount, setCompatibilityCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const catalogMutationRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const loadPendingRef = useRef(false);
  const refreshPickerRef = useRef<() => void>(() => {});
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);

  const [presets, setPresets] = useState<Record<string, ModelPresetView>>({});
  const [presetBusy, setPresetBusy] = useState<string | null>(null);
  const v2Settings = useV2Settings({ apiBase, t, publishFeedback, setOk, setStatus });

  const fetchCatalog = useCallback(async (signal: AbortSignal): Promise<CachedModelsPage> => {
    const generation = loadGenerationRef.current;
    const next = await fetchModelsCatalogData(apiBase, signal);
    if (generation === loadGenerationRef.current) writeSessionListCache(cacheKey, next);
    return next;
  }, [apiBase, cacheKey]);

  const applyCatalog = useCallback((next: CachedModelsPage) => {
    const nextGroups = buildProviderModelGroups(next.models, next.providers);
    setSelectedProvider(prev => (prev !== null && !nextGroups.some(group => group.provider === prev) ? null : prev));
    setModels(next.models);
    setProviders(next.providers);
    setDisabled(new Set(next.disabled));
    setSelectedModels(next.selectedModels);
    setContextCapValue(next.contextCapValue);
    setContextCaps(next.contextCaps);
    setContextCapValues(next.contextCapValues ?? next.contextCaps);
  }, []);

  const load = useCallback(async (force = false, signal?: AbortSignal): Promise<boolean> => {
    if (loadPendingRef.current && !force) return false;
    loadPendingRef.current = true;
    const generation = ++loadGenerationRef.current;
    try {
      const next = await fetchCatalog(signal ?? new AbortController().signal);
      if (!shouldApplyLoadGeneration(generation, loadGenerationRef.current)) return false;
      applyCatalog(next);
      setClientResourceData(cacheKey, next);
      refreshPickerRef.current();
      return true;
    } catch {
      return false;
    } finally {
      if (shouldApplyLoadGeneration(generation, loadGenerationRef.current)) loadPendingRef.current = false;
    }
  }, [applyCatalog, cacheKey, fetchCatalog]);

  const visibility = useModelVisibility(apiBase, {
    onQueued: () => { ++loadGenerationRef.current; setStatus(""); },
    onBusy: value => {
      ++loadGenerationRef.current;
      loadPendingRef.current = false;
      catalogMutationRef.current = value;
      busyRef.current = value;
      setBusy(value);
    },
    onResponse: body => {
      const failures = clientCatalogRefreshFailures(body);
      if (failures !== undefined) setIntegrationFailures(failures);
    },
    refresh: signal => load(true, signal),
    onSettled: error => { setOk(!error); setStatus(t(error ?? "models.applied")); },
  });

  const modelVisible = useCallback((selected: ProviderModelMap, provider: string, id: string, native: boolean, blocked: boolean) =>
    visibility.visible(provider, id, native, savedModelVisible(selected, provider, id, native, blocked)),
  [visibility]);

  const applyVisibility = useCallback(async (
    scope: ModelVisibilityScope,
    provider: string,
    targets: ModelVisibilityTarget[],
    enabled: boolean,
  ) => {
    if (busyRef.current && !visibility.isRunning()) return;
    visibility.enqueue(scope, provider, targets, enabled);
  }, [visibility]);

  const groups = useMemo(() => buildProviderModelGroups(models, providers), [models, providers]);

  const allCapped = useMemo(() => {
    const routed = groups.filter(group => !group.native);
    return routed.length > 0
      && routed.every(group => contextCaps[group.provider] === contextCapValue)
      && Object.keys(contextCaps).every(key => contextCaps[key] === contextCapValue);
  }, [groups, contextCaps, contextCapValue]);

  const putCap = async (body: Record<string, unknown>) => {
    setBusy(true);
    busyRef.current = true;
    setStatus("");
    try {
      const result = await putProviderContextCap(apiBase, body, t);
      if (!result.ok) { setOk(false); setStatus(result.message); return; }
      const data = result.data;
      if (typeof data?.value === "number" && Number.isFinite(data.value) && data.value > 0) setContextCapValue(data.value);
      setContextCaps(data?.caps ?? {});
      setContextCapValues(data?.values ?? data?.caps ?? {});
      setOk(true);
      setStatus(t("models.capApplied"));
      await load(true);
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  };

  const toggleProviderCap = (provider: string) => {
    void putCap({ provider, enabled: contextCaps[provider] === undefined });
  };

  const setGlobalCap = (value: number) => {
    if (Number.isSafeInteger(value) && value > 0) void putCap(allCapped ? { value, setAll: true } : { value });
  };

  const onSelectProviderCap = (
    provider: string,
    raw: string,
    st: ReturnType<typeof useModelsCatalogState>,
  ) => {
    if (raw === CUSTOM_OPTION) {
      st.setProviderCapCustomOpen(prev => ({ ...prev, [provider]: true }));
      st.setProviderCapCustomDraft(prev => ({ ...prev, [provider]: String(contextCaps[provider] ?? contextCapValues[provider] ?? contextCapValue) }));
      return;
    }
    st.setProviderCapCustomOpen(prev => ({ ...prev, [provider]: false }));
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0 && value !== contextCaps[provider]) {
      void putCap({ provider, enabled: true, value });
    }
  };

  const applyProviderCustomCap = (
    provider: string,
    st: ReturnType<typeof useModelsCatalogState>,
  ) => {
    const value = Number((st.providerCapCustomDraft[provider] ?? "").replace(/[_,\s]/g, ""));
    if (!Number.isSafeInteger(value) || value <= 0) { publishFeedback(false, t("models.capSaveFailed")); return; }
    st.setProviderCapCustomOpen(prev => ({ ...prev, [provider]: false }));
    void putCap({ provider, enabled: true, value });
  };

  const refreshPresets = useCallback(async () => {
    setPresets(await fetchModelPresets(apiBase));
  }, [apiBase]);

  const { modelDiscovery, refreshModelDiscovery, saveModelDiscovery } = useModelDiscovery(apiBase, load);

  const runPresetApply = async (provider: string, mode: "preset" | "all") => {
    if (catalogMutationRef.current) return;
    catalogMutationRef.current = true;
    setPresetBusy(provider);
    setBusy(true);
    busyRef.current = true;
    try {
      const result = await applyModelPresetRequest({ apiBase, provider, mode, t });
      if (result.failures !== undefined) setIntegrationFailures(result.failures);
      publishFeedback(result.ok, result.message);
      if (!result.requestFailed) {
        await Promise.all([refreshPresets(), load()]);
      }
    } finally {
      setPresetBusy(null);
      setBusy(false);
      busyRef.current = false;
      catalogMutationRef.current = false;
    }
  };

  const deleteCustomModel = async (id: string, name: string) => {
    const result = await deleteCustomModelRequest(apiBase, id, name, t);
    if (result.cancelled) return;
    publishFeedback(result.ok, result.message);
    if (result.ok) await load(true);
  };

  const runDisplayNameSave = (
    displayName: string | null | undefined,
    st: ReturnType<typeof useModelsCatalogState>,
  ) => saveCatalogDisplayName(apiBase, t, setModels, load, displayName, st);

  const setRefreshPicker = useCallback((fn: () => void) => {
    refreshPickerRef.current = fn;
  }, []);

  const readCatalogForSurface = useCallback(async (signal: AbortSignal): Promise<CachedModelsPage> => {
    const generation = loadGenerationRef.current;
    const next = await fetchCatalog(signal);
    if (signal.aborted) throw new Error("models request aborted");
    if (!catalogMutationRef.current && generation === loadGenerationRef.current) applyCatalog(next);
    return next;
  }, [applyCatalog, fetchCatalog]);

  return {
    cached, models, providers, disabled, selectedModels, groups,
    contextCaps, contextCapValues, contextCapValue, integrationFailures,
    comboCount, setComboCount, routingCount, setRoutingCount, compatibilityCount, setCompatibilityCount,
    busy, selectedProvider, setSelectedProvider,
    ...v2Settings, presets, modelDiscovery, presetBusy,
    visibility, modelVisible, applyVisibility, load,
    allCapped, putCap, toggleProviderCap, setGlobalCap, onSelectProviderCap, applyProviderCustomCap,
    refreshPresets, refreshModelDiscovery, saveModelDiscovery,
    runPresetApply, deleteCustomModel, runDisplayNameSave, setRefreshPicker, readCatalogForSurface,
  };
}
