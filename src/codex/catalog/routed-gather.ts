import { supportsConfiguredFlex, supportsConfiguredUltraFast } from "./configured-tiers";
import { DEFAULT_MODEL_CACHE_TTL_MS, observeModelCacheRevision } from "../model-cache";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { modelInList } from "../../types";
import { configuredPersistentReasoning, configuredReasoningEfforts, modelRecordValue } from "../../reasoning-effort";
import { listModelMetadata, resolveMetadataProvider } from "../../generated/model-metadata";
import { fastPolicyForModel, serviceTierSupportFromPolicy } from "../../providers/service-tier";
import { providerMatchesRegistryTransport } from "../../providers/registry";
import { providerContextCap } from "../../providers/context-cap";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { effectiveModelAliases } from "../../providers/default-aliases";
import { OPENAI_API_PROVIDER_ID } from "../../providers/openai-tiers";
import { COMBO_NAMESPACE, getCombo, listComboIds, quotaInactiveReason, targetKey } from "../../combos";
import { createAdmissionGate, ResourceAdmissionError, type AdmissionMetrics } from "../../lib/admission";
import { JAWCODE_CATALOG_AUGMENT_PROVIDERS, shouldExposeRoutedModel } from "./parsing";
import type { CatalogModel } from "./parsing";
import { normalizedOpenAiApiSignature, openAiApiCollisionWarnings, replaceLastComboCatalogOmissions } from "./aggregation";
import type { ComboCatalogOmission } from "./aggregation";
import type { CatalogGatherProviderAuthEvidence } from "./filesystem-evidence";
import type { CatalogProviderDiscoveryPolicySnapshot, CatalogTrustedOpenAiApiPolicySnapshot } from "../convergence-types";
import type {
  CatalogGatherProviderAuthOutcome,
  CatalogGatherProviderModelOutcome,
  GatherFlightCapture,
  ModelsAuthResolverFactory,
} from "./gather-capture";
import {
  applyProviderConfigHints,
  catalogModelPolicy,
  hostedSearchType,
  configuredAutoCompactTokenLimit,
  configuredModelDisplayName,
  copyReasoningHintSource,
  routedMaxOutputTokens,
  withVisionSidecarInput,
} from "./model-hints";
import { catalogPersistentOffer, offerCheck } from "./provider-persistent-grants";
import { comboMemberSpeed } from "./combo-member";
import { hasConcreteRouteResolver, loadConcreteRouteResolver } from "./concrete-route";
import { ultraFastTierEnabled } from "../../config/feature-flags";
import {
  captureGatherFlight,
  captureTrustedOpenAiApiPolicy,
  gatherFlightKey,
  keyedGatherBytesIdentity,
} from "./gather-capture";
import { fetchProviderModelsWithAuth, observedModelsAuthResolver, refreshingModelsAuthResolver } from "./provider-models";
import { captureDiscoveryPublication } from "./discovery-session";
import { appendComboModels } from "./combo-projection";
import { replaceCustomModels } from "./custom-projection";

export interface GatherRoutedModelsOptions {
  /** Do not start a Codex bundled-catalog probe while a non-Codex owner refreshes provider rows. */
  skipCodexRuntimeProbe?: boolean;
  comboOmissions?: ComboCatalogOmission[];
  providerAuthOutcomes?: CatalogGatherProviderAuthOutcome[];
  /** Flight-local authority of each provider's returned model rows. */
  providerModelOutcomes?: CatalogGatherProviderModelOutcome[];
  /** Internal convergence sink for the immutable policy that produced the returned rows. */
  discoveryPolicySnapshots?: CatalogProviderDiscoveryPolicySnapshot[];
  providerContentRevisions?: Map<string, string>;
}

interface GatherFlightResult {
  models: CatalogModel[];
  comboOmissions: ComboCatalogOmission[];
  providerAuthOutcomes: readonly CatalogGatherProviderAuthOutcome[];
  providerModelOutcomes: readonly CatalogGatherProviderModelOutcome[];
  discoveryPolicySnapshots: readonly CatalogProviderDiscoveryPolicySnapshot[];
  providerContentRevisions: ReadonlyMap<string, string>;
}
interface GatherInflightEntry {
  readonly discoveryPolicyIdentity: string;
  /** The credential half of the join decision. */
  readonly authIdentity: string;
  /** The whole admitted provider graph, not a chosen subset. */
  readonly providerGraphIdentity: string;
  readonly cacheGenerationChecks: readonly (() => boolean)[];
  readonly promise: Promise<GatherFlightResult>;
}
const gatherInflight = new Map<string, GatherInflightEntry[]>();
const MAX_CONCURRENT_CATALOG_GATHERS = 8;
const gatherGate = createAdmissionGate("catalog_gathers", MAX_CONCURRENT_CATALOG_GATHERS);

export class CatalogGatherBusyError extends ResourceAdmissionError {
  override readonly code = "catalog_busy";
  readonly retryAfterSeconds = 1;
  constructor() {
    super("catalog_gathers", MAX_CONCURRENT_CATALOG_GATHERS);
    this.name = "CatalogGatherBusyError";
  }
}

export function catalogGatherAdmissionMetrics(): AdmissionMetrics {
  return gatherGate.metrics();
}
/** Drop in-flight gather so tests / full cache clears do not reuse a stale promise. */
export function clearGatherRoutedModelsInflight(): void {
  gatherInflight.clear();
}
export async function gatherRoutedModels(
  config: OcxConfig,
  options?: GatherRoutedModelsOptions & { onlyProvider?: string },
): Promise<CatalogModel[]> {
  if (options?.onlyProvider !== undefined) {
    const lease = gatherGate.tryAcquire();
    if (!lease) throw new CatalogGatherBusyError();
    try {
      const capture = captureGatherFlight(config, () => refreshingModelsAuthResolver, options.onlyProvider);
      return projectGatherResult(await gatherRoutedModelsUncached(config, capture, options.onlyProvider, options), options);
    } finally {
      lease.release();
    }
  }
  return gatherRoutedModelsWithAuth(config, `refreshing:${gatherFlightKey(config)}`, () => refreshingModelsAuthResolver, options);
}

/**
 * Catalog-gather model discovery using only auth-store bytes already captured by the
 * filesystem-evidence owner. This entry point never reaches the refreshing resolver.
 */
export async function gatherRoutedModelsForCatalogGather(
  config: OcxConfig,
  evidence: CatalogGatherProviderAuthEvidence,
  options?: GatherRoutedModelsOptions,
): Promise<CatalogModel[]> {
  const authStoreBuffer = evidence.authStoreBuffer === null
    ? null
    : Uint8Array.from(evidence.authStoreBuffer);
  const authIdentity = authStoreBuffer === null
    ? "absent"
    : keyedGatherBytesIdentity("catalog-observed-auth-v1", authStoreBuffer);
  return gatherRoutedModelsWithAuth(
    config,
    `observed:${authIdentity}:${gatherFlightKey(config)}`,
    outcomes => observedModelsAuthResolver(authStoreBuffer, outcomes),
    options,
  );
}

async function gatherRoutedModelsWithAuth(
  config: OcxConfig,
  authKey: string,
  createAuthResolver: ModelsAuthResolverFactory,
  options?: GatherRoutedModelsOptions,
): Promise<CatalogModel[]> {
  // A gather that must not start Codex can have fewer native rows, so it shares no flight with others.
  const key = options?.skipCodexRuntimeProbe === true ? `${authKey}:skip-codex-runtime` : authKey;
  const capture = captureGatherFlight(config, createAuthResolver);
  const bucket = gatherInflight.get(key) ?? [];
  let entry = bucket.find(candidate => (
    candidate.discoveryPolicyIdentity === capture.discoveryPolicyIdentity
    && candidate.authIdentity === capture.authIdentity
    && candidate.providerGraphIdentity === capture.providerGraphIdentity
    && candidate.cacheGenerationChecks.every(isCurrent => isCurrent())
  ));
  if (!entry) {
    const lease = gatherGate.tryAcquire();
    if (!lease) throw new CatalogGatherBusyError();
    // Claim the slot synchronously before any await so same-key callers join this flight.
    // Distinct authorities retain separate entries even when their legacy bucket matches.
    let ownedEntry!: GatherInflightEntry;
    const cacheGenerationChecks: Array<() => boolean> = [];
    const flight = gatherRoutedModelsUncached(config, capture, undefined, options, cacheGenerationChecks).finally(() => {
      const current = gatherInflight.get(key);
      const index = current?.indexOf(ownedEntry) ?? -1;
      if (current && index >= 0) current.splice(index, 1);
      if (current?.length === 0) gatherInflight.delete(key);
      lease.release();
    });
    ownedEntry = Object.freeze({
      discoveryPolicyIdentity: capture.discoveryPolicyIdentity,
      authIdentity: capture.authIdentity,
      providerGraphIdentity: capture.providerGraphIdentity,
      cacheGenerationChecks,
      promise: flight,
    });
    bucket.push(ownedEntry);
    gatherInflight.set(key, bucket);
    entry = ownedEntry;
  }
  return projectGatherResult(await entry.promise, options);
}

function projectGatherResult(result: GatherFlightResult, options?: GatherRoutedModelsOptions): CatalogModel[] {
  const {
    models,
    comboOmissions,
    providerAuthOutcomes,
    providerModelOutcomes,
    discoveryPolicySnapshots,
    providerContentRevisions,
  } = result;
  if (options?.comboOmissions) {
    options.comboOmissions.length = 0;
    options.comboOmissions.push(...comboOmissions);
  }
  if (options?.providerAuthOutcomes) {
    options.providerAuthOutcomes.length = 0;
    options.providerAuthOutcomes.push(...providerAuthOutcomes);
  }
  if (options?.providerModelOutcomes) {
    options.providerModelOutcomes.length = 0;
    options.providerModelOutcomes.push(...providerModelOutcomes);
  }
  if (options?.providerContentRevisions) {
    options.providerContentRevisions.clear();
    for (const [provider, revision] of providerContentRevisions) {
      options.providerContentRevisions.set(provider, revision);
    }
  }
  if (options?.discoveryPolicySnapshots) {
    options.discoveryPolicySnapshots.length = 0;
    options.discoveryPolicySnapshots.push(...discoveryPolicySnapshots);
  }
  return models;
}

/** Gather discovered and custom rows under one captured provider policy, including speed capabilities. */
async function gatherRoutedModelsUncached(
  config: OcxConfig,
  capture: GatherFlightCapture,
  onlyProvider?: string,
  options?: GatherRoutedModelsOptions,
  cacheGenerationChecks?: Array<() => boolean>,
): Promise<GatherFlightResult> {
  // Bind joining and publication to the same authority before loading the router can yield.
  const discoveries = capture.providers.map(provider => {
    const publication = captureDiscoveryPublication(provider);
    cacheGenerationChecks?.push(publication.isCurrentCacheGeneration);
    return { provider, publication };
  });
  if (onlyProvider === undefined && !hasConcreteRouteResolver() && listComboIds(config).length > 0) {
    await loadConcreteRouteResolver();
  }
  // Flight-local list: joiners copy from the resolved promise, not a process-global last write.
  const localOmissions: ComboCatalogOmission[] = [];
  const localProviderAuthOutcomes = capture.providerAuthOutcomes;
  const resolveAuth = capture.authResolver;
  const ttlMs = config.modelCacheTtlMs ?? DEFAULT_MODEL_CACHE_TTL_MS;
  const visionSidecarEnabled = config.visionSidecar?.enabled !== false;
  const nativeUltraFastEnabled = ultraFastTierEnabled(config);
  // Persisted provider entries can predate newer registry fields (noVisionModels,
  // modelInputModalities, ...). The ROUTER merges registry seeds at request time
  // (routedProviderConfig), so the proxy behaves correctly — the catalog listing must see the
  // same merged view or its advertisements drift from actual proxy behavior (e.g. a
  // vision-sidecar model advertised text-only, blocking image attachments app-side).
  // Enrich a CLONE: hydrated defaults must never leak into the persisted config.
  const activeProviders = capture.providers;
  // Use admission-time provider clones for sidecar advertisement, custom rows and combo members.
  const enrichedByName = new Map(activeProviders.map(provider => [provider.name, provider.provider]));
  const combos = (onlyProvider === undefined ? listComboIds(config) : []).flatMap(id => {
    const combo = getCombo(config, id);
    return combo ? [{ id, combo }] : [];
  });
  // Capture concrete speed policy before discovery yields. Concurrent edits can change the
  // next flight's alias/redirect resolution, and must not change this flight's declarations.
  const fastPolicyAuthorities = new Map(activeProviders.map(provider => [provider.name, provider.fastPolicyAuthority]));
  const comboSpeeds = new Map<string, ReturnType<typeof comboMemberSpeed>>();
  for (const { combo } of combos) for (const target of combo.targets) {
    const key = targetKey(target);
    if (!comboSpeeds.has(key)) comboSpeeds.set(key, comboMemberSpeed(target, config, fastPolicyAuthorities, nativeUltraFastEnabled));
  }
  const providerResults = await Promise.all(
    discoveries.map(({ provider, publication }) => fetchProviderModelsWithAuth(
      provider,
      ttlMs,
      providerContextCap(config, provider.name),
      resolveAuth,
      publication,
    )),
  );
  const lists = providerResults.map(result => result.models);
  const apiProvider = activeProviders.find(provider => provider.name === OPENAI_API_PROVIDER_ID);
  const apiAugmented = augmentRoutedModelsWithCapturedOpenAiApiRows(
    lists.flat(),
    config,
    capture.openAiApiPolicy,
    enrichedByName.get(OPENAI_API_PROVIDER_ID),
    apiProvider?.metadataConfigDir,
  );
  // Trusted reconstruction replaces whole rows, including the earlier Fast hints.
  // Restore only that capability from the same captured authority used by discovery.
  if (apiProvider) {
    for (const model of apiAugmented) {
      if (model.provider !== OPENAI_API_PROVIDER_ID) continue;
      const policy = fastPolicyForModel(apiProvider.provider, model.id, apiProvider.name);
      const supported = serviceTierSupportFromPolicy(policy);
      if (supported !== undefined) model.supportsServiceTier = supported;
      model.supportsUltraFastTier = supportsConfiguredUltraFast(policy);
      model.supportsFlexTier = supportsConfiguredFlex(policy);
      if (supported === true && policy.fastTierDescription !== undefined) model.fastTierDescription = policy.fastTierDescription;
    }
  }
  const metadataModelIdCaseFoldByProvider = new Map(
    activeProviders.map(provider => [provider.name, provider.metadataModelIdCaseFold]),
  );
  const metadataConfigDirByProvider = new Map(
    activeProviders.map(provider => [provider.name, provider.metadataConfigDir]),
  );
  const all = augmentRoutedModelsWithMetadata(
    apiAugmented,
    activeProviders.map(provider => provider.name),
    config.providers,
    config,
    metadataModelIdCaseFoldByProvider,
    metadataConfigDirByProvider,
    false,
  )
    .map(model => withVisionSidecarInput(model, enrichedByName.get(model.provider), visionSidecarEnabled))
    // Drop image/video generation models (e.g. Grok image/video) by default. Cursor's static catalog
    // intentionally mirrors Cursor's public model table, including Gemini image preview, so the
    // exposure decision goes through shouldExposeRoutedModel (single choke point).
    .filter(shouldExposeRoutedModel);
  const projection = { config, enrichedByName, metadataModelIdCaseFoldByProvider, metadataConfigDirByProvider, visionSidecarEnabled };
  if (onlyProvider === undefined) {
    appendComboModels(all, combos, comboSpeeds, localOmissions, projection, options?.skipCodexRuntimeProbe);
  }
  if (onlyProvider === undefined && providerResults.every(({ outcome, contentRevision }) =>
    observeModelCacheRevision(outcome.provider) === contentRevision)) {
    replaceLastComboCatalogOmissions(localOmissions);
  }
  // Preserve declaratively ordered discovery (and cold-start seed order); other presets
  // retain their historical alphabetical order. Renamed/custom transport scoping still applies.
  // Read the captured discovery policy, never the live registry: a flight must keep the
  // authority it was captured under even if the registry changes mid-gather.
  const orderedProviders = new Set(activeProviders
    .filter(({ discovery }) => (discovery.spec?.preferFirst?.length ?? 0) > 0)
    .map(({ name }) => name));
  all.sort((a, b) => (a.provider === b.provider
    ? orderedProviders.has(a.provider) ? 0 : a.id.localeCompare(b.id)
    : a.provider.localeCompare(b.provider)));
  const models = replaceCustomModels(all, orderedProviders, projection);
  // ponytail: catalog-scale scan; index ids by provider if catalog growth makes this measurable.
  const aliasDisplayNames = new Map(activeProviders.flatMap(({ name, provider }) => {
    const providerModels = models.filter(model => model.provider === name);
    const aliases = [...effectiveModelAliases(config, provider, providerModels.map(model => model.id), name)];
    return aliases.flatMap(([id, { alias }]) => {
      const exact = providerModels.filter(model => model.id === id);
      const matches = exact.length > 0
        ? exact
        : providerModels.filter(model => model.id.toLowerCase() === id.toLowerCase());
      return matches.length === 1
        ? [[`${name}/${matches[0]!.id}`, `${provider.alias || name}/${alias}`] as const]
        : [];
    });
  }));
  const mayOffer = offerCheck(config);
  return {
    models: models.map(row => {
      const model = row.providerPersistent && !mayOffer(row) ? copyReasoningHintSource(row, { ...row, providerPersistent: undefined }) : row;
      const displayName = aliasDisplayNames.get(`${model.provider}/${model.id}`);
      // #1711: one stamping point for every row this gather produces — routed, combo, and custom
      // alike — because it is the only place that has both the finished list and the config the
      // quota rules need. A combo votes over its own targets; anything else votes over the single
      // provider that would serve it.
      const targets = model.provider === COMBO_NAMESPACE
        ? config.combos?.[model.id]?.targets ?? []
        : [{ provider: model.provider }];
      const inactive = quotaInactiveReason(config, targets);
      const named = displayName && !model.displayName ? copyReasoningHintSource(model, { ...model, displayName }) : model;
      return inactive ? copyReasoningHintSource(named, { ...named, quotaInactiveReason: inactive }) : named;
    }),
    comboOmissions: localOmissions,
    providerAuthOutcomes: localProviderAuthOutcomes,
    providerModelOutcomes: providerResults.map(result => result.outcome),
    discoveryPolicySnapshots: capture.discoveryPolicySnapshots,
    // Stamped by each provider at the moment it chose its rows, not sampled here.
    providerContentRevisions: new Map(providerResults.map(result => [result.outcome.provider, result.contentRevision])),
  };
}

export function augmentRoutedModelsWithRegistryOpenAiApiRows(
  models: CatalogModel[],
  config: OcxConfig,
): CatalogModel[] {
  const configured = config.providers[OPENAI_API_PROVIDER_ID];
  if (!configured || configured.disabled === true || !providerMatchesRegistryTransport(OPENAI_API_PROVIDER_ID, configured)) return models;
  return augmentRoutedModelsWithCapturedOpenAiApiRows(
    models,
    config,
    captureTrustedOpenAiApiPolicy(OPENAI_API_PROVIDER_ID, true),
    configured,
  );
}

function augmentRoutedModelsWithCapturedOpenAiApiRows(
  models: CatalogModel[],
  config: OcxConfig,
  policy: CatalogTrustedOpenAiApiPolicySnapshot,
  capturedProvider: OcxProviderConfig | undefined,
  metadataConfigDir?: string,
): CatalogModel[] {
  if (policy.state !== "captured" || !policy.models) return models;
  const configured = config.providers[OPENAI_API_PROVIDER_ID];
  if (!configured || configured.disabled === true) return models;

  const existingById = new Map(
    models.filter(model => model.provider === OPENAI_API_PROVIDER_ID).map(model => [model.id, model]),
  );
  const trustedRows = policy.models.map((id): CatalogModel => {
    const search = capturedProvider && hostedSearchType(catalogModelPolicy(OPENAI_API_PROVIDER_ID, capturedProvider, id));
    const officialContext = policy.modelContextWindows?.[id];
    const officialMaxInput = policy.modelMaxInputTokens?.[id];
    const userContext = configured.modelContextWindows?.[id] ?? configured.contextWindow;
    const userMaxInput = configured.modelMaxInputTokens?.[id];
    const providerCap = providerContextCap(config, OPENAI_API_PROVIDER_ID);
    const contextWindow = typeof officialContext === "number"
      ? Math.min(officialContext, userContext ?? officialContext, providerCap ?? officialContext)
      : undefined;
    const maxInputTokens = typeof officialMaxInput === "number"
      ? Math.min(
        officialMaxInput,
        userMaxInput ?? officialMaxInput,
        contextWindow ?? officialMaxInput,
      )
      : undefined;
    const configuredAutoCompact = configuredAutoCompactTokenLimit(configured, id);
    const autoCompactTokenLimit = contextWindow !== undefined && configuredAutoCompact !== undefined
      ? clampAutoCompactTokenLimit(contextWindow, maxInputTokens, configuredAutoCompact)
      : undefined;
    const maxOutputTokens = routedMaxOutputTokens(
      OPENAI_API_PROVIDER_ID,
      configured,
      policy.modelMaxOutputTokens?.[id] !== undefined
        ? { provider: OPENAI_API_PROVIDER_ID, id, maxOutputTokens: policy.modelMaxOutputTokens[id] }
        : existingById.get(id) ?? { provider: OPENAI_API_PROVIDER_ID, id },
      policy.virtualModels?.[id]?.wireModelId ?? id,
      undefined,
      metadataConfigDir,
    );
    const displayName = configuredModelDisplayName(configured, id);
    // Trusted reconstruction replaces the whole row, so the operator's own reasoning
    // ladder must be re-applied here or it is silently lost (#10235): a configured
    // ladder (including the Persistent opt-in) wins over the registry seed, exactly
    // as applyProviderConfigHints does for live-discovered rows.
    const userLadderConfigured = modelRecordValue(configured.modelReasoningEfforts, id) !== undefined
      || configured.reasoningEfforts !== undefined
      || modelInList(configured.noReasoningModels, id);
    const reasoningEfforts = userLadderConfigured
      ? configuredReasoningEfforts(configured, id)
      : policy.modelReasoningEfforts?.[id];
    return {
      provider: OPENAI_API_PROVIDER_ID,
      id,
      owned_by: OPENAI_API_PROVIDER_ID,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxInputTokens ? { maxInputTokens } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
      ...(search ? { webSearchToolType: search } : {}),
      ...(policy.modelInputModalities?.[id] ? { inputModalities: [...policy.modelInputModalities[id]!] } : {}),
      ...(reasoningEfforts ? { reasoningEfforts: [...reasoningEfforts] } : {}),
      ...(configuredPersistentReasoning(configured, id) ? { configuredPersistentReasoning: true } : {}),
      providerPersistent: catalogPersistentOffer(OPENAI_API_PROVIDER_ID, configured, { provider: OPENAI_API_PROVIDER_ID, id }, existingById.get(id) ?? {}, reasoningEfforts, config),
    };
  });

  for (const trusted of trustedRows) {
    const live = existingById.get(trusted.id);
    if (!live) continue;
    existingById.delete(trusted.id);
    const liveSignature = normalizedOpenAiApiSignature(live);
    const trustedSignature = normalizedOpenAiApiSignature(trusted);
    if (liveSignature === trustedSignature) continue;
    const warningKey = `${trusted.provider}/${trusted.id}\n${liveSignature}\n${trustedSignature}`;
    if (openAiApiCollisionWarnings.has(warningKey)) continue;
    openAiApiCollisionWarnings.add(warningKey);
    console.warn(`[opencodex] replacing conflicting live OpenAI API metadata for ${trusted.provider}/${trusted.id} with trusted registry metadata`);
  }

  return [
    ...models.filter(model => model.provider !== OPENAI_API_PROVIDER_ID),
    ...trustedRows,
    ...existingById.values(),
  ];
}

// Add generated-registry rows the live provider list did not return, and backfill a published
// context window onto a live row that arrived without one.
export function augmentRoutedModelsWithMetadata(
  models: CatalogModel[],
  providerNames: string[],
  providers?: Record<string, OcxProviderConfig>,
  caps?: Pick<OcxConfig, "providerContextCaps">,
  metadataModelIdCaseFoldByProvider?: ReadonlyMap<string, boolean>,
  metadataConfigDirByProvider?: ReadonlyMap<string, string>,
  includeVisionSidecar = true,
): CatalogModel[] {
  const out = [...models];
  const indexByKey = new Map(out.map((model, index) => [`${model.provider}/${model.id}`, index]));
  for (const provider of providerNames) {
    if (!JAWCODE_CATALOG_AUGMENT_PROVIDERS.has(provider)) continue;
    if (providers?.[provider]?.liveModels === false) continue;
    const jawcodeProvider = resolveMetadataProvider(provider);
    if (!jawcodeProvider) continue;
    for (const meta of listModelMetadata(jawcodeProvider)) {
      const key = `${provider}/${meta.id}`;
      const contextCap = caps ? providerContextCap(caps, provider) : undefined;
      const existingIndex = indexByKey.get(key);
      if (existingIndex !== undefined) {
        const existing = out[existingIndex]!;
        const publishedWindow = typeof meta.contextWindow === "number" && meta.contextWindow > 0
          ? meta.contextWindow
          : undefined;
        const liveWindow = typeof existing.contextWindow === "number" && existing.contextWindow > 0;
        if (liveWindow || publishedWindow === undefined) continue;
        const seeded = copyReasoningHintSource(existing, { ...existing, contextWindow: publishedWindow });
        out[existingIndex] = providers?.[provider]
          ? applyProviderConfigHints(
            provider,
            providers[provider],
            seeded,
            contextCap,
            metadataModelIdCaseFoldByProvider?.get(provider),
            undefined,
            metadataConfigDirByProvider?.get(provider),
            includeVisionSidecar,
          )
          : seeded;
        continue;
      }
      indexByKey.set(key, out.length);
      const model: CatalogModel = {
        provider,
        id: meta.id,
        owned_by: provider,
        ...(typeof meta.contextWindow === "number" && meta.contextWindow > 0 ? { contextWindow: meta.contextWindow } : {}),
        ...(typeof meta.maxTokens === "number" && meta.maxTokens > 0 ? { maxOutputTokens: meta.maxTokens } : {}),
        ...(Array.isArray(meta.input) && meta.input.length > 0 ? { inputModalities: [...meta.input] } : {}),
      };
      out.push(providers?.[provider]
        ? applyProviderConfigHints(
          provider,
          providers[provider],
          model,
          contextCap,
          metadataModelIdCaseFoldByProvider?.get(provider),
          undefined,
          metadataConfigDirByProvider?.get(provider),
          includeVisionSidecar,
        )
        : model);
    }
  }
  return out;
}
