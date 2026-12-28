import { isXaiGrokOAuth, readXaiLegacyPrivacyError, XAI_LEGACY_PRIVACY_MESSAGE } from "../../providers/xai-privacy-mode";
import { fetchCopilotAutoModels, copilotPickerModels, copilotRequiresAuto } from "../../providers/github-copilot-auto";
import { resolveGithubCopilotTransport } from "../../providers/github-copilot-transport";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { effectiveProviderAlias, effectiveProviderAliasDecision } from "../../providers/default-aliases";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { atomicWriteFile, expandUserPath, getConfigDir, websocketsEnabled } from "../../config";
import { isProviderApiKeyPaused } from "../../providers/api-key-pause";
import { isDeclaredEmbeddingModel } from "../../providers/embedding-models";
import { resolveProviderApiKey } from "../../providers/key-store";
import { captureOAuthAccountSelection, credentialGeneration, getAccountCredentialWithStatus, getAccountSet } from "../../oauth/store";
import { readKiroAccountModels, kiroObservedContextWindow, refreshKiroRoster } from "../../providers/kiro-model-catalog";
import { CODEX_CONFIG_PATH, CODEX_MODELS_CACHE_PATH, DEFAULT_CATALOG_PATH, readRootTomlString, resolveCodexConfigPath } from "../paths";
import {
  canPublishModelDiscovery,
  callerLocalModelDiscoveryRevision,
  claimModelDiscoveryPublication,
  captureModelDiscoveryGeneration,
  clearModelCache,
  clearProviderDiscoveryStatus,
  captureModelCacheGeneration,
  captureProviderDiscoveryObservation,
  observeModelCacheRevision,
  DEFAULT_MODEL_CACHE_TTL_MS,
  getFreshCached,
  getStaleCached,
  isModelsFetchCoolingDown,
  isModelCacheGenerationCurrent,
  isProviderDiscoveryObservationCurrent,
  markModelsFetchFailure,
  markProviderDiscoveryFailed,
  markProviderDiscoveryOk,
  shouldLogDiscoveryFailure,
  setCached,
  type ProviderModelDiscoveryFailure,
  type ProviderModelDiscoveryWarningCondition,
} from "../model-cache";
import { liveRosterDestination, rememberLiveModelIds } from "../live-model-ids";
import {
  buildModelsRequest,
  getModelsOAuthAccessSnapshot,
  observeActiveOAuthAccessToken,
  resolveModelsAuthToken,
  type OAuthActiveTokenObservation,
} from "../../oauth";
import { mayResolveModelsOAuth } from "../../oauth/model-discovery-auth";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { modelInList } from "../../types";
import { CODEX_REASONING_LEVELS, codexEffortRank, configuredReasoningEfforts, modelRecordValue, keepReasoningLevels } from "../../reasoning-effort";
import { isModelVisionSidecarConsumer } from "../../vision/eligibility";
import { getModelMetadata, getModelMetadataCaseInsensitive, listModelMetadata, resolveMetadataProvider, type ModelMetadata } from "../../generated/model-metadata";
import { enrichProviderFromRegistry, shouldCaseFoldMetadataModelId } from "../../providers/derive";
import { isAzureModelMetadataDestination, refreshAzureModelMetadata } from "../../providers/azure-model-metadata";
import {
  captureFastPolicyAuthority,
  fastPolicyForModel,
  serviceTierSupportFromPolicy,
} from "../../providers/service-tier";
import type { FastPolicyAuthority } from "../../providers/fastwire";
import { effectiveGoogleMode, getProviderRegistryEntry, providerCapabilityError, providerMatchesRegistryTransport, registryEntryForProviderDestination } from "../../providers/registry";
import { discoveredAntigravityDefaultEffort, parseAntigravityAvailableModels, registerAntigravityDiscoveredWireModels } from "../../providers/antigravity-models";
import { captureAntigravityModelObservation, recordAntigravityAccountRoster } from "../../providers/antigravity-account-roster";
import { antigravityActiveAccountCurrent, discoverAntigravitySiblings } from "./antigravity-discovery";
import { applyProviderContextCap, providerContextCap, resolveUnknownRoutedContextWindow } from "../../providers/context-cap";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { effectiveModelAliases } from "../../providers/default-aliases";
import { routedSlug, slugEquals, slugEquivalenceKey, slugsEquivalent } from "../../providers/slug-codec";
import { CODEX_GPT5_IDENTITY_LINE } from "../../adapters/identity";
import { filterCursorConfiguredModelsByLiveDiscovery } from "../../adapters/cursor/discovery";
import { fetchCursorUsableModels } from "../../adapters/cursor/live-models";
import { cursorLiveRosterScope, recordLiveCursorClaudeModels, recordLiveCursorMaxModeModels } from "../../adapters/cursor/catalog";
import { discoverQoderModels, markQoderDiscoveryCommitted, qoderDiscoveryJoinable, uncommittedQoderDiscovery } from "../../adapters/qoder/live-models";
import { resolveQoderProfile } from "../../adapters/qoder/profiles";
import { CODEBUDDY_PROFILES, type CodeBuddyProfile } from "../../adapters/codebuddy/profiles";
import { fetchCodeBuddyModels } from "../../adapters/codebuddy/live-models";
import { resolveProfileByBaseUrl } from "../../adapters/coding-agent/profile";
import { fetchDevinUsableModels } from "../../adapters/devin/live-models";
import { resolveDevinApiBaseUrl } from "../../oauth/devin/api-base";
import { resolveZedModels } from "../../providers/zed";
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
  ProviderOutboundSendCancelledError,
  providerOutboundGet,
  providerOutboundPost,
  providerRedirectError,
} from "../../lib/provider-outbound";
import { redactSecretString } from "../../lib/redact";
import { invalidModelDiscoveryHint, shouldWarnSkippedModelRows } from "../../providers/model-discovery-diagnostic";
import {
  extractProviderModelItems,
  isRegistryModelDiscoveryUrl,
  readBoundedDiscoveryJson,
  resolveProviderModelDiscovery,
  type ModelDiscoveryResponseFailure,
  type ProviderModelsApiItem,
  type ResolvedProviderModelDiscovery,
} from "../../providers/model-discovery";
import {
  collectVertexPublisherModelPages,
  countDiscoveryResponseBytes,
  extractGoogleNativeModelItems,
  resolveObservedVertexDiscoveryAuth,
  resolveVertexDiscoveryAuth,
  vertexDiscoveryAuthIsCurrent,
  vertexDiscoveryDeadline,
  type VertexDiscoveryAuth,
} from "../../providers/google-vertex-model-discovery";
import { applyConfiguredHeadersLast, fetchOllamaShowEnrichment, ollamaShowEnrichable } from "../../providers/ollama-show";
import { resolveProviderHeaders } from "../../providers/provider-header-resolve";
import upstreamModelsSnapshot from "../data/upstream-models.json";
import { createAdmissionGate, ResourceAdmissionError, type AdmissionMetrics } from "../../lib/admission";
import { CODEX_CUSTOM_MODEL_CATALOG_KIND, JAWCODE_CATALOG_AUGMENT_PROVIDERS, catalogModelSlug, isOpenAiResponsesCatalogModel, shouldExposeRoutedModel } from "./parsing";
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
import type { CapturedProviderGather, CatalogGatherProviderAuthOutcome, CatalogGatherProviderModelOutcome, ModelsAuthResolution, ModelsAuthResolver } from "./gather-capture";
import { workBuddyCatalogIdentity } from "../../providers/workbuddy";
import { kimiCatalogAuthority } from "../../providers/kimi-catalog-authority";
import { fetchM365CopilotCatalog } from "./m365-copilot-models";
import { QUIET_AUTHORITATIVE_CATALOG_PROVIDERS, applyConfigHintsToCachedModels, applyProviderConfigHints, boundedOwnedBy, catalogHintsFromModelsApiItem, catalogHintsFromProviderConfig, withVisionSidecarInput } from "./model-hints";
import { mergeConfiguredModelsIntoLiveCatalog, shouldExposeProviderModel, warnDroppedConfiguredIdsOnce } from "./model-visibility";
import { captureModelsRequest, captureProviderGather, materializeCapturedHeaders } from "./gather-capture";


/** Observed Kiro ids advertised in the public catalog: plain ids that need no router decoding. */
const KIRO_PUBLISHABLE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Upper bound on observed Kiro ids added to the catalog across the whole roster. */
const KIRO_OBSERVED_CATALOG_MAX = 64;
export interface ProviderModelsResult {
  readonly models: CatalogModel[];
  readonly outcome: CatalogGatherProviderModelOutcome;
  /**
   * The provider's cache content revision as it stood when these rows were chosen.
   *
   * Sampled here rather than by the caller because only this point is synchronous with the
   * choice. A caller reading it after its own await can observe a revision another flight
   * published in between, and would then record these rows under that flight's identity.
   */
  readonly contentRevision: string;
}
export const refreshingModelsAuthResolver: ModelsAuthResolver = { kind: "refreshing" };

/** Build a synchronous non-refreshing credential resolver from a captured auth-store buffer. */
export function observedModelsAuthResolver(
  authStoreBuffer: Uint8Array | null,
  outcomes: CatalogGatherProviderAuthOutcome[],
): ModelsAuthResolver {
  return {
    kind: "observed",
    resolve(name, provider) {
      if (provider.authMode === "forward") return { apiKey: undefined, observed: true };
      if (provider.authMode !== "oauth") {
        if (effectiveGoogleMode(name, provider) !== "vertex") return { apiKey: resolveProviderApiKey(provider.apiKey), observed: true };
        const vertexAuth = resolveObservedVertexDiscoveryAuth(provider);
        return { apiKey: vertexAuth?.token, observed: true, ...(vertexAuth ? { vertexAuth } : {}) };
      }

      const observation: OAuthActiveTokenObservation = mayResolveModelsOAuth(name, provider)
        ? observeActiveOAuthAccessToken(name, authStoreBuffer) : { kind: "missing" };
      outcomes.push({ provider: name, state: observation.kind });
      if (observation.kind !== "available") return { apiKey: undefined, observed: true };
      return {
        apiKey: observation.snapshot.accessToken,
        observed: true,
        oauthAccountId: observation.snapshot.accountId,
        oauthGeneration: observation.snapshot.generation,
        ...(observation.snapshot.workbuddy ? { workbuddy: observation.snapshot.workbuddy } : {}),
        ...(observation.snapshot.m365 ? { m365: observation.snapshot.m365 } : {}),
        ...(observation.snapshot.providerUserId ? { oauthProviderUserId: observation.snapshot.providerUserId } : {}),
        ...(observation.snapshot.apiBaseUrl ? { oauthApiBaseUrl: observation.snapshot.apiBaseUrl } : {}),
        ...(observation.snapshot.projectId ? { oauthProjectId: observation.snapshot.projectId } : {}),
      };
    },
  };
}
const activeProviderDiscoveries = new Map<string, number>();

export function isProviderDiscoveryInFlight(name: string): boolean {
  return activeProviderDiscoveries.has(name);
}

/** Track occupancy only. Every admitted caller keeps its own result and authority. */
export async function withProviderDiscoveryInFlight<T>(name: string, run: () => Promise<T>): Promise<T> {
  activeProviderDiscoveries.set(name, (activeProviderDiscoveries.get(name) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const remaining = activeProviderDiscoveries.get(name)! - 1;
    if (remaining === 0) activeProviderDiscoveries.delete(name);
    else activeProviderDiscoveries.set(name, remaining);
  }
}

/**
 * Ordered dedupe union: implicit default seed, then `models`, then `retainModels`. This is the
 * single seed for the static path, the degraded fallback, drop diagnostics, and provider hints,
 * so a retain-only id must enter here or it never exists to be retained (#1690).
 */
export function configuredProviderModelIds(prov: OcxProviderConfig): string[] {
  const unseeded = (prov.models?.length ?? 0) === 0 && Boolean(prov.defaultModel);
  const seedVertexDefault = prov.adapter === "google" && prov.googleMode === "vertex" && unseeded;
  const seedStaticDefault = prov.liveModels === false && unseeded;
  return [...new Set([
    ...((seedVertexDefault || seedStaticDefault) && prov.defaultModel ? [prov.defaultModel] : []),
    ...(prov.models ?? []),
    ...(prov.retainModels ?? []),
  ])].filter(id => !isDeclaredEmbeddingModel(prov, id));
}

/**
 * The roster a passive read (a Remote Link Child's `/api/models`, #9865) can show without
 * discovery: each routed provider's configured ids, as the gather would seed them. It reads no
 * credential, cache or upstream; a forward provider lists nothing, as its gather does.
 */
export function configuredProviderRoster(config: OcxConfig): CatalogModel[] {
  return Object.entries(config.providers)
    .filter(([name, prov]) => prov.disabled !== true && !providerCapabilityError(name, prov) && prov.adapter !== "jev-decision" && prov.authMode !== "forward")
    .flatMap(([name, prov]) => configuredProviderModelIds(prov).map(id => ({ id, provider: name })));
}

/** Project provider evidence without synthetic sidecar image input, which belongs to each gather. */
export function fetchProviderModelsWithAuth(
  captured: CapturedProviderGather,
  ttlMs: number,
  contextCap: number | undefined,
  resolveAuth: ModelsAuthResolver,
): Promise<ProviderModelsResult> {
  const run = () => fetchProviderModelsUncached(captured, ttlMs, contextCap, resolveAuth);
  if (captured.provider.authMode === "forward" || captured.provider.liveModels === false) return run();
  return withProviderDiscoveryInFlight(captured.name, run);
}

async function fetchProviderModelsUncached(
  captured: CapturedProviderGather,
  ttlMs: number,
  contextCap: number | undefined,
  resolveAuth: ModelsAuthResolver,
): Promise<ProviderModelsResult> {
  const { name, provider: prov, discovery, metadataModelIdCaseFold, metadataConfigDir } = captured;
  const azureMetadata = isAzureModelMetadataDestination(prov.baseUrl);
  // Capture before credential refresh. Newer accepted discoveries fence both result kinds.
  const cacheGeneration = captureModelCacheGeneration(name);
  const discoveryGeneration = captureModelDiscoveryGeneration();
  const anthropicSelection = isAnthropicOAuthInstance(name) && prov.authMode === "oauth" && mayResolveModelsOAuth(name, prov)
    ? captureOAuthAccountSelection(name) : null;
  const isCurrentCacheGeneration = () => isModelCacheGenerationCurrent(name, cacheGeneration);
  const canPublish = () => isCurrentCacheGeneration() && canPublishModelDiscovery(name, discoveryGeneration);
  const claimPublication = () => isCurrentCacheGeneration() && claimModelDiscoveryPublication(name, discoveryGeneration);
  let vertexResponseRevoked = false;
  const observed = (
    models: CatalogModel[],
    state: CatalogGatherProviderModelOutcome["state"],
    current = !vertexResponseRevoked && canPublish(),
  ): ProviderModelsResult => ({
    models,
    outcome: { provider: name, state: current ? state : "degraded" },
    contentRevision: current ? observeModelCacheRevision(name) : "superseded",
  });
  const rosterDestination = liveRosterDestination(name, prov);
  const publishCache = (models: CatalogModel[], authority?: string) => {
    if (!setCached(name, models, Date.now(), cacheGeneration, authority, discoveryGeneration)) return false;
    // A list fetched while the active account changed belongs to neither account for certain.
    if (rosterDestination === liveRosterDestination(name, prov)) {
      rememberLiveModelIds(name, rosterDestination, models.map(model => model.id), metadataConfigDir);
    }
    return true;
  };
  const supersededSuccess = (models: CatalogModel[]): ProviderModelsResult => ({
    ...observed(models, "degraded", false),
    contentRevision: callerLocalModelDiscoveryRevision(cacheGeneration),
  });
  if (prov.authMode === "forward") return observed([], "authoritative"); // ChatGPT backend has no /models
  if (azureMetadata) await refreshAzureModelMetadata(prov.baseUrl, metadataConfigDir);
  const seedVertexDefault = prov.adapter === "google"
    && prov.googleMode === "vertex"
    && (prov.models?.length ?? 0) === 0
    && Boolean(prov.defaultModel);
  const configuredIds = configuredProviderModelIds(prov);
  const configured: CatalogModel[] = configuredIds.map(id => applyProviderConfigHints(
    name, prov, { id, provider: name }, contextCap, metadataModelIdCaseFold,
    captured.effectiveAlias, metadataConfigDir, false,
  ));
  const withConfiguredRetention = (
    models: CatalogModel[],
    options?: { retainComboTargets?: boolean; warnDrops?: boolean },
  ): CatalogModel[] => {
    const { models: merged, droppedConfiguredIds } = mergeConfiguredModelsIntoLiveCatalog({
      name,
      provider: prov,
      models,
      configured,
      retainConfiguredModelIds: captured.retainConfiguredModelIds,
      contextCap,
      seedVertexDefault,
      retainComboTargets: options?.retainComboTargets,
      metadataModelIdCaseFold,
      metadataConfigDir,
      includeVisionSidecar: false,
    });
    if (
      options?.warnDrops === true
      && droppedConfiguredIds.length > 0
      && name !== OPENAI_API_PROVIDER_ID
      && !QUIET_AUTHORITATIVE_CATALOG_PROVIDERS.has(name)
    ) {
      warnDroppedConfiguredIdsOnce(name, droppedConfiguredIds);
    }
    return merged;
  };
  // Static catalogs never need an OAuth refresh or an upstream model request. Clear any
  // discovery failure left by an older live configuration even when the account is logged out.
  // The local Mistral Vibe ACP adapter has no model listing at all: its URL is identity only.
  const liveKiro = name === "kiro" && prov.adapter === "kiro" && prov.liveModels === true;
  if (
    liveKiro
    || prov.liveModels === false
    || prov.adapter === "vibe-acp"
    || prov.adapter === "codex-app-server"
    || prov.adapter === "grok-acp"
  ) {
    if (!liveKiro) clearProviderDiscoveryStatus(name);
    if (name === "kiro") {
      // Kiro has no OpenAI GET /models. Never discard shipped IDs on partial account coverage.
      const probe = liveKiro && resolveAuth.kind === "refreshing";
      const count = probe ? await refreshKiroRoster(prov) : 0;
      const ids = [...configuredIds];
      // Observed ids are advertised only when they round-trip through catalog encoding (no "/"
      // or other separators the router would have to decode), and the roster adds at most
      // KIRO_OBSERVED_CATALOG_MAX of them. Every observed id still informs routing preference.
      let observedAdded = 0;
      for (const account of getAccountSet("kiro")?.accounts ?? []) {
        if (account.needsReauth === true || account.paused === true) continue;
        for (const row of readKiroAccountModels(account) ?? []) {
          if (observedAdded >= KIRO_OBSERVED_CATALOG_MAX) break;
          if (!KIRO_PUBLISHABLE_MODEL_ID.test(row.modelId) || ids.includes(row.modelId) || isDeclaredEmbeddingModel(prov, row.modelId)) continue;
          ids.push(row.modelId);
          observedAdded += 1;
        }
      }
      const projected = ids.map(id => {
        const hints = catalogHintsFromProviderConfig(name, prov, id, contextCap,
          metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false);
        const observedWindow = kiroObservedContextWindow(id);
        return { id, provider: name, ...hints,
          ...(observedWindow !== undefined
            ? { contextWindow: applyProviderContextCap(observedWindow, contextCap) } : {}) };
      });
      if (probe) {
        if (!count) {
          if (canPublish()) markProviderDiscoveryFailed(name, { reason: "provider" });
          return observed(projected, "degraded");
        }
        // A passive reread must not continually invalidate concurrent catalog gathers.
        const cached = getFreshCached(name, ttlMs);
        if (!canPublish()) return supersededSuccess(projected);
        if ((!cached || JSON.stringify(cached) !== JSON.stringify(projected)) && !publishCache(projected)) {
          return supersededSuccess(projected);
        }
        markProviderDiscoveryOk(name, count);
      }
      return observed(projected, "authoritative");
    }
    return observed(configured, "authoritative");
  }
  if (prov.adapter === "cursor-acp") {
    const project = (rows: CatalogModel[]) => withConfiguredRetention(applyConfigHintsToCachedModels(
      name, prov, rows, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false,
    ));
    const fresh = getFreshCached(name, ttlMs);
    if (fresh) return observed(project(fresh), "authoritative");
    if (!isModelsFetchCoolingDown(name)) {
      const { discoverCursorAcpModels } = await import("../../adapters/cursor-acp/probe");
      const live = await discoverCursorAcpModels({ proxy: prov.proxy, noProxy: prov.noProxy, apiKey: prov.apiKey });
      if (live.ok) {
        const rows = live.models.map(model => ({ id: model.id, provider: name }));
        if (!publishCache(rows)) return supersededSuccess(project(rows));
        markProviderDiscoveryOk(name, rows.length);
        return observed(project(rows), "authoritative");
      }
      if (claimPublication()) {
        markModelsFetchFailure(name);
        markProviderDiscoveryFailed(name, { reason: live.reason });
      }
    }
    return observed(project(getStaleCached(name) ?? configured), "degraded");
  }
  if (prov.adapter === "agy-acp") {
    const { agyCatalogSelection } = await import("../../adapters/agy-acp/profiles");
    const selection = agyCatalogSelection(metadataConfigDir);
    if (!selection) return observed(configured, "degraded");
    const { authority } = selection;
    const project = (rows: CatalogModel[]) => withConfiguredRetention(applyConfigHintsToCachedModels(
      name, prov, rows, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false,
    ));
    const fresh = getFreshCached(name, ttlMs, Date.now(), authority);
    if (fresh) return observed(project(fresh), "authoritative");
    if (!isModelsFetchCoolingDown(name, undefined, undefined, authority)) {
      const { discoverAgyModels } = await import("../../adapters/agy-acp/live-models");
      const live = await discoverAgyModels(metadataConfigDir, selection, {
        proxy: prov.proxy,
        noProxy: prov.noProxy,
      });
      if (agyCatalogSelection(metadataConfigDir)?.authority !== authority) return observed(configured, "degraded", false);
      if (live.ok) {
        const rows = live.models.map(model => ({ ...model, provider: name }));
        if (!publishCache(rows, authority)) return supersededSuccess(project(rows));
        markProviderDiscoveryOk(name, rows.length);
        return observed(project(rows), "authoritative");
      }
      if (claimPublication()) {
        markModelsFetchFailure(name, undefined, authority);
        markProviderDiscoveryFailed(name, { reason: live.reason });
      }
    }
    return observed(project(getStaleCached(name, authority) ?? configured), "degraded");
  }
  // One Vertex deadline covers ADC, the first request and every follow-up page.
  const vertexDeadline = effectiveGoogleMode(name, prov) === "vertex" ? vertexDiscoveryDeadline() : undefined;
  let vertexAuth: VertexDiscoveryAuth | undefined;
  const auth: ModelsAuthResolution = prov.authMode === "oauth" && !mayResolveModelsOAuth(name, prov)
    ? { apiKey: undefined, observed: resolveAuth.kind === "observed" }
    : captured.observedAuth ?? (resolveAuth.kind === "refreshing"
    ? prov.authMode === "oauth"
      ? await getModelsOAuthAccessSnapshot(name, prov)
        .then(snapshot => ({
          apiKey: snapshot.accessToken,
          observed: false,
          oauthAccountId: snapshot.accountId,
          oauthGeneration: snapshot.generation,
          ...(snapshot.workbuddy ? { workbuddy: snapshot.workbuddy } : {}),
          ...(snapshot.m365 ? { m365: snapshot.m365 } : {}),
          ...(snapshot.providerUserId ? { oauthProviderUserId: snapshot.providerUserId } : {}),
          ...(snapshot.apiBaseUrl ? { oauthApiBaseUrl: snapshot.apiBaseUrl } : {}),
          ...(snapshot.projectId ? { oauthProjectId: snapshot.projectId } : {}),
        }))
        .catch(() => ({ apiKey: undefined, observed: false }))
      : {
        apiKey: effectiveGoogleMode(name, prov) === "vertex"
          ? (vertexAuth = await resolveVertexDiscoveryAuth(prov, vertexDeadline))?.token
          : await resolveModelsAuthToken(name, prov),
        observed: false,
      }
    : resolveAuth.resolve(name, prov));
  const apiKey = auth.apiKey;
  if (prov.adapter === "m365-copilot") {
    const result = await fetchM365CopilotCatalog(captured, auth, ttlMs, contextCap, isCurrentCacheGeneration);
    return observed(result.models, result.state);
  }
  // A passive gather's Vertex credential (always an API key) arrives already bound to its authority.
  vertexAuth ??= auth.vertexAuth;
  const vertexSendGuard = vertexDeadline !== undefined && prov.authMode !== "oauth";
  if ((prov.authMode === "oauth" && !apiKey) || isProviderApiKeyPaused(prov)) {
    return observed(configured, "degraded");
  }
  if (name === "github-copilot" && apiKey) {
    const transport = resolveGithubCopilotTransport({ ...prov, apiKey }, prov.authMode === "oauth"
      ? resolveCopilotApiBaseUrl(auth.oauthApiBaseUrl) : undefined);
    try {
      const models = await fetchCopilotAutoModels(transport, AbortSignal.timeout(8_000), undefined, ttlMs);
      const picker = copilotPickerModels(prov, models).map(/** Apply configured hints to the permission-filtered account catalog without changing upstream metadata. */
        model => applyProviderConfigHints(name, prov, {
        id: model.id, provider: name,
        ...catalogHintsFromModelsApiItem(name, model as ProviderModelsApiItem),
      }, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, undefined, false));
      if (!isCurrentCacheGeneration()) return observed(configured, "degraded");
      // Retain callable manual/combo selectors, but do not advertise named selection
      // for an Auto-only account even when its saved configuration still contains it.
      const returned = copilotRequiresAuto(prov, models)
        ? picker : withConfiguredRetention(picker, { warnDrops: true });
      if (!claimPublication()) return supersededSuccess(returned);
      markProviderDiscoveryOk(name, picker.length);
      return observed(returned, "authoritative");
    } catch {
      if (claimPublication()) markProviderDiscoveryFailed(name, { reason: "provider" });
      return observed(configured, "degraded");
    }
  }
  const maySendAnthropicDiscovery = () => {
    if (!isAnthropicOAuthInstance(name) || prov.authMode !== "oauth") return true;
    if (!mayResolveModelsOAuth(name, prov)) return false;
    const selected = captureOAuthAccountSelection(name);
    const row = auth.oauthAccountId ? getAccountCredentialWithStatus(name, auth.oauthAccountId) : null;
    return !!anthropicSelection && !!selected && !!row && !row.paused && !row.needsReauth
      && selected.accountId === anthropicSelection.accountId && selected.revision === anthropicSelection.revision
      && row.credential.expires > Date.now() && auth.oauthAccountId === selected.accountId
      && credentialGeneration(row.credential) === auth.oauthGeneration && row.credential.access === apiKey;
  };
  // A configured default is a real callable selector and must remain discoverable when a
  // compatible provider's live /models request fails (issue #308). Static providers already seed
  // their default selector above when no explicit model list exists.
  const failedDiscoveryConfigured = configured.length > 0 || !prov.defaultModel || prov.adapter !== "anthropic"
    ? configured
    : [{
      id: prov.defaultModel,
      provider: name,
      ...catalogHintsFromProviderConfig(name, prov, prov.defaultModel, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
    }];
  const vertexDefaultSeed = seedVertexDefault ? configured[0] : undefined;
  const withVertexDefaultSeed = (models: CatalogModel[]): CatalogModel[] => (
    vertexDefaultSeed && !models.some(model => model.id === vertexDefaultSeed.id)
      ? [...models, vertexDefaultSeed]
      : models
  );
  if (prov.adapter === "codebuddy") {
    if (!apiKey) return observed(configured, "degraded");
    const resolvedProfile = resolveProfileByBaseUrl(CODEBUDDY_PROFILES, prov.baseUrl);
    if (!resolvedProfile) return observed(configured, "degraded");
    const profile = resolvedProfile as CodeBuddyProfile;
    // Cache reads/writes are provider/key-fingerprint-scoped: an irreversible fingerprint of
    // the configured key means a key switch never reuses the roster cached for the previous
    // key. The roster comes from the product configuration endpoint authenticated with that
    // same key, so the fingerprint scope and the roster's authority are the same identity: the
    // roster is the key's own account answer, never the CLI login's.
    const authorityIdentity = createHash("sha256").update(apiKey).digest("hex");
    const fresh = getFreshCached(name, ttlMs, Date.now(), authorityIdentity);
    if (fresh) {
      return observed(withConfiguredRetention(
        applyConfigHintsToCachedModels(name, prov, fresh, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
      ), "authoritative");
    }
    const scopedStale = getStaleCached(name, authorityIdentity);
    if (isModelsFetchCoolingDown(name, undefined, undefined, authorityIdentity) && scopedStale) {
      return observed(withConfiguredRetention(
        applyConfigHintsToCachedModels(name, prov, scopedStale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
      ), "degraded");
    }
    const live = await fetchCodeBuddyModels(profile, apiKey);
    if (live.ok) {
      const discovered = live.models.map(id => ({
        id,
        provider: name,
        ...catalogHintsFromProviderConfig(name, prov, id, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
      }));
      const forCache = withConfiguredRetention(discovered, { retainComboTargets: false });
      if (!isCurrentCacheGeneration()) return observed(withConfiguredRetention(configured), "degraded", false);
      if (!publishCache(forCache, authorityIdentity)) return supersededSuccess(withConfiguredRetention(forCache));
      markProviderDiscoveryOk(name, live.models.length);
      return observed(withConfiguredRetention(forCache, { warnDrops: true }), "authoritative");
    }
    if (claimPublication()) {
      markModelsFetchFailure(name, undefined, authorityIdentity);
      markProviderDiscoveryFailed(name, { reason: "provider" });
      console.warn(`[opencodex] CodeBuddy model discovery failed [${live.error}]${live.status === undefined ? "" : ` status=${live.status}`}; using stale/static catalog degradation.`);
    }
    const stale = getStaleCached(name, authorityIdentity);
    return observed(withConfiguredRetention(
      stale ? applyConfigHintsToCachedModels(name, prov, stale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false) : configured,
    ), "degraded");
  }
  if (name === "zed" && prov.adapter === "zed") {
    if (!apiKey || !auth.oauthAccountId || !auth.oauthProviderUserId) return observed(configured, "degraded");
    // Zed's roster and short-lived inference token are both account-scoped. Keep the
    // catalog cache bound to the same pair so a multi-account switch cannot reuse a stale
    // roster even when the provider destination is unchanged.
    const authorityIdentity = createHash("sha256")
      .update(JSON.stringify([auth.oauthAccountId, apiKey])).digest("hex");
    const cached = getFreshCached(name, ttlMs, Date.now(), authorityIdentity);
    if (cached) {
      return observed(
        withConfiguredRetention(applyConfigHintsToCachedModels(name, prov, cached, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false)),
        "authoritative",
      );
    }
    const stale = getStaleCached(name, authorityIdentity);
    if (isModelsFetchCoolingDown(name, undefined, undefined, authorityIdentity) && stale) {
      return observed(
        withConfiguredRetention(applyConfigHintsToCachedModels(name, prov, stale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false)),
        "degraded",
      );
    }
    const zedFetch = (prov as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
    try {
      const live = await resolveZedModels(
        // Zed signs with its own user id; the slot id only keys the catalog cache above.
        { userId: auth.oauthProviderUserId, accessToken: apiKey },
        { signal: AbortSignal.timeout(8_000), ...(zedFetch ? { fetchFn: zedFetch } : {}) },
      );
      const discovered = live.models.map(model => {
        const reasoningEfforts = keepReasoningLevels(model.supportedEffortLevels);
        return {
          id: model.id,
          provider: name,
          ...(model.contextLength ? { contextWindow: model.contextLength } : {}),
          ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
          ...(model.supportsImages ? { inputModalities: ["text", "image"] } : {}),
          ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
          ...catalogHintsFromProviderConfig(name, prov, model.id, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
        } as CatalogModel;
      });
      const forCache = withConfiguredRetention(discovered, { retainComboTargets: false });
      if (!isCurrentCacheGeneration()) return observed(withConfiguredRetention(configured), "degraded", false);
      if (!publishCache(forCache, authorityIdentity)) return supersededSuccess(withConfiguredRetention(forCache));
      markProviderDiscoveryOk(name, live.models.length);
      return observed(withConfiguredRetention(forCache, { warnDrops: true }), "authoritative");
    } catch {
      if (claimPublication()) {
        markModelsFetchFailure(name, undefined, authorityIdentity);
        markProviderDiscoveryFailed(name, { reason: "provider" });
      }
      return observed(
        withConfiguredRetention(stale ? applyConfigHintsToCachedModels(name, prov, stale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false) : configured),
        "degraded",
      );
    }
  }
  if (prov.adapter === "qoder") {
    if (!apiKey) return observed(configured, "degraded");
    const profile = resolveQoderProfile(prov.baseUrl);
    if (!profile) return observed(configured, "degraded");
    // Qoder's model list is entitlement-specific. Bind cache reads/writes to an irreversible PAT
    // fingerprint so an account switch cannot observe another account's roster, even if a caller
    // bypasses the normal config mutation path that clears provider caches.
    const authorityIdentity = createHash("sha256").update(apiKey).digest("hex");
    const discoveryScope = `${name}\0${cacheGeneration}`;
    // A finished run no gather has stored yet (the dashboard test stopped waiting for it) outranks
    // a fresh cached roster; the cached roster stays as the fallback until this one is stored (#8115).
    const unstored = uncommittedQoderDiscovery(profile, apiKey, discoveryScope);
    const fresh = unstored ? null : getFreshCached(name, ttlMs, Date.now(), authorityIdentity);
    if (fresh) {
      return observed(withConfiguredRetention(
        applyConfigHintsToCachedModels(name, prov, fresh, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
      ), "authoritative");
    }
    const scopedStale = getStaleCached(name, authorityIdentity);
    // A run another caller started (the dashboard test) is joined even inside the failure
    // cooldown: its late success is what the catalog re-sync after it is waiting for.
    if (!unstored && isModelsFetchCoolingDown(name) && scopedStale && !qoderDiscoveryJoinable(profile, apiKey, discoveryScope)) {
      return observed(withConfiguredRetention(
        applyConfigHintsToCachedModels(name, prov, scopedStale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
      ), "degraded");
    }
    // Background discovery: waits for the full CLI bound, shared with any concurrent caller.
    const live = unstored ?? await discoverQoderModels(profile, apiKey, discoveryScope);
    if (live.ok) {
      const discovered = live.models.map(id => ({
        id,
        provider: name,
        ...catalogHintsFromProviderConfig(name, prov, id, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
      }));
      const forCache = withConfiguredRetention(discovered, { retainComboTargets: false });
      if (!isCurrentCacheGeneration()) return observed(withConfiguredRetention(configured), "degraded", false);
      if (!publishCache(forCache, authorityIdentity)) return supersededSuccess(withConfiguredRetention(forCache));
      markQoderDiscoveryCommitted(profile, apiKey, discoveryScope);
      markProviderDiscoveryOk(name, live.models.length);
      return observed(withConfiguredRetention(forCache, { warnDrops: true }), "authoritative");
    }
    if (claimPublication()) {
      markModelsFetchFailure(name);
      markProviderDiscoveryFailed(name, { reason: "provider" });
      console.warn(`[opencodex] Qoder model discovery for "${name}" failed [${live.error}]${live.detail ? `: ${live.detail}` : ""}; using stale/static catalog degradation.`);
    }
    const stale = getStaleCached(name, authorityIdentity);
    return observed(withConfiguredRetention(
      stale ? applyConfigHintsToCachedModels(name, prov, stale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false) : configured,
    ), "degraded");
  }
  if (prov.adapter === "devin") {
    if (!apiKey) return observed(configured, "degraded");
    // Both the credential and its validated tenant destination own this roster.
    // The registered Devin route ignores a saved baseUrl override; discovery must
    // use that same fixed destination when the stored tenant URL is invalid.
    const configuredBase = name === "devin" ? getProviderRegistryEntry(name)?.baseUrl ?? prov.baseUrl : prov.baseUrl;
    const destination = resolveDevinApiBaseUrl(auth.oauthApiBaseUrl ?? configuredBase);
    const authorityIdentity = createHash("sha256")
      .update(JSON.stringify([apiKey, destination])).digest("hex");
    const cachedDevin = getFreshCached(name, ttlMs, Date.now(), authorityIdentity);
    if (cachedDevin) {
      return observed(
        withConfiguredRetention(applyConfigHintsToCachedModels(name, prov, cachedDevin, undefined, undefined, undefined, metadataConfigDir, false)),
        "authoritative",
      );
    }
    if (isModelsFetchCoolingDown(name, undefined, undefined, authorityIdentity)) {
      const cooling = getStaleCached(name, authorityIdentity);
      return observed(
        withConfiguredRetention(
          cooling ? applyConfigHintsToCachedModels(name, prov, cooling, undefined, undefined, undefined, metadataConfigDir, false) : configured,
        ),
        "degraded",
      );
    }
    // The OAuth snapshot owns both values: never combine one account's durable
    // key with the registry's default host or another account's tenant host.
    const liveResult = await fetchDevinUsableModels({
      apiKey,
      baseUrl: destination,
    });
    if (liveResult.ok) {
      // Live catalog is the source of truth — use the discovered base models
      // directly, not a filtered subset of the static seed.
      //
      // That extends to the context window. Cognition publishes no window
      // anywhere, so the per-account catalog is the only first-party number,
      // and the shipped static table is a degraded-mode guess that was wrong
      // for nine of its eleven rows. The live value is applied first and the
      // config hints run after it, so an explicit per-model override and an
      // enabled Context cap still win — this only replaces the number nobody
      // chose.
      const result = liveResult.models.map((id) => {
        const liveWindow = liveResult.contextWindows[id];
        return {
          id,
          provider: name,
          ...(liveWindow ? { contextWindow: liveWindow } : {}),
          // The account catalog names the effort variants each base model has, so
          // its ladder is measured rather than assumed. Without this the entry
          // inherits the generic routed ladder and offers rungs the model rounds
          // away, and every client that keys an effort control off this field —
          // the Pi-shaped exports — renders no control at all.
          ...(liveResult.efforts[id]?.length ? { reasoningEfforts: liveResult.efforts[id] } : {}),
          // The family's effective enabled default, matching an unset effort at request time.
          ...(liveResult.defaultEfforts[id] ? { defaultReasoningEffort: liveResult.defaultEfforts[id] } : {}),
          // The account catalog's per-base supportsImages vote collapses to one
          // modalities value. It spreads before the hints so exact
          // modelCapabilities declarations and the legacy modelInputModalities
          // record keep winning. Sidecar advertisement is added after discovery;
          // the live value survives only when no explicit declaration applies.
          ...(liveResult.inputModalities[id]?.length ? { inputModalities: liveResult.inputModalities[id] } : {}),
          ...catalogHintsFromProviderConfig(name, prov, id, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false),
        } as CatalogModel;
      });
      const forCache = withConfiguredRetention(result, { retainComboTargets: false });
      if (!isCurrentCacheGeneration()) return observed(withConfiguredRetention(configured), "degraded", false);
      if (!publishCache(forCache, authorityIdentity)) return supersededSuccess(withConfiguredRetention(forCache));
      markProviderDiscoveryOk(name, liveResult.models.length);
      return observed(withConfiguredRetention(forCache), "authoritative");
    }
    if (claimPublication()) {
      markModelsFetchFailure(name, undefined, authorityIdentity);
      markProviderDiscoveryFailed(name, { reason: liveResult.error === "auth" ? "provider" : "invalid_response" });
    }
    const stale = getStaleCached(name, authorityIdentity);
    return observed(
      withConfiguredRetention(stale ? applyConfigHintsToCachedModels(name, prov, stale, undefined, undefined, undefined, metadataConfigDir, false) : configured),
      "degraded",
    );
  }
  if (prov.adapter === "cursor") {
    if (!apiKey) return observed(configured, "degraded");
    // Cursor uses a bespoke GetUsableModels RPC (not /models), returning the full effort-suffixed
    // variants this PLAN can use. Keep the base-model UX (the request builder appends the effort
    // suffix) but filter the static seed to the bases the account actually has — so models not on the
    // plan (e.g. claude-fable-5) drop out instead of failing ERROR_BAD_MODEL_NAME. Fall back to the seed.
    // The roster is entitlement-specific, so the cache entry is bound to an irreversible
    // credential fingerprint: a credential switch must not observe the previous account's
    // plan roster, its stale fallback, or its failure cooldown suppression.
    const authorityIdentity = createHash("sha256").update(apiKey).digest("hex");
    const cachedCursor = getFreshCached(name, ttlMs, Date.now(), authorityIdentity);
    if (cachedCursor) {
      return observed(
        withConfiguredRetention(applyConfigHintsToCachedModels(name, prov, cachedCursor, undefined, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false)),
        "authoritative",
      );
    }
    if (isModelsFetchCoolingDown(name, undefined, undefined, authorityIdentity)) {
      const cooling = getStaleCached(name, authorityIdentity);
      return observed(
        withConfiguredRetention(
          cooling ? applyConfigHintsToCachedModels(name, prov, cooling, undefined, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false) : configured,
        ),
        "degraded",
      );
    }
    const cursorFetch = (prov as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
    const liveResult = await fetchCursorUsableModels({
      apiKey,
      baseUrl: prov.baseUrl,
      upstreamHttpVersion: prov.upstreamHttpVersion,
      ...(cursorFetch ? { fetch: cursorFetch } : {}),
    });
    if (liveResult.ok) {
      const available = filterCursorConfiguredModelsByLiveDiscovery(
        configured,
        liveResult.models,
        liveResult.maxModeModels ?? [],
      );
      const result = available.length > 0 ? available : configured;
      // Cache the discovery-filtered roster without combo retention so a later
      // gather can re-apply the current capture's retain set on read.
      const forCache = withConfiguredRetention(result, { retainComboTargets: false });
      if (!isCurrentCacheGeneration()) return observed(withConfiguredRetention(configured), "degraded", false);
      if (!publishCache(forCache, authorityIdentity)) return supersededSuccess(withConfiguredRetention(forCache));
      // Publish roster-derived state only for a discovery the cache accepted: a stale
      // in-flight capture (generation revoked by a credential/config change) must not
      // overwrite the spelling or Max-Mode evidence of the newer one.
      const liveRosterScope = { provider: name, key: cursorLiveRosterScope(prov.baseUrl, apiKey) };
      recordLiveCursorClaudeModels(liveResult.models, liveRosterScope);
      // Live Max-Mode evidence feeds the umbrella resolver's ultra gate
      // (devlog 260828_cursor_umbrella_catalog; union with static evidence).
      recordLiveCursorMaxModeModels(liveResult.maxModeModels ?? [], liveRosterScope);
      markProviderDiscoveryOk(name, liveResult.models.length);
      return observed(withConfiguredRetention(forCache, { warnDrops: true }), "authoritative");
    }
    if (claimPublication()) {
      markModelsFetchFailure(name, undefined, authorityIdentity);
      markProviderDiscoveryFailed(name, { reason: "provider" });
      console.warn(
        `[opencodex] Cursor model discovery for "${name}" failed [${liveResult.error}]${liveResult.detail ? `: ${liveResult.detail}` : ""}; using stale/static catalog degradation.`,
      );
    }
    const staleCursor = getStaleCached(name, authorityIdentity);
    return observed(
      withConfiguredRetention(
        staleCursor ? applyConfigHintsToCachedModels(name, prov, staleCursor, undefined, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false) : configured,
      ),
      "degraded",
    );
  }
  const cloudCodeAssist = effectiveGoogleMode(name, prov) === "cloud-code-assist";
  const project = prov.project ?? auth.oauthProjectId;
  if (cloudCodeAssist && !project) return observed(configured, "degraded");
  // WorkBuddy model entitlements belong to the captured account and tenant. Kimi Coding
  // discovery is likewise bound to the origin, account and credential generation that produced it.
  const catalogAuthority = name === "workbuddy-ai"
    ? workBuddyCatalogIdentity(apiKey!, auth.workbuddy)
    : kimiCatalogAuthority({
        providerName: name,
        adapter: prov.adapter,
        baseUrl: prov.baseUrl,
        ...(auth.oauthAccountId !== undefined ? { accountId: auth.oauthAccountId } : {}),
        ...(auth.oauthGeneration !== undefined ? { credentialGeneration: auth.oauthGeneration } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      });
  const fresh = getFreshCached(name, ttlMs, Date.now(), catalogAuthority);
  if (fresh) {
    return observed(
      withConfiguredRetention(
        withVertexDefaultSeed(applyConfigHintsToCachedModels(name, prov, fresh, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false)),
      ),
      "authoritative",
    ); // dedups Codex's frequent /v1/models polling within the TTL
  }
  if (isModelsFetchCoolingDown(name, undefined, undefined, catalogAuthority)) {
    // A recently-failed provider (unreachable API, missing proxy, bad key) must not re-pay the
    // fetch timeout on every catalog poll — the dashboard polls this path per page load.
    const stale = getStaleCached(name, catalogAuthority);
    return observed(
      withConfiguredRetention(
        stale
          ? withVertexDefaultSeed(applyConfigHintsToCachedModels(name, prov, stale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false))
          : failedDiscoveryConfigured,
      ),
      "degraded",
    );
  }
  if (effectiveGoogleMode(name, prov) === "vertex" && !apiKey) {
    return observed(withConfiguredRetention(withVertexDefaultSeed(configured)), "degraded");
  }
  // The captured request predates any refresh, so a refreshing gather rebuilds it
  // from the auth it resolved: the token and its origin, together.
  const request = resolveAuth.kind === "refreshing" && name !== "anthropic2"
    ? captureModelsRequest(name, prov, auth.oauthApiBaseUrl, auth.workbuddy)
    : captured.request;
  const url = request.url;
  let headers = materializeCapturedHeaders(request, apiKey);
  // One Ollama authority contract: for canonical ollama-cloud/ollama-native rows, discovery
  // (/v1/models), enrichment (/api/show) and inference (/api/chat) must all materialize the
  // SAME effective credential/header authority. buildModelsRequest's generic tail writes the
  // generated Bearer AFTER configured headers, but the native inference adapter applies
  // provider.headers LAST (configured wins, case-insensitive collapse). Reapply the configured
  // provider headers here so the whole Ollama request family shares that one authority.
  if (ollamaShowEnrichable(name, prov)) {
    headers = applyConfiguredHeadersLast(headers, resolveProviderHeaders(prov.headers));
  }
  const urlClass = new URL(url).hostname.endsWith("aiplatform.googleapis.com")
    ? "vertex-aiplatform"
    : "provider-models";
  const xaiOAuth = isXaiGrokOAuth(name, prov);
  let discoveryObservation: number | undefined;
  const canPublishDiscovery = () => isProviderDiscoveryObservationCurrent(name, discoveryObservation);
  const vertexResponseCurrent = () => !vertexSendGuard || (vertexAuth !== undefined
    && vertexDiscoveryAuthIsCurrent(prov, vertexAuth, headers, url));
  const discoveryFallbackRows = (): { models: CatalogModel[]; fallback: "stale" | "configured" } => {
    const stale = getStaleCached(name, catalogAuthority);
    return {
      models: withConfiguredRetention(
        stale
          ? withVertexDefaultSeed(applyConfigHintsToCachedModels(name, prov, stale, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false))
          : failedDiscoveryConfigured,
      ),
      fallback: stale ? "stale" : "configured",
    };
  };
  const failedDiscoveryFallback = (
    failure: ProviderModelDiscoveryFailure,
    warningCondition?: ProviderModelDiscoveryWarningCondition,
  ): { models: CatalogModel[]; fallback: "stale" | "configured"; shouldLog: boolean } => {
    vertexResponseRevoked = !vertexResponseCurrent();
    if (!isCurrentCacheGeneration() || !maySendAnthropicDiscovery() || vertexResponseRevoked) {
      return {
        models: withConfiguredRetention(failedDiscoveryConfigured),
        fallback: "configured",
        shouldLog: false,
      };
    }
    // Decide logging BEFORE recording the new status, so we can compare against the prior one and
    // suppress an identical repeated failure (#395 log flood). The failure stays observable via the
    // discovery-status API regardless.
    if (!canPublishDiscovery() || !claimPublication()) return { ...discoveryFallbackRows(), shouldLog: false };
    const shouldLog = shouldLogDiscoveryFailure(name, failure, warningCondition);
    markModelsFetchFailure(name, undefined, catalogAuthority);
    markProviderDiscoveryFailed(name, failure, warningCondition, discoveryObservation);
    return { ...discoveryFallbackRows(), shouldLog };
  };
  try {
    // Canonical-URL TUN transparency for Clash/Surge/Mihomo fake-IP DNS:
    // `isRegistryModelDiscoveryUrl` proves the FINAL request URL is the
    // registry's own fixed discovery URL, so a purely-benchmark DNS answer may
    // be pin-connected through the intercepting TUN without proxy env. The
    // proof is on the URL — not the provider name — because an OAuth/forward
    // name matches any baseUrl by design. Retargeted or renamed custom rows
    // fetch a different URL and keep the rejection.
    if (!maySendAnthropicDiscovery()) return observed(withConfiguredRetention(failedDiscoveryConfigured), "degraded");
    const outboundDependencies = (requestUrl: string) => ({ isCanonicalUrl: isRegistryModelDiscoveryUrl,
      beforeSend: () => maySendAnthropicDiscovery()
        && (!vertexSendGuard || (vertexAuth !== undefined && vertexDiscoveryAuthIsCurrent(prov, vertexAuth, headers, requestUrl))) });
    const antigravityObservation = cloudCodeAssist ? captureAntigravityModelObservation() : undefined;
    const res = request.method === "POST"
      ? await providerOutboundPost(name, prov, url, {
        headers,
        body: JSON.stringify({ project }),
        signal: AbortSignal.timeout(8000),
      }, outboundDependencies(url))
      : await providerOutboundGet(name, prov, url, {
        headers,
        signal: vertexDeadline ?? AbortSignal.timeout(8000),
      }, outboundDependencies(url));
    if (xaiOAuth) discoveryObservation = captureProviderDiscoveryObservation();
    const redirectError = await providerRedirectError(res, url);
    if (redirectError) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "http", httpStatus: res.status });
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" ${redirectError} [urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return observed(models, "degraded");
    }
    if (!res.ok) {
      const privacyRefusal = xaiOAuth && await readXaiLegacyPrivacyError(res);
      const { models, fallback, shouldLog } = failedDiscoveryFallback(
        { reason: "http", httpStatus: res.status },
        privacyRefusal ? "xai-legacy-privacy-mode" : undefined,
      );
      if (shouldLog) {
        const guidance = privacyRefusal ? ` ${XAI_LEGACY_PRIVACY_MESSAGE}` : "";
        console.warn(
          `[opencodex] Provider model discovery for "${name}" failed with HTTP ${res.status} [urlClass=${urlClass}, fallback=${fallback}].${guidance}`,
        );
      }
      return observed(models, "degraded");
    }

    const contentType = (
      res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "missing"
    ).slice(0, 80);
    const vertexFirstPage = vertexDeadline ? countDiscoveryResponseBytes(res) : undefined;
    const bounded = await readBoundedDiscoveryJson(vertexFirstPage?.response ?? res, discovery.maxResponseBytes);
    if (!bounded.ok) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "invalid_response" });
      const diagnostic = bounded.reason === "response_too_large"
        ? `exceeded the ${discovery.maxResponseBytes}-byte response limit`
        : contentType === "application/json" || contentType.endsWith("+json")
          ? "returned invalid JSON in a 2xx response"
          : "returned a non-JSON 2xx response";
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" ${diagnostic} [status=${res.status}, contentType=${contentType}, urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return observed(models, "degraded");
    }
    const antigravity = cloudCodeAssist
      ? parseAntigravityAvailableModels(bounded.value, discovery.maxModels)
      : undefined;
    if (cloudCodeAssist && !antigravity) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "invalid_response" });
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" returned malformed CCA model data [status=${res.status}, contentType=${contentType}, urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return observed(models, "degraded");
    }
    if (antigravity) {
      if (getConfigDir() !== metadataConfigDir) return observed(withConfiguredRetention(configured), "degraded");
      // A needsReauth/replacement of the active account stops every later sibling refresh and send.
      const activeCurrent = () => isCurrentCacheGeneration() && (!auth.oauthAccountId
        || antigravityActiveAccountCurrent(name, auth.oauthAccountId, apiKey, auth.oauthGeneration));
      const admitSiblings = resolveAuth.kind === "refreshing" && name === "google-antigravity"
        && prov.authMode === "oauth" && auth.oauthAccountId
        ? await discoverAntigravitySiblings(name, prov, auth.oauthAccountId, request, discovery.maxResponseBytes, discovery.maxModels, metadataConfigDir, activeCurrent)
        : () => [];
      if (!activeCurrent() || getConfigDir() !== metadataConfigDir) return observed(withConfiguredRetention(configured), "degraded");
      const byId = new Map(antigravity.map(model => [model.id, model]));
      for (const model of admitSiblings()) if (!byId.has(model.id)) byId.set(model.id, model);
      const merged = [...byId.values()];
      const upstream: CatalogModel[] = merged.map(model => ({
        id: model.id,
        provider: name,
        // Only an exact discovered wire map proves a new model's selectable effort ladder.
        reasoningEfforts: Object.keys(model.effortWireModelIds ?? {}),
        ...(model.effortWireModelIds ? {
          antigravityEffortWireModelIds: model.effortWireModelIds,
          suppressSyntheticMax: true,
          defaultReasoningEffort: discoveredAntigravityDefaultEffort(model.id, !!model.effortWireModelIds.medium),
        } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.inputModalities ? { inputModalities: model.inputModalities } : {}),
      }));
      const live = applyConfigHintsToCachedModels(name, prov, upstream, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false);
      const forCache = azureMetadata ? upstream : withConfiguredRetention(live, { retainComboTargets: false });
      if (!isCurrentCacheGeneration()) {
        return observed(withConfiguredRetention(configured), "degraded");
      }
      if (!canPublish()) return supersededSuccess(withConfiguredRetention(forCache));
      // Save exact family routes before publishing synthetic IDs. These synchronous writes
      // cannot interleave with a credential-generation change; failure keeps the prior cache.
      registerAntigravityDiscoveredWireModels(prov.baseUrl, merged, {
        provider: name,
        cacheGeneration,
      });
      // Entitlement is per account (Claude 4.6 vs 5.5, Argon): remember what THIS account
      // lists so account selection can prefer one that serves the requested model.
      if (auth.oauthAccountId) recordAntigravityAccountRoster(name, auth.oauthAccountId, antigravity, Date.now(), antigravityObservation);
      if (!publishCache(forCache, catalogAuthority)) return supersededSuccess(withConfiguredRetention(forCache));
      markProviderDiscoveryOk(name, live.length);
      return observed(withConfiguredRetention(azureMetadata ? live : forCache, { warnDrops: true }), "authoritative");
    }
    const listing = effectiveGoogleMode(name, prov) === "vertex"
      ? await collectVertexPublisherModelPages(url, bounded.value,
        { ...discovery, firstPageBytes: vertexFirstPage?.bytes(), signal: vertexDeadline },
        (pageUrl, signal) => providerOutboundGet(name, prov, pageUrl, { headers, signal }, outboundDependencies(pageUrl)))
      : { ok: true as const, value: bounded.value };
    if (!listing.ok) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "invalid_response" });
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" returned an incomplete paginated listing (${listing.diagnostic}) [status=${res.status}, contentType=${contentType}, urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return observed(models, "degraded");
    }
    const googleNative = extractGoogleNativeModelItems(name, prov, listing.value, discovery.maxModels);
    // Native Google discovery wins; a google row served by an OpenAI-compatible
    // gateway keeps the generic data[] / top-level-array contract.
    const extracted = googleNative ?? extractProviderModelItems(listing.value, discovery);
    if (!extracted.ok) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "invalid_response" });
      const diagnostic: Record<ModelDiscoveryResponseFailure, string> = {
        response_too_large: "returned an oversized 2xx response",
        invalid_json: "returned invalid JSON in a 2xx response",
        invalid_shape: "returned malformed 2xx data",
        too_many_models: `exceeded the ${discovery.maxModels}-row model limit`,
      };
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" ${diagnostic[extracted.reason]} [status=${res.status}, contentType=${contentType}, urlClass=${urlClass}, fallback=${fallback}]${extracted.reason === "invalid_shape" ? invalidModelDiscoveryHint("diagnostic" in extracted ? extracted.diagnostic : undefined, discovery.skipInvalidRows === true) : "."}`,
        );
      }
      return observed(models, "degraded");
    }
    // The operator opted into skipping invalid rows (#7910): say how many, once, never which.
    const skippedInvalidRows = "skippedInvalidRows" in extracted ? extracted.skippedInvalidRows ?? 0 : 0;
    if (shouldWarnSkippedModelRows(name, skippedInvalidRows, extracted.rawCount)) {
      console.warn(
        `[opencodex] Provider model discovery for "${name}" skipped ${skippedInvalidRows} invalid of ${extracted.rawCount} rows (modelDiscovery.skipInvalidRows) [status=${res.status}, urlClass=${urlClass}].`,
      );
    }
    // Registry membership limits live rows only (read here, so static and forward gathers never
    // touch it); an explicit models or retainModels id still reaches the retained-row merge.
    const apiRegistryIds = captured.policy.trustedOpenAiApi.models;
    const items = apiRegistryIds ? extracted.items.filter(item => isOpenAiResponsesCatalogModel(item.id)) : extracted.items;
    // Ollama Cloud enrichment: /v1/models carries no per-model context or capability metadata,
    // so a newly announced id would otherwise publish generic defaults. /api/show fills that
    // per model, fail-soft, bounded, and cached with this gather's result. Explicit configured
    // metadata keeps its normal precedence (applyProviderConfigHints applies the discovered
    // window only where exact config is absent, and the provider context cap still caps it).
    const showEnrichment = ollamaShowEnrichable(name, prov)
      ? await fetchOllamaShowEnrichment({
        headers,
        discoveryUrl: request.url,
        modelIds: items.map(m => m.id),
        provider: prov,
      }).catch(() => undefined)
      : undefined;
    const upstream: CatalogModel[] = items.map(m => {
      const ownedBy = boundedOwnedBy(m.owned_by);
      // Precedence: the authoritative /v1/models row wins; /api/show fills only metadata the
      // models-API row does not carry. applyProviderConfigHints then applies explicit
      // configured metadata over both, and the provider context cap still caps the result.
      const modelsApiHints = catalogHintsFromModelsApiItem(name, m);
      const show = showEnrichment?.metadata.get(m.id);
      const discoveredHints = {
        ...modelsApiHints,
        ...(modelsApiHints.contextWindow === undefined && show?.contextWindow !== undefined
          ? { contextWindow: show.contextWindow }
          : {}),
        ...(modelsApiHints.inputModalities === undefined && show?.nativeVision === true
          ? { inputModalities: ["text", "image"] as string[] }
          : {}),
      };
      return {
        id: m.id,
        provider: name,
        ...(ownedBy ? { owned_by: ownedBy } : {}),
        ...discoveredHints,
      };
    })
      .filter(m => shouldExposeProviderModel(name, m.id) && !isDeclaredEmbeddingModel(prov, m.id));
    const live = applyConfigHintsToCachedModels(name, prov, upstream, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false);
    // Capture the count BEFORE the alias/configured augmentation below pushes extra rows into
    // `live`; otherwise configured entries would be reported as discovered ones.
    const liveModelCount = live.length;
    // Dated-release aliases + configured retention (compat allow-list, combo targets,
    // Vertex default). Cache without combo retention so a later gather re-applies the
    // current capture's retain set on read (warm-cache OCX-111 / #1308).
    // Azure hints depend on the admitted config root. Keep only upstream evidence in the
    // shared TTL/stale cache; every read reapplies metadata and retention for its own root.
    const rawCache = !!azureMetadata || captured.policy.reserveReasoningOutputHeadroom;
    const forCache = rawCache ? upstream : withConfiguredRetention(live, { retainComboTargets: false });
    const returned = withConfiguredRetention(rawCache ? live : forCache, { warnDrops: true });
    const droppedConfiguredIds = configured
      .map(model => model.id)
      .filter(id => !returned.some(model => model.id === id));
    if (returned.length === 0 && name !== OPENAI_API_PROVIDER_ID) {
      console.warn(
        `[opencodex] Provider model discovery for "${name}" returned an authoritative empty catalog; ${droppedConfiguredIds.length > 0 ? `dropping configured model ids: ${droppedConfiguredIds.join(", ")}` : "no models will be exposed"}.`,
      );
    }
    if (!maySendAnthropicDiscovery() || !isCurrentCacheGeneration()) {
      return observed(withConfiguredRetention(configured), "degraded");
    }
    if (!vertexResponseCurrent()) return observed(returned, "degraded", false);
    if (!canPublishDiscovery()) return supersededSuccess(returned);
    // The original caller can inspect its own rows, but a superseded revision
    // prevents a sync or arrival-policy writer from adopting a superseded result.
    if (!publishCache(forCache, catalogAuthority)) return supersededSuccess(returned);
    markProviderDiscoveryOk(name, liveModelCount, discoveryObservation);
    return observed(returned, "authoritative");
  } catch (error) {
    if (error instanceof ProviderOutboundSendCancelledError) {
      vertexResponseRevoked = !vertexResponseCurrent();
      return observed(withConfiguredRetention(failedDiscoveryConfigured), "degraded");
    }
    if (xaiOAuth) discoveryObservation ??= captureProviderDiscoveryObservation();
    if (error instanceof ProviderOutboundPolicyError) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "blocked" });
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" was blocked by destination policy: ${error.message} [urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return observed(models, "degraded");
    }
    const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "network" });
    if (shouldLog) {
      console.warn(
        `[opencodex] Provider model discovery for "${name}" threw ${error instanceof Error ? error.name : "unknown"} [urlClass=${urlClass}, fallback=${fallback}].`,
      );
    }
    return observed(models, "degraded");
  }
}

/** Preserve the provider-only API's default-enabled projection without widening cached evidence. */
export async function fetchProviderModels(
  name: string,
  prov: OcxProviderConfig,
  ttlMs: number,
  contextCap?: number,
): Promise<CatalogModel[]> {
  if (providerCapabilityError(name, prov)) return [];
  const captured = captureProviderGather(name, prov, refreshingModelsAuthResolver);
  return (await fetchProviderModelsWithAuth(
    captured,
    ttlMs,
    contextCap,
    refreshingModelsAuthResolver,
  )).models.map(model => withVisionSidecarInput(model, captured.provider));
}
