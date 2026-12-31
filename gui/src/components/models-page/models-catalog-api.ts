import type { TFn, TKey } from "../../i18n/translation-context";
import type { ModelsTab } from "../../pages/models-tab";

export const MODELS_SUBTITLE_TKEY: Record<ModelsTab, [lede: TKey, about?: TKey]> = {
  catalog: ["modelsV2.ledeCatalog", "models.subtitle"],
  overall: ["modelsOverall.lede"],
  combos: ["modelsV2.ledeCombos", "models.subtitle.combos"],
  routing: ["models.subtitle.routing"],
  compatibility: ["models.subtitle.compatibility"],
};
import { readJsonIfOk, readJsonOrThrow } from "../../fetch-json";
import { ownRecordValue } from "../../own-record-value";
import { createBoundedFetch, type BoundedFetch } from "../../bounded-fetch";
import { confirmAction } from "../../action-dialogs";
import type { ConfiguredProviderSummary, ProviderModelGroup } from "../../models-groups";
import {
  clientCatalogRefreshFailures,
  fetchSelectedModels,
  type ClientCatalogRefreshFailure,
  type ProviderModelMap,
} from "../../model-visibility";
import {
  collectDisabledNamespaced,
  parseContextWindowDraft,
  type ModelPresetView,
  type ModelRow,
  type ProviderContextCapsResponse,
  type V2Status,
} from "../../pages/model-options";
import { confirmsPlaintextV2Mode } from "../../subagent-surface";

export type CachedModelsPage = {
  models: ModelRow[];
  providers: ConfiguredProviderSummary[];
  selectedModels: ProviderModelMap;
  disabled: string[];
  contextCaps: Record<string, number>;
  contextCapValues?: Record<string, number>;
  contextCapValue: number;
};

export interface ModelDiscoveryView {
  policy: "on" | "off" | "admit";
  providers: Record<string, "on" | "off" | "admit" | "inherit">;
  recentArrivals: Record<string, Array<{ id: string; at: string; state: string }>>;
}

export interface AliasView {
  providers: Record<string, string>;
  models: Record<string, Record<string, { alias: string; source: "user" | "builtin"; stale?: boolean }>>;
  defaults: { global: boolean; providers: Record<string, boolean> };
}

export interface ContextModalSnapshot {
  contextWindow: number | null;
  modelContextWindows: Record<string, number | null>;
}

export interface DisplayNameRecoveryState {
  value: string | null | undefined;
  confirmed: boolean;
}

export async function fetchModelsCatalogData(
  apiBase: string,
  signal: AbortSignal,
): Promise<CachedModelsPage> {
  const [modelsRes, capsRes, providersRes, selectionData] = await Promise.all([
    fetch(`${apiBase}/api/models`, { signal }),
    fetch(`${apiBase}/api/provider-context-caps`, { signal }),
    fetch(`${apiBase}/api/providers`, { signal }),
    fetchSelectedModels(apiBase, fetch, signal),
  ]);
  const [data, capsData, providerData] = await Promise.all([
    readJsonOrThrow<ModelRow[]>(modelsRes),
    readJsonOrThrow<ProviderContextCapsResponse>(capsRes),
    readJsonOrThrow<ConfiguredProviderSummary[]>(providersRes),
  ]);
  if (data === undefined || capsData === undefined || providerData === undefined) {
    throw new Error("models payload missing");
  }
  if (signal.aborted) throw new Error("models request aborted");
  const nextDisabled = collectDisabledNamespaced(data);
  const value = typeof capsData.value === "number" && Number.isFinite(capsData.value) && capsData.value > 0
    ? capsData.value
    : (typeof capsData.cap === "number" && Number.isFinite(capsData.cap) && capsData.cap > 0 ? capsData.cap : undefined);
  return {
    models: data,
    providers: providerData,
    selectedModels: selectionData,
    disabled: [...nextDisabled],
    contextCaps: capsData.caps ?? {},
    contextCapValues: capsData.values ?? capsData.caps ?? {},
    contextCapValue: value !== undefined ? value : 350_000,
  };
}

export async function fetchModelPresets(apiBase: string): Promise<Record<string, ModelPresetView>> {
  const bounded = createBoundedFetch(15_000);
  try {
    const r = await fetch(`${apiBase}/api/model-presets`, { signal: bounded.signal });
    const data = await readJsonIfOk<{ providers?: Record<string, ModelPresetView> }>(r);
    return data?.providers ?? {};
  } catch {
    return {};
  } finally {
    bounded.clear();
  }
}

export async function fetchModelDiscovery(apiBase: string): Promise<ModelDiscoveryView | null> {
  try {
    const r = await fetch(`${apiBase}/api/model-discovery`);
    return (await readJsonIfOk<ModelDiscoveryView>(r)) ?? null;
  } catch {
    return null;
  }
}

export async function saveModelDiscoveryPolicy(
  apiBase: string,
  policy: "on" | "off" | "admit",
  provider?: string,
): Promise<void> {
  const r = await fetch(`${apiBase}/api/model-discovery`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ policy, provider: provider ?? null }),
  });
  await readJsonIfOk(r);
}

export async function putProviderContextCap(
  apiBase: string,
  body: Record<string, unknown>,
  t: TFn,
): Promise<
  | { ok: true; data: ProviderContextCapsResponse | undefined }
  | { ok: false; message: string }
> {
  try {
    const r = await fetch(`${apiBase}/api/provider-context-caps`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      const data = await readJsonOrThrow<ProviderContextCapsResponse>(r, t("models.capSaveFailed"));
      return { ok: true, data };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : t("models.capSaveFailed") };
    }
  } catch {
    return { ok: false, message: t("models.networkError") };
  }
}

export async function putV2SettingRequest(
  apiBase: string,
  body: Record<string, unknown>,
  t: TFn,
): Promise<
  | { ok: true; data: V2Status & { warnings?: string[] } }
  | { ok: false; message: string }
> {
  try {
    const r = await fetch(`${apiBase}/api/v2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      const data = await readJsonOrThrow<V2Status & { warnings?: string[] }>(r, t("models.saveFailed"));
      if (!data || typeof data.enabled !== "boolean") return { ok: false, message: t("models.saveFailed") };
      if (body.multiAgentMode === "v2-plaintext" && !confirmsPlaintextV2Mode(data)) {
        return { ok: false, message: t("models.saveFailed") };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : t("models.saveFailed") };
    }
  } catch {
    return { ok: false, message: t("models.networkError") };
  }
}

export async function applyModelPresetRequest({
  apiBase,
  provider,
  mode,
  t,
}: {
  apiBase: string;
  provider: string;
  mode: "preset" | "all";
  t: TFn;
}): Promise<{
  ok: boolean;
  requestFailed: boolean;
  message: string;
  failures?: ClientCatalogRefreshFailure[];
}> {
  const bounded = createBoundedFetch(30_000);
  try {
    const r = await fetch(`${apiBase}/api/model-presets`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, mode }),
      signal: bounded.signal,
    });
    const res = await readJsonOrThrow<{ fallback?: string; selected?: string[]; clientIntegrations?: unknown }>(
      r,
      t("models.saveFailed"),
    );
    if (!res) throw new Error(t("models.saveFailed"));
    if (res.fallback === "preset-empty") {
      return { ok: false, requestFailed: false, message: t("models.presetEmpty", { provider }) };
    }
    return {
      ok: true,
      requestFailed: false,
      failures: clientCatalogRefreshFailures(res),
      message: mode === "all"
        ? t("models.presetClearedToast", { provider })
        : t("models.presetAppliedToast", { provider, count: String(res.selected?.length ?? 0) }),
    };
  } catch (error) {
    return {
      ok: false,
      requestFailed: true,
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    bounded.clear();
  }
}

export async function deleteCustomModelRequest(
  apiBase: string,
  id: string,
  name: string,
  t: TFn,
): Promise<{ cancelled: true } | { cancelled: false; ok: boolean; message: string }> {
  if (!(await confirmAction({
    message: t("models.customDeleteConfirm", { name }),
    confirmLabel: t("common.delete"),
    tone: "danger",
  }))) {
    return { cancelled: true };
  }
  try {
    const r = await fetch(`${apiBase}/api/custom-models/${encodeURIComponent(id)}`, { method: "DELETE" });
    return r.ok
      ? { cancelled: false, ok: true, message: t("models.customDeleted") }
      : { cancelled: false, ok: false, message: t("models.customSaveFailed") };
  } catch {
    return { cancelled: false, ok: false, message: t("models.networkError") };
  }
}

export function buildContextModalInit(group: ProviderModelGroup<ModelRow>) {
  const modelIds = [...new Set([
    ...group.rows.map(model => model.id),
    ...group.configuredModels,
    ...Object.keys(group.modelContextWindows ?? {}),
  ])].sort();
  return {
    provider: group.provider,
    modelIds,
    modelId: modelIds[0] ?? "",
    defaultDraft: group.contextWindow ? String(group.contextWindow) : "",
    modelDrafts: Object.fromEntries(
      Object.entries(group.modelContextWindows ?? {}).map(([model, win]) => [model, String(win)]),
    ),
    snapshot: {
      contextWindow: group.contextWindow ?? null,
      modelContextWindows: Object.fromEntries(
        Object.entries(group.modelContextWindows ?? {}).map(([model, win]) => [model, win]),
      ),
    } satisfies ContextModalSnapshot,
  };
}

export function computeContextWindowPatch({
  defaultDraft,
  defaultTouched,
  modelDrafts,
  touchedModels,
  snapshot,
  t,
}: {
  defaultDraft: string;
  defaultTouched: boolean;
  modelDrafts: Record<string, string>;
  touchedModels: Set<string>;
  snapshot: ContextModalSnapshot;
  t: TFn;
}):
  | { kind: "error"; message: string }
  | { kind: "unchanged" }
  | { kind: "patch"; defaultChanged: boolean; providerWindow: number | null | undefined; modelWindows: Record<string, number | null> }
{
  const providerWindow = parseContextWindowDraft(defaultDraft);
  if (defaultTouched && providerWindow === undefined) {
    return { kind: "error", message: t("models.contextInvalid") };
  }
  const modelWindows: Record<string, number | null> = Object.create(null);
  for (const modelId of touchedModels) {
    const draft = ownRecordValue(modelDrafts, modelId) ?? "";
    const parsed = parseContextWindowDraft(draft);
    if (parsed === undefined) return { kind: "error", message: t("models.contextInvalid") };
    if (parsed === (ownRecordValue(snapshot.modelContextWindows, modelId) ?? null)) continue;
    modelWindows[modelId] = parsed;
  }
  const defaultChanged = defaultTouched && providerWindow !== snapshot.contextWindow;
  if (!defaultChanged && Object.keys(modelWindows).length === 0) return { kind: "unchanged" };
  return { kind: "patch", defaultChanged, providerWindow, modelWindows };
}

export async function executeDisplayNameSave({
  apiBase,
  model,
  displayName,
  recovery,
  bounded,
  t,
  onReceiptApplied,
  reloadCatalog,
}: {
  apiBase: string;
  model: ModelRow;
  displayName: string | null | undefined;
  recovery: DisplayNameRecoveryState | null;
  bounded: BoundedFetch;
  t: TFn;
  onReceiptApplied: (fields: Pick<ModelRow, "displayName" | "displayNameOverride" | "displayNameSource">) => void;
  reloadCatalog: (signal: AbortSignal) => Promise<boolean>;
}): Promise<
  | { ok: true; confirmed: boolean }
  | {
    ok: false;
    unknownOutcome: boolean;
    confirmed: boolean;
    nextRecovery: DisplayNameRecoveryState | null;
    errorMessage: string;
  }
> {
  let confirmed = recovery?.confirmed === true
    && (displayName === undefined || displayName === recovery.value);
  let receivedReceipt = displayName === undefined;
  let refreshOnly = displayName === undefined;
  try {
    if (displayName !== undefined) {
      const response = await fetch(
        `${apiBase}/api/providers/${encodeURIComponent(model.provider)}/model-display-names`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: model.id, displayName }),
          signal: bounded.signal,
        },
      );
      type DisplayNameReceipt = {
        saved?: boolean;
        error?: string;
        displayName?: string;
        displayNameOverride?: string | null;
        displayNameSource?: ModelRow["displayNameSource"];
      };
      const result: DisplayNameReceipt | undefined = response.ok
        ? await readJsonOrThrow<DisplayNameReceipt>(response, t("models.displayNameSaveFailed"))
        : await response.json();
      bounded.signal.throwIfAborted();
      if (!result || typeof result !== "object" || Array.isArray(result)
        || (!response.ok && result.saved !== true && typeof result.error !== "string")) {
        throw new Error(t("models.displayNameSaveFailed"));
      }
      receivedReceipt = true;
      const receiptConfirmed = response.ok || result.saved === true;
      confirmed = confirmed || receiptConfirmed;
      if (receiptConfirmed) {
        const override = result.displayNameOverride === null ? undefined
          : result.displayNameOverride ?? displayName ?? undefined;
        onReceiptApplied({
          displayName: result.displayName ?? override,
          displayNameOverride: override,
          displayNameSource: result.displayNameSource ?? (override ? "operator" : undefined),
        });
      }
      if (!response.ok) throw new Error(result.error || t("models.displayNameSaveFailed"));
      refreshOnly = true;
    }
    if (!await reloadCatalog(bounded.signal)) throw new Error(t("models.loadFail"));
    bounded.signal.throwIfAborted();
    return { ok: true, confirmed };
  } catch (error) {
    const unknownOutcome = !receivedReceipt || bounded.signal.aborted;
    return {
      ok: false,
      unknownOutcome,
      confirmed,
      nextRecovery: confirmed || unknownOutcome || refreshOnly
        ? { value: refreshOnly || unknownOutcome ? undefined : displayName, confirmed }
        : null,
      errorMessage: confirmed
        ? t("models.displayNameSavedRefreshFailed")
        : unknownOutcome || refreshOnly
          ? t("models.displayNameOutcomeUnknown")
          : error instanceof Error && error.message
            ? error.message
            : t("models.displayNameSaveFailed"),
    };
  }
}
