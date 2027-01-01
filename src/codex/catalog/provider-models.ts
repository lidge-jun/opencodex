import { fetchCopilotAutoModels, copilotPickerModels, copilotRequiresAuto } from "../../providers/github-copilot-auto";
import { resolveGithubCopilotTransport } from "../../providers/github-copilot-transport";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { isProviderApiKeyPaused } from "../../providers/api-key-pause";
import { isDeclaredEmbeddingModel } from "../../providers/embedding-models";
import { resolveProviderApiKey } from "../../providers/key-store";
import { getAccountSet } from "../../oauth/store";
import { readKiroAccountModels, kiroObservedContextWindow, refreshKiroRoster } from "../../providers/kiro-model-catalog";
import {
  clearProviderDiscoveryStatus,
  getFreshCached,
  getStaleCached,
  isModelsFetchCoolingDown,
  markModelsFetchFailure,
  markProviderDiscoveryFailed,
  markProviderDiscoveryOk,
} from "../model-cache";
import {
  getModelsOAuthAccessSnapshot,
  observeActiveOAuthAccessToken,
  resolveModelsAuthToken,
  type OAuthActiveTokenObservation,
} from "../../oauth";
import { mayResolveModelsOAuth } from "../../oauth/model-discovery-auth";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { isAzureModelMetadataDestination, refreshAzureModelMetadata } from "../../providers/azure-model-metadata";
import { effectiveGoogleMode, providerCapabilityError } from "../../providers/registry";
import { applyProviderContextCap } from "../../providers/context-cap";
import { type ProviderModelsApiItem } from "../../providers/model-discovery";
import {
  resolveObservedVertexDiscoveryAuth,
  resolveVertexDiscoveryAuth,
  vertexDiscoveryDeadline,
  type VertexDiscoveryAuth,
} from "../../providers/google-vertex-model-discovery";
import type { CatalogModel } from "./parsing";
import type {
  CapturedProviderGather,
  CatalogGatherProviderAuthOutcome,
  ModelsAuthResolution,
  ModelsAuthResolver,
} from "./gather-capture";
import { fetchM365CopilotCatalog } from "./m365-copilot-models";
import { applyProviderConfigHints, catalogHintsFromModelsApiItem, withVisionSidecarInput } from "./model-hints";
import { captureProviderGather } from "./gather-capture";
import { discoveredAcpInputModalities } from "./provider-input-modalities";
import type { OAuthAccessSnapshot } from "../../oauth";
import {
  captureDiscoveryPublication, configuredProviderModelIds, providerDiscoverySession,
  type DiscoverySession, type ProviderModelsResult,
} from "./discovery-session";
import { discoverCodeBuddy, discoverCursor, discoverDevin, discoverQoder, discoverZed } from "./account-discovery";
import { discoverHttpModels } from "./http-discovery";

export { configuredProviderModelIds } from "./discovery-session";

/** Observed Kiro ids advertised in the public catalog: plain ids that need no router decoding. */
const KIRO_PUBLISHABLE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Upper bound on observed Kiro ids added to the catalog across the whole roster. */
const KIRO_OBSERVED_CATALOG_MAX = 64;

export const refreshingModelsAuthResolver: ModelsAuthResolver = { kind: "refreshing" };

function oauthDiscoveryAuth(snapshot: OAuthAccessSnapshot, observed: boolean): ModelsAuthResolution {
  return {
    apiKey: snapshot.accessToken,
    observed,
    oauthAccountId: snapshot.accountId,
    oauthGeneration: snapshot.generation,
    ...(snapshot.workbuddy ? { workbuddy: snapshot.workbuddy } : {}),
    ...(snapshot.m365 ? { m365: snapshot.m365 } : {}),
    ...(snapshot.providerUserId ? { oauthProviderUserId: snapshot.providerUserId } : {}),
    ...(snapshot.apiBaseUrl ? { oauthApiBaseUrl: snapshot.apiBaseUrl } : {}),
    ...(snapshot.projectId ? { oauthProjectId: snapshot.projectId } : {}),
  };
}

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
      return oauthDiscoveryAuth(observation.snapshot, true);
    },
  };
}
const activeProviderDiscoveries = new Map<string, number>();

export function isProviderDiscoveryInFlight(name: string): boolean {
  return activeProviderDiscoveries.has(name);
}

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
  publication?: ReturnType<typeof captureDiscoveryPublication>,
): Promise<ProviderModelsResult> {
  const run = () => fetchProviderModelsUncached(captured, ttlMs, contextCap, resolveAuth, publication);
  if (captured.provider.authMode === "forward" || captured.provider.liveModels === false) return run();
  return withProviderDiscoveryInFlight(captured.name, run);
}

async function fetchProviderModelsUncached(
  captured: CapturedProviderGather,
  ttlMs: number,
  contextCap: number | undefined,
  resolveAuth: ModelsAuthResolver,
  publication = captureDiscoveryPublication(captured),
): Promise<ProviderModelsResult> {
  const { name, provider: prov, metadataConfigDir } = captured;
  const azureMetadata = isAzureModelMetadataDestination(prov.baseUrl);
  const { observed, isCurrentCacheGeneration } = publication;
  if (prov.authMode === "forward") return observed([], "authoritative"); // ChatGPT backend has no /models
  if (azureMetadata && isCurrentCacheGeneration()) await refreshAzureModelMetadata(prov.baseUrl, metadataConfigDir);
  const session = providerDiscoverySession(captured, ttlMs, contextCap, publication);
  const { configured } = session;
  if (!isCurrentCacheGeneration()) return observed(configured, "degraded", false);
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
    return name === "kiro"
      ? discoverKiro(session, liveKiro && resolveAuth.kind === "refreshing")
      : observed(configured, "authoritative");
  }
  if (prov.adapter === "cursor-acp") return discoverCursorAcp(session);
  if (prov.adapter === "agy-acp") return discoverAgyAcp(session);

  const vertexDeadline = effectiveGoogleMode(name, prov) === "vertex" ? vertexDiscoveryDeadline() : undefined;
  let vertexAuth: VertexDiscoveryAuth | undefined;
  const auth: ModelsAuthResolution = prov.authMode === "oauth" && !mayResolveModelsOAuth(name, prov)
    ? { apiKey: undefined, observed: resolveAuth.kind === "observed" }
    : captured.observedAuth ?? (resolveAuth.kind === "refreshing"
    ? prov.authMode === "oauth"
      ? await getModelsOAuthAccessSnapshot(name, prov)
        .then(snapshot => oauthDiscoveryAuth(snapshot, false))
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
  if ((prov.authMode === "oauth" && !apiKey) || isProviderApiKeyPaused(prov)) {
    return observed(configured, "degraded");
  }
  if (name === "github-copilot" && apiKey) return discoverCopilot(session, auth, apiKey);
  if (name === "zed" && prov.adapter === "zed") return discoverZed(session, auth);
  switch (prov.adapter) {
    case "codebuddy": return discoverCodeBuddy(session, apiKey);
    case "qoder": return discoverQoder(session, apiKey);
    case "devin": return discoverDevin(session, auth);
    case "cursor": return discoverCursor(session, apiKey);
  }
  return discoverHttpModels(session, auth, resolveAuth, azureMetadata, vertexDeadline, vertexAuth);
}

async function discoverKiro(session: DiscoverySession, probe: boolean): Promise<ProviderModelsResult> {
  const { name, prov, configuredIds, contextCap, ttlMs, hints, observed, canPublish, supersededSuccess, publishCache } = session;
  // Kiro has no OpenAI GET /models. Never discard shipped IDs on partial account coverage.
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
    const observedWindow = kiroObservedContextWindow(id);
    return { id, provider: name, ...hints(id),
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

async function discoverCursorAcp(session: DiscoverySession): Promise<ProviderModelsResult> {
  const { name, prov, ttlMs, configured, observed, claimPublication, publishCache, supersededSuccess } = session;
  const project = (rows: CatalogModel[]) => session.withConfiguredRetention(session.applyHints(rows));
  const fresh = getFreshCached(name, ttlMs);
  if (fresh) return observed(project(fresh), "authoritative");
  if (!isModelsFetchCoolingDown(name)) {
    const { discoverCursorAcpModels } = await import("../../adapters/cursor-acp/probe");
    const live = await discoverCursorAcpModels({ proxy: prov.proxy, noProxy: prov.noProxy, apiKey: prov.apiKey });
    if (live.ok) {
      const rows = live.models.map(model => ({ id: model.id, provider: name, ...discoveredAcpInputModalities(model) }));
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

async function discoverAgyAcp(session: DiscoverySession): Promise<ProviderModelsResult> {
  const { name, prov, ttlMs, configured, observed, claimPublication, publishCache, supersededSuccess } = session;
  const { metadataConfigDir } = session.captured;
  const project = (rows: CatalogModel[]) => session.withConfiguredRetention(session.applyHints(rows));
  const { agyCatalogSelection } = await import("../../adapters/agy-acp/profiles");
  const selection = agyCatalogSelection(metadataConfigDir);
  if (!selection) return observed(configured, "degraded");
  const { authority } = selection;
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
      const rows = live.models.map(model => ({
        id: model.id, provider: name, agyThoughtLevels: model.agyThoughtLevels, ...discoveredAcpInputModalities(model),
      }));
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

async function discoverCopilot(session: DiscoverySession, auth: ModelsAuthResolution, apiKey: string): Promise<ProviderModelsResult> {
  const { name, prov, captured, ttlMs, contextCap, configured, observed, isCurrentCacheGeneration,
    withConfiguredRetention, claimPublication, supersededSuccess } = session;
  const { metadataModelIdCaseFold } = captured;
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
