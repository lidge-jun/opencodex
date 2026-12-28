import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ReplyLabelSetting } from "../components/route-board/ReplyLabelSetting";
import { WorkspaceSuggestions } from "../components/route-board/WorkspaceSuggestions";
import ComboWorkspace from "../components/ComboWorkspace";
import { comboVisionSidecarTargets } from "../combo-capabilities";
import { invalidReprobe } from "../combo-policies";
import { normalizeJevQuotaTiers } from "../../../src/combos/jev-quota-config";
import { normalizeJevSessionPin } from "../../../src/combos/jev-session-pin-config";
import { isComboSpeedTiers } from "../../../src/types/combo-speed-tier";
import { JEV_DECISION_TIMEOUT_MAX_MS, JEV_DECISION_TIMEOUT_MIN_MS, isJevCostTier } from "../../../src/combos/jev-decision-contract";
import {
  type ComboItem,
  comboModelId,
  parseComboList,
  COMBO_EFFORTS,
  COMBO_STRATEGIES,
  providerQuotaStatesFromReports,
  nextProviderQuotaStateExpiration,
  toPutBody,
} from "../combo-workspace-data";
import { hostDocumentHidden, onHostVisibilityChange } from "../host-visibility";
import { hideRedundantChatGptForwardProviders } from "../provider-workspace/catalog";
import { withFetchDeadline } from "../bounded-fetch";
import { comboLoadOrder, type CachedCombosPage } from "../combo-load-order";
import { clearSessionListCache, readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { RetryNotice } from "../components/shared/FeedbackBanner";
import { Notice, type NoticeTone } from "../ui";
import { catalogRefreshPending } from "../provider-workspace/model-inventory";
import { useT } from "../i18n/shared";
import { useDataSurface } from "../data-surface";
import { invalidateClientResource, setClientResourceData } from "../client-resource";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { replaceHash } from "../hash-routing";
import { jevAutoCreateDecisionProvider } from "../app-routing";
import { comboSidecarEnrollmentReconciled, isPublishedComboSaveResponse, isExpiredComboWrite, isStaleComboWrite, isUnreadableConflict,
  reconciledComboFromLive, reconciledDeleteFromLive } from "../combo-save-reconcile";
import {
  comboWriteMarker, comboWritesBlocked, comboWritesRecordable, comboWritesUnresolved, markComboWritesUnresolved, resolveComboWrites,
  watchComboWrites, withComboWrite, type ComboWriteGuard,
} from "../combo-write-marker";
import type { ComboAddIntent } from "../components/combo-workspace-types";
import type { ComboProviderBilling } from "../../../src/combos/suggestion-channel";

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
type ProviderQuotasDto = { reports?: unknown };
type ReadMode = "ordinary" | "verify" | "settle";
type WorkspaceRead = {
  workspace: CachedCombosPage;
  /** False when a newer read or write superseded this one, so the page did not take it over. */
  published: boolean;
  /** Combos that differ between the file and the running proxy. Their rows cannot confirm a write. */
  notAdopted: readonly string[];
};

function validComboEvidenceRow(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const value = row as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id.trim()) return false;
  if (typeof value.revision !== "string" || !value.revision.trim()) return false;
  if (Object.hasOwn(value, "decisionQuotaSignals") && typeof value.decisionQuotaSignals !== "boolean") return false;
  if (typeof value.strategy !== "string" || !COMBO_STRATEGIES.some(strategy => strategy === value.strategy)) return false;
  if (Object.hasOwn(value, "alias") && value.alias !== null && typeof value.alias !== "string") return false;
  if (Object.hasOwn(value, "nativeAlias") && typeof value.nativeAlias !== "boolean") return false;
  if (Object.hasOwn(value, "displayName") && value.displayName !== null && typeof value.displayName !== "string") return false;
  if (Object.hasOwn(value, "description") && value.description !== null && typeof value.description !== "string") return false;
  if (Object.hasOwn(value, "jevEffortMode") && value.jevEffortMode !== "decide" && value.jevEffortMode !== "client") return false;
  if (Object.hasOwn(value, "defaultEffort") && value.defaultEffort !== null && !COMBO_EFFORTS.includes(value.defaultEffort as never)) return false;
  if (Object.hasOwn(value, "decisionProvider") && value.decisionProvider !== null && (typeof value.decisionProvider !== "string" || !value.decisionProvider.trim())) return false;
  if (Object.hasOwn(value, "decisionModel") && value.decisionModel !== null && (typeof value.decisionModel !== "string" || !value.decisionModel.trim())) return false;
  if (Object.hasOwn(value, "capabilityPolicy") && value.capabilityPolicy !== "intersection" && value.capabilityPolicy !== "union") return false;
  if (Object.hasOwn(value, "contextWindowPolicy") && value.contextWindowPolicy !== "min" && value.contextWindowPolicy !== "max") return false;
  if (Object.hasOwn(value, "imageInput") && value.imageInput !== "auto" && value.imageInput !== "disabled") return false;
  if (Object.hasOwn(value, "reasoningEffortMode") && value.reasoningEffortMode !== "strict" && value.reasoningEffortMode !== "adaptive") return false;
  if (Object.hasOwn(value, "stickyLimit") && (typeof value.stickyLimit !== "number" || !Number.isInteger(value.stickyLimit) || value.stickyLimit < 1 || value.stickyLimit > 100)) return false;
  if (Object.hasOwn(value, "cooldownMs") && (typeof value.cooldownMs !== "number" || !Number.isInteger(value.cooldownMs) || value.cooldownMs < 1 || value.cooldownMs > 600000)) return false;
  if (Object.hasOwn(value, "waitForCooldownMs") && (typeof value.waitForCooldownMs !== "number" || !Number.isInteger(value.waitForCooldownMs) || value.waitForCooldownMs < 0 || value.waitForCooldownMs > 600000)) return false;
  if (Object.hasOwn(value, "defaultEffortMode") && value.defaultEffortMode !== "fallback" && value.defaultEffortMode !== "force") return false;
  if (Object.hasOwn(value, "decisionTimeoutMs") && value.decisionTimeoutMs !== null
    && (typeof value.decisionTimeoutMs !== "number" || !Number.isInteger(value.decisionTimeoutMs)
    || value.decisionTimeoutMs < JEV_DECISION_TIMEOUT_MIN_MS || value.decisionTimeoutMs > JEV_DECISION_TIMEOUT_MAX_MS)) return false;
  if (Object.hasOwn(value, "decisionQuotaTiers") && !normalizeJevQuotaTiers(value.decisionQuotaTiers)) return false;
  if (Object.hasOwn(value, "sessionPin") && value.sessionPin !== null && !normalizeJevSessionPin(value.sessionPin)) return false;
  if (Object.hasOwn(value, "cooldownReprobe")) {
    const probe = value.cooldownReprobe;
    if (!probe || typeof probe !== "object" || Array.isArray(probe)
      || typeof (probe as { enabled?: unknown }).enabled !== "boolean"
      || Object.keys(probe as object).some(key => key !== "enabled" && key !== "intervalMs")
      || ("intervalMs" in (probe as object) && (typeof (probe as { intervalMs?: unknown }).intervalMs !== "number"
        || invalidReprobe(probe as { enabled: boolean; intervalMs?: number })))) return false;
  }
  if (!Array.isArray(value.targets)) return false;
  for (const target of value.targets) {
    if (!target || typeof target !== "object" || Array.isArray(target)) return false;
    const entry = target as Record<string, unknown>;
    if (typeof entry.provider !== "string" || !entry.provider.trim()
      || typeof entry.model !== "string" || !entry.model.trim()
      || (Object.hasOwn(entry, "metered") && typeof entry.metered !== "boolean")
      || (Object.hasOwn(entry, "lastResort") && typeof entry.lastResort !== "boolean")
      || (Object.hasOwn(entry, "weight") && (typeof entry.weight !== "number" || !Number.isInteger(entry.weight) || entry.weight < 1 || entry.weight > 10000))
      || (Object.hasOwn(entry, "modelProfile") && (typeof entry.modelProfile !== "string" || !entry.modelProfile.trim()))
      || (Object.hasOwn(entry, "costTier") && !isJevCostTier(entry.costTier))
      || (Object.hasOwn(entry, "reasoningEfforts") && (!Array.isArray(entry.reasoningEfforts) || entry.reasoningEfforts.length === 0
        || entry.reasoningEfforts.some(effort => !COMBO_EFFORTS.includes(effort as never))
        || new Set(entry.reasoningEfforts).size !== entry.reasoningEfforts.length))
      || (Object.hasOwn(entry, "speedTiers") && !isComboSpeedTiers(entry.speedTiers))) return false;
  }
  for (const key of ["decisionQuotaSignals", "allowMeteredTargets", "quotaOnlyFallback", "preserveFallbackModel", "jevSubscriptionFallback", "jevQuotaPacing", "decisionTrustModelProfiles"] as const) {
    if (Object.hasOwn(value, key) && typeof value[key] !== "boolean") return false;
  }
  if (Object.hasOwn(value, "cooldownWaitPolicy") && value.cooldownWaitPolicy !== "before-last-resort") return false;
  if (Object.hasOwn(value, "onUnservable") && value.onUnservable !== "degrade" && value.onUnservable !== "reject") return false;
  return true;
}

function responseError(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const error = (data as { error?: unknown }).error;
  return typeof error === "string" && error.trim() ? error : undefined;
}

function responseSucceeded(data: unknown): boolean {
  return !!data && typeof data === "object" && !Array.isArray(data)
    && (data as { success?: unknown }).success === true;
}

function isConfigSaveStateUnknown(data: unknown): boolean {
  return !!data && typeof data === "object" && !Array.isArray(data)
    && (data as { code?: unknown }).code === "config_save_state_unknown";
}

/** The same limit as the shared resource store has for its loads. */
const READ_DEADLINE_MS = 30_000;

function seedCombos(cacheKey: string): CachedCombosPage | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.data ?? null;
}

function seedCombosCachedAt(cacheKey: string): number | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.cachedAt ?? null;
}

type CombosProps = {
  apiBase: string;
  /** Names the hub behind apiBase, which a relay can change without a new address. */
  targetKey?: string;
  /**
   * False while this panel is mounted but hidden behind another Models tab. It gates
   * the NETWORK only — the rendered tree stays put so unsaved editor drafts survive a
   * tab hop. Defaults true so the standalone page keeps its existing behaviour.
   */
  active?: boolean;
  /** Reports the combo count up to the tab strip. */
  onCountChange?: (count: number) => void;
};

/** Rows, drafts and unresolved writes belong to one proxy, so another address starts a new page. */
export default function Combos(props: CombosProps) {
  return <CombosPage key={props.apiBase} {...props} />;
}

function CombosPage({ apiBase, targetKey, active = true, onCountChange }: CombosProps) {
  const t = useT();
  const cacheKey = `ocx.combos.workspace.v4:${apiBase}`;
  const unknownStateKey = `ocx.combos.unknown.v1:${apiBase}`;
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
  const [unknownLatched, setUnknownLatched] = useState(() => comboWritesUnresolved(unknownStateKey));
  const verificationGeneration = useRef(0);
  const reportUnresolved = useCallback(() => {
    verificationGeneration.current += 1;
    setUnknownLatched(true);
  }, []);
  const latchUnknownOutcome = useCallback(() => {
    reportUnresolved();
    markComboWritesUnresolved(unknownStateKey);
  }, [reportUnresolved, unknownStateKey]);
  const [loadBlocked, setLoadBlocked] = useState(false);
  /** The workspace this page shows. Null once it is closed, and then its late answers must not reach another page. */
  const openKey = useRef<string | null>(null);
  useEffect(() => {
    openKey.current = cacheKey;
    return () => { openKey.current = null; };
  }, [cacheKey]);
  const mutationBlocked = unknownLatched || loadBlocked;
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

  /** "verify" adopts the file. "settle" also makes the proxy refuse every combo write that was sent before. */
  const readWorkspace = useCallback(async (signal?: AbortSignal, mode: ReadMode = "ordinary"): Promise<WorkspaceRead> => {
    const authoritative = mode !== "ordinary";
    const loads = comboLoadOrder(cacheKey);
    const sequence = ++loads.started;
    if (authoritative) loads.authoritative = sequence;
    const superseded = () => openKey.current !== cacheKey || sequence <= loads.superseded || sequence < loads.accepted
      || (authoritative && sequence !== loads.authoritative);
    const blockLoad = () => {
      if (superseded()) return;
      loads.failed = Math.max(loads.failed, sequence);
      setLoadBlocked(true);
    };
    // Keep all three requests parallel: this workspace is only coherent once every input arrives.
    let combosRes: Response, configRes: Response, modelsRes: Response;
    try {
      if (authoritative) {
        combosRes = await fetch(`${apiBase}/api/combos/verify${mode === "settle" ? "?fence=replace" : ""}`, { method: "POST", signal });
        // Not sent, because the server is another version. One whose list has no fence cannot verify, so its list decides.
        if (combosRes.status === 426) {
          const listed = await fetch(`${apiBase}/api/combos`, { signal });
          if (listed.ok && (await listed.clone().json() as { writeFence?: unknown }).writeFence === undefined) combosRes = listed;
        }
        [configRes, modelsRes] = await Promise.all([
          fetch(`${apiBase}/api/config`, { signal }),
          fetch(`${apiBase}/api/models`, { signal }),
        ]);
      } else {
        [combosRes, configRes, modelsRes] = await Promise.all([
          fetch(`${apiBase}/api/combos`, { signal }),
          fetch(`${apiBase}/api/config`, { signal }),
          fetch(`${apiBase}/api/models`, { signal }),
        ]);
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "AbortError") blockLoad();
      throw error;
    }
    if (!combosRes.ok || !configRes.ok || !modelsRes.ok) {
      blockLoad();
      throw new Error("combo workspace load failed");
    }
    let combosJson: unknown;
    try { combosJson = await combosRes.json() as unknown; }
    catch {
      blockLoad();
      throw new Error("combo workspace returned invalid JSON");
    }
    const combosRecord = combosJson && typeof combosJson === "object" && !Array.isArray(combosJson)
      ? combosJson as { combos?: unknown; providerBilling?: unknown; writeFence?: unknown; notAdopted?: unknown }
      : undefined;
    const combosPayloadValid = Array.isArray(combosRecord?.combos)
      && combosRecord.combos.every(validComboEvidenceRow);
    if (!combosPayloadValid) {
      blockLoad();
      throw new Error("combo workspace returned invalid combo evidence");
    }
    let configJson: ConfigDto;
    let modelsRaw: unknown;
    try {
      configJson = await configRes.json() as ConfigDto;
      modelsRaw = await modelsRes.json() as unknown;
    } catch {
      blockLoad();
      throw new Error("combo workspace returned invalid JSON");
    }
    // /api/models returns a bare array (not { models: [...] }).
    const modelRows = Array.isArray(modelsRaw)
      ? modelsRaw
      : Array.isArray((modelsRaw as { models?: unknown })?.models)
        ? (modelsRaw as { models: unknown[] }).models
        : [];
    if (!configJson || typeof configJson !== "object" || Array.isArray(configJson)
      || !configJson.providers || typeof configJson.providers !== "object" || Array.isArray(configJson.providers)
      || (!Array.isArray(modelsRaw) && !Array.isArray((modelsRaw as { models?: unknown })?.models))) {
      blockLoad();
      throw new Error("combo workspace returned incomplete config or model evidence");
    }

    const combos = parseComboList(combosJson);
    const providerBilling = combosRecord?.providerBilling && typeof combosRecord.providerBilling === "object"
      && !Array.isArray(combosRecord.providerBilling)
      ? combosRecord.providerBilling as Record<string, ComboProviderBilling>
      : {};
    const allProviders = configJson.providers ?? {};
    if (!Object.entries(allProviders).every(([name, provider]) => name.trim().length > 0
      && provider && typeof provider === "object" && !Array.isArray(provider))) {
      blockLoad();
      throw new Error("combo workspace returned invalid provider evidence");
    }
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
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        blockLoad();
        throw new Error("combo workspace returned invalid model evidence");
      }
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
      if (model.inputModalitiesDeclared !== undefined
        && (!Array.isArray(model.inputModalitiesDeclared)
          || model.inputModalitiesDeclared.some(modality => typeof modality !== "string"))) {
        blockLoad();
        throw new Error("combo workspace returned invalid capability evidence");
      }
      if (model.inputModalities !== undefined && (!Array.isArray(model.inputModalities)
        || model.inputModalities.some(modality => typeof modality !== "string" || !modality.trim()))) {
        blockLoad();
        throw new Error("combo workspace returned invalid modality evidence");
      }
      if (model.reasoningEfforts !== undefined && (!Array.isArray(model.reasoningEfforts)
        || model.reasoningEfforts.some(effort => typeof effort !== "string" || !effort.trim()))) {
        blockLoad();
        throw new Error("combo workspace returned invalid reasoning evidence");
      }
      if (typeof model.visionSidecarConsumer !== "undefined" && typeof model.visionSidecarConsumer !== "boolean") {
        blockLoad();
        throw new Error("combo workspace returned invalid sidecar evidence");
      }
      if (typeof model.provider !== "string" || typeof model.id !== "string") {
        blockLoad();
        throw new Error("combo workspace returned invalid model identity");
      }
      const provider = model.provider.trim();
      const id = model.id.trim();
      if (!provider || !id) {
        blockLoad();
        throw new Error("combo workspace returned blank model identity");
      }
      if (provider === "combo") {
        catalogued.add(id);
        continue; // combos cannot nest other combos as targets
      }
      const reasoningEfforts = Array.isArray(model.reasoningEfforts)
        ? model.reasoningEfforts as string[]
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
    const writeFence = typeof combosRecord?.writeFence === "string" ? combosRecord.writeFence : undefined;
    const next = { combos, combosPayloadValid, writeFence, providers, models, capabilityModels, hiddenModels, cataloguedComboIds: [...catalogued], routingRevision: String(++routingGeneration.current) } satisfies CachedCombosPage;
    const notAdopted = Array.isArray(combosRecord?.notAdopted)
      ? combosRecord.notAdopted.filter((id): id is string => typeof id === "string") : [];
    if (signal?.aborted || superseded()) return { workspace: next, published: false, notAdopted };
    if (authoritative) loads.superseded = loads.started;
    loads.rows = next;
    loads.accepted = sequence;
    writeSessionListCacheEntry(cacheKey, next);
    // Retain the coherent payload here — one place, on the success path, never during
    // render. See the `retainedData` note below.
    setRetainedData(next);
    // An older load that succeeds late does not lift the block of a newer one that failed.
    if (authoritative || sequence > loads.failed) setLoadBlocked(false);
    return { workspace: next, published: true, notAdopted };
  }, [apiBase, cacheKey]);
  /** For reads that the page starts itself. The resource below limits its own. */
  const readWithDeadline = useCallback((mode: ReadMode = "ordinary") => withFetchDeadline(
    READ_DEADLINE_MS, undefined, signal => readWorkspace(signal, mode),
  ), [readWorkspace]);
  const loadCombos = useCallback(async (signal?: AbortSignal): Promise<CachedCombosPage> => {
    const loads = comboLoadOrder(cacheKey);
    let read = await readWorkspace(signal);
    while (!read.published && !signal?.aborted) {
      if (openKey.current !== cacheKey) throw new Error("combo page closed");
      // A verified reload overtook this load, so its rows are the current ones. After a write there may be
      // no newer rows yet, and the older ones must not count as a fresh load.
      if (loads.rows && loads.accepted > loads.written) return loads.rows;
      read = await readWorkspace(signal);
    }
    return read.workspace;
  }, [cacheKey, readWorkspace]);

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
  useEffect(() => watchComboWrites(unknownStateKey, reportUnresolved, () => {
    setUnknownLatched(false);
    // The other tab changed the rows. A hidden page reads them when it is shown again.
    invalidateClientResource(cacheKey);
  }), [cacheKey, reportUnresolved, unknownStateKey]);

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
  /** A closed page only marks the rows as old. The page that is open then, or the next one, reads them. */
  const refreshRows = () => {
    if (openKey.current === cacheKey) resource.refresh();
    else invalidateClientResource(cacheKey);
  };
  const verifiedRefresh = useCallback(async () => {
    if (openKey.current !== cacheKey) return;
    const attempt = ++verificationGeneration.current;
    const mode = comboWritesBlocked(unknownStateKey) ? "settle" : "verify";
    const marker = comboWriteMarker(unknownStateKey);
    const loads = comboLoadOrder(cacheKey);
    const written = loads.written;
    const current = () => attempt === verificationGeneration.current && openKey.current === cacheKey;
    try {
      let read = await readWithDeadline(mode);
      // The page already shows rows of a load that started later, so verify again. After that it is up to the user.
      let retries = 2;
      while (retries > 0 && !read.published && current() && loads.written === written) {
        retries -= 1;
        read = await readWithDeadline(mode);
      }
      const { workspace, published } = read;
      if (!published) {
        // A write settled meanwhile. A newer verified reload would have taken the attempt number.
        if (current()) resource.refresh();
        return;
      }
      setClientResourceData(cacheKey, workspace);
      quotaResource.refresh();
      if (!comboWritesRecordable(unknownStateKey)) {
        latchUnknownOutcome();
        return;
      }
      // A marker that appeared meanwhile belongs to a newer write. One that went away was settled.
      const latest = comboWriteMarker(unknownStateKey);
      if ((latest !== null && latest !== marker) || attempt !== verificationGeneration.current) return;
      if (mode === "verify" && comboWritesBlocked(unknownStateKey)) return;
      if (resolveComboWrites(unknownStateKey)) setUnknownLatched(false);
    } catch {
      // An unresolved write stays unresolved. After a write with a known outcome an ordinary load is
      // enough to go on editing, so ask for one instead of staying blocked until the next poll.
      if (openKey.current === cacheKey) resource.refresh();
    }
  }, [cacheKey, quotaResource, readWithDeadline, resource, latchUnknownOutcome, unknownStateKey]);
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

  /** Every combo write of this page goes through here, so its outcome cannot be lost. */
  const guardWrite: ComboWriteGuard = send => withComboWrite(unknownStateKey, send, reportUnresolved);
  /**
   * A load that started before the answer may hold the rows from before the write, and so may the cache.
   * After a conflict the page needs the current rows and the current fence.
   */
  const sendComboWrite = (path: string, init: RequestInit) => {
    const writeFence = comboLoadOrder(cacheKey).rows?.writeFence ?? data?.writeFence;
    const url = writeFence === undefined ? path : `${path}${path.includes("?") ? "&" : "?"}fence=${encodeURIComponent(writeFence)}`;
    return fetch(`${apiBase}${url}`, init).finally(() => {
      const loads = comboLoadOrder(cacheKey);
      loads.superseded = loads.written = loads.started;
      clearSessionListCache(cacheKey);
      if (openKey.current !== cacheKey) invalidateClientResource(cacheKey);
    }).then(response => {
      if (response.status === 409) refreshRows();
      return response;
    });
  };

  type SaveArgs = [item: ComboItem, isCreate: boolean, renameFrom?: string, stored?: ComboItem | null];
  const putCombo = async (signal: AbortSignal, ...[item, isCreate, renameFrom, stored]: SaveArgs) => {
    let saveCapabilities = capabilityModels;
    if (item.imageInput !== "disabled") {
      try {
        const { workspace: fresh } = await readWithDeadline();
        saveCapabilities = fresh.capabilityModels ?? [];
      } catch {
        const error = t("cws.saveFailed");
        notify(error, "err");
        return { ok: false as const, error };
      }
    }
    const visionSidecarTargets = item.imageInput !== "disabled"
      ? comboVisionSidecarTargets(item.targets, saveCapabilities, item.capabilityPolicy)
      : [];
    const alreadyCoveredSidecarTargets = new Set(visionSidecarTargets
      .filter(target => saveCapabilities.some(model => model.provider === target.provider
        && model.id === target.model && model.visionSidecarConsumer === true))
      .map(target => `${target.provider}/${target.model}`));
    type LiveReconciliation =
      | { kind: "matched"; item: ComboItem }
      | { kind: "mismatch" }
      | { kind: "unavailable" };
    const reconcileLive = async (mode: ReadMode = "ordinary"): Promise<LiveReconciliation> => {
      try {
        // Judge the write by the read that followed it, also when the page shows a newer one by now.
        // Without a clear answer the request may still be on its way, so that read has to end it.
        const { workspace: live, notAdopted } = await readWithDeadline(mode);
        const liveRow = live.combos.find(candidate => candidate.id === item.id);
        if (!live.combosPayloadValid || [item.id, renameFrom].some(id => id !== undefined && notAdopted.includes(id))) {
          return { kind: "unavailable" };
        }
        if (!liveRow) return { kind: "mismatch" };
        if (visionSidecarTargets.length > 0
          && !comboSidecarEnrollmentReconciled(visionSidecarTargets, live.capabilityModels ?? [], alreadyCoveredSidecarTargets)) {
          return { kind: "unavailable" };
        }
        const reconciled = reconciledComboFromLive(item, live.combos, renameFrom);
        return reconciled ? { kind: "matched", item: reconciled } : { kind: "mismatch" };
      } catch {
        return { kind: "unavailable" };
      }
    };
    const ambiguousOutcome = async (live: LiveReconciliation, latchMismatch = false) => {
      if (live.kind === "matched") {
        const warning = t("cws.ambiguousReconciled");
        refreshRows();
        notify(warning, "warn");
        return { ok: true as const, item: live.item, warning };
      }
      const error = live.kind === "mismatch" ? t("pws.draftConflict") : t("cws.saveOutcomeUnknown");
      if (live.kind === "unavailable" || latchMismatch) {
        latchUnknownOutcome();
      }
      notify(error, "err");
      return { ok: false as const, error };
    };
    try {
      const res = await sendComboWrite("/api/combos", {
        method: "PUT",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toPutBody(item, {
          ...(renameFrom ? { renameFrom } : {}),
          // A create never replaces a combo another client saved under the same id meanwhile.
          ...(isCreate ? { ifAbsent: true as const } : {}),
          stored,
          // Enabling images declares text-only members for the Vision Sidecar so the
          // operator never has to hand-edit provider config for a multimodal combo.
          ...(visionSidecarTargets.length ? { visionSidecarTargets } : {}),
        })),
      });
      const data = res.ok
        ? await res.json() as unknown
        : await res.json().catch(() => null) as unknown;
      const serverError = responseError(data);
      if (isConfigSaveStateUnknown(data)) {
        latchUnknownOutcome();
        const error = t("cws.saveOutcomeUnknown");
        notify(error, "err");
        return { ok: false as const, error };
      }
      if (res.ok && isPublishedComboSaveResponse(data)) {
        const savedResponse = data as { id?: unknown; model?: unknown; combo?: unknown };
        const returnedRaw = savedResponse.combo && typeof savedResponse.combo === "object"
          ? { ...savedResponse.combo, id: savedResponse.id, model: savedResponse.model }
          : undefined;
        const returned = returnedRaw && validComboEvidenceRow(returnedRaw)
          ? parseComboList({ combos: [returnedRaw] })[0]
          : undefined;
        const live = await reconcileLive();
        if (live.kind === "matched") {
          const warning = t("cws.publishedReconciled");
          refreshRows();
          notify(warning, "warn");
          return { ok: true as const, item: live.item, warning };
        }
        if (live.kind === "mismatch") {
          const error = t("pws.draftConflict");
          notify(error, "err");
          return { ok: false as const, error };
        }
        if (returned && visionSidecarTargets.length === 0 && reconciledComboFromLive(item, [returned], renameFrom)) {
          const warning = t("cws.publishedUnverified");
          latchUnknownOutcome();
          refreshRows();
          notify(warning, "warn");
          return { ok: true as const, item: returned, warning };
        }
        return ambiguousOutcome(live, true);
      }
      if (isExpiredComboWrite(data)) {
        const error = t("cws.writeExpired");
        notify(error, "err");
        return { ok: false as const, error };
      }
      if (res.status === 409 && data && typeof data === "object" && "code" in data && data.code === "combo_revision_conflict") {
        return { ok: false as const, error: t(isCreate ? "cws.err.duplicateId" : "pws.draftConflict") };
      }
      if (!res.ok || serverError || !responseSucceeded(data)) {
        const isAmbiguous = res.status >= 500 || res.ok || isUnreadableConflict(res.status, data) || (data && typeof data === "object" && (data as Record<string, unknown>).published === true);
        if (!isAmbiguous) {
          const err = serverError || t("cws.saveFailed");
          notify(err, "err");
          return { ok: false as const, error: err };
        }
        return ambiguousOutcome(await reconcileLive("settle"), true);
      }
      const savedResponse = data as { id?: unknown; model?: unknown; combo?: unknown };
      const savedRaw = savedResponse.combo && typeof savedResponse.combo === "object"
        ? { ...savedResponse.combo, id: savedResponse.id, model: savedResponse.model }
        : undefined;
      const saved = savedRaw && validComboEvidenceRow(savedRaw)
        ? parseComboList({ combos: [savedRaw] })[0]
        : undefined;
      if (!saved) {
        return ambiguousOutcome(await reconcileLive("settle"), true);
      }
      if (!reconciledComboFromLive(item, [saved], renameFrom)) {
        const error = t("pws.draftConflict");
        notify(error, "err");
        return { ok: false as const, error };
      }
      if (visionSidecarTargets.length > 0) {
        const live = await reconcileLive();
        if (live.kind !== "matched") return ambiguousOutcome(live, true);
      }
      refreshRows();
      if ("catalogRefresh" in savedResponse && catalogRefreshPending(savedResponse)) {
        notify(t("codexAuth.catalogRefreshPending"), "warn");
      } else {
        notify(renameFrom
          ? t("cws.renamed", { from: comboModelId(renameFrom), to: item.model })
          : isCreate ? t("cws.created", { model: item.model }) : t("cws.saved"), "ok");
      }
      return { ok: true as const, item: saved };
    } catch {
      return ambiguousOutcome(await reconcileLive("settle"), true);
    }
  };

  const saveCombo = async (...args: SaveArgs) => {
    const sent = mutationBlocked ? null : await guardWrite(signal => putCombo(signal, ...args));
    return sent ? sent.value : { ok: false as const, error: t("cws.saveOutcomeUnknown") };
  };

  const deleteCombo = async (signal: AbortSignal, id: string, revision?: string) => {
    const reconcileDelete = async (): Promise<"matched" | "mismatch" | "unavailable"> => {
      try {
        // The request may still be on its way, so this read has to end it.
        const { workspace: live, notAdopted } = await readWithDeadline("settle");
        return live.combosPayloadValid && !notAdopted.includes(id) && reconciledDeleteFromLive(id, live.combos) ? "matched" : "unavailable";
      } catch {
        return "unavailable";
      }
    };
    const ambiguousDelete = async () => {
      const live = await reconcileDelete();
      if (live === "matched") {
        const warning = t("cws.ambiguousRemoved", { id });
        refreshRows();
        notify(warning, "warn");
        return { ok: true as const, warning };
      }
      const error = live === "mismatch" ? t("cws.removeFailed") : t("cws.saveOutcomeUnknown");
      if (live === "unavailable") {
        latchUnknownOutcome();
      }
      notify(error, "err");
      return { ok: false as const, error };
    };
    try {
      const res = await sendComboWrite(`/api/combos?id=${encodeURIComponent(id)}${revision ? `&ifRevision=${encodeURIComponent(revision)}` : ""}`, { method: "DELETE", signal });
      const data = res.ok
        ? await res.json() as unknown
        : await res.json().catch(() => null) as unknown;
      const serverError = responseError(data);
      if (isConfigSaveStateUnknown(data)) {
        latchUnknownOutcome();
        const error = t("cws.saveOutcomeUnknown");
        notify(error, "err");
        return { ok: false as const, error };
      }
      if (!res.ok || serverError || !responseSucceeded(data)) {
        const isAmbiguous = res.status >= 500 || res.ok || isUnreadableConflict(res.status, data) || (data && typeof data === "object" && (data as Record<string, unknown>).published === true);
        if (isAmbiguous) return ambiguousDelete();
        const err = isStaleComboWrite(data) ? t("cws.writeExpired") : serverError || t("cws.removeFailed");
        notify(err, "err");
        return { ok: false as const, error: err };
      }
      if (!data || typeof data !== "object" || Array.isArray(data)
        || (data as { id?: unknown }).id !== id) {
        return ambiguousDelete();
      }
      refreshRows();
      notify(t("cws.removed", { id }), "ok");
      return { ok: true as const };
    } catch {
      return ambiguousDelete();
    }
  };

  const removeCombo = async (id: string, revision?: string) => {
    const sent = mutationBlocked ? null : await guardWrite(signal => deleteCombo(signal, id, revision));
    return sent ? sent.value : { ok: false as const, error: t("cws.saveOutcomeUnknown") };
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
    // "state.error" keeps the technical cause, which is not translated.
    return <RetryNotice message={t("cws.loadFailed")} onRetry={() => resource.refresh()} inline={false} />;
  }

  return (
    <div className="combos-workspace-shell">
      {unknownLatched && (
        <div className="combos-workspace-shell-banner">
          <RetryNotice
            message={t("cws.saveOutcomeUnknownBanner")}
            onRetry={() => { void verifiedRefresh(); }}
            retryLabel={t("common.retry")}
            tone="warn"
          />
        </div>
      )}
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
        {active && <ReplyLabelSetting apiBase={apiBase} targetKey={targetKey} />}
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
          mutationBlocked={mutationBlocked}
          outcomeUnknown={unknownLatched}
          loading={false}
          onRefresh={verifiedRefresh}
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
              mutationBlocked={mutationBlocked}
              guardWrite={guardWrite}
              sendWrite={sendComboWrite}
              onUnknownOutcome={latchUnknownOutcome}
              onRefresh={() => { void verifiedRefresh(); }}
            />
          )}
          onSave={saveCombo}
          onRemove={removeCombo}
          onAdd={(intent = "blank") => { if (!mutationBlocked) setAddIntent(intent); }}
          adding={addIntent !== null}
          addIntent={addIntent ?? undefined}
          addDecisionProvider={addDecisionProvider}
          onCloseAdd={closeAdd}
          onCreated={refreshRows}
        />
      </div>
    </div>
  );
}
