import { projectThoughtLevels } from "../../adapters/agy-acp/options";
import { canInferVendorContext } from "./vendor-context";
import { supportsConfiguredFlex, supportsConfiguredUltraFast } from "./configured-tiers";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { fastPolicyForModel, serviceTierSupportFromPolicy } from "../../providers/service-tier";
import { providerContextCap } from "../../providers/context-cap";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { routedSlug } from "../../providers/slug-codec";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { CODEX_CUSTOM_MODEL_CATALOG_KIND } from "./parsing";
import type { CatalogModel } from "./parsing";
import {
  hasNativeOpenAiCapabilityMetadata,
  nativeContextLimits,
  nativeOpenAiCapabilityDisplayName,
  nativeDefaultReasoningEffort,
  nativeInputModalities,
  nativeOpenAiAutoCompactTokenLimit,
  nativeOpenAiContextWindow,
  nativeOpenAiMaxInputTokens,
  nativeOpenAiMaxOutputTokens,
  nativeParallelToolCalls,
  nativeReasoningEfforts,
} from "./metadata";
import {
  applyProviderConfigHints,
  configuredAutoCompactTokenLimit,
  configuredMaxInputTokens,
  configuredReasoningSummarySupport,
  routedMaxOutputTokens,
  withVisionSidecarInput,
  inheritedInputModalities,
} from "./model-hints";
import { withCanonicalOpenAiForwardAuthDefault } from "./gather-capture";
import { boundModelInput } from "./model-bounds";

type CustomModel = NonNullable<OcxConfig["customModels"]>[number];

export interface RoutedModelProjection {
  config: OcxConfig;
  enrichedByName: ReadonlyMap<string, OcxProviderConfig>;
  metadataModelIdCaseFoldByProvider: ReadonlyMap<string, boolean>;
  metadataConfigDirByProvider: ReadonlyMap<string, string>;
  visionSidecarEnabled: boolean;
}

/** Bound a custom row whose model id has pinned native Codex metadata, without changing stored configuration. */
function boundCustomNativeReasoning(
  model: CatalogModel,
  allowed: readonly string[],
  nativeDefault: string | undefined,
): CatalogModel {
  if (allowed.length === 0 || model.reasoningEfforts === undefined) return model;
  const bounded = { ...model };
  if (model.reasoningEfforts.length === 0) {
    bounded.reasoningEfforts = [];
    delete bounded.defaultReasoningEffort;
    return bounded;
  }
  const declared = new Set(model.reasoningEfforts);
  const surviving = [...new Set(allowed)].filter(effort => declared.has(effort));
  const fallback = nativeDefault && allowed.includes(nativeDefault) ? nativeDefault : allowed[0]!;
  // A nonempty but incompatible declaration is not an explicit no-reasoning setting.
  bounded.reasoningEfforts = surviving.length > 0 ? surviving : [fallback];
  bounded.defaultReasoningEffort = model.defaultReasoningEffort
    && bounded.reasoningEfforts.includes(model.defaultReasoningEffort)
    ? model.defaultReasoningEffort
    : bounded.reasoningEfforts.includes(fallback) ? fallback : bounded.reasoningEfforts[0]!;
  return bounded;
}

function customLimits(
  cm: CustomModel,
  rawProvider: OcxProviderConfig | undefined,
  { config, metadataModelIdCaseFoldByProvider, metadataConfigDirByProvider }: RoutedModelProjection,
) {
  // Registry routing backfills an omitted authMode on the built-in OpenAI provider to
  // forward. Keep the catalog projection on the same contract while still failing closed
  // for every explicit non-forward mode and every non-canonical endpoint.
  const providerForCanonicalCheck = rawProvider
    ? withCanonicalOpenAiForwardAuthDefault(cm.provider, rawProvider)
    : undefined;
  const codexForwardNativeCapabilityAlias = cm.provider === OPENAI_CODEX_PROVIDER_ID
    && providerForCanonicalCheck !== undefined
    && isCanonicalOpenAiForwardProvider(providerForCanonicalCheck)
    && hasNativeOpenAiCapabilityMetadata(cm.modelId);
  const customNativeLimits = {
    ...nativeContextLimits(config),
    ...(typeof cm.contextWindow === "number" && cm.contextWindow > 0
      ? { modelWindows: { ...(nativeContextLimits(config).modelWindows ?? {}), [cm.modelId]: cm.contextWindow } }
      : {}),
  };
  const nativeAliasContextWindow = codexForwardNativeCapabilityAlias
    ? nativeOpenAiContextWindow(cm.modelId, customNativeLimits)
    : undefined;
  const customContextWindow = cm.contextWindow
    ? nativeAliasContextWindow !== undefined
      ? nativeAliasContextWindow
      : cm.contextWindow
    : nativeAliasContextWindow;
  const nativeAliasMaxInputTokens = codexForwardNativeCapabilityAlias
    ? nativeOpenAiMaxInputTokens(cm.modelId, customNativeLimits)
    : undefined;
  const nativeAliasMaxOutputTokens = codexForwardNativeCapabilityAlias
    ? nativeOpenAiMaxOutputTokens(cm.modelId)
    : undefined;
  const configuredMaxInput = rawProvider
    ? configuredMaxInputTokens(rawProvider, cm.modelId)
    : undefined;
  const hardMaxCandidates = [nativeAliasMaxInputTokens, configuredMaxInput]
    .filter((value): value is number => typeof value === "number" && value > 0);
  const customMaxInputTokens = hardMaxCandidates.length > 0
    ? Math.min(
      ...hardMaxCandidates,
      ...(customContextWindow !== undefined ? [customContextWindow] : []),
    )
    : undefined;
  const customMaxOutputTokens = rawProvider
    ? routedMaxOutputTokens(cm.provider, rawProvider, {
      id: cm.modelId,
      provider: cm.provider,
      ...(nativeAliasMaxOutputTokens !== undefined ? { maxOutputTokens: nativeAliasMaxOutputTokens } : {}),
    }, cm.modelId, metadataModelIdCaseFoldByProvider.get(cm.provider), metadataConfigDirByProvider.get(cm.provider))
    : nativeAliasMaxOutputTokens;
  const configuredAutoCompact = configuredAutoCompactTokenLimit(rawProvider, cm.modelId);
  const customAutoCompactTokenLimit = codexForwardNativeCapabilityAlias
    ? nativeOpenAiAutoCompactTokenLimit(cm.modelId, customNativeLimits)
    : customContextWindow !== undefined && configuredAutoCompact !== undefined
      ? clampAutoCompactTokenLimit(customContextWindow, customMaxInputTokens, configuredAutoCompact)
      : undefined;
  const nativeAliasDefaultEffort = codexForwardNativeCapabilityAlias
    ? nativeDefaultReasoningEffort(cm.modelId)
    : undefined;
  return {
    codexForwardNativeCapabilityAlias, customContextWindow, customMaxInputTokens, customMaxOutputTokens,
    customAutoCompactTokenLimit, nativeAliasDefaultEffort, configuredAutoCompact,
  };
}

function customRow(
  cm: CustomModel,
  rawProvider: OcxProviderConfig | undefined,
  effectiveProvider: OcxProviderConfig | undefined,
  limits: ReturnType<typeof customLimits>,
): CatalogModel {
  const {
    codexForwardNativeCapabilityAlias, customContextWindow, customMaxInputTokens, customMaxOutputTokens,
    customAutoCompactTokenLimit, nativeAliasDefaultEffort,
  } = limits;
  const supportsReasoningSummaries = configuredReasoningSummarySupport(rawProvider, cm.modelId);
  const fastPolicy = effectiveProvider
    ? fastPolicyForModel(effectiveProvider, cm.modelId, cm.provider)
    : undefined;
  const supportsServiceTier = fastPolicy
    ? serviceTierSupportFromPolicy(fastPolicy)
    : undefined;
  return {
    id: cm.modelId,
    provider: cm.provider,
    catalogKind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
    // Display-only label: never feeds routing (customModels are keyed by routedSlug below).
    ...(cm.displayName
      ? { displayName: cm.displayName }
      : codexForwardNativeCapabilityAlias
        ? { displayName: nativeOpenAiCapabilityDisplayName(cm.modelId) ?? cm.modelId } : {}),
    ...(customContextWindow !== undefined ? { contextWindow: customContextWindow } : {}),
    ...(customMaxInputTokens !== undefined ? { maxInputTokens: customMaxInputTokens } : {}),
    ...(customMaxOutputTokens !== undefined ? { maxOutputTokens: customMaxOutputTokens } : {}),
    ...(customAutoCompactTokenLimit !== undefined ? { autoCompactTokenLimit: customAutoCompactTokenLimit } : {}),
    ...(cm.inputModalities
      ? { inputModalities: cm.inputModalities }
      : codexForwardNativeCapabilityAlias ? { inputModalities: nativeInputModalities(cm.modelId) } : {}),
    ...(typeof supportsReasoningSummaries === "boolean" ? { supportsReasoningSummaries } : {}),
    // Native-alias defaults apply only where the custom row declares nothing: the explicit
    // spreads below must win (later in object order), so a stored `[]` stays empty and a
    // declared ladder is narrowed to proven native capabilities after the merge below.
    ...(codexForwardNativeCapabilityAlias
      ? {
        codexForwardNativeCapabilityAlias: true,
        parallelToolCalls: nativeParallelToolCalls(cm.modelId),
        ...(Array.isArray(cm.reasoningEfforts)
          ? {}
          : {
            reasoningEfforts: nativeReasoningEfforts(cm.modelId),
            ...(nativeAliasDefaultEffort ? { defaultReasoningEffort: nativeAliasDefaultEffort } : {}),
          }),
      }
      : {}),
    // Explicit custom-row ladder wins over the inherited provider row below: the merge only
    // gap-fills, so a stored `[]` (explicit "no reasoning") or a declared ladder is kept
    // instead of being replaced by that row's metadata. Capability-backed native model ids
    // are bounded against their own pinned ladder after the merge, including gateways.
    ...(Array.isArray(cm.reasoningEfforts) ? { reasoningEfforts: [...cm.reasoningEfforts] } : {}),
    ...(cm.defaultReasoningEffort ? { defaultReasoningEffort: cm.defaultReasoningEffort } : {}),
    ...(typeof supportsServiceTier === "boolean" ? { supportsServiceTier } : {}),
    supportsUltraFastTier: supportsConfiguredUltraFast(fastPolicy),
    supportsFlexTier: supportsConfiguredFlex(fastPolicy),
    ...(supportsServiceTier === true && fastPolicy?.fastTierDescription !== undefined
      ? { fastTierDescription: fastPolicy.fastTierDescription }
      : {}),
    ...(cm.codexToolMode !== undefined
      ? { codexToolMode: cm.codexToolMode }
      : effectiveProvider?.codexToolMode !== undefined
        ? { codexToolMode: effectiveProvider.codexToolMode }
        : {}),
  };
}

function inheritCapabilities(cm: CustomModel, base: CatalogModel, replaced?: CatalogModel): CatalogModel {
  // The final ladder is what the catalog will advertise; the inherited default only rides
  // along when it is actually a member — otherwise a provider default like "xhigh" would
  // re-apply onto a narrower custom ladder and override the fallback in applyReasoningLevels.
  const effectiveLadder = base.reasoningEfforts ?? replaced?.reasoningEfforts;
  const mergedMaxInputCandidates = [base.maxInputTokens, replaced?.maxInputTokens]
    .filter((value): value is number => typeof value === "number" && value > 0);
  const mergedMaxInput = mergedMaxInputCandidates.length > 0
    ? Math.min(...mergedMaxInputCandidates)
    : undefined;
  const mergedMaxOutputCandidates = [base.maxOutputTokens, replaced?.maxOutputTokens]
    .filter((value): value is number => typeof value === "number" && value > 0);
  const mergedMaxOutput = mergedMaxOutputCandidates.length > 0
    ? Math.min(...mergedMaxOutputCandidates)
    : undefined;
  return replaced ? {
    ...base,
    ...(base.contextWindow === undefined && replaced.contextWindow !== undefined
      ? { contextWindow: replaced.contextWindow, ...(replaced.contextWindowInference ? { contextWindowInference: replaced.contextWindowInference, contextCap: replaced.contextCap, contextCapped: replaced.contextCapped } : {}) } : {}),
    ...(mergedMaxInput !== undefined ? { maxInputTokens: mergedMaxInput } : {}),
    ...(mergedMaxOutput !== undefined ? { maxOutputTokens: mergedMaxOutput } : {}),
    ...(base.autoCompactTokenLimit === undefined && replaced.autoCompactTokenLimit !== undefined
      ? { autoCompactTokenLimit: replaced.autoCompactTokenLimit }
      : {}),
    ...(base.inputModalities === undefined && replaced.inputModalities !== undefined ? { inputModalities: replaced.inputModalities } : {}),
    ...(base.reasoningEfforts === undefined && replaced.reasoningEfforts !== undefined ? { reasoningEfforts: replaced.reasoningEfforts } : {}),
    ...(base.defaultReasoningEffort === undefined && replaced.defaultReasoningEffort !== undefined
      && Array.isArray(effectiveLadder) && effectiveLadder.includes(replaced.defaultReasoningEffort)
      ? { defaultReasoningEffort: replaced.defaultReasoningEffort } : {}),
    ...(base.parallelToolCalls === undefined && replaced.parallelToolCalls !== undefined ? { parallelToolCalls: replaced.parallelToolCalls } : {}),
    ...(base.supportsVerbosity === undefined && replaced.supportsVerbosity !== undefined ? { supportsVerbosity: replaced.supportsVerbosity } : {}),
    ...(base.supportsReasoningSummaries === undefined && replaced.supportsReasoningSummaries !== undefined ? { supportsReasoningSummaries: replaced.supportsReasoningSummaries } : {}),
    ...(base.codexToolMode === undefined && replaced.codexToolMode !== undefined ? { codexToolMode: replaced.codexToolMode } : {}),
    ...(base.capabilities === undefined && replaced.capabilities !== undefined ? { capabilities: replaced.capabilities } : {}),
    ...(replaced.agyThoughtLevels ? {
      agyThoughtLevels: replaced.agyThoughtLevels,
      ...projectThoughtLevels({ efforts: replaced.reasoningEfforts ?? [], current: replaced.defaultReasoningEffort },
        cm.reasoningEfforts, cm.defaultReasoningEffort),
    } : {}),
  } : base;
}

function projectCustomModel(cm: CustomModel, projection: RoutedModelProjection, replaced?: CatalogModel): CatalogModel {
  const { config, enrichedByName, metadataModelIdCaseFoldByProvider, metadataConfigDirByProvider, visionSidecarEnabled } = projection;
  const rawProvider = config.providers[cm.provider]?.disabled !== true
    ? config.providers[cm.provider] : undefined;
  const effectiveProvider = enrichedByName.get(cm.provider) ?? rawProvider;
  const limits = customLimits(cm, rawProvider, projection);
  const base = customRow(cm, rawProvider, effectiveProvider, limits);
  const replacedRow = inheritCapabilities(cm, base, replaced);
  const inheritedModalities = replacedRow.inputModalities === undefined && effectiveProvider
    ? inheritedInputModalities(cm.provider, effectiveProvider, cm.modelId) : undefined;
  const merged = inheritedModalities ? { ...replacedRow, inputModalities: inheritedModalities } : replacedRow;
  const customProviderHints = effectiveProvider
    && (replaced?.webSearchToolType === undefined
      || (merged.contextWindow === undefined && canInferVendorContext(cm.provider, effectiveProvider)))
    ? applyProviderConfigHints(
      cm.provider,
      effectiveProvider,
      { provider: cm.provider, id: cm.modelId },
      providerContextCap(config, cm.provider),
      metadataModelIdCaseFoldByProvider.get(cm.provider),
      undefined,
      metadataConfigDirByProvider.get(cm.provider),
      false,
    )
    : undefined;
  const customWebSearchToolType = replaced?.webSearchToolType ?? customProviderHints?.webSearchToolType;
  const mergedWithSearchType = customWebSearchToolType !== undefined
    ? { ...merged, webSearchToolType: customWebSearchToolType }
    : merged;
  // A custom-only model may never appear in /models or the provider's configured roster.
  // Fill only its absent context; a full hint overlay would overwrite custom capabilities.
  const customContextHints = merged.contextWindow === undefined && effectiveProvider && canInferVendorContext(cm.provider, effectiveProvider)
    ? customProviderHints
    : undefined;
  const contextResolved: CatalogModel = customContextHints?.contextWindow !== undefined
    ? { ...mergedWithSearchType, contextWindow: customContextHints.contextWindow,
      ...(customContextHints.contextWindowInference ? { contextWindowInference: customContextHints.contextWindowInference } : {}),
      ...(customContextHints.contextCap !== undefined ? { contextCap: customContextHints.contextCap, contextCapped: customContextHints.contextCapped } : {}) }
    : mergedWithSearchType;
  // Catalog-advertised efforts are bounded whenever the model id is a pinned native
  // slug. Desktop validates that id, so a gateway such as YYLJ/gpt-6-astra still cannot
  // advertise none/minimal. Full native identity stays behind the alias predicate.
  const nativeEffortSource = hasNativeOpenAiCapabilityMetadata(cm.modelId);
  const reasoningBounded = nativeEffortSource
    ? boundCustomNativeReasoning(
      contextResolved,
      nativeReasoningEfforts(cm.modelId),
      limits.nativeAliasDefaultEffort ?? nativeDefaultReasoningEffort(cm.modelId),
    )
    : contextResolved;
  return withVisionSidecarInput(boundModelInput(reasoningBounded, limits.configuredAutoCompact), effectiveProvider, visionSidecarEnabled);
}

export function replaceCustomModels(all: CatalogModel[], orderedProviders: ReadonlySet<string>, projection: RoutedModelProjection): CatalogModel[] {
  // Provider-derived rows keyed by their Codex-facing slug: a custom override replaces the row
  // with the same slug below, so that row's provider capability metadata is the inheritance source.
  const replacedByRoutedSlug = new Map(all.map(model => [routedSlug(model.provider, model.id), model]));
  const customModels = (projection.config.customModels ?? []).map(cm =>
    projectCustomModel(cm, projection, replacedByRoutedSlug.get(routedSlug(cm.provider, cm.modelId))));
  // Custom rows override discovered rows that encode to the same Codex-facing slug. A provider whose
  // captured discovery declares an order (preferFirst) keeps each replacement in the discovered row's
  // slot; every other provider keeps the historical order of discovered rows followed by custom rows.
  const customBySlug = new Map<string, CatalogModel[]>();
  for (const custom of customModels) {
    const key = routedSlug(custom.provider, custom.id);
    const bucket = customBySlug.get(key);
    if (bucket) bucket.push(custom);
    else customBySlug.set(key, [custom]);
  }
  const placedInSlot = new Set<string>();
  const models: CatalogModel[] = all.flatMap(model => {
    const key = routedSlug(model.provider, model.id);
    const replacements = customBySlug.get(key);
    if (!replacements) return [model];
    if (!orderedProviders.has(model.provider) || placedInSlot.has(key)) return [];
    placedInSlot.add(key);
    return replacements;
  });
  models.push(...customModels.filter(custom => !placedInSlot.has(routedSlug(custom.provider, custom.id))));
  return models;
}
