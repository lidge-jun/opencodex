import { projectThoughtLevels } from "../../adapters/agy-acp/options";
import { canInferVendorContext } from "./vendor-context";
import { effectiveProviderAlias, effectiveProviderAliasDecision } from "../../providers/default-aliases";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { supportsConfiguredFlex, supportsConfiguredUltraFast } from "./configured-tiers";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { atomicWriteFile, expandUserPath, getConfigDir, websocketsEnabled } from "../../config";
import { resolveProviderApiKey } from "../../providers/key-store";
import { CODEX_CONFIG_PATH, CODEX_MODELS_CACHE_PATH, DEFAULT_CATALOG_PATH, readRootTomlString, resolveCodexConfigPath } from "../paths";
import {
  clearModelCache,
  clearProviderDiscoveryStatus,
  captureModelCacheGeneration,
  DEFAULT_MODEL_CACHE_TTL_MS,
  getFreshCached,
  getStaleCached,
  observeModelCacheRevision,
  isModelsFetchCoolingDown,
  isModelCacheGenerationCurrent,
  markModelsFetchFailure,
  markProviderDiscoveryFailed,
  markProviderDiscoveryOk,
  shouldLogDiscoveryFailure,
  setCached,
  type ProviderModelDiscoveryFailure,
} from "../model-cache";
import {
  buildModelsRequest,
  getValidAccessTokenSnapshot,
  observeActiveOAuthAccessToken,
  resolveModelsAuthToken,
  type OAuthActiveTokenObservation,
} from "../../oauth";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { modelInList } from "../../types";
import { CODEX_REASONING_LEVELS, codexEffortRank, configuredPersistentReasoning, configuredReasoningEfforts, modelRecordValue, sanitizeCodexReasoningEfforts } from "../../reasoning-effort";
import { getModelMetadata, getModelMetadataCaseInsensitive, listModelMetadata, resolveMetadataProvider, type ModelMetadata } from "../../generated/model-metadata";
import { enrichProviderFromRegistry, shouldCaseFoldMetadataModelId } from "../../providers/derive";
import {
  captureFastPolicyAuthority,
  fastPolicyForModel,
  serviceTierSupportFromPolicy,
} from "../../providers/service-tier";
import type { FastPolicyAuthority } from "../../providers/fastwire";
import { effectiveGoogleMode, getProviderRegistryEntry, providerMatchesRegistryTransport, registryEntryForProviderDestination } from "../../providers/registry";
import { parseAntigravityAvailableModels, registerAntigravityDiscoveredWireModels } from "../../providers/antigravity-models";
import { applyProviderContextCap, providerContextCap, resolveUnknownRoutedContextWindow } from "../../providers/context-cap";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { effectiveModelAliases } from "../../providers/default-aliases";
import { routedSlug, slugEquals, slugEquivalenceKey, slugsEquivalent } from "../../providers/slug-codec";
import { CODEX_GPT5_IDENTITY_LINE } from "../../adapters/identity";
import { filterCursorConfiguredModelsByLiveDiscovery } from "../../adapters/cursor/discovery";
import { fetchCursorUsableModels } from "../../adapters/cursor/live-models";
import { recordLiveCursorClaudeModels, recordLiveCursorMaxModeModels } from "../../adapters/cursor/catalog";
import { fetchQoderModels } from "../../adapters/qoder/live-models";
import { resolveQoderProfile } from "../../adapters/qoder/profiles";
import { fetchDevinUsableModels } from "../../adapters/devin/live-models";
import { isCanonicalOpenAiForwardProvider, OPENAI_API_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import {
  COMBO_NAMESPACE,
  comboModelId,
  getCombo,
  listComboIds,
  quotaInactiveReason,
  targetKey,
} from "../../combos";
import type { NormalizedComboConfig } from "../../combos/types";
import {
  ProviderOutboundPolicyError,
  providerOutboundGet,
  providerOutboundPost,
  providerRedirectError,
} from "../../lib/provider-outbound";
import { redactSecretString } from "../../lib/redact";
import {
  extractProviderModelItems,
  isRegistryModelDiscoveryUrl,
  readBoundedDiscoveryJson,
  resolveProviderModelDiscovery,
  type ModelDiscoveryResponseFailure,
  type ProviderModelsApiItem,
  type ResolvedProviderModelDiscovery,
} from "../../providers/model-discovery";
import { extractGoogleAiStudioModelItems } from "../../providers/google-ai-studio-model-discovery";
import { applyConfiguredHeadersLast, fetchOllamaShowEnrichment, ollamaShowEnrichable } from "../../providers/ollama-show";
import upstreamModelsSnapshot from "../data/upstream-models.json";
import { createAdmissionGate, ResourceAdmissionError, type AdmissionMetrics } from "../../lib/admission";
import { CODEX_CUSTOM_MODEL_CATALOG_KIND, JAWCODE_CATALOG_AUGMENT_PROVIDERS, catalogModelSlug, shouldExposeRoutedModel } from "./parsing";
import type { CatalogModel } from "./parsing";
import { disabledNativeSlugs, hasComboTargets, hasNativeOpenAiCapabilityMetadata, NATIVE_GPT56_MAX_INPUT_TOKENS, nativeContextLimits, nativeOpenAiCapabilityDisplayName, nativeDefaultReasoningEffort, nativeInputModalities, nativeOpenAiAutoCompactTokenLimit, nativeOpenAiContextWindow, nativeOpenAiMaxInputTokens, nativeOpenAiMaxOutputTokens, nativeOpenAiSlugs, nativeParallelToolCalls, nativeReasoningEfforts } from "./metadata";
import { deriveComboCatalogModel, normalizedOpenAiApiSignature, openAiApiCollisionWarnings, replaceLastComboCatalogOmissions, warnUncataloguedComboOnce } from "./aggregation";
import type { ComboCatalogOmission } from "./aggregation";
import type { CatalogGatherProviderAuthEvidence } from "./filesystem-evidence";
import type {
  CatalogAdmissionSnapshot,
  CatalogDiscoveryPolicyField,
  CatalogGatherAuthorityIdentity,
  CatalogProviderDiscoveryPolicySnapshot,
  CatalogProcessLocalEvidence,
  CatalogSourceEvidence,
  CatalogTrustedOpenAiApiPolicySnapshot,
} from "../convergence-types";
import type { CatalogGatherProviderAuthOutcome, CatalogGatherProviderModelOutcome, GatherFlightCapture, ModelsAuthResolverFactory } from "./gather-capture";
import { applyProviderConfigHints, catalogModelPolicy, hostedSearchType, configuredAutoCompactTokenLimit, configuredMaxInputTokens, configuredModelDisplayName, configuredReasoningSummarySupport, copyReasoningHintSource, modelInputModalities, routedMaxOutputTokens, withVisionSidecarInput } from "./model-hints";
import { comboMemberSpeed, resolveComboCatalogMember } from "./combo-member";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { hasConcreteRouteResolver, loadConcreteRouteResolver } from "./concrete-route";
import { comboHasSpeedPolicy } from "../../combos/speed";
import { ultraFastTierEnabled } from "../../config/feature-flags";
import { captureGatherFlight, captureTrustedOpenAiApiPolicy, gatherFlightKey, keyedGatherBytesIdentity, withCanonicalOpenAiForwardAuthDefault } from "./gather-capture";
import { fetchProviderModelsWithAuth, observedModelsAuthResolver, refreshingModelsAuthResolver } from "./provider-models";

export interface GatherRoutedModelsOptions {
  /** Do not start a Codex bundled-catalog probe while a non-Codex owner refreshes provider rows. */
  skipCodexRuntimeProbe?: boolean;
  comboOmissions?: ComboCatalogOmission[];
  providerAuthOutcomes?: CatalogGatherProviderAuthOutcome[];
  /** Flight-local authority of each provider's returned model rows. */
  providerModelOutcomes?: CatalogGatherProviderModelOutcome[];
  /** Internal convergence sink for the immutable policy that produced the returned rows. */
  discoveryPolicySnapshots?: CatalogProviderDiscoveryPolicySnapshot[];
  /**
   * Each provider's cache content revision as of the moment its rows were chosen.
   *
   * A caller that derives something from these rows and wants to know later whether the rows are
   * still current must use this, not a revision sampled after the gather returns: another flight
   * can publish between the choice and the sample, and the derived value would then carry that
   * flight's identity while holding these rows.
   */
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
  /**
   * The credential half of the join decision.
   *
   * `gatherFlightKey`'s fingerprint carries endpoints and model lists but no
   * `authMode`, key or headers, and discovery policy does not carry them either.
   * Two admissions differing ONLY in credential therefore produced the same key
   * and the same policy, so the second joined the first and published rows the
   * old key had fetched — reproduced against the real routes by rotating a key
   * through `/api/providers/keys` mid-flight.
   *
   * Now REDUNDANT with `providerGraphIdentity`, which hashes the whole provider
   * row and therefore covers `apiKey` too: removing this term alone leaves the
   * credential regression green. It is kept deliberately, for two reasons. It
   * covers what the graph cannot — the RESOLVED auth (`observedAuth`) and the
   * final materialized headers, which are derived rather than stored, so an
   * OAuth token that changes while the row is byte-identical still separates
   * admissions. And it states the credential rule where a reader looks for it,
   * instead of leaving it as an emergent property of hashing everything.
   */
  readonly authIdentity: string;
  /**
   * The whole admitted provider graph, not a chosen subset.
   *
   * `providerCatalogFingerprint` is an ALLOW-LIST, so every field it forgot was
   * silently treated as equivalence: credentials leaked a flight until
   * `authIdentity` landed, and `reasoningEfforts` leaked one after that — both
   * reproduced against real routes. Enumerating fields cannot converge, because
   * the next field added to a provider row inherits the same defect. This
   * identity therefore covers the enriched, frozen provider objects the flight
   * actually gathered from, so a join is refused unless the admissions agree on
   * everything rather than on everything somebody remembered to list.
   */
  readonly providerGraphIdentity: string;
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
  ));
  if (!entry) {
    const lease = gatherGate.tryAcquire();
    if (!lease) throw new CatalogGatherBusyError();
    // Claim the slot synchronously before any await so same-key callers join this flight.
    // Distinct authorities retain separate entries even when their legacy bucket matches.
    let ownedEntry!: GatherInflightEntry;
    const flight = gatherRoutedModelsUncached(config, capture, undefined, options).finally(() => {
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

/** Gather discovered and custom rows under one captured provider policy, including speed capabilities. */
async function gatherRoutedModelsUncached(
  config: OcxConfig,
  capture: GatherFlightCapture,
  onlyProvider?: string,
  options?: GatherRoutedModelsOptions,
): Promise<GatherFlightResult> {
  // Combo speed resolves members through the router. A serving process has already loaded it,
  // so this only yields in a process that has not, and before any flight-local state is read.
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
    activeProviders.map(provider => fetchProviderModelsWithAuth(
      provider,
      ttlMs,
      providerContextCap(config, provider.name),
      resolveAuth,
    )),
  );
  const lists = providerResults.map(result => result.models);
  const apiAugmented = augmentRoutedModelsWithCapturedOpenAiApiRows(
    lists.flat(),
    config,
    capture.openAiApiPolicy,
    enrichedByName.get(OPENAI_API_PROVIDER_ID),
    activeProviders.find(provider => provider.name === OPENAI_API_PROVIDER_ID)?.metadataConfigDir,
  );
  const apiProvider = activeProviders.find(provider => provider.name === OPENAI_API_PROVIDER_ID);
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
  const memberByKey = new Map(all.map(model => [`${model.provider}/${model.id}`, model]));
  // [Decision Log]
  // - 목적과 의도: 콤보 타겟에 native OpenAI(Codex login) 모델이 포함될 때 카탈로그에서
  //   누락되는 버그(issue #268)를 수정. "openai" provider는 forward-auth(Codex login
  //   passthrough)이므로 fetchProviderModels가 항상 []를 반환하고, native slugs는
  //   별도 정적 경로(nativeOpenAiSlugs)로만 노출됨. 따라서 memberByKey에
  //   openai/<slug> 키가 존재하지 않아 콤보가 조용히 drop됨.
  // - 기존 구현 및 제약 조건: memberByKey는 routed provider /models fetch 결과로만 구성.
  // - 검토한 주요 대안: (A) native slugs를 all 배열에 직접 push — /v1/models와 온디스크
  //   카탈로그에서 native 모델이 중복 노출되는 부작용 발생. (B) memberByKey에만 synthetic
  //   CatalogModel을 주입 — 콤보 멤버 해석에만 사용하고 all에는 추가하지 않으므로 기존
  //   노출 경로에 영향 없음.
  // - 선택한 방식: (B) — synthetic entries를 memberByKey에만 주입.
  // - 다른 대안 대신 이 방식을 선택한 이유: 기존 native 모델 노출 경로(/v1/models, 온디스크
  //   카탈로그 sync, management API)를 전혀 변경하지 않고 콤보 resolution만 수선하기 때문.
  // - 장점, 단점 및 영향: 장점 — 최소 수정, 기존 경로 무변경. 단점 — synthetic entries의
  //   capability 데이터가 static/upstream snapshot 기반이므로, 사용자가 커스텀 config
  //   힌트(modelContextWindows 등)로 native 모델의 context window를 오버라이드한 경우
  //   반영되지 않음. 하지만 nativeOpenAiContextWindow가 이미 config 오버라이드를
  //   우선시하므로 실제 충돌 가능성은 낮음.
  if (onlyProvider !== undefined || !hasComboTargets(config)) {
    // Skip the native slug injection entirely when no combos are configured — avoids
    // calling nativeOpenAiSlugs() (which reads the live Codex catalog from disk) for
    // configs that will never need it.
  } else {
    const disabled = disabledNativeSlugs(config);
    const openaiContextCap = nativeContextLimits(config);
    const requiredNativeComboTargets = new Set(combos.flatMap(({ combo }) =>
      combo.targets.flatMap(target => (
        resolveComboTargetProvider(config, target).providerName === OPENAI_CODEX_PROVIDER_ID ? [target.model] : []
      ))
    ));
    for (const slug of nativeOpenAiSlugs({ allowCodexRuntimeProbe: options?.skipCodexRuntimeProbe !== true })) {
      // A bare native disable key hides the native row, not a combo that targets it.
      // Keep synthetic native metadata available to those combos.
      if (disabled.has(slug) && !requiredNativeComboTargets.has(slug)) continue;
      const contextWindow = nativeOpenAiContextWindow(slug, openaiContextCap);
      if (contextWindow === undefined) continue;
      const synthetic: CatalogModel = {
        provider: "openai",
        id: slug,
        owned_by: "openai",
        contextWindow,
        // Input limit, not the total window. These coincide for native GPT-5.6 today (the
        // advertised 922,000 window is already capped at its measured ceiling), but the two
        // stay separate fields because routed/API rows of the same family run a wider window.
        // Falls back to the window for slugs with no separate ceiling.
        maxInputTokens: Math.min(nativeOpenAiMaxInputTokens(slug, openaiContextCap) ?? contextWindow, contextWindow),
        ...(nativeOpenAiMaxOutputTokens(slug) !== undefined
          ? { maxOutputTokens: nativeOpenAiMaxOutputTokens(slug) }
          : {}),
        autoCompactTokenLimit: nativeOpenAiAutoCompactTokenLimit(slug, openaiContextCap),
        inputModalities: nativeInputModalities(slug),
        reasoningEfforts: nativeReasoningEfforts(slug),
        ...(nativeParallelToolCalls(slug) ? { parallelToolCalls: true } : {}),
      };
      const key = `openai/${slug}`;
      // Only inject when not already present from a routed provider (an API-key
      // "openai" provider could shadow the native one).
      if (!memberByKey.has(key)) memberByKey.set(key, synthetic);
    }
  }
  // [Decision Log]
  // - 목적과 의도: combo derivation must see the same explicit custom-model capabilities that the
  //   final Models inventory publishes. Previously customModels were materialized only after this
  //   map had already derived every combo, so one row could say image while its combo said text.
  // - 기존 구현 및 제약 조건: provider/discovery rows remain the inheritance source, and native
  //   OpenAI synthesis must run first so a sparse custom row cannot hide native hard limits.
  // - 검토한 주요 대안: move the full custom-row materializer ahead of combos, or overlay only the
  //   explicit custom fields onto this private derivation map after provider/native inheritance.
  // - 선택한 방식: use the scoped post-inheritance overlay; the existing final materializer stays
  //   the single owner of public custom-row construction and deduplication.
  // - 다른 대안 대신 이 방식을 선택한 이유: moving the large materializer would reorder public
  //   catalog production and warning behavior, while this map is already private to combo input.
  // - 장점, 단점 및 영향: custom context/modality/reasoning/tool-mode declarations now constrain
  //   their combos without widening unrelated rows; omitted fields retain provider/native limits.
  for (const custom of onlyProvider === undefined ? config.customModels ?? [] : []) {
    const key = `${custom.provider}/${custom.modelId}`;
    const inherited = memberByKey.get(key) ?? {
      provider: custom.provider,
      id: custom.modelId,
      owned_by: custom.provider,
    };
    memberByKey.set(key, {
      ...inherited,
      catalogKind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
      ...(typeof custom.contextWindow === "number" && custom.contextWindow > 0
        ? { contextWindow: custom.contextWindow, contextWindowInference: undefined }
        : {}),
      ...(Array.isArray(custom.inputModalities)
        ? { inputModalities: [...custom.inputModalities] }
        : {}),
      ...(Array.isArray(custom.reasoningEfforts)
        ? { reasoningEfforts: [...custom.reasoningEfforts] }
        : {}),
      ...(custom.codexToolMode !== undefined ? { codexToolMode: custom.codexToolMode } : {}),
    });
  }
  for (const { id, combo } of combos) {
    const comboNativeLimits = nativeContextLimits(config);
    const nativeContextWindow = combo.nativeAlias && combo.alias
      ? nativeOpenAiContextWindow(combo.alias, comboNativeLimits)
      : undefined;
    const nativeAliasMaxInput = combo.nativeAlias && combo.alias
      ? (combo.alias.startsWith("gpt-5.6-") || combo.alias.includes("daybreak")
        ? NATIVE_GPT56_MAX_INPUT_TOKENS
        : nativeOpenAiMaxInputTokens(combo.alias, comboNativeLimits) ?? nativeOpenAiContextWindow(combo.alias, comboNativeLimits))
      : undefined;
    const nativeAliasAutoCompact = combo.nativeAlias && combo.alias
      ? nativeOpenAiAutoCompactTokenLimit(combo.alias, comboNativeLimits)
      : undefined;
    const nativeAliasFallback = combo.nativeAlias && combo.alias && nativeContextWindow !== undefined
      ? {
        contextWindow: nativeContextWindow,
        ...(nativeAliasMaxInput !== undefined ? { maxInputTokens: nativeAliasMaxInput } : {}),
        ...(nativeOpenAiMaxOutputTokens(combo.alias) !== undefined
          ? { maxOutputTokens: nativeOpenAiMaxOutputTokens(combo.alias) }
          : {}),
        ...(nativeAliasAutoCompact !== undefined ? { autoCompactTokenLimit: nativeAliasAutoCompact } : {}),
        inputModalities: nativeInputModalities(combo.alias),
        reasoningEfforts: nativeReasoningEfforts(combo.alias),
      }
      : undefined;
    const hasSpeedPolicy = comboHasSpeedPolicy(combo.targets);
    const members = combo.targets
      .map(target => {
        const resolved = resolveComboTargetProvider(config, target);
        const lookup = resolved.namespaced ? { ...target, provider: resolved.providerName } : target;
        const member = resolveComboCatalogMember(
          lookup,
          memberByKey,
          enrichedByName,
          providerContextCap(config, lookup.provider),
          nativeAliasFallback,
          metadataModelIdCaseFoldByProvider.get(lookup.provider),
          metadataConfigDirByProvider.get(lookup.provider),
          visionSidecarEnabled,
        );
        return member && resolved.namespaced ? { ...member, provider: target.provider } : member;
      })
      .filter((member): member is CatalogModel => member !== undefined)
      .map(member => {
        const speed = comboSpeeds.get(targetKey({ provider: member.provider, model: member.id }));
        const allowed = speed && !(hasSpeedPolicy && speed.changedProvider);
        return {
          ...member,
          supportsServiceTier: allowed ? speed.supportsServiceTier : false,
          supportsUltraFastTier: allowed ? speed.supportsUltraFastTier : false,
        };
      });
    const derived = deriveComboCatalogModel(id, combo, members);
    if (derived) {
      const nativeDefault = combo.nativeAlias && combo.alias
        ? nativeDefaultReasoningEffort(combo.alias)
        : undefined;
      if (combo.defaultEffort === null
        && nativeDefault
        && derived.reasoningEfforts?.includes(nativeDefault)) {
        derived.defaultReasoningEffort = nativeDefault;
      }
      all.push(derived);
    }
    else warnUncataloguedComboOnce(id, combo, members, localOmissions);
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
  // Provider-derived rows keyed by their Codex-facing slug: a custom override replaces the row
  // with the same slug below, so that row's provider capability metadata is the inheritance source.
  const replacedByRoutedSlug = new Map(all.map(model => [routedSlug(model.provider, model.id), model]));
  const customModels = (config.customModels ?? []).map(cm => {
    const rawProvider = config.providers[cm.provider]?.disabled !== true
      ? config.providers[cm.provider] : undefined;
    const effectiveProvider = enrichedByName.get(cm.provider) ?? rawProvider;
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
    const supportsReasoningSummaries = configuredReasoningSummarySupport(rawProvider, cm.modelId);
    const fastPolicy = effectiveProvider
      ? fastPolicyForModel(effectiveProvider, cm.modelId, cm.provider)
      : undefined;
    const supportsServiceTier = fastPolicy
      ? serviceTierSupportFromPolicy(fastPolicy)
      : undefined;
    const base: CatalogModel = {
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
    // #962: the dedupe below drops the provider-derived row this custom row replaces. Inherit that
    // row's provider capability metadata (reasoning ladder, default effort, parallel tool calls,
    // context, ...) so the generated catalog keeps advertising what the router actually provides.
    // Explicit custom fields win by construction; this only fills gaps. Without it a
    // noReasoningModels model loses its empty ladder and the catalog synthesizes the generic one,
    // which Codex then rejects for spawn_agent with effort "none".
    const replaced = replacedByRoutedSlug.get(routedSlug(cm.provider, cm.modelId));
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
    const merged: CatalogModel = replaced ? {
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
        nativeAliasDefaultEffort ?? nativeDefaultReasoningEffort(cm.modelId),
      )
      : contextResolved;
    // Vision-sidecar coverage only: when the enriched provider's shared predicate matches
    // noVisionModels or text-without-image modelInputModalities, advertise image input so the
    // Codex app lets images reach the sidecar (#349/#344). Deliberately NOT the full
    // applyProviderConfigHints pass — custom rows are a
    // user override, so their explicit contextWindow / inputModalities / reasoning fields must be
    // preserved verbatim (the hint pass would cap context and overwrite modalities from registry).
    const mergedContext = typeof reasoningBounded.contextWindow === "number" && reasoningBounded.contextWindow > 0
      ? reasoningBounded.contextWindow
      : undefined;
    const boundedMergedMaxInput = typeof reasoningBounded.maxInputTokens === "number" && reasoningBounded.maxInputTokens > 0
      ? (mergedContext !== undefined ? Math.min(reasoningBounded.maxInputTokens, mergedContext) : reasoningBounded.maxInputTokens)
      : undefined;
    const mergedWithHardBounds = boundedMergedMaxInput !== undefined
      && boundedMergedMaxInput !== reasoningBounded.maxInputTokens
      ? { ...reasoningBounded, maxInputTokens: boundedMergedMaxInput }
      : reasoningBounded;
    const mergedSoftCandidates = [mergedWithHardBounds.autoCompactTokenLimit, configuredAutoCompact]
      .filter((value): value is number => typeof value === "number" && value > 0);
    const mergedWithAutoCompact: CatalogModel = mergedContext !== undefined && mergedSoftCandidates.length > 0
      ? {
        ...mergedWithHardBounds,
        autoCompactTokenLimit: clampAutoCompactTokenLimit(
          mergedContext,
          boundedMergedMaxInput,
          Math.min(...mergedSoftCandidates),
        ),
      }
      : mergedWithHardBounds;
    const enrichedProvider = enrichedByName.get(cm.provider) ?? rawProvider;
    // Reuse the request-time consumer predicate so custom rows cannot drift from catalog hints.
    return withVisionSidecarInput(mergedWithAutoCompact, enrichedProvider, visionSidecarEnabled);
  });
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
  return {
    models: models.map(model => {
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

/**
 * Add generated-registry rows the live provider list did not return, and backfill a
 * published context window onto a live row that arrived without one.
 *
 * The backfill is the reason this function has a merge branch at all. It used to skip every
 * id the live list returned, which is correct for a row that already knows its window and
 * wrong for the normal OpenCode Go case, where discovery returns an id with no context
 * field at all. The serialized Codex catalog was unaffected, because
 * `applyCatalogMetadata` writes `context_window` onto the entry straight from the generated
 * table; the absence was only visible to consumers that read `CatalogModel.contextWindow`
 * (#4971). Those are not cosmetic: `buildClaudeContextWindows` drops a routed row with no
 * window from the map that decides the `[1m]` marker, so a published 1M model could not be
 * recognized as one, and the Grok config writer and several client exporters omit the field
 * entirely rather than emit a known value.
 *
 * It is a missing-value fill, never an override: a live positive window still wins, because
 * the upstream is the authority on its own model. The seeded row is re-hinted so operator
 * precedence is unchanged — a configured window still lowers it and `providerContextCaps`
 * still caps it, exactly as for an appended row.
 */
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
