import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ReplyLabelSetting } from "../components/route-board/ReplyLabelSetting";
import { WorkspaceSuggestions } from "../components/route-board/WorkspaceSuggestions";
import ComboWorkspace from "../components/ComboWorkspace";
import { comboVisionSidecarTargets } from "../combo-capabilities";
import {
  type ComboItem,
  comboModelId,
  parseComboList,
  providerQuotaStatesFromReports,
  nextProviderQuotaStateExpiration,
  toPutBody,
} from "../combo-workspace-data";
import { hostDocumentHidden, onHostVisibilityChange } from "../host-visibility";
import { hideRedundantChatGptForwardProviders } from "../provider-workspace/catalog";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { RetryNotice } from "../components/shared/FeedbackBanner";
import { Notice, type NoticeTone } from "../ui";
import { catalogRefreshPending } from "../provider-workspace/model-inventory";
import { useT } from "../i18n/shared";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { replaceHash } from "../hash-routing";
import { jevAutoCreateDecisionProvider } from "../app-routing";
import type { ComboAddIntent } from "../components/combo-workspace-types";
import type { ComboProviderBilling } from "../../../src/combos/suggestion-channel";

type ProviderOption = {
  name: string;
  disabled?: boolean;
  hiddenFromPicker?: boolean;
  authMode?: string;
  googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
  canonicalOpenAiForward?: boolean;
  knownSubscriptionOAuth?: boolean;
  vertexCredentialKind?: "marker" | "ambient" | "reference" | "api-key";
  adapter?: string;
  baseUrl?: string;
  defaultModel?: string;
  models?: string[];
};
type ModelOption = {
  provider: string;
  id: string;
  namespaced?: string;
  reasoningEfforts?: string[];
  inputModalities?: string[];
  inputModalitiesDeclared?: string[];
  visionSidecarConsumer?: boolean;
};
type ProviderDto = {
  adapter: string;
  alias?: string;
  baseUrl: string;
  disabled?: boolean;
  defaultModel?: string;
  models?: string[];
  authMode?: string;
  googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
  canonicalOpenAiForward?: boolean;
  knownSubscriptionOAuth?: boolean;
  vertexCredentialKind?: "marker" | "ambient" | "reference" | "api-key";
};
type ConfigDto = { providers?: Record<string, ProviderDto> };
type CachedCombosPage = {
  combos: ComboItem[];
  providers: ProviderOption[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  cataloguedComboIds: string[];
  hiddenModels?: string[];
  routingRevision?: string;
};
type ProviderQuotasDto = { reports?: unknown };

function responseError(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const error = (data as { error?: unknown }).error;
  return typeof error === "string" && error.trim() ? error : undefined;
}

function responseSucceeded(data: unknown): boolean {
  return !!data && typeof data === "object" && !Array.isArray(data)
    && (data as { success?: unknown }).success === true;
}

function seedCombos(cacheKey: string): CachedCombosPage | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.data ?? null;
}

function seedCombosCachedAt(cacheKey: string): number | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.cachedAt ?? null;
}

export default function Combos({
  apiBase,
  active = true,
  onCountChange,
}: {
  apiBase: string;
  /**
   * False while this panel is mounted but hidden behind another Models tab. It gates
   * the NETWORK only — the rendered tree stays put so unsaved editor drafts survive a
   * tab hop. Defaults true so the standalone page keeps its existing behaviour.
   */
  active?: boolean;
  /** Reports the combo count up to the tab strip. */
  onCountChange?: (count: number) => void;
}) {
  const t = useT();
  const cacheKey = `ocx.combos.workspace.v3:${apiBase}`;
  const cached = useMemo(() => seedCombos(cacheKey), [cacheKey]);

  /*
   * The last coherent payload, kept so a hidden panel can keep rendering.
   *
   * While `active` is false the resource is disabled and reports `data: undefined` with
   * no skeleton and no error. Falling back to empty arrays there swaps the whole
   * ComboWorkspace for a first-run empty state and takes every unsaved draft with it —
   * proven in a browser: type into a combo, switch tabs, come back, field blank.
   *
   * State rather than a ref: this repo avoids render-time ref reads under React
   * Compiler, and a ref would not re-render when the retained payload changes. Written
   * on the load success path, never during render and never from an effect.
   */
  const [retainedData, setRetainedData] = useState<CachedCombosPage | null>(cached ?? null);
  const routingGeneration = useRef(Number(cached?.routingRevision) || 0);
  const [status, setStatus] = useState<{ message: string; tone: NoticeTone } | null>(null);
  const [addIntent, setAddIntent] = useState<ComboAddIntent | null>(() => (
    jevAutoCreateDecisionProvider(window.location.hash) !== undefined ? "jev-auto" : null
  ));
  // A self-hosted decision row's "Create JEV Auto" pre-fills that row as the decision service.
  const [addDecisionProvider, setAddDecisionProvider] = useState<string | null>(
    () => jevAutoCreateDecisionProvider(window.location.hash) ?? null,
  );

  const closeAdd = useCallback(() => {
    setAddIntent(null);
    setAddDecisionProvider(null);
    if (jevAutoCreateDecisionProvider(window.location.hash) !== undefined) {
      replaceHash("models/combos");
    }
  }, []);

  const notify = (message: string, tone: NoticeTone) => setStatus({ message, tone });

  // Keep warnings and errors visible until the next action.
  useEffect(() => {
    if (status?.tone !== "ok") return;
    const timer = window.setTimeout(() => setStatus(null), 5000);
    return () => window.clearTimeout(timer);
  }, [status]);

  const loadCombos = useCallback(async (signal?: AbortSignal): Promise<CachedCombosPage> => {
    // Keep all three requests parallel: this workspace is only coherent once every input arrives.
    const [combosRes, configRes, modelsRes] = await Promise.all([
      // Signals were missing entirely, so resource cleanup could not cancel these.
      fetch(`${apiBase}/api/combos`, { signal }),
      fetch(`${apiBase}/api/config`, { signal }),
      fetch(`${apiBase}/api/models`, { signal }),
    ]);
    if (!combosRes.ok || !configRes.ok || !modelsRes.ok) {
      throw new Error("combo workspace load failed");
    }
    const combosJson = await combosRes.json() as { providerBilling?: Record<string, ComboProviderBilling> };
    const configJson = await configRes.json() as ConfigDto;
    // /api/models returns a bare array (not { models: [...] }).
    const modelsRaw = await modelsRes.json() as unknown;
    const modelRows = Array.isArray(modelsRaw)
      ? modelsRaw
      : Array.isArray((modelsRaw as { models?: unknown })?.models)
        ? (modelsRaw as { models: unknown[] }).models
        : [];

    const combos = parseComboList(combosJson);
    const providerBilling = combosJson.providerBilling ?? {};
    const allProviders = configJson.providers ?? {};
    // Collapse canonical forward aliases only in the new-member picker. Validation keeps
    // every configured provider id, including legacy chatgpt members already in a combo.
    const visibleProviders = hideRedundantChatGptForwardProviders(allProviders);
    const providers = Object.entries(allProviders).map(([name, p]) => ({
      name,
      alias: p.alias,
      comboBilling: Object.hasOwn(providerBilling, name) ? providerBilling[name] : undefined,
      disabled: !!p.disabled,
      hiddenFromPicker: p.adapter === "jev-decision" || !Object.hasOwn(visibleProviders, name),
      authMode: p.authMode,
      canonicalOpenAiForward: p.canonicalOpenAiForward,
      knownSubscriptionOAuth: p.knownSubscriptionOAuth,
      googleMode: p.googleMode,
      vertexCredentialKind: p.vertexCredentialKind,
      adapter: p.adapter,
      baseUrl: p.baseUrl,
      ...(typeof p.defaultModel === "string" ? { defaultModel: p.defaultModel } : {}),
      ...(Array.isArray(p.models) ? { models: p.models.filter((model): model is string => typeof model === "string") } : {}),
    }));

    const models: ModelOption[] = [];
    const capabilityModels: ModelOption[] = [];
    const hiddenModels: string[] = [];
    const catalogued = new Set<string>();
    const parseModalities = (raw: unknown): string[] | undefined =>
      Array.isArray(raw)
        ? raw.flatMap((modality) => {
          const trimmed = typeof modality === "string" ? modality.trim() : "";
          return trimmed ? [trimmed] : [];
        })
        : undefined;
    for (const row of modelRows) {
      if (!row || typeof row !== "object") continue;
      const model = row as {
        provider?: unknown;
        id?: unknown;
        namespaced?: unknown;
        disabled?: unknown;
        reasoningEfforts?: unknown;
        inputModalities?: unknown;
        inputModalitiesDeclared?: unknown;
        visionSidecarConsumer?: unknown;
      };
      if (typeof model.provider !== "string" || typeof model.id !== "string") continue;
      const provider = model.provider.trim();
      const id = model.id.trim();
      if (!provider || !id) continue;
      if (provider === "combo") {
        catalogued.add(id);
        continue; // combos cannot nest other combos as targets
      }
      const reasoningEfforts = Array.isArray(model.reasoningEfforts)
        ? model.reasoningEfforts.filter((effort): effort is string => typeof effort === "string")
        : undefined;
      const inputModalities = parseModalities(model.inputModalities);
      const inputModalitiesDeclared = parseModalities(model.inputModalitiesDeclared);
      const option: ModelOption = {
        provider,
        id,
        namespaced: typeof model.namespaced === "string" ? model.namespaced : undefined,
        ...(reasoningEfforts ? { reasoningEfforts } : {}),
        ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
        ...(inputModalitiesDeclared && inputModalitiesDeclared.length > 0 ? { inputModalitiesDeclared } : {}),
        visionSidecarConsumer: model.visionSidecarConsumer === true,
      };
      if (model.disabled === true) hiddenModels.push(`${provider}/${id}`);
      capabilityModels.push(option);
      models.push(option); // Catalog visibility does not restrict internal Combo selection.
    }

    // Add a default placeholder only when the catalog has no row, including disabled rows.
    for (const [name, provider] of Object.entries(allProviders)) {
      const defaultModel = typeof provider.defaultModel === "string" ? provider.defaultModel.trim() : "";
      if (!defaultModel || provider.disabled) continue;
      if (!capabilityModels.some(model => model.provider === name && model.id === defaultModel)) {
        models.push({ provider: name, id: defaultModel, namespaced: `${name}/${defaultModel}` });
      }
    }

    // /api/config omits redirects, so each successful poll invalidates the route snapshot.
    const next = { combos, providers, models, capabilityModels, hiddenModels, cataloguedComboIds: [...catalogued], routingRevision: String(++routingGeneration.current) } satisfies CachedCombosPage;
    writeSessionListCacheEntry(cacheKey, next);
    // Retain the coherent payload here — one place, on the success path, never during
    // render. See the `retainedData` note below.
    setRetainedData(next);
    return next;
  }, [apiBase, cacheKey]);

  const resource = useDataSurface<CachedCombosPage>(
    cacheKey,
    [apiBase],
    loadCombos,
    /*
     * Gate the network, never the tree. A hidden panel must not fetch, but the rendered
     * workspace has to stay mounted so an unsaved editor draft survives a tab hop.
     * Disabling reports `data: undefined`, so `retainedData` below keeps the last good
     * payload and the subtree never unmounts.
     */
    {
      isEmpty: () => false,
      initialData: cached ?? undefined,
      initialDataCachedAt: seedCombosCachedAt(cacheKey),
      staleAfterMs: 60_000,
      pollMs: 60_000,
      enabled: active,
    },
  );
  const { state } = resource;

  /*
   * Vision Sidecar enabled state for the enrollment warning. Deliberately
   * separate from the workspace payload: a failure here must never block or
   * fail the combo workspace, so errors are swallowed and `undefined`
   * (unknown) renders no warning.
   */
  const [visionEnabled, setVisionEnabled] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    fetch(`${apiBase}/api/sidecar-settings`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (cancelled || !data || typeof data !== "object") return;
        const vision = (data as { vision?: { enabled?: unknown } }).vision;
        if (!vision || typeof vision !== "object") return;
        setVisionEnabled(vision.enabled !== false);
      })
      .catch(() => { /* unknown stays warning-free */ });
    return () => { cancelled = true; };
  }, [active, apiBase]);

  const [quotaNow, setQuotaClock] = useState(() => Date.now());
  const loadProviderQuotas = useCallback(async (signal?: AbortSignal): Promise<ProviderQuotasDto> => {
    const response = await fetch(`${apiBase}/api/provider-quotas`, { signal });
    if (!response.ok) throw new Error("combo quota load failed");
    const payload = await response.json() as unknown;
    if (!signal?.aborted) setQuotaClock(Date.now());
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as ProviderQuotasDto
      : {};
  }, [apiBase]);
  const quotaResource = useDataSurface<ProviderQuotasDto>(
    `ocx.combos.provider-quotas.v1:${apiBase}`,
    [apiBase],
    loadProviderQuotas,
    {
      isEmpty: () => false,
      pollMs: 60_000,
      pauseWhenHidden: true,
      enabled: active,
    },
  );
  const quotaReports = active && quotaResource.lastAttemptOk ? quotaResource.data?.reports : undefined;
  const providerQuotaStates = providerQuotaStatesFromReports(quotaReports, quotaNow);
  const quotaExpiry = nextProviderQuotaStateExpiration(quotaReports, quotaNow);
  useEffect(() => {
    if (!active) return;
    const recheck = () => setQuotaClock(Date.now());
    // The render may cross this boundary before effects run. Keep its deadline and wake now.
    // A new snapshot may be newer than this clock, so unknown state also gets one immediate check.
    const timer = window.setTimeout(recheck,
      quotaExpiry === undefined ? 0 : Math.max(0, quotaExpiry - Date.now()));
    const onVisible = () => { if (!hostDocumentHidden()) recheck(); };
    const unsubscribeVisibility = onHostVisibilityChange(onVisible);
    return () => {
      window.clearTimeout(timer);
      unsubscribeVisibility();
    };
  }, [active, apiBase, quotaResource.data, quotaResource.lastAttemptOk, quotaExpiry]);

  const data = state.data ?? retainedData ?? undefined;
  const combos = data?.combos ?? [];

  /*
   * Report the count up to the tab strip from an effect keyed on the list length, not
   * during render, so a parent re-render cannot refire it.
   */
  useEffect(() => {
    if (!data) return;
    onCountChange?.(combos.length);
  }, [combos.length, data, onCountChange]);
  const providers = data?.providers ?? [];
  const models = data?.models ?? [];
  const capabilityModels = data?.capabilityModels ?? models;
  const cataloguedComboIds = new Set(data?.cataloguedComboIds ?? []);

  const saveCombo = async (item: ComboItem, isCreate: boolean, renameFrom?: string, stored?: ComboItem | null) => {
    try {
      const res = await fetch(`${apiBase}/api/combos`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toPutBody(item, {
          ...(renameFrom ? { renameFrom } : {}),
          // A create never replaces a combo another client saved under the same id meanwhile.
          ...(isCreate ? { ifAbsent: true as const } : {}),
          stored,
          // Enabling images declares text-only members for the Vision Sidecar so the
          // operator never has to hand-edit provider config for a multimodal combo.
          ...(item.imageInput !== "disabled"
            ? { visionSidecarTargets: comboVisionSidecarTargets(item.targets, capabilityModels, item.capabilityPolicy) }
            : {}),
        })),
      });
      const data = res.ok
        ? await res.json() as unknown
        : await res.json().catch(() => null) as unknown;
      const serverError = responseError(data);
      if (res.status === 409 && data && typeof data === "object" && "code" in data && data.code === "combo_revision_conflict") {
        resource.refresh();
        return { ok: false as const, error: t(isCreate ? "cws.err.duplicateId" : "pws.draftConflict") };
      }
      if (!res.ok || serverError || !responseSucceeded(data)) {
        const err = serverError || t("cws.saveFailed");
        notify(err, "err");
        return { ok: false as const, error: err };
      }
      const savedResponse = data as { id?: unknown; model?: unknown; combo?: unknown };
      const saved = savedResponse.combo && typeof savedResponse.combo === "object"
        ? parseComboList({ combos: [{ ...savedResponse.combo, id: savedResponse.id, model: savedResponse.model }] })[0]
        : undefined;
      if (!saved) {
        const err = t("cws.saveFailed");
        notify(err, "err");
        return { ok: false as const, error: err };
      }
      resource.refresh();
      if ("catalogRefresh" in savedResponse && catalogRefreshPending(savedResponse)) {
        notify(t("codexAuth.catalogRefreshPending"), "warn");
      } else {
        notify(renameFrom
          ? t("cws.renamed", { from: comboModelId(renameFrom), to: item.model })
          : isCreate ? t("cws.created", { model: item.model }) : t("cws.saved"), "ok");
      }
      return { ok: true as const, item: saved };
    } catch {
      const err = t("cws.saveFailed");
      notify(err, "err");
      return { ok: false as const, error: err };
    }
  };

  const removeCombo = async (id: string) => {
    try {
      const res = await fetch(`${apiBase}/api/combos?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = res.ok
        ? await res.json() as unknown
        : await res.json().catch(() => null) as unknown;
      const serverError = responseError(data);
      if (!res.ok || serverError || !responseSucceeded(data)) {
        const err = serverError || t("cws.removeFailed");
        notify(err, "err");
        return { ok: false as const, error: err };
      }
      resource.refresh();
      notify(t("cws.removed", { id }), "ok");
      return { ok: true as const };
    } catch {
      const err = t("cws.removeFailed");
      notify(err, "err");
      return { ok: false as const, error: err };
    }
  };

  // The skeleton owns the live region until a session seed or live workspace is available.
  if (state.showSkeleton && !data) {
    return <DataSurfaceSkeleton label={t("cws.loading")} rows={5} />;
  }

  /*
   * `!data` matters. Disabling the only subscriber schedules store eviction, so a
   * reactivation whose fetch fails is classified `failed-cold` even when this component
   * still holds a coherent retained payload — and replacing the workspace there would
   * unmount the editor and destroy the very draft retention exists to protect. With
   * retained data the workspace stays up and the failure shows in the stale banner below.
   */
  if (state.kind === "failed-cold" && !data) {
    const reason = state.error instanceof Error ? state.error.message : t("cws.loadFailed");
    return <RetryNotice message={reason} onRetry={() => resource.refresh()} inline={false} />;
  }

  return (
    <div className="combos-workspace-shell">
      {status && (
        <div className="combos-workspace-shell-banner">
          <Notice tone={status.tone}>{status.message}</Notice>
        </div>
      )}
      {state.showError && (
        <div className="combos-workspace-shell-banner">
          <Notice tone="err">{t("cws.loadFailed")}</Notice>
        </div>
      )}
      {/* Revalidation is silent by design: existing combos stay visible, and the
          shell announces the in-flight refresh to assistive tech only. */}
      <div className="combos-workspace-shell-body" aria-busy={state.refreshing}>
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {state.refreshing ? t("common.loading") : ""}
        </span>
        {active && <ReplyLabelSetting key={apiBase} apiBase={apiBase} />}
        <ComboWorkspace
          apiBase={apiBase}
          routingRevision={data?.routingRevision}
          combos={combos}
          providerQuotaStates={providerQuotaStates}
          providers={providers}
          models={models}
          capabilityModels={capabilityModels}
          cataloguedComboIds={cataloguedComboIds}
          visionEnabled={visionEnabled}
          loading={false}
          onRefresh={() => { resource.refresh(); quotaResource.refresh(); }}
          renderSuggestions={(lockedComboId) => (
            <WorkspaceSuggestions
              key={apiBase}
              apiBase={apiBase}
              active={active}
              combos={combos}
              providers={providers}
              models={models}
              hiddenModels={data?.hiddenModels}
              quotaReports={quotaReports}
              quotaNow={quotaNow}
              lockedComboId={lockedComboId}
              onRefresh={() => resource.refresh()}
            />
          )}
          onSave={saveCombo}
          onRemove={removeCombo}
          onAdd={(intent = "blank") => setAddIntent(intent)}
          adding={addIntent !== null}
          addIntent={addIntent ?? undefined}
          addDecisionProvider={addDecisionProvider}
          onCloseAdd={closeAdd}
          onCreated={() => resource.refresh()}
        />
      </div>
    </div>
  );
}
