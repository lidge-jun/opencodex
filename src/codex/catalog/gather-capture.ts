import { effectiveProviderAliasDecision } from "../../providers/default-aliases";
import { randomBytes } from "node:crypto";
import { getConfigDir } from "../../config";
import { buildModelsRequest, getOAuthCredentialApiBaseUrl, type OAuthActiveTokenObservation } from "../../oauth";
import { getAccountSet } from "../../oauth/store";
import { mayResolveModelsOAuth } from "../../oauth/model-discovery-auth";
import {
  buildVertexProviderModelsRequest,
  captureVertexDiscoveryCredentialIdentity,
} from "../../providers/google-vertex-model-discovery";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { copyCapabilityOrigins } from "../../providers/reasoning-capabilities";
import { enrichProviderFromRegistry, shouldCaseFoldMetadataModelId } from "../../providers/derive";
import { applyRegistryCapabilitySeedFill, captureCatalogModelPolicy, captureUserReasoningLists } from "./model-hints";
import { captureFastPolicyAuthority } from "../../providers/service-tier";
import type { FastPolicyAuthority } from "../../providers/fastwire";
import {
  effectiveGoogleMode,
  getProviderRegistryEntry,
  providerCapabilityError,
  providerMatchesRegistryTransport,
  registryEntryForProviderDestination,
} from "../../providers/registry";
import {
  isCanonicalOpenAiForwardProvider,
  OPENAI_API_PROVIDER_ID,
  OPENAI_CODEX_PROVIDER_ID,
} from "../../providers/openai-tiers";
import { resolveProviderModelDiscovery, type ResolvedProviderModelDiscovery } from "../../providers/model-discovery";
import type {
  CatalogDiscoveryPolicyField,
  CatalogProviderDiscoveryPolicySnapshot,
  CatalogTrustedOpenAiApiPolicySnapshot,
} from "../convergence-types";
import { configuredComboTargetModelsByProvider } from "./combo-member";
import { resolveModelPolicy } from "../../providers/resolved-model-policy";
import { keyedGatherIdentity } from "./gather-identity";

export { createCatalogGatherAuthorityIdentity, keyedGatherBytesIdentity, gatherFlightKey } from "./gather-identity";

export interface CatalogGatherProviderAuthOutcome {
  readonly provider: string;
  readonly state: OAuthActiveTokenObservation["kind"];
}

export interface CatalogGatherProviderModelOutcome {
  readonly provider: string;
  readonly state: "authoritative" | "degraded";
}
export interface ModelsAuthResolution {
  readonly m365?: import("../../oauth/types").M365CopilotWebSession;
  readonly workbuddy?: import("../../oauth/types").WorkBuddyOAuthMetadata;
  readonly apiKey: string | undefined;
  readonly observed: boolean;
  readonly oauthAccountId?: string;
  /** Upstream user id carried by the OAuth snapshot (Zed); distinct from the store slot id. */
  readonly oauthProviderUserId?: string;
  readonly oauthGeneration?: string;
  readonly oauthApiBaseUrl?: string;
  readonly oauthProjectId?: string;
  /** Vertex discovery credential bound to its authority (passive gathers). */
  readonly vertexAuth?: import("../../providers/google-vertex-model-discovery").VertexDiscoveryAuth;
}

export type ModelsAuthResolver =
  | { readonly kind: "refreshing" }
  | {
      readonly kind: "observed";
      readonly resolve: (name: string, provider: OcxProviderConfig) => ModelsAuthResolution;
    };

export type ModelsAuthResolverFactory = (
  outcomes: CatalogGatherProviderAuthOutcome[],
) => ModelsAuthResolver;

export interface CapturedModelsRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headersWithoutCredential: Readonly<Record<string, string>>;
  readonly headersWithCredential: Readonly<Record<string, string>>;
}

export interface CapturedProviderGather {
  /** Public metadata reads and refreshes stay bound to this admission root. */
  readonly metadataConfigDir: string;
  readonly name: string;
  readonly provider: OcxProviderConfig;
  readonly discovery: ResolvedProviderModelDiscovery;
  readonly policy: CatalogProviderDiscoveryPolicySnapshot;
  readonly request: CapturedModelsRequest;
  readonly fastPolicyAuthority: FastPolicyAuthority;
  readonly metadataModelIdCaseFold: boolean;
  readonly effectiveAlias?: string | null;
  readonly observedAuth?: ModelsAuthResolution;
  /**
   * The active OAuth account a refreshing capture was taken under. It is part of the
   * flight's auth identity, so a caller on another account never joins a pending
   * discovery started for this one, even when both accounts share an API host.
   */
  readonly refreshingOAuthAccountId?: string;
  /**
   * Configured model ids this provider must keep even when live discovery omits
   * them — combo targets that are also listed in providers.*.models (OCX-111).
   * Combo-only ids (not in models[]) stay out of the public catalog and are
   * synthesized for combo derivation instead (#1305).
   */
  readonly retainConfiguredModelIds?: ReadonlySet<string>;
}

export interface GatherFlightCapture {
  readonly discoveryPolicyIdentity: string;
  readonly authIdentity: string;
  readonly providerGraphIdentity: string;
  readonly discoveryPolicySnapshots: readonly CatalogProviderDiscoveryPolicySnapshot[];
  readonly providers: readonly CapturedProviderGather[];
  readonly authResolver: ModelsAuthResolver;
  readonly providerAuthOutcomes: readonly CatalogGatherProviderAuthOutcome[];
  readonly openAiApiPolicy: CatalogTrustedOpenAiApiPolicySnapshot;
}
export function withCanonicalOpenAiForwardAuthDefault(
  name: string,
  provider: OcxProviderConfig,
): OcxProviderConfig {
  if (name !== OPENAI_CODEX_PROVIDER_ID || provider.authMode !== undefined) return provider;
  const candidate = { ...provider, authMode: "forward" as const };
  return isCanonicalOpenAiForwardProvider(candidate) ? candidate : provider;
}

const REQUEST_CREDENTIAL_SENTINEL = `ocx-catalog-credential-${randomBytes(16).toString("hex")}`;

function detachedClone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => detachedClone(item)) as T;
  if (value && typeof value === "object") {
    const clone: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      clone[key] = detachedClone((value as Record<string, unknown>)[key]);
    }
    return clone as T;
  }
  return value;
}

function recursivelyFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value as Record<string, unknown>)) recursivelyFreeze(nested);
  return Object.freeze(value);
}

function detachedFrozen<T>(value: T): T {
  return recursivelyFreeze(detachedClone(value));
}

function capturedField<T extends object, K extends keyof T>(
  value: T | undefined,
  key: K,
): CatalogDiscoveryPolicyField<T[K]> {
  if (!value || !Object.hasOwn(value, key)) return Object.freeze({ state: "absent" });
  return detachedFrozen({ state: "present" as const, value: value[key] });
}

export function captureTrustedOpenAiApiPolicy(
  name: string,
  registryTransportMatch: boolean,
): CatalogTrustedOpenAiApiPolicySnapshot {
  if (name !== OPENAI_API_PROVIDER_ID) return Object.freeze({ state: "unused" });
  if (!registryTransportMatch) return Object.freeze({ state: "transport-mismatch" });
  const entry = getProviderRegistryEntry(name);
  if (!entry?.models) return Object.freeze({ state: "registry-models-absent" });
  return detachedFrozen({
    state: "captured" as const,
    models: entry.models,
    ...(entry.modelContextWindows ? { modelContextWindows: entry.modelContextWindows } : {}),
    ...(entry.modelMaxInputTokens ? { modelMaxInputTokens: entry.modelMaxInputTokens } : {}),
    ...(entry.modelMaxOutputTokens ? { modelMaxOutputTokens: entry.modelMaxOutputTokens } : {}),
    ...(entry.virtualModels ? { virtualModels: entry.virtualModels } : {}),
    ...(entry.modelInputModalities ? { modelInputModalities: entry.modelInputModalities } : {}),
    ...(entry.modelReasoningEfforts ? { modelReasoningEfforts: entry.modelReasoningEfforts } : {}),
  });
}

/** Capture credential-free and sentinel-bearing model discovery requests for flight deduplication. */
export function captureModelsRequest(
  name: string,
  provider: OcxProviderConfig,
  oauthApiBaseUrl: string | undefined,
  workbuddy?: import("../../oauth/types").WorkBuddyOAuthMetadata,
): CapturedModelsRequest {
  const observed = { oauthApiBaseUrl, workbuddy };
  const withoutCredential = buildVertexProviderModelsRequest(name, provider, undefined)
    ?? buildModelsRequest(provider, undefined, name, observed);
  const withCredential = buildVertexProviderModelsRequest(name, provider, REQUEST_CREDENTIAL_SENTINEL)
    ?? buildModelsRequest(provider, REQUEST_CREDENTIAL_SENTINEL, name, observed);
  const method = withoutCredential.method ?? "GET";
  if (withoutCredential.url !== withCredential.url || method !== (withCredential.method ?? "GET")) {
    throw new TypeError(`Provider model discovery URL for ${name} depends on credential bytes.`);
  }
  return detachedFrozen({
    method,
    url: withoutCredential.url,
    headersWithoutCredential: withoutCredential.headers,
    headersWithCredential: withCredential.headers,
  });
}
export function captureProviderGather(
  name: string,
  configured: OcxProviderConfig,
  authResolver: ModelsAuthResolver,
  retainConfiguredModelIds?: ReadonlySet<string>,
  config?: Pick<OcxConfig, "providers">,
): CapturedProviderGather {
  const metadataConfigDir = getConfigDir();
  const enriched = detachedClone(withCanonicalOpenAiForwardAuthDefault(name, configured));
  copyCapabilityOrigins(configured.modelCapabilities, enriched.modelCapabilities);
  // Bound seed windows while the clone still distinguishes operator settings from defaults.
  applyRegistryCapabilitySeedFill(name, enriched);
  enrichProviderFromRegistry(name, enriched);
  const registryTransportMatch = providerMatchesRegistryTransport(name, enriched);
  const registryEntry = registryTransportMatch ? getProviderRegistryEntry(name) : undefined;
  const staticProvider = resolveModelPolicy({
    providerName: name,
    modelId: enriched.defaultModel ?? "__catalog_capture__",
    provider: enriched,
    registryEntry,
    transportMatchedRegistry: registryTransportMatch,
    ...(enriched.authMode ? { effectiveAuth: { authMode: enriched.authMode } } : {}),
  }).provider;
  for (const key of [
    "modelContextWindows", "modelInputModalities", "modelMaxInputTokens", "modelMaxOutputTokens",
    "modelReasoningEfforts", "modelSupportsReasoningSummaries",
    "modelSupportsVerbosity", "modelSupportsServiceTier",
  ] as const) {
    if (staticProvider[key] !== undefined) enriched[key] = detachedClone(staticProvider[key]) as never;
  }
  // A present modelDefaultReasoningEfforts object is a whole-map catalog authority, including
  // explicit {}. enrichProviderFromRegistry already preserves/fills that contract; replacing it
  // with the resolver's per-key registry fill would turn "no configured default" into a seed default.
  const provider = recursivelyFreeze(enriched);
  captureCatalogModelPolicy(name, provider);
  captureUserReasoningLists(provider, configured, (getProviderRegistryEntry(name) ?? registryEntryForProviderDestination(configured))?.id ?? name);
  const fastPolicyAuthority = captureFastPolicyAuthority(
    name,
    provider,
    registryTransportMatch,
    configured,
  );
  const metadataModelIdCaseFold = shouldCaseFoldMetadataModelId(name);
  const observedAuth = authResolver.kind === "observed"
    && provider.authMode !== "forward"
    && provider.liveModels !== false
    ? authResolver.resolve(name, provider)
    : undefined;
  // A refreshing capture carries the stored origin so accounts on different hosts keep separate
  // flights. Host-scoped auth rebuilds its request; B retains its configured captured target. Observed capture never
  // reads the live store.
  const oauthApiBaseUrl = observedAuth
    ? observedAuth.oauthApiBaseUrl
    : authResolver.kind === "refreshing" && provider.authMode === "oauth" && mayResolveModelsOAuth(name, provider)
      ? getOAuthCredentialApiBaseUrl(name)
      : undefined;
  const request = captureModelsRequest(name, provider, oauthApiBaseUrl, observedAuth?.workbuddy);
  const refreshingOAuthAccountId = !observedAuth && authResolver.kind === "refreshing" && provider.authMode === "oauth" && mayResolveModelsOAuth(name, provider)
    ? getAccountSet(name)?.activeAccountId
    : undefined;
  const resolved = resolveProviderModelDiscovery(name, provider);
  const discovery = detachedFrozen({
    ...(resolved.spec ? { spec: resolved.spec } : {}),
    maxResponseBytes: resolved.maxResponseBytes,
    maxModels: resolved.maxModels,
    ...(resolved.skipInvalidRows ? { skipInvalidRows: true as const } : {}),
  });
  const trustedOpenAiApi = captureTrustedOpenAiApiPolicy(name, registryTransportMatch);
  const policy = detachedFrozen({
    provider: name,
    registryTransportMatch,
    reserveReasoningOutputHeadroom: registryEntryForProviderDestination(provider)?.reserveReasoningOutputHeadroom === true,
    location: {
      spec: discovery.spec ? "present" as const : "absent" as const,
      url: capturedField(discovery.spec, "url"),
      path: capturedField(discovery.spec, "path"),
      query: capturedField(discovery.spec, "query"),
    },
    finalMethod: request.method,
    finalUrl: request.url,
    filter: capturedField(discovery.spec, "filter"),
    preferFirst: capturedField(discovery.spec, "preferFirst"),
    maxResponseBytes: discovery.maxResponseBytes,
    maxModels: discovery.maxModels,
    skipInvalidRows: discovery.skipInvalidRows === true,
    trustedOpenAiApi,
  });
  const effectiveAlias = effectiveProviderAliasDecision(name, configured, config);
  return Object.freeze({
    name,
    metadataConfigDir,
    provider,
    discovery,
    policy,
    request,
    fastPolicyAuthority,
    metadataModelIdCaseFold,
    effectiveAlias,
    ...(observedAuth ? { observedAuth: Object.freeze({ ...observedAuth }) } : {}),
    ...(refreshingOAuthAccountId ? { refreshingOAuthAccountId } : {}),
    ...(retainConfiguredModelIds && retainConfiguredModelIds.size > 0
      ? { retainConfiguredModelIds }
      : {}),
  });
}
export function captureGatherFlight(
  config: OcxConfig,
  createAuthResolver: ModelsAuthResolverFactory,
  onlyProvider?: string,
): GatherFlightCapture {
  const providerAuthOutcomes: CatalogGatherProviderAuthOutcome[] = [];
  const authResolver = createAuthResolver(providerAuthOutcomes);
  const comboTargetsByProvider = configuredComboTargetModelsByProvider(config);
  const providers = Object.entries(config.providers)
    // A decision service (canonical TypeSafe or a self-hosted `jev-decision` row) owns no model
    // transport: never probe its endpoint for /models and never publish its model id as routable.
    .filter(([name, provider]) => provider.disabled !== true && provider.adapter !== "jev-decision" && !providerCapabilityError(name, provider)
      && (onlyProvider === undefined || name === onlyProvider))
    .map(([name, provider]) => captureProviderGather(
      name,
      provider,
      authResolver,
      comboTargetsByProvider.get(name),
      config,
    ));
  const discoveryPolicySnapshots = Object.freeze(providers.map(provider => provider.policy));
  return Object.freeze({
    discoveryPolicyIdentity: keyedGatherIdentity("catalog-discovery-policy-v1", discoveryPolicySnapshots),
    // Credentials are hashed under the same unexported per-process key, never
    // stored or compared in the clear: this value can reach a map key and must
    // not disclose a token. The final headers are included because a static
    // header can carry authority just as an `apiKey` can.
    authIdentity: keyedGatherIdentity("catalog-gather-auth-v1", providers.map(provider => ({
      name: provider.name,
      authMode: provider.provider.authMode ?? null,
      liveModels: provider.provider.liveModels ?? null,
      credential: provider.provider.apiKey ?? null,
      observedAuth: provider.observedAuth ?? null,
      // Vertex credential incarnations can change with identical config and API-key bytes.
      vertexCredentialIdentity: onlyProvider === undefined && provider.provider.authMode !== "forward"
        && provider.provider.authMode !== "oauth" && provider.provider.liveModels !== false
        && effectiveGoogleMode(provider.name, provider.provider) === "vertex"
        ? captureVertexDiscoveryCredentialIdentity(provider.provider, authResolver.kind === "refreshing")
        : undefined,
      oauthAccount: provider.refreshingOAuthAccountId ?? null,
      headers: provider.request.headersWithCredential,
      url: provider.request.url,
    }))),
    providerGraphIdentity: keyedGatherIdentity("catalog-gather-provider-graph-v1",
      providers.map(provider => ({
        name: provider.name,
        effectiveAlias: provider.effectiveAlias,
        metadataConfigDir: provider.metadataConfigDir,
        // `fetch` is a caller-owned transport executor, not admitted state: the
        // outbound transport honors it so a caller can supply its own HTTP path.
        // It is the one member of a provider row that is legitimately a function,
        // so it is dropped here rather than allowed to break every encode.
        provider: omitProviderTransportExecutor(provider.provider),
        fastPolicyAuthority: provider.fastPolicyAuthority,
        // Combo retention is capture-time state, not a provider-row field. Two
        // gathers that share providers but differ in combo targets must not join.
        retainConfiguredModelIds: [...(provider.retainConfiguredModelIds ?? [])].sort(),
      }))),
    discoveryPolicySnapshots,
    providers: Object.freeze(providers),
    authResolver,
    providerAuthOutcomes: Object.freeze([...providerAuthOutcomes]),
    openAiApiPolicy: providers.find(provider => provider.name === OPENAI_API_PROVIDER_ID)?.policy.trustedOpenAiApi
      ?? Object.freeze({ state: "unused" as const }),
  });
}

/**
 * Drop the caller-owned transport executor before hashing a provider row.
 *
 * Fails closed on anything ELSE that cannot be encoded: the point of hashing the
 * whole row is that no field escapes the comparison, so a second function member
 * must surface as an encode error rather than being quietly skipped here.
 */
function omitProviderTransportExecutor(provider: OcxProviderConfig): Record<string, unknown> {
  const entries = Object.entries(provider).filter(([key]) => key !== "fetch");
  return Object.fromEntries(entries);
}

export function materializeCapturedHeaders(
  request: CapturedModelsRequest,
  apiKey: string | undefined,
): Record<string, string> {
  const source = apiKey ? request.headersWithCredential : request.headersWithoutCredential;
  return Object.fromEntries(Object.entries(source).map(([name, value]) => [
    name,
    apiKey ? value.split(REQUEST_CREDENTIAL_SENTINEL).join(apiKey) : value,
  ]));
}
