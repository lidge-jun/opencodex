import { projectThoughtLevels } from "../../adapters/agy-acp/options";
import { configuredPersistentReasoning } from "../../reasoning-effort";
import { canInferVendorContext, vendorContextInference } from "./vendor-context";
import { supportsConfiguredFlex, supportsConfiguredUltraFast } from "./configured-tiers";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { modelInList } from "../../types";
import { declaredModelCapabilities, REASONING_CAPABILITY_FIELDS } from "../../providers/reasoning-capabilities";
import shippedReasoningLists from "../../providers/data/shipped-reasoning-lists.json";
import { isReasoningEffortLearnedUnsupported } from "../../providers/reasoning-metadata";
import { configuredReasoningEfforts, isNewReasoningLevel, modelRecordKey, modelRecordValue } from "../../reasoning-effort";
import { isModelVisionSidecarConsumer } from "../../vision/eligibility";
import { azureVendorModelMetadata } from "../../providers/derive";
import { fastPolicyForModel, serviceTierSupportFromPolicy } from "../../providers/service-tier";
import {
  getProviderRegistryEntry,
  providerMatchesRegistryTransport,
  registryEntryForProviderDestination,
} from "../../providers/registry";
import { applyProviderContextCap, resolveUnknownRoutedContextWindow } from "../../providers/context-cap";
import { githubCopilotCatalogContextWindow } from "../../providers/github-copilot-context";
import { routedSlug } from "../../providers/slug-codec";
import { OPENAI_API_PROVIDER_ID } from "../../providers/openai-tiers";
import { catalogModelSlug } from "./parsing";
import type { CatalogModel } from "./parsing";
import { clampObservedModelLimits, prepareModelPolicy, resolveModelPolicy } from "../../providers/resolved-model-policy";
import { mapFill } from "../../providers/resolved-model-policy-merge";
import {
  discoveredPricingStatus as discoveredPricingStatusImpl,
  isGlm52ModelId as isGlm52ModelIdImpl,
  isGlm53ModelId as isGlm53ModelIdImpl,
  modelInputModalities,
  MODEL_DISCOVERY_METADATA_CONTROL_CHARS,
  positiveSafeInteger,
} from "./discovery-metadata";
import type { ProviderModelsApiItem } from "./discovery-metadata";
import { captureRegistryInputModalities, registryInputModalities } from "./provider-input-modalities";
import { boundModelInput, configuredAutoCompactTokenLimit, routedMaxOutputTokens } from "./model-bounds";

export { configuredAutoCompactTokenLimit, routedMaxOutputTokens } from "./model-bounds";
export {
  boundedOwnedBy, catalogHintsFromModelsApiItem,
} from "./discovery-metadata";
export { positiveSafeInteger } from "./discovery-metadata";

export function discoveredPricingStatus(item: ProviderModelsApiItem, providerName?: string): "free" | "paid" | "unknown" {
  return discoveredPricingStatusImpl(item, providerName);
}

export function isGlm52ModelId(id: string): boolean {
  return isGlm52ModelIdImpl(id);
}

export function isGlm53ModelId(id: string): boolean {
  return isGlm53ModelIdImpl(id);
}

// Fill the registry seed's per-model numeric capability maps beneath the provider's own values,
// mutating `prov` in place.
export function applyRegistryCapabilitySeedFill(name: string, prov: OcxProviderConfig): void {
  // router.ts resolves the canonical OpenAI API provider's token maps with
  // mergePositiveNumberCaps (user values cap the seed rather than replace it), so a
  // plain fill here would give that one provider catalog semantics routing never has.
  if (name === OPENAI_API_PROVIDER_ID) return;
  if (!providerMatchesRegistryTransport(name, prov)) return;
  const entry = getProviderRegistryEntry(name);
  if (!entry) return;
  if (entry.modelContextWindows || prov.modelContextWindows) {
    const providerWindow = typeof prov.contextWindow === "number" && prov.contextWindow > 0
      ? prov.contextWindow : undefined;
    const seeds = Object.fromEntries(Object.entries(entry.modelContextWindows ?? {}).map(([id, window]) =>
      [id, providerWindow !== undefined ? Math.min(window, providerWindow) : window]));
    [prov.modelContextWindows] = mapFill(seeds, prov.modelContextWindows);
  }
  if (entry.modelMaxOutputTokens || prov.modelMaxOutputTokens) {
    [prov.modelMaxOutputTokens] = mapFill(entry.modelMaxOutputTokens, prov.modelMaxOutputTokens);
  }
}
const NUMERIC_MODEL_ID_SEGMENT = /^\d+$/;

/**
 * Resolve an unknown Claude point release or date pin from the nearest configured
 * family row. Only numeric tail segments are removed so unrelated model families
 * cannot inherit one another's limits.
 */
function anthropicFamilyContextWindow(
  record: Record<string, number> | undefined,
  id: string,
): number | undefined {
  if (!record || !id.toLowerCase().startsWith("claude-")) return undefined;
  let candidate = id;
  while (true) {
    const cut = candidate.lastIndexOf("-");
    if (cut <= 0 || !NUMERIC_MODEL_ID_SEGMENT.test(candidate.slice(cut + 1))) return undefined;
    candidate = candidate.slice(0, cut);
    const value = modelRecordValue(record, candidate);
    if (typeof value === "number" && value > 0) return value;
  }
}

export function configuredContextWindow(prov: OcxProviderConfig, id: string): number | undefined {
  const configured = modelRecordValue(prov.modelContextWindows, id)
    ?? (prov.adapter === "anthropic" ? anthropicFamilyContextWindow(prov.modelContextWindows, id) : undefined)
    ?? prov.contextWindow;
  return typeof configured === "number" && configured > 0 ? configured : undefined;
}

export function configuredInputModalities(prov: OcxProviderConfig, id: string): string[] | undefined {
  const declared = Object.hasOwn(prov.modelCapabilities ?? {}, id)
    ? prov.modelCapabilities?.[id]?.inputModalities : undefined;
  const modalities = declared ?? modelRecordValue(prov.modelInputModalities, id);
  return Array.isArray(modalities) && modalities.length > 0 ? [...modalities] : undefined;
}


/** Exact display-only override for one provider-native model id. */
export function configuredModelDisplayName(
  prov: OcxProviderConfig,
  id: string,
): string | undefined {
  if (!prov.modelDisplayNames || !Object.hasOwn(prov.modelDisplayNames, id)) return undefined;
  const raw = prov.modelDisplayNames[id];
  const value = typeof raw === "string" ? raw.trim() : "";
  return value && value.length <= 128 && !MODEL_DISCOVERY_METADATA_CONTROL_CHARS.test(value) ? value : undefined;
}

/** Operator display label for a routed model: customModels[].displayName, then modelDisplayNames. */
export function configuredRoutedModelLabel(
  config: Pick<OcxConfig, "providers" | "customModels">,
  providerName: string,
  modelId: string,
  valid: (label: string) => boolean = Boolean,
): string | undefined {
  if (providerName === "native") return undefined;
  const custom = config.customModels?.find(r => r.provider === providerName && r.modelId === modelId)?.displayName;
  const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  for (const raw of [custom, provider && configuredModelDisplayName(provider, modelId)]) {
    const label = typeof raw === "string" ? raw.trim() : "";
    if (label && label.length <= 128 && !MODEL_DISCOVERY_METADATA_CONTROL_CHARS.test(label) && valid(label)) return label;
  }
}

export function configuredMaxInputTokens(prov: OcxProviderConfig, id: string): number | undefined {
  const configured = modelRecordValue(prov.modelMaxInputTokens, id);
  return typeof configured === "number" && configured > 0 ? configured : undefined;
}

export function configuredReasoningSummarySupport(prov: OcxProviderConfig | undefined, id: string): boolean | undefined {
  if (!prov) return undefined;
  const explicit = modelRecordValue(prov.modelSupportsReasoningSummaries, id);
  if (explicit !== undefined) return explicit;
  return modelRecordValue(prov.modelReasoningSummaryDelivery, id) !== undefined ? true : undefined;
}

/** Add attachment metadata at publication time, independently of cached provider evidence. */
export function withVisionSidecarInput(
  model: CatalogModel,
  provider: OcxProviderConfig | undefined,
  enabled = true,
): CatalogModel {
  if (!enabled || !provider || !isModelVisionSidecarConsumer({
    noVisionModels: provider.noVisionModels,
    modelInputModalities: provider.modelInputModalities,
    modelCapabilities: provider.modelCapabilities,
    inputModalities: provider.inputModalities ?? registryInputModalities(model.provider, provider, model.id) as string[] | undefined,
  }, model.id)) return model;
  const modalities = model.inputModalities ?? ["text"];
  return modalities.includes("image") ? model
    : copyReasoningHintSource(model, { ...model, inputModalities: [...modalities, "image"] });
}

const capturedHeadroomPolicies = new WeakMap<OcxProviderConfig, boolean>();

const capturedModelPolicies = new WeakMap<OcxProviderConfig, ReturnType<typeof prepareModelPolicy>>();

export function captureCatalogModelPolicy(name: string, provider: OcxProviderConfig): void {
  captureRegistryInputModalities(name, provider);
  capturedHeadroomPolicies.set(provider, registryEntryForProviderDestination(provider)?.reserveReasoningOutputHeadroom === true);
  capturedModelPolicies.set(provider, prepareModelPolicy({
    providerName: name,
    provider,
    transportMatchedRegistry: false,
    ...(provider.authMode ? { effectiveAuth: { authMode: provider.authMode } } : {}),
  }));
}

const userReasoningLists = new WeakMap<OcxProviderConfig, (modelId: string) => boolean>();

export function captureUserReasoningLists(provider: OcxProviderConfig, configured: OcxProviderConfig, registryId: string): void {
  const shipped = Object.hasOwn(shippedReasoningLists, registryId)
    ? (shippedReasoningLists as Record<string, Record<string, string[]>>)[registryId]! : {};
  const key = (efforts: readonly string[]) => [...new Set(efforts)].toSorted().join(",");
  // A mark belongs to the entry that holds the list. A variant that takes its list from the base
  // model takes the mark with it, and a variant with a list of its own needs its own mark.
  const marked = (modelId: string) => {
    const owner = modelRecordKey(configured.modelReasoningEfforts, modelId)?.toLowerCase();
    return owner !== undefined && configured.userReasoningEffortModels?.some(id => id.toLowerCase() === owner) === true;
  };
  userReasoningLists.set(provider, modelId => {
    const forModel = modelRecordValue(configured.modelReasoningEfforts, modelId);
    const own = forModel ?? configured.reasoningEfforts;
    if (own === undefined) return false;
    if (configured.modelReasoningEffortsAuthoritative === true || marked(modelId)) return true;
    const builtIn = forModel ? modelRecordValue(shipped, modelId) : shipped["*"];
    return !builtIn?.some(list => key(list.split(",")) === key(own));
  });
}

/**
 * New levels the provider reports for a model whose list came from OpenCodex or a public catalog.
 * Those lists can be older than the model. Only names without a rank are added: a known level that
 * a shipped list leaves out can be missing because the provider refused it.
 */
function newlyReportedLevels(prov: OcxProviderConfig, modelId: string, list: readonly string[], reported: readonly string[] | undefined): string[] {
  const writtenByUser = userReasoningLists.get(prov);
  if (list.length === 0 || !reported || !writtenByUser || writtenByUser(modelId)) return [];
  return reported.filter(effort => isNewReasoningLevel(effort) && !list.includes(effort)
    && !isReasoningEffortLearnedUnsupported(prov, modelId, effort));
}

const reasoningHintSources = new WeakMap<CatalogModel, Partial<CatalogModel>>();

/** The levels the provider itself reported for a discovered row, before configured lists replaced them. */
export function reportedReasoningEfforts(model: CatalogModel): readonly string[] | undefined {
  return (reasoningHintSources.get(model) ?? model).reasoningEfforts;
}

type ModelLimits = Pick<CatalogModel, "contextWindow" | "maxInputTokens">;
/** Limits before output headroom was reserved. A symbol key: object spreads copy it, JSON omits it. */
const HEADROOM_SOURCE = Symbol("headroomSource");
type HeadroomSourced = CatalogModel & { [HEADROOM_SOURCE]?: { raw: ModelLimits; projected: ModelLimits } };

/** The limits to project from. A row whose limits changed after its projection is new evidence. */
function observedModelLimits(model: CatalogModel): ModelLimits {
  const source = (model as HeadroomSourced)[HEADROOM_SOURCE];
  return source && source.projected.contextWindow === model.contextWindow
    && source.projected.maxInputTokens === model.maxInputTokens ? source.raw : model;
}

/** Forward discovery provenance only across transparent clones, never custom reasoning overrides. */
export function copyReasoningHintSource(source: CatalogModel, clone: CatalogModel): CatalogModel {
  const reasoningSource = reasoningHintSources.get(source);
  if (reasoningSource) reasoningHintSources.set(clone, reasoningSource);
  return clone;
}

export function catalogModelPolicy(name: string, prov: OcxProviderConfig, modelId: string, effectiveAlias?: string | null) {
  const modelInput = {
    modelId,
    modelCapabilities: prov.modelCapabilities?.[modelId],
    ...(effectiveAlias !== undefined ? { effectiveAlias } : {}),
  };
  return capturedModelPolicies.get(prov)?.(modelInput) ?? resolveModelPolicy({
    ...modelInput,
    providerName: name,
    provider: prov,
    transportMatchedRegistry: false,
    ...(prov.authMode ? { effectiveAuth: { authMode: prov.authMode } } : {}),
  });
}

export function hostedSearchType(staticPolicy: ReturnType<typeof catalogModelPolicy>) {
  return staticPolicy.model.responsesWebSearchContentTypes === false
    && ["openai-responses", "azure", "azure-openai"].includes(staticPolicy.model.adapter)
    ? "text" as const : undefined;
}

/** The modalities a custom row inherits from its provider when it declares none of its own. */
export function inheritedInputModalities(name: string, prov: OcxProviderConfig, modelId: string): string[] | undefined {
  const inherited = catalogModelPolicy(name, prov, modelId).model.inputModalities ?? registryInputModalities(name, prov, modelId);
  return inherited ? [...inherited] : undefined;
}

function reasoningHints(prov: OcxProviderConfig, model: CatalogModel, staticPolicy: ReturnType<typeof catalogModelPolicy>) {
  const reasoningSource = reasoningHintSources.get(model) ?? model;
  const declaredCapabilities = declaredModelCapabilities(prov.modelCapabilities, model.id);
  const reasoningCapabilities: Partial<CatalogModel> = {};
  for (const field of REASONING_CAPABILITY_FIELDS) {
    const value = modelInList(prov.noReasoningModels, model.id) ? staticPolicy.model[field]
      : declaredCapabilities?.[field] ?? reasoningSource[field] ?? staticPolicy.model[field];
    if (typeof value === "boolean") reasoningCapabilities[field] = value;
  }
  if (reasoningCapabilities.supportsReasoning === false) {
    reasoningCapabilities.supportsThinkingToggle = false;
    reasoningCapabilities.supportsReasoningEffort = false;
    reasoningCapabilities.defaultThinkingEnabled = false;
  }
  const shippedOrConfigured = configuredReasoningEfforts(prov, model.id);
  const reasoningEfforts = reasoningCapabilities.supportsReasoningEffort === false ? []
    : shippedOrConfigured
      ? [...shippedOrConfigured, ...newlyReportedLevels(prov, model.id, shippedOrConfigured, reasoningSource.reasoningEfforts)]
      : reasoningSource.reasoningEfforts;
  const suppressSyntheticMax = modelRecordValue(prov.modelSuppressSyntheticMax, model.id)
    ?? (model.antigravityEffortWireModelIds !== undefined);
  const defaultReasoningEffort = reasoningCapabilities.supportsReasoningEffort === false ? undefined
    : staticPolicy.model.defaultReasoningEffort ?? reasoningSource.defaultReasoningEffort;
  return { reasoningSource, reasoningCapabilities, reasoningEfforts, suppressSyntheticMax, defaultReasoningEffort };
}

function projectContext(
  name: string,
  prov: OcxProviderConfig,
  model: CatalogModel,
  staticPolicy: ReturnType<typeof catalogModelPolicy>,
  providerCap: number | undefined,
  azureMetadata: ReturnType<typeof azureVendorModelMetadata>,
  maxOutputTokens: number | undefined,
  reasoning: ReturnType<typeof reasoningHints>,
) {
  const { reasoningCapabilities, reasoningEfforts } = reasoning;
  const configuredMaxInput = staticPolicy.model.maxInputTokens;
  // A row can be projected more than once in one gather, also after it was copied. Start from the
  // raw limits each time, so output headroom is reserved once. The discovery cache stores raw rows.
  const observedLimits = observedModelLimits(model);
  // 已发现窗口只允许被配置值压低；缺窗口时，已开的 Context cap 就是实际窗口。
  const discoveredWindow = githubCopilotCatalogContextWindow(name, prov, model.id,
    !model.contextWindowInference && typeof observedLimits.contextWindow === "number" && observedLimits.contextWindow > 0 ? observedLimits.contextWindow : undefined);
  const projectedLimits = clampObservedModelLimits(staticPolicy.model, {
    ...(discoveredWindow !== undefined ? { contextWindow: discoveredWindow } : {}),
    ...(typeof observedLimits.maxInputTokens === "number" && observedLimits.maxInputTokens > 0 ? { maxInputTokens: observedLimits.maxInputTokens } : {}),
  });
  const azureWindow = positiveSafeInteger(azureMetadata?.contextWindow);
  const inferredWindow = projectedLimits.contextWindow === undefined && azureWindow === undefined && canInferVendorContext(name, prov)
    ? vendorContextInference(model.id) : undefined;
  const hintedWindow = projectedLimits.contextWindow
    ?? azureWindow
    ?? inferredWindow?.contextWindow
    ?? (providerCap !== undefined ? resolveUnknownRoutedContextWindow(providerCap) : undefined);
  const reasoningModel = reasoningCapabilities.supportsReasoning === true
    || (reasoningCapabilities.supportsReasoning !== false
      && ((reasoningEfforts?.length ?? 0) > 0 || model.capabilities?.includes("reasoning") === true));
  const reserveReasoningOutputHeadroom = (capturedHeadroomPolicies.get(prov) ?? (registryEntryForProviderDestination(prov)?.reserveReasoningOutputHeadroom === true))
    && reasoningModel
    && maxOutputTokens !== undefined
    && maxOutputTokens > 0
    && hintedWindow !== undefined
    && maxOutputTokens <= Math.floor(hintedWindow / 2);
  const effectiveContextWindow = reserveReasoningOutputHeadroom && hintedWindow !== undefined && maxOutputTokens !== undefined
    ? hintedWindow - maxOutputTokens
    : hintedWindow;
  const boundedInput = reserveReasoningOutputHeadroom && effectiveContextWindow !== undefined
    ? Math.min(effectiveContextWindow, projectedLimits.maxInputTokens ?? configuredMaxInput ?? effectiveContextWindow)
    : configuredMaxInput !== undefined
      ? projectedLimits.maxInputTokens ?? configuredMaxInput
      : undefined;
  return { observedLimits, inferredWindow, reserveReasoningOutputHeadroom, effectiveContextWindow, boundedInput };
}

function transportHints(name: string, prov: OcxProviderConfig, model: CatalogModel, staticPolicy: ReturnType<typeof catalogModelPolicy>): Partial<CatalogModel> {
  const supportsReasoningSummaries = staticPolicy.model.supportsReasoningSummaries;
  const supportsVerbosity = staticPolicy.model.supportsVerbosity;
  const webSearchToolType = hostedSearchType(staticPolicy);
  const fastPolicy = fastPolicyForModel(prov, model.id, name);
  // Frozen gather providers retain the captured Fast authority. That late/captured eligibility
  // owns catalog publication, including an explicit provider-level false.
  const supportsServiceTier = serviceTierSupportFromPolicy(fastPolicy);
  return {
    ...(typeof supportsReasoningSummaries === "boolean" ? { supportsReasoningSummaries } : {}),
    ...(typeof supportsVerbosity === "boolean" ? { supportsVerbosity } : {}),
    ...(webSearchToolType ? { webSearchToolType } : {}),
    ...(typeof supportsServiceTier === "boolean" ? { supportsServiceTier } : {}),
    supportsUltraFastTier: supportsConfiguredUltraFast(fastPolicy),
    supportsFlexTier: supportsConfiguredFlex(fastPolicy),
    ...(supportsServiceTier === true && fastPolicy.fastTierDescription !== undefined
      ? { fastTierDescription: fastPolicy.fastTierDescription }
      : {}),
    // Default-on for openai-chat providers (explicit false opts out); other adapters
    // advertise only on explicit opt-in.
    ...(prov.parallelToolCalls === true || (prov.adapter === "openai-chat" && prov.parallelToolCalls !== false)
      ? { parallelToolCalls: true }
      : {}),
    ...(prov.codexToolMode !== undefined ? { codexToolMode: prov.codexToolMode } : {}),
  };
}

/** Reapply configured limits and captured wire capabilities without trusting stale discovery hints. */
export function applyProviderConfigHints(
  name: string,
  prov: OcxProviderConfig,
  model: CatalogModel,
  providerCap?: number,
  metadataModelIdCaseFold?: boolean,
  effectiveAlias?: string | null,
  metadataConfigDir?: string,
  includeVisionSidecar = true,
): CatalogModel {
  const staticPolicy = catalogModelPolicy(name, prov, model.id, effectiveAlias);
  const displayName = configuredModelDisplayName(prov, model.id);
  // Use the alias captured at admission. A later registry read can observe a different transport.
  const providerAlias = typeof effectiveAlias === "string" || effectiveAlias === null
    ? effectiveAlias
    : model.providerAlias;
  const azureMetadata = azureVendorModelMetadata(prov.baseUrl, model.id, metadataConfigDir);
  const maxOutputTokens = routedMaxOutputTokens(name, prov, model, model.id, metadataModelIdCaseFold, metadataConfigDir);
  const configuredAutoCompact = configuredAutoCompactTokenLimit(prov, model.id);
  // The resolver owns exact capability precedence and legacy exact/colon-family/case-fold fallback.
  // Removing an exact capability row therefore returns this projection to legacy-map inference.
  const resolvedModalities = staticPolicy.model.inputModalities ?? model.inputModalities
    ?? registryInputModalities(name, prov, model.id)
    ?? (azureMetadata?.input ? modelInputModalities({ id: model.id, input_modalities: azureMetadata.input }, undefined) : undefined);
  const inputModalities = resolvedModalities ? [...resolvedModalities] : undefined;
  const reasoning = reasoningHints(prov, model, staticPolicy);
  const { reasoningSource, reasoningCapabilities, reasoningEfforts, suppressSyntheticMax, defaultReasoningEffort } = reasoning;
  const transport = transportHints(name, prov, model, staticPolicy);
  const {
    contextWindowInference: _staleContextInference,
    contextWindow: _previousContextWindow,
    contextCap: previousContextCap,
    contextCapped: previousContextCapped,
    supportsServiceTier: _staleServiceTier,
    supportsUltraFastTier: _staleUltraFastTier,
    supportsFlexTier: _staleFlexTier,
    fastTierDescription: _staleFastTierDescription,
    providerAlias: _staleProviderAlias,
    suppressSyntheticMax: _staleSuppressSyntheticMax,
    supportsReasoning: _staleSupportsReasoning,
    supportsThinkingToggle: _staleThinkingToggle,
    supportsReasoningEffort: _staleReasoningEffort,
    defaultThinkingEnabled: _staleDefaultThinking,
    reasoningEfforts: _staleReasoningEfforts,
    configuredPersistentReasoning: _stalePersistentReasoning,
    defaultReasoningEffort: _staleDefaultEffort,
    webSearchToolType: _staleWebSearchToolType,
    ...modelWithoutServiceTier
  } = model;
  const { observedLimits, inferredWindow, reserveReasoningOutputHeadroom, effectiveContextWindow, boundedInput } =
    projectContext(name, prov, model, staticPolicy, providerCap, azureMetadata, maxOutputTokens, reasoning);
  const hinted = withVisionSidecarInput({
    ...modelWithoutServiceTier,
    ...(!model.contextWindowInference && previousContextCap !== undefined
      ? { contextCap: previousContextCap, contextCapped: previousContextCapped } : {}),
    ...(inferredWindow ? { contextWindowInference: inferredWindow } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(providerAlias !== undefined ? { providerAlias } : {}),
    ...(effectiveContextWindow !== undefined ? { contextWindow: effectiveContextWindow } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(configuredPersistentReasoning(prov, model.id) ? { configuredPersistentReasoning: true } : {}),
    ...(suppressSyntheticMax ? { suppressSyntheticMax: true } : {}),
    ...(boundedInput !== undefined ? { maxInputTokens: boundedInput } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...reasoningCapabilities,
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(model.agyThoughtLevels ? projectThoughtLevels(model.agyThoughtLevels,
      reasoningCapabilities.supportsReasoningEffort === false ? [] : modelRecordValue(prov.modelReasoningEfforts, model.id),
      modelRecordValue(prov.modelDefaultReasoningEfforts, model.id)) : {}),
    ...transport,
  }, prov, includeVisionSidecar);
  const capped = applyProviderContextCap(hinted.contextWindow, providerCap);
  const withCap = providerCap !== undefined
    ? capped !== hinted.contextWindow
      ? { ...hinted, contextWindow: capped, contextCap: providerCap, contextCapped: true }
      : { ...hinted, contextCap: providerCap, contextCapped: false }
    : hinted;
  const result = boundModelInput(withCap, configuredAutoCompact);
  if (reserveReasoningOutputHeadroom) {
    (result as HeadroomSourced)[HEADROOM_SOURCE] = {
      raw: { contextWindow: observedLimits.contextWindow, maxInputTokens: observedLimits.maxInputTokens },
      projected: { contextWindow: result.contextWindow, maxInputTokens: result.maxInputTokens },
    };
  } else delete (result as HeadroomSourced)[HEADROOM_SOURCE];
  reasoningHintSources.set(result, Object.fromEntries([
    ...REASONING_CAPABILITY_FIELDS, "reasoningEfforts", "defaultReasoningEffort",
  ].map(field => [field, reasoningSource[field as keyof CatalogModel]])));
  return result;
}

/** Project a configured row, optionally deferring sidecar attachment metadata until publication. */
export function catalogHintsFromProviderConfig(
  name: string,
  prov: OcxProviderConfig,
  id: string,
  contextCap?: number,
  metadataModelIdCaseFold?: boolean,
  effectiveAlias?: string | null,
  metadataConfigDir?: string,
  includeVisionSidecar = true,
): Partial<CatalogModel> {
  const hinted = applyProviderConfigHints(name, prov, { id, provider: name }, contextCap, metadataModelIdCaseFold, effectiveAlias, metadataConfigDir, includeVisionSidecar);
  const { provider: _provider, id: _id, ...hints } = hinted;
  return hints;
}

/** Reapply current hints to cached rows without mutating their provider evidence. */
export function applyConfigHintsToCachedModels(
  name: string,
  prov: OcxProviderConfig,
  models: CatalogModel[],
  contextCap?: number,
  metadataModelIdCaseFold?: boolean,
  effectiveAlias?: string | null,
  metadataConfigDir?: string,
  includeVisionSidecar = true,
): CatalogModel[] {
  return models.map(model => applyProviderConfigHints(name, prov, model, contextCap, metadataModelIdCaseFold, effectiveAlias, metadataConfigDir, includeVisionSidecar));
}

/** Catalog slugs whose configured model must not gain a missing synthetic max rung. */
export function suppressedSyntheticMaxCatalogSlugs(
  config: Pick<OcxConfig, "providers">,
  models: readonly CatalogModel[],
  observedEntries: readonly { slug?: unknown }[] = [],
): ReadonlySet<string> {
  const slugs = new Set(models
    .filter(model => model.suppressSyntheticMax === true)
    .map(catalogModelSlug));
  for (const [provider, providerConfig] of Object.entries(config.providers)) {
    const configured = providerConfig.modelSuppressSyntheticMax ?? {};
    const encoded = Object.fromEntries(Object.entries(configured)
      .map(([modelId, suppress]) => [routedSlug(provider, modelId).slice(provider.length + 1), suppress]));
    for (const [modelId, suppress] of Object.entries(configured)) {
      if (suppress === true) slugs.add(routedSlug(provider, modelId));
    }
    for (const entry of observedEntries) {
      const slug = typeof entry.slug === "string" ? entry.slug : "";
      if (!slug.startsWith(`${provider}/`)) continue;
      if (modelRecordValue(encoded, slug.slice(provider.length + 1)) === true) slugs.add(slug);
    }
  }
  return slugs;
}
// google-antigravity: the static lineup is an entitlement superset (Claude 5.5 and Gemini 4 Argon
// are per-account), so a live roster that omits some of it is the expected case, not drift.
export const QUIET_AUTHORITATIVE_CATALOG_PROVIDERS = new Set(["kimi", "xai", "google-antigravity"]);

export const CALLABLE_CONFIGURED_COMPATIBILITY_MODELS: Readonly<Record<string, ReadonlySet<string>>> = {
  // CodeBuddy's vendor defaults are real callable selectors — both the bundled manifests
  // (`product.json` / `product.internal.json`) and `--model` accept them — but the key-scoped
  // configuration roster omits them. Without this entry, a successful live roster
  // would drop the configured default ("default" for CN, "default-model" for Global) from
  // the catalog even though the client can still call it (maintainer review, #5147).
  codebuddy: new Set([
    "default-model",
  ]),
  "codebuddy-cn": new Set([
    "default",
  ]),
  // MiniMax serves MiniMax-M3.1-Flash to Token Plan keys, but its /v1/models roster
  // does not list Flash (probed 2026-10-21), so a live roster would drop it.
  minimax: new Set([
    "MiniMax-M3.1-Flash",
  ]),
  "minimax-cn": new Set([
    "MiniMax-M3.1-Flash",
  ]),
  kimi: new Set([
    "k3[1m]",
    "kimi-k2.7-code",
    "kimi-k2.7-code-highspeed",
    "kimi-k2.6",
    "kimi-k2.5",
  ]),
  xai: new Set([
    "grok-4.3",
    "grok-4.20-multi-agent-0309",
    "grok-4.20-0309-reasoning",
    "grok-4.20-0309-non-reasoning",
    "grok-build-0.1",
    "grok-composer-2.5-fast",
  ]),
};
