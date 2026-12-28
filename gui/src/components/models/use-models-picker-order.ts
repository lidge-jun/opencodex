import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createBoundedFetch, type BoundedFetch } from "../../bounded-fetch";
import { setClientResourceData } from "../../client-resource";
import { useDataSurface } from "../../data-surface";
import { readJsonOrThrow } from "../../fetch-json";
import type { TFn } from "../../i18n/shared";
import {
  isModelPickerUsage,
  isPickerOrderSaved,
  isPickerOrderSettings,
  modelPickerOrder,
  modelPickerOrderMode,
  type ModelPickerOrderMode,
  type ModelPickerUsage,
  type PickerOrderSaved,
  type PickerOrderSettings,
} from "../../model-picker-order";
import type { ModelRow } from "../../pages/models-shared";
import { readSessionListCache, writeSessionListCache } from "../../session-list-cache";

export interface UseModelsPickerOrderOptions {
  apiBase: string;
  cacheKey: string;
  catalogActive: boolean;
  models: readonly ModelRow[];
  t: TFn;
  publishFeedback: (ok: boolean, message: string) => void;
  reloadAppServerState: () => Promise<void>;
}

interface FlightState {
  generation: number;
  flight: BoundedFetch | null;
}

/**
 * Owns `/api/subagent-models` picker-order reads, per-visit mode draft, and single-flight PUT saves.
 *
 * Every transition of `apiBase` or `catalogActive` starts a new monotonic `visitId`, ensuring
 * neither an aborted in-flight `busy` state nor an unsaved mode draft survives a tab round-trip
 * or API-target switch.
 */
export function useModelsPickerOrder({
  apiBase,
  cacheKey,
  catalogActive,
  models,
  t,
  publishFeedback,
  reloadAppServerState,
}: UseModelsPickerOrderOptions) {
  const pickerCacheKey = `${cacheKey}:picker-order`;
  const scopeKey = `${apiBase}\0${catalogActive ? "1" : "0"}`;
  const cachedPicker = useMemo(() => {
    const value = readSessionListCache<unknown>(pickerCacheKey);
    return isPickerOrderSettings(value) ? value : undefined;
  }, [pickerCacheKey]);

  const [scopeState, setScopeState] = useState<{ scope: string; visitId: number }>({ scope: scopeKey, visitId: 0 });
  const [draftState, setDraftState] = useState<{ visitId: number; mode: ModelPickerOrderMode } | null>(() => {
    if (!catalogActive || !cachedPicker) return null;
    const inferred = modelPickerOrderMode(
      cachedPicker.pickerAvailable,
      cachedPicker.pickerOrder,
      cachedPicker.pickerOrderMode,
    );
    return inferred === "custom" ? { visitId: 0, mode: "custom" } : null;
  });
  const [busyState, setBusyState] = useState<{ visitId: number; busy: boolean }>({ visitId: 0, busy: false });
  const flightStateRef = useRef<FlightState>({ generation: 0, flight: null });

  let visitId = scopeState.visitId;
  if (scopeState.scope !== scopeKey) {
    visitId = scopeState.visitId + 1;
    setScopeState({ scope: scopeKey, visitId });
    setDraftState(null);
    setBusyState({ visitId, busy: false });
  }

  const setPickerDraft = useCallback((mode: ModelPickerOrderMode | null) => {
    setDraftState(mode === null ? null : { visitId, mode });
  }, [visitId]);

  const setPickerBusy = useCallback((busy: boolean) => {
    setBusyState({ visitId, busy });
  }, [visitId]);

  const loadPickerSettings = useCallback(async (signal: AbortSignal) => {
    const activeVisit = visitId;
    const response = await fetch(`${apiBase}/api/subagent-models`, { signal });
    const data = await readJsonOrThrow<unknown>(response);
    if (!isPickerOrderSettings(data)) throw new Error("picker settings payload missing");
    if (signal.aborted) throw new Error("picker settings request aborted");
    writeSessionListCache(pickerCacheKey, data);
    // Pin inferred Custom before any later GET can switch mode and unmount its draft.
    if (modelPickerOrderMode(data.pickerAvailable, data.pickerOrder, data.pickerOrderMode) === "custom") {
      setDraftState(prev => (prev && prev.visitId === activeVisit ? prev : { visitId: activeVisit, mode: "custom" }));
    }
    return data;
  }, [apiBase, pickerCacheKey, visitId]);

  const pickerResource = useDataSurface<PickerOrderSettings>(
    pickerCacheKey,
    [apiBase],
    loadPickerSettings,
    { isEmpty: () => false, enabled: catalogActive, deadlineMs: 15_000, initialData: cachedPicker },
  );

  const pickerSettings = pickerResource.state.data;
  const savedPickerMode = modelPickerOrderMode(
    pickerSettings?.pickerAvailable ?? [],
    pickerSettings?.pickerOrder ?? [],
    pickerSettings?.pickerOrderMode,
  );
  const pickerDraft = draftState?.visitId === visitId ? draftState.mode : null;
  // Pin inferred Custom before any late GET can switch mode and unmount an active custom order
  // editor draft — including after a Catalog -> other tab -> Catalog round-trip with cached data.
  if (catalogActive && pickerDraft === null && savedPickerMode === "custom") {
    setDraftState({ visitId, mode: "custom" });
  }
  const pickerMode = pickerDraft ?? savedPickerMode;
  const pickerBusy = busyState.visitId === visitId ? busyState.busy : false;

  useEffect(() => {
    const state = flightStateRef.current;
    state.generation++;
    return () => {
      state.generation++;
      state.flight?.controller.abort();
      state.flight?.clear();
      state.flight = null;
    };
  }, [apiBase, catalogActive]);

  const acceptPickerOrder = useCallback((data: PickerOrderSaved & { catalogRefresh?: unknown }, custom = false) => {
    const next: PickerOrderSettings = {
      pickerOrder: data.pickerOrder,
      pickerOrderMode: data.pickerOrderMode,
      pickerAvailable: [],
    };
    setClientResourceData(pickerCacheKey, next);
    writeSessionListCache(pickerCacheKey, next);
    if (custom) setDraftState({ visitId, mode: "custom" });
    pickerResource.refresh();
    const refresh = data.catalogRefresh;
    const converged = refresh !== null && typeof refresh === "object"
      && "status" in refresh && refresh.status === "committed"
      && "degraded" in refresh && refresh.degraded === false;
    publishFeedback(converged, t(converged ? "models.pickerOrder.saved" : "models.pickerOrder.pending"));
    void reloadAppServerState();
  }, [pickerCacheKey, pickerResource, publishFeedback, reloadAppServerState, t, visitId]);

  const savePickerOrder = useCallback(async () => {
    const state = flightStateRef.current;
    if (state.flight || !pickerSettings || pickerResource.state.showError || pickerMode === "custom") return;
    const owner = state.generation;
    const activeVisit = visitId;
    const mode = pickerMode;
    const available = pickerSettings.pickerAvailable;
    const bounded = createBoundedFetch(15_000);
    state.flight = bounded;
    setBusyState({ visitId: activeVisit, busy: true });
    const owns = () => state.generation === owner && state.flight === bounded;
    const current = () => owns() && !bounded.signal.aborted;
    try {
      let usage: ModelPickerUsage[] = [];
      if (mode === "most-used") {
        const response = await fetch(`${apiBase}/api/usage?range=all&surface=all`, { signal: bounded.signal });
        if (!current()) return;
        const payload = await readJsonOrThrow<{ models?: unknown; usageIncomplete?: unknown }>(response, t("models.pickerOrder.usageFailed"));
        if (!current()) return;
        if (payload?.usageIncomplete === true) throw new Error(t("models.pickerOrder.usageIncomplete"));
        if (!isModelPickerUsage(payload?.models)) throw new Error(t("models.pickerOrder.usageFailed"));
        usage = payload.models;
      }
      if (!current()) return;
      const order = modelPickerOrder(mode, available, usage, [...models]);
      const response = await fetch(`${apiBase}/api/subagent-models`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        signal: bounded.signal,
        body: JSON.stringify({ pickerOrder: order, pickerOrderMode: mode === "default" ? null : mode }),
      });
      if (!current()) return;
      const data = await readJsonOrThrow<unknown>(response, t("models.saveFailed"));
      if (!isPickerOrderSaved(data) || !("ok" in data) || data.ok !== true) throw new Error(t("models.saveFailed"));
      if (!current()) return;
      acceptPickerOrder({
        pickerOrder: data.pickerOrder,
        pickerOrderMode: data.pickerOrderMode,
        catalogRefresh: "catalogRefresh" in data ? data.catalogRefresh : undefined,
      });
      setDraftState(null);
    } catch (error) {
      if (owns()) {
        publishFeedback(false, error instanceof Error ? error.message : t("models.networkError"));
      }
    } finally {
      bounded.clear();
      if (owns()) {
        state.flight = null;
        setBusyState({ visitId: activeVisit, busy: false });
      }
    }
  }, [acceptPickerOrder, apiBase, models, pickerMode, pickerResource.state.showError, pickerSettings, publishFeedback, t, visitId]);

  return {
    pickerSettings,
    pickerMode,
    savedPickerMode,
    pickerBusy,
    pickerRefreshing: pickerResource.state.refreshing,
    pickerShowError: pickerResource.state.showError,
    setPickerDraft,
    setPickerBusy,
    refreshPicker: pickerResource.refresh,
    acceptPickerOrder,
    savePickerOrder,
  };
}
