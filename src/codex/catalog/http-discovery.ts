import { isXaiGrokOAuth, readXaiLegacyPrivacyError, XAI_LEGACY_PRIVACY_MESSAGE } from "../../providers/xai-privacy-mode";
import { isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { getConfigDir } from "../../config";
import { isDeclaredEmbeddingModel } from "../../providers/embedding-models";
import { captureOAuthAccountSelection, credentialGeneration, getAccountCredentialWithStatus } from "../../oauth/store";
import {
  captureProviderDiscoveryObservation,
  getFreshCached,
  getProviderDiscoveryStatus,
  getStaleCached,
  isModelsFetchCoolingDown,
  isProviderDiscoveryObservationCurrent,
  markModelsFetchFailure,
  markProviderDiscoveryFailed,
  markProviderDiscoveryOk,
  shouldLogDiscoveryFailure,
  type ProviderModelDiscoveryFailure,
  type ProviderModelDiscoveryWarningCondition,
} from "../model-cache";
import { rememberedLiveModelRows, rememberLiveModelRows } from "../live-model-rows";
import { mayResolveModelsOAuth } from "../../oauth/model-discovery-auth";
import { effectiveGoogleMode } from "../../providers/registry";
import {
  discoveredAntigravityDefaultEffort,
  parseAntigravityAvailableModels,
  registerAntigravityDiscoveredWireModels,
} from "../../providers/antigravity-models";
import {
  captureAntigravityModelObservation,
  recordAntigravityAccountRoster,
} from "../../providers/antigravity-account-roster";
import { antigravityActiveAccountCurrent, discoverAntigravitySiblings } from "./antigravity-discovery";
import { OPENAI_API_PROVIDER_ID } from "../../providers/openai-tiers";
import {
  ProviderOutboundPolicyError,
  ProviderOutboundSendCancelledError,
  providerOutboundGet,
  providerOutboundPost,
  providerRedirectError,
} from "../../lib/provider-outbound";
import { invalidModelDiscoveryHint, shouldWarnSkippedModelRows } from "../../providers/model-discovery-diagnostic";
import {
  extractProviderModelItems,
  isRegistryModelDiscoveryUrl,
  readBoundedDiscoveryJson,
  type ModelDiscoveryResponseFailure,
} from "../../providers/model-discovery";
import {
  collectVertexPublisherModelPages,
  countDiscoveryResponseBytes,
  extractGoogleNativeModelItems,
  vertexDiscoveryAuthIsCurrent,
  type VertexDiscoveryAuth,
} from "../../providers/google-vertex-model-discovery";
import { applyConfiguredHeadersLast, fetchOllamaShowEnrichment, ollamaShowEnrichable } from "../../providers/ollama-show";
import { resolveProviderHeaders } from "../../providers/provider-header-resolve";
import { isOpenAiResponsesCatalogModel } from "./parsing";
import type { CatalogModel } from "./parsing";
import type { ModelsAuthResolution, ModelsAuthResolver } from "./gather-capture";
import { workBuddyCatalogIdentity } from "../../providers/workbuddy";
import { kimiCatalogAuthority } from "../../providers/kimi-catalog-authority";
import { boundedOwnedBy, catalogHintsFromModelsApiItem } from "./model-hints";
import { shouldExposeProviderModel } from "./model-visibility";
import { captureModelsRequest, materializeCapturedHeaders } from "./gather-capture";
import type { DiscoverySession, ProviderModelsResult } from "./discovery-session";

function prepareDiscoveryRequest(
  session: DiscoverySession,
  auth: ModelsAuthResolution,
  resolveAuth: ModelsAuthResolver,
  vertexDeadline: AbortSignal | undefined,
  vertexAuth: VertexDiscoveryAuth | undefined,
) {
  const { name, prov, configured, seedVertexDefault, captured, ttlMs, anthropicSelection,
    withConfiguredRetention, observed, claimPublication, isCurrentCacheGeneration, applyHints } = session;
  const { apiKey } = auth;
  const vertexSendGuard = vertexDeadline !== undefined && prov.authMode !== "oauth";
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
  // compatible provider's live /models request fails. Static providers already seed
  // their default selector above when no explicit model list exists.
  const failedDiscoveryConfigured = configured.length > 0 || !prov.defaultModel || prov.adapter !== "anthropic"
    ? configured
    : [{ id: prov.defaultModel, provider: name, ...session.hints(prov.defaultModel) }];
  const vertexDefaultSeed = seedVertexDefault ? configured[0] : undefined;
  const withVertexDefaultSeed = (models: CatalogModel[]): CatalogModel[] => (
    vertexDefaultSeed && !models.some(model => model.id === vertexDefaultSeed.id)
      ? [...models, vertexDefaultSeed]
      : models
  );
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
  const rowsDestination = () => catalogAuthority === undefined && !cloudCodeAssist
    ? session.currentRowsDestination(auth.oauthAccountId) : undefined;
  const discoveryFallbackRows = (failure?: ProviderModelDiscoveryFailure): { models: CatalogModel[]; fallback: "stale" | "configured" } => {
    const stale = getStaleCached(name, catalogAuthority);
    if (stale) return { models: withConfiguredRetention(withVertexDefaultSeed(applyHints(stale))), fallback: "stale" };
    const allowSaved = failure && (failure.reason === "network" || failure.reason === "invalid_response" || failure.reason === "response_too_large"
      || failure.httpStatus === 408 || failure.httpStatus === 429 || (failure.httpStatus ?? 0) >= 500);
    const saved = allowSaved ? rememberedLiveModelRows(name, rowsDestination()) : null;
    if (!saved) return { models: withConfiguredRetention(failedDiscoveryConfigured), fallback: "configured" };
    // Resolve dated aliases from the reported rows before a bare configured id can mask them.
    const savedById = new Map(withConfiguredRetention(applyHints(saved)).map(row => [row.id, row]));
    const configuredRows = failedDiscoveryConfigured.map(row => savedById.get(row.id) ?? row);
    for (const row of configuredRows) savedById.delete(row.id);
    return { models: [...configuredRows, ...savedById.values()], fallback: "stale" };
  };
  const fresh = getFreshCached(name, ttlMs, Date.now(), catalogAuthority);
  if (fresh) return observed(withConfiguredRetention(withVertexDefaultSeed(applyHints(fresh))), "authoritative");
  if (isModelsFetchCoolingDown(name, undefined, undefined, catalogAuthority)) {
    const status = session.canPublish() ? getProviderDiscoveryStatus(name) : undefined;
    return observed(discoveryFallbackRows(status?.status === "failed" ? status : undefined).models, "degraded");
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
  // Ollama inference applies configured headers last. Discovery and enrichment must use the same authority.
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
  const observation = {
    capture() { if (xaiOAuth) discoveryObservation ??= captureProviderDiscoveryObservation(); },
    accept(count: number) { markProviderDiscoveryOk(name, count, discoveryObservation); },
  };
  let vertexResponseRevoked = false;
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
    // suppress an identical repeated failure. The failure stays observable via the
    // discovery-status API regardless.
    if (!canPublishDiscovery() || !claimPublication()) return { ...discoveryFallbackRows(), shouldLog: false };
    const shouldLog = shouldLogDiscoveryFailure(name, failure, warningCondition);
    markModelsFetchFailure(name, undefined, catalogAuthority);
    markProviderDiscoveryFailed(name, failure, warningCondition, discoveryObservation);
    return { ...discoveryFallbackRows(failure), shouldLog };
  };
  const degraded = (models: CatalogModel[]) => observed(models, "degraded", vertexResponseRevoked ? false : undefined);
  const cancelled = () => {
    vertexResponseRevoked = !vertexResponseCurrent();
    return degraded(withConfiguredRetention(failedDiscoveryConfigured));
  };
  // Only a registry-owned final URL permits fake-IP DNS interception. An OAuth name alone proves no destination.
  const outboundDependencies = (requestUrl: string) => ({ isCanonicalUrl: isRegistryModelDiscoveryUrl,
    beforeSend: () => maySendAnthropicDiscovery()
      && (!vertexSendGuard || (vertexAuth !== undefined && vertexDiscoveryAuthIsCurrent(prov, vertexAuth, headers, requestUrl))) });
  return {
    request, url, headers, urlClass, cloudCodeAssist, project, xaiOAuth, catalogAuthority, observation,
    failedDiscoveryFallback, failedDiscoveryConfigured, degraded, cancelled, outboundDependencies,
    maySendAnthropicDiscovery, vertexResponseCurrent, canPublishDiscovery, rowsDestination,
  };
}

type DiscoveryRequest = Exclude<ReturnType<typeof prepareDiscoveryRequest>, ProviderModelsResult>;

async function publishAntigravity(
  session: DiscoverySession,
  auth: ModelsAuthResolution,
  resolveAuth: ModelsAuthResolver,
  azureMetadata: boolean,
  { request, catalogAuthority }: DiscoveryRequest,
  antigravity: NonNullable<ReturnType<typeof parseAntigravityAvailableModels>>,
  antigravityObservation: ReturnType<typeof captureAntigravityModelObservation> | undefined,
): Promise<ProviderModelsResult> {
  const { name, prov, configured, cacheGeneration, isCurrentCacheGeneration, canPublish, publishCache,
    withConfiguredRetention, observed, supersededSuccess } = session;
  const { discovery, metadataConfigDir } = session.captured;
  const { apiKey } = auth;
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
  const live = session.applyHints(upstream);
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

async function publishListing(
  session: DiscoverySession,
  prepared: DiscoveryRequest,
  azureMetadata: boolean,
  res: Response,
  contentType: string,
  value: unknown,
  vertexFirstPage: ReturnType<typeof countDiscoveryResponseBytes> | undefined,
  vertexDeadline: AbortSignal | undefined,
): Promise<ProviderModelsResult> {
  const { name, prov, configured, captured, observed, isCurrentCacheGeneration,
    withConfiguredRetention, publishCache, supersededSuccess } = session;
  const { discovery } = captured;
  const { headers, url, urlClass, request, outboundDependencies, failedDiscoveryFallback, degraded,
    maySendAnthropicDiscovery, vertexResponseCurrent, canPublishDiscovery, catalogAuthority, observation } = prepared;
  const listing = effectiveGoogleMode(name, prov) === "vertex"
    ? await collectVertexPublisherModelPages(url, value,
      { ...discovery, firstPageBytes: vertexFirstPage?.bytes(), signal: vertexDeadline },
      (pageUrl, signal) => providerOutboundGet(name, prov, pageUrl, { headers, signal }, outboundDependencies(pageUrl)))
    : { ok: true as const, value: value };
  if (!listing.ok) {
    const { models, fallback, shouldLog } = failedDiscoveryFallback(listing.httpStatus === undefined
      ? { reason: listing.responseTooLarge ? "response_too_large" : "invalid_response" }
      : { reason: "http", httpStatus: listing.httpStatus });
    if (shouldLog) {
      console.warn(
        `[opencodex] Provider model discovery for "${name}" returned an incomplete paginated listing (${listing.diagnostic}) [status=${listing.httpStatus ?? res.status}, contentType=${contentType}, urlClass=${urlClass}, fallback=${fallback}].`,
      );
    }
    return degraded(models);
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
    return degraded(models);
  }
  // The operator opted into skipping invalid rows: say how many, once, never which.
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
  const live = session.applyHints(upstream);
  // Capture the count BEFORE the alias/configured augmentation below pushes extra rows into
  // `live`; otherwise configured entries would be reported as discovered ones.
  const liveModelCount = live.length;
  // Cache without combo retention so each gather applies its own targets.
  // Azure metadata and output headroom require the original upstream rows.
  const rawCache = discovery.profile !== undefined || !!azureMetadata || captured.policy.reserveReasoningOutputHeadroom;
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
  rememberLiveModelRows(name, prepared.rowsDestination(), upstream, captured.metadataConfigDir);
  observation.accept(liveModelCount);
  return observed(returned, "authoritative");
}

export async function discoverHttpModels(
  session: DiscoverySession,
  auth: ModelsAuthResolution,
  resolveAuth: ModelsAuthResolver,
  azureMetadata: boolean,
  vertexDeadline: AbortSignal | undefined,
  vertexAuth: VertexDiscoveryAuth | undefined,
): Promise<ProviderModelsResult> {
  const prepared = prepareDiscoveryRequest(session, auth, resolveAuth, vertexDeadline, vertexAuth);
  if ("outcome" in prepared) return prepared;
  const { name, prov, withConfiguredRetention, observed } = session;
  const { discovery } = session.captured;
  const { request, url, headers, urlClass, cloudCodeAssist, project, xaiOAuth, observation,
    failedDiscoveryFallback, failedDiscoveryConfigured, degraded, cancelled, outboundDependencies,
    maySendAnthropicDiscovery } = prepared;
  try {
    if (!maySendAnthropicDiscovery()) return observed(withConfiguredRetention(failedDiscoveryConfigured), "degraded");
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
    observation.capture();
    const redirectError = await providerRedirectError(res, url);
    if (redirectError) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "http", httpStatus: res.status });
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" ${redirectError} [urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return degraded(models);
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
      return degraded(models);
    }

    const contentType = (
      res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "missing"
    ).slice(0, 80);
    const vertexFirstPage = vertexDeadline ? countDiscoveryResponseBytes(res) : undefined;
    const bounded = await readBoundedDiscoveryJson(vertexFirstPage?.response ?? res, discovery.maxResponseBytes);
    if (!bounded.ok) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: bounded.reason === "response_too_large" ? "response_too_large" : "invalid_response" });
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
      return degraded(models);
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
      return degraded(models);
    }
    if (antigravity) {
      return await publishAntigravity(session, auth, resolveAuth, azureMetadata, prepared, antigravity, antigravityObservation);
    }
    return await publishListing(session, prepared, azureMetadata, res, contentType, bounded.value, vertexFirstPage, vertexDeadline);
  } catch (error) {
    if (error instanceof ProviderOutboundSendCancelledError) return cancelled();
    observation.capture();
    if (error instanceof ProviderOutboundPolicyError) {
      const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "blocked" });
      if (shouldLog) {
        console.warn(
          `[opencodex] Provider model discovery for "${name}" was blocked by destination policy: ${error.message} [urlClass=${urlClass}, fallback=${fallback}].`,
        );
      }
      return degraded(models);
    }
    const { models, fallback, shouldLog } = failedDiscoveryFallback({ reason: "network" });
    if (shouldLog) {
      console.warn(
        `[opencodex] Provider model discovery for "${name}" threw ${error instanceof Error ? error.name : "unknown"} [urlClass=${urlClass}, fallback=${fallback}].`,
      );
    }
    return degraded(models);
  }
}
