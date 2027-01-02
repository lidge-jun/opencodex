import {
  applyFullModelPickerOrder,
  applyRoutedModelPickerPreset,
  buildCatalogEntriesFromObservedState,
  mergeCatalogEntriesFromObservedState,
  orderForModelPicker,
  orderForSubagents,
} from "../codex/catalog/build-entries";
import { applyConfiguredUltraFast, configuredUltraFastSlugs } from "../codex/catalog/configured-tiers";
import { deriveEntry, isExactComboCatalogEntry } from "../codex/catalog/derive-entry";
import {
  catalogEffortCompatibility,
  clampCatalogModelsToObservedCodexSupport,
  nativeEffortClamp,
  supportedCodexReasoningEffortsFromObservedCatalog,
} from "../codex/catalog/effort";
import {
  ACCOUNT_GATED_NATIVE_OPENAI_MODELS,
  NATIVE_OPENAI_MODELS,
  configuredNativeOpenAiModels,
  discoveredNativeOpenAiModels,
  discoveredNativeOpenAiRow,
  setConfiguredNativeOpenAiModels,
  setDiscoveredNativeOpenAiModels,
} from "../codex/catalog/native-models";
import {
  applyNativeVisibility,
  isNativeAliasCatalogEntry,
  nativeDefaultReasoningEffort,
  nativeInputModalities,
  nativeMultiAgentVersion,
  nativeOpenAiAutoCompactTokenLimit,
  nativeOpenAiContextWindow,
  nativeOpenAiMaxInputTokens,
  nativeReasoningEfforts,
  upstreamNativeEntry,
  type NativeContextLimits,
} from "../codex/catalog/metadata";
import { discoveredPricingStatus } from "../codex/catalog/model-hints";
import {
  filterCatalogVisibleModels,
  filterCodexCatalogVisibleModels,
  isDatedVariantId,
  shouldExposeProviderModel,
} from "../codex/catalog/model-visibility";
import { applyNativePriority } from "../codex/catalog/native-priority";
import { withUltraFastTierOptIn, type CatalogModel, type MultiAgentMode, type RawEntry } from "../codex/catalog/parsing";
import type { ModelPickerPreset } from "../codex/catalog/picker-order-policy";
import { pinnedNativeModelRows } from "../codex/catalog/pinned-models";
import { effectiveSubagentRoster, type SpawnAgentSurface } from "../codex/catalog/subagent-roster";
import { trustedAccountBoundNativeCatalogSlug } from "../codex/catalog/account-models";
import type { RoutedCatalogDefaults } from "../config/schema/routed-catalog-defaults";
import type { MultiAgentModelMode } from "../types/multi-agent";
import type { OcxClientModelVisibility, OcxConfig, OcxProviderConfig } from "../types";
import {
  errEnvelope,
  isPlainObject,
  okEnvelope,
  type AbiResponse,
} from "./ocx-wasm-contract";
import {
  validateBuildEntriesRequest,
  validateDeriveEntryRequest,
  validateEffortRequest,
  validateMergeEntriesRequest,
  validateNativeMetadataRequest,
  validatePriorityRequest,
  validateVisibilityRequest,
} from "./ocx-wasm-catalog-validate";

interface CatalogEnvInput {
  configuredNativeModels?: string[];
  discoveredNativeRows?: RawEntry[];
}

export interface CatalogDeriveEntryRequest {
  template?: RawEntry | null;
  slug: string;
  desc: string;
  priority: number;
  model?: CatalogModel;
  exactComboSlugs?: string[];
  contextCap?: NativeContextLimits;
  routedDefaults?: RoutedCatalogDefaults;
  ultraFastTierOptIn?: boolean;
  env?: CatalogEnvInput;
}

export interface CatalogBuildEntriesRequest {
  template?: RawEntry | null;
  gptSlugs?: string[];
  goModels?: CatalogModel[];
  featured?: string[];
  modelPickerOrder?: string[];
  modelPickerOrderMode?: ModelPickerPreset;
  wsEnabled?: boolean;
  multiAgentMode?: MultiAgentMode;
  exactComboSlugs?: string[];
  accountSelectors?: string[];
  suppressedBareNativeSlugs?: string[];
  disabledNativeAccountSlugs?: string[];
  multiAgentV2Enabled?: boolean;
  keepNativeChatGptOnV1?: boolean;
  multiAgentModeByModel?: Record<string, MultiAgentModelMode>;
  openaiContextCap?: NativeContextLimits;
  accountNativeSlugs?: string[];
  accountNativeSlugsBySelector?: Record<string, string[]>;
  reserve?: { source: RawEntry; mainSelectors: string[] };
  nativeSource?: { baseline?: Record<string, unknown>; retainedBySlug?: Record<string, unknown> };
  routedCatalogDefaults?: RoutedCatalogDefaults;
  ultraFastTierOptIn?: boolean;
  applyLivePostPasses?: boolean;
  env?: CatalogEnvInput;
}

export interface CatalogMergeEntriesRequest {
  ultraFastTier?: boolean;
  observedUltraFastModelsBySelector?: Record<string, string[]>;
  configuredUltraFastSlugs?: string[];
  retainedFlexPolicyBySlug?: Record<string, boolean>;
  catalogModels?: RawEntry[];
  baselineCatalogModels?: RawEntry[];
  routedEntries?: RawEntry[];
  baseline?: Record<string, number>;
  featured?: string[];
  modelPickerOrder?: string[];
  modelPickerOrderMode?: ModelPickerPreset;
  accountSelectors?: string[];
  wsEnabled?: boolean;
  template?: RawEntry | null;
  disabledModels?: string[];
  selectedModelsByProvider?: Record<string, string[]>;
  gatheredProviderNames?: string[];
  pendingProviderNames?: string[];
  degradedProviderNames?: string[];
  legacyCustomModelSlugs?: string[];
  multiAgentMode?: MultiAgentMode;
  multiAgentV2Enabled?: boolean;
  keepNativeChatGptOnV1?: boolean;
  multiAgentModeByModel?: Record<string, MultiAgentModelMode>;
  exactComboSlugs?: string[];
  comboDescriptions?: Record<string, string>;
  hasPhysicalComboProvider?: boolean;
  includeNativeOpenai?: boolean;
  accountBoundEntries?: RawEntry[];
  suppressedBareNativeSlugs?: string[];
  suppressedSyntheticMaxSlugs?: string[];
  policy?: { nativeBackfillSlugs?: string[]; unsupportedNativeEntries?: "preserve" | "drop" };
  openaiContextCap?: NativeContextLimits;
  nativeDisplayNames?: Record<string, string>;
  nativeMultiAgentDefaults?: Record<string, string | null>;
  env?: CatalogEnvInput;
}

export type CatalogEffortRequest =
  | { action: "native_effort_clamp"; slug: string; effort?: string | null; env?: CatalogEnvInput }
  | {
    action: "clamp_catalog";
    models: RawEntry[];
    observedCatalogModels?: RawEntry[] | null;
    supportedEfforts?: string[] | null;
    version?: string | null;
    env?: CatalogEnvInput;
  }
  | {
    action: "check_compatibility";
    models: RawEntry[];
    observedCatalogModels?: RawEntry[] | null;
    supportedEfforts?: string[] | null;
    version?: string | null;
  };

interface CatalogVisibilityConfigInput {
  disabledModels?: string[];
  providers?: Record<string, Partial<OcxProviderConfig>>;
  modelDiscovery?: OcxConfig["modelDiscovery"];
  codexModelVisibility?: OcxClientModelVisibility;
}

export type CatalogVisibilityRequest =
  | { action: "filter_catalog_visible"; models: CatalogModel[]; config: CatalogVisibilityConfigInput; codexClient?: boolean }
  | {
    action: "apply_native_visibility";
    entries: RawEntry[];
    disabledModels?: string[];
    hideBareNative?: boolean;
    observedNativeSlugs?: string[];
    env?: CatalogEnvInput;
  }
  | { action: "is_dated_variant"; liveId: string; configuredId: string }
  | { action: "should_expose_provider_model"; providerName: string; modelId: string };

export type CatalogPriorityRequest =
  | {
    action: "apply_native_priority";
    entry: RawEntry;
    slug: string;
    featured?: string[];
    source?: { baseline?: Record<string, unknown>; retainedBySlug?: Record<string, unknown> };
    env?: CatalogEnvInput;
  }
  | { action: "order_for_subagents"; models: CatalogModel[]; featured?: string[] }
  | { action: "order_for_model_picker"; models: CatalogModel[]; order?: string[]; featured?: string[]; mode?: ModelPickerPreset }
  | { action: "effective_subagent_roster"; configuredModels: string[]; surface: SpawnAgentSurface; entries: RawEntry[]; env?: CatalogEnvInput };

export type CatalogNativeMetadataRequest =
  | { action: "pinned_slugs" }
  | { action: "upstream_entry"; slug: string; env?: CatalogEnvInput }
  | {
    action: "native_model_rows";
    disabledModels?: string[];
    shadowedNativeAliases?: string[];
    availableGated?: string[];
    limits?: NativeContextLimits;
    env?: CatalogEnvInput;
  }
  | { action: "native_capabilities"; slug: string; limits?: NativeContextLimits; env?: CatalogEnvInput }
  | { action: "pricing_status"; item: RawEntry; providerName?: string };

function withCatalogEnv<T>(env: CatalogEnvInput | undefined, run: () => T): T {
  const hasDynamic = Boolean(env?.configuredNativeModels?.length || env?.discoveredNativeRows?.length);
  if (!hasDynamic) return run();
  const prevConfigured = [...configuredNativeOpenAiModels()];
  const prevDiscovered = discoveredNativeOpenAiModels()
    .map(slug => discoveredNativeOpenAiRow(slug))
    .filter((row): row is RawEntry => row !== undefined);
  try {
    setConfiguredNativeOpenAiModels(env?.configuredNativeModels ?? []);
    setDiscoveredNativeOpenAiModels(env?.discoveredNativeRows ?? []);
    return run();
  } finally {
    setConfiguredNativeOpenAiModels(prevConfigured);
    setDiscoveredNativeOpenAiModels(prevDiscovered);
  }
}

function recordToMap<T>(record?: Record<string, T>): Map<string, T> {
  return new Map(Object.entries(record ?? {}));
}

function handleDeriveEntry(raw: Record<string, unknown>): AbiResponse<{ entry: RawEntry }> {
  validateDeriveEntryRequest(raw);
  const req = raw as unknown as CatalogDeriveEntryRequest;
  const entry = withCatalogEnv(req.env, () => withUltraFastTierOptIn(req.ultraFastTierOptIn === true, () => deriveEntry(
    req.template ?? null,
    req.slug,
    req.desc,
    req.priority,
    req.model ?? undefined,
    new Set(req.exactComboSlugs ?? []),
    req.contextCap ?? undefined,
    req.routedDefaults ?? undefined,
  )));
  return okEnvelope({ entry });
}

function handleBuildEntries(raw: Record<string, unknown>): AbiResponse<{ entries: RawEntry[] }> {
  validateBuildEntriesRequest(raw);
  const req = raw as unknown as CatalogBuildEntriesRequest;
  const goModels = req.goModels ?? [];
  const exactComboSlugs = new Set(req.exactComboSlugs ?? []);
  const entries = withCatalogEnv(req.env, () => withUltraFastTierOptIn(req.ultraFastTierOptIn === true, () => {
    const built = buildCatalogEntriesFromObservedState({
      template: req.template ?? null,
      gptSlugs: req.gptSlugs ?? [],
      goModels,
      featured: req.featured ?? [],
      modelPickerOrder: req.modelPickerOrder ?? [],
      wsEnabled: req.wsEnabled === true,
      multiAgentMode: req.multiAgentMode ?? "default",
      exactComboSlugs,
      accountSelectors: req.accountSelectors ?? [],
      suppressedBareNativeSlugs: new Set(req.suppressedBareNativeSlugs ?? []),
      disabledNativeAccountSlugs: new Set(req.disabledNativeAccountSlugs ?? []),
      multiAgentV2Enabled: req.multiAgentV2Enabled === true,
      keepNativeChatGptOnV1: req.keepNativeChatGptOnV1 === true,
      multiAgentModeByModel: recordToMap(req.multiAgentModeByModel),
      openaiContextCap: req.openaiContextCap ?? undefined,
      accountNativeSlugs: req.accountNativeSlugs ?? undefined,
      accountNativeSlugsBySelector: req.accountNativeSlugsBySelector ? recordToMap(req.accountNativeSlugsBySelector) : undefined,
      reserve: req.reserve ?? undefined,
      nativeSource: req.nativeSource ? {
        baseline: recordToMap(req.nativeSource.baseline),
        retainedBySlug: recordToMap(req.nativeSource.retainedBySlug),
      } : undefined,
      routedCatalogDefaults: req.routedCatalogDefaults ?? undefined,
    });
    if (req.applyLivePostPasses === true) {
      const configured = configuredUltraFastSlugs(goModels);
      for (const entry of built) {
        if (typeof entry.slug !== "string" || !entry.slug.includes("/")
          || isNativeAliasCatalogEntry(entry) || isExactComboCatalogEntry(entry, exactComboSlugs)
          || trustedAccountBoundNativeCatalogSlug(entry) !== undefined) continue;
        applyConfiguredUltraFast(entry, undefined, configured.has(entry.slug), false);
      }
      if (!applyRoutedModelPickerPreset(built, req.modelPickerOrder ?? [], req.modelPickerOrderMode ?? undefined)) {
        applyFullModelPickerOrder(built, req.modelPickerOrder ?? []);
      }
    }
    return built;
  }));
  return okEnvelope({ entries });
}

function handleMergeEntries(raw: Record<string, unknown>): AbiResponse<{ entries: RawEntry[] }> {
  validateMergeEntriesRequest(raw);
  const req = raw as unknown as CatalogMergeEntriesRequest;
  const selectedByProvider = new Map<string, Set<string>>(
    Object.entries(req.selectedModelsByProvider ?? {}).map(([k, v]) => [k, new Set(v)]),
  );
  const entries = withCatalogEnv(req.env, () => mergeCatalogEntriesFromObservedState({
    ultraFastTier: req.ultraFastTier === true,
    observedUltraFastModelsBySelector: recordToMap(req.observedUltraFastModelsBySelector),
    configuredUltraFastSlugs: new Set(req.configuredUltraFastSlugs ?? []),
    retainedFlexPolicyBySlug: recordToMap(req.retainedFlexPolicyBySlug),
    catalogModels: req.catalogModels ?? [],
    baselineCatalogModels: req.baselineCatalogModels ?? [],
    routedEntries: req.routedEntries ?? [],
    baseline: recordToMap(req.baseline),
    featured: req.featured ?? [],
    modelPickerOrder: req.modelPickerOrder ?? [],
    modelPickerOrderMode: req.modelPickerOrderMode ?? undefined,
    accountSelectors: req.accountSelectors ?? [],
    wsEnabled: req.wsEnabled === true,
    template: req.template ?? null,
    disabledModels: new Set(req.disabledModels ?? []),
    selectedModelsByProvider: selectedByProvider,
    gatheredProviderNames: new Set(req.gatheredProviderNames ?? []),
    pendingProviderNames: new Set(req.pendingProviderNames ?? []),
    degradedProviderNames: new Set(req.degradedProviderNames ?? []),
    legacyCustomModelSlugs: new Set(req.legacyCustomModelSlugs ?? []),
    multiAgentMode: req.multiAgentMode ?? "default",
    multiAgentV2Enabled: req.multiAgentV2Enabled === true,
    keepNativeChatGptOnV1: req.keepNativeChatGptOnV1 === true,
    multiAgentModeByModel: recordToMap(req.multiAgentModeByModel),
    exactComboSlugs: new Set(req.exactComboSlugs ?? []),
    comboDescriptions: req.comboDescriptions ? recordToMap(req.comboDescriptions) : undefined,
    hasPhysicalComboProvider: req.hasPhysicalComboProvider === true,
    includeNativeOpenAi: req.includeNativeOpenai === true,
    accountBoundEntries: req.accountBoundEntries ?? [],
    suppressedBareNativeSlugs: new Set(req.suppressedBareNativeSlugs ?? []),
    suppressedSyntheticMaxSlugs: new Set(req.suppressedSyntheticMaxSlugs ?? []),
    policy: {
      nativeBackfillSlugs: req.policy?.nativeBackfillSlugs ?? [],
      unsupportedNativeEntries: req.policy?.unsupportedNativeEntries ?? "drop",
      warningPolicy: "suppress",
    },
    openaiContextCap: req.openaiContextCap ?? undefined,
    nativeDisplayNames: req.nativeDisplayNames,
    nativeMultiAgentDefaults: req.nativeMultiAgentDefaults ? recordToMap(req.nativeMultiAgentDefaults) : undefined,
  }));
  return okEnvelope({ entries });
}

function handleResolveEffort(raw: Record<string, unknown>): AbiResponse<unknown> {
  validateEffortRequest(raw);
  const req = raw as unknown as CatalogEffortRequest;
  if (req.action === "native_effort_clamp") {
    return okEnvelope({
      clampedEffort: withCatalogEnv(req.env, () => nativeEffortClamp(req.slug, req.effort ?? undefined)),
    });
  }
  if (req.action === "clamp_catalog") {
    const supported = req.supportedEfforts
      ? new Set(req.supportedEfforts)
      : supportedCodexReasoningEffortsFromObservedCatalog(
        req.observedCatalogModels ? { models: req.observedCatalogModels } : null,
        req.version ?? null,
      );
    const models = structuredClone(req.models);
    const clamp = withCatalogEnv(req.env, () =>
      clampCatalogModelsToObservedCodexSupport(models, supported, req.version ?? null));
    return okEnvelope({ models, removedEfforts: [...clamp.removedEfforts], affectedModels: [...clamp.affectedModels] });
  }
  if (req.action === "check_compatibility") {
    const supported = req.supportedEfforts
      ? new Set(req.supportedEfforts)
      : supportedCodexReasoningEffortsFromObservedCatalog(
        req.observedCatalogModels ? { models: req.observedCatalogModels } : null,
        req.version ?? null,
      );
    return okEnvelope(catalogEffortCompatibility(req.models, supported, req.version ?? null));
  }
  return errEnvelope("invalid_json", "unsupported catalog_resolve_effort action");
}

function handleFilterVisibility(raw: Record<string, unknown>): AbiResponse<unknown> {
  validateVisibilityRequest(raw);
  const req = raw as unknown as CatalogVisibilityRequest;
  if (req.action === "filter_catalog_visible") {
    const cfg = {
      disabledModels: req.config.disabledModels ?? [],
      providers: (req.config.providers ?? {}) as Record<string, OcxProviderConfig>,
      modelDiscovery: req.config.modelDiscovery ?? undefined,
      codexModelVisibility: req.config.codexModelVisibility ?? undefined,
    };
    const models = req.codexClient ? filterCodexCatalogVisibleModels(req.models, cfg) : filterCatalogVisibleModels(req.models, cfg);
    return okEnvelope({ models });
  }
  if (req.action === "apply_native_visibility") {
    const entries = structuredClone(req.entries);
    withCatalogEnv(req.env, () => applyNativeVisibility(
      entries,
      new Set(req.disabledModels ?? []),
      req.hideBareNative === true,
      new Set(req.observedNativeSlugs ?? []),
    ));
    return okEnvelope({ entries });
  }
  if (req.action === "is_dated_variant") return okEnvelope({ dated: isDatedVariantId(req.liveId, req.configuredId) });
  if (req.action === "should_expose_provider_model") {
    return okEnvelope({ expose: shouldExposeProviderModel(req.providerName, req.modelId) });
  }
  return errEnvelope("invalid_json", "unsupported catalog_filter_visibility action");
}

function handleOrderPriority(raw: Record<string, unknown>): AbiResponse<unknown> {
  validatePriorityRequest(raw);
  const req = raw as unknown as CatalogPriorityRequest;
  if (req.action === "apply_native_priority") {
    const entry = structuredClone(req.entry);
    const featured = req.featured ?? [];
    const rank = new Map(featured.map((s, i) => [s, i] as const));
    withCatalogEnv(req.env, () => applyNativePriority(entry, req.slug, rank, featured.length, req.source ? {
      baseline: recordToMap(req.source.baseline),
      retainedBySlug: recordToMap(req.source.retainedBySlug),
    } : undefined));
    return okEnvelope({ entry });
  }
  if (req.action === "order_for_subagents") return okEnvelope({ models: orderForSubagents(req.models, req.featured) });
  if (req.action === "order_for_model_picker") {
    return okEnvelope({ models: orderForModelPicker(req.models, req.order ?? [], req.featured ?? [], req.mode ?? undefined) });
  }
  if (req.action === "effective_subagent_roster") {
    return okEnvelope(withCatalogEnv(req.env, () => effectiveSubagentRoster(req.configuredModels, req.surface, req.entries)));
  }
  return errEnvelope("invalid_json", "unsupported catalog_order_priority action");
}

function handleNativeMetadata(raw: Record<string, unknown>): AbiResponse<unknown> {
  validateNativeMetadataRequest(raw);
  const req = raw as unknown as CatalogNativeMetadataRequest;
  if (req.action === "pinned_slugs") {
    return okEnvelope({ slugs: pinnedNativeModelRows().flatMap(r => typeof r.slug === "string" ? [r.slug] : []) });
  }
  if (req.action === "upstream_entry") {
    return okEnvelope({ entry: withCatalogEnv(req.env, () => upstreamNativeEntry(req.slug)) });
  }
  if (req.action === "native_model_rows") {
    const rows = withCatalogEnv(req.env, () => {
      const disabled = new Set((req.disabledModels ?? []).filter(id => !id.includes("/")));
      const shadowed = new Set(req.shadowedNativeAliases ?? []);
      const gated = new Set(req.availableGated ?? []);
      return NATIVE_OPENAI_MODELS
        .filter(slug => !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || gated.has(slug))
        .filter(slug => !shadowed.has(slug))
        .map(slug => {
          const limits = req.limits ?? undefined;
          const contextWindow = nativeOpenAiContextWindow(slug, limits);
          const maxInputTokens = nativeOpenAiMaxInputTokens(slug, limits);
          const autoCompactTokenLimit = nativeOpenAiAutoCompactTokenLimit(slug, limits);
          return {
            slug,
            disabled: disabled.has(slug),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
            ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
          };
        });
    });
    return okEnvelope({ rows });
  }
  if (req.action === "native_capabilities") {
    return okEnvelope(withCatalogEnv(req.env, () => {
      const limits = req.limits ?? undefined;
      const contextWindow = nativeOpenAiContextWindow(req.slug, limits);
      const maxInputTokens = nativeOpenAiMaxInputTokens(req.slug, limits);
      const autoCompactTokenLimit = nativeOpenAiAutoCompactTokenLimit(req.slug, limits);
      const defaultReasoningEffort = nativeDefaultReasoningEffort(req.slug);
      const multiAgentVersion = nativeMultiAgentVersion(req.slug);
      return {
        slug: req.slug,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
        ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
        inputModalities: nativeInputModalities(req.slug),
        reasoningEfforts: nativeReasoningEfforts(req.slug),
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
        ...(multiAgentVersion !== undefined ? { multiAgentVersion } : {}),
      };
    }));
  }
  if (req.action === "pricing_status") {
    if (!isPlainObject(req.item)) return errEnvelope("invalid_json", "pricing_status requires object item");
    const item = { id: typeof req.item.id === "string" ? req.item.id : "", ...req.item };
    return okEnvelope({ pricingStatus: discoveredPricingStatus(item, req.providerName ?? undefined) });
  }
  return errEnvelope("invalid_json", "unsupported catalog_native_metadata action");
}

export function dispatchCatalogOpFallback(op: string, payload: unknown): AbiResponse<unknown> | null {
  if (!op.startsWith("catalog_")) return null;
  if (!isPlainObject(payload)) return errEnvelope("invalid_json", "catalog payload must be a JSON object");
  try {
    switch (op) {
      case "catalog_derive_entry": return handleDeriveEntry(payload);
      case "catalog_build_entries": return handleBuildEntries(payload);
      case "catalog_merge_entries": return handleMergeEntries(payload);
      case "catalog_resolve_effort": return handleResolveEffort(payload);
      case "catalog_filter_visibility": return handleFilterVisibility(payload);
      case "catalog_order_priority": return handleOrderPriority(payload);
      case "catalog_native_metadata": return handleNativeMetadata(payload);
      default: return errEnvelope("unknown_op", "unsupported ABI operation");
    }
  } catch {
    return errEnvelope("invalid_json", "malformed catalog request");
  }
}
