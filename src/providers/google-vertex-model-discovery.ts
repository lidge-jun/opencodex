import { getModelMetadata, getModelMetadataCaseInsensitive } from "../generated/model-metadata";
import {
  bindVertexRequestAuthority,
  GCP_CREDENTIAL_MARKER_PREFIX,
  gcpCredentialMarkerAccount,
  getVertexAccessTokenWithAuthority,
  observeVertexAdcGeneration,
  vertexRequestAuthorityIsCurrent,
} from "../lib/gcp-adc";
import type { OcxProviderConfig } from "../types";
import { resolveProviderApiKey } from "./api-key-resolve";
import { googleVertexLocationConfigError } from "./google-vertex-location";
import { captureVertexAmbientKey } from "./vertex-environment-authority";
import { extractGoogleAiStudioModelItems } from "./google-ai-studio-model-discovery";
import {
  extractModelEnvelopeRows,
  isValidModelDiscoveryModelId,
  readBoundedDiscoveryJson,
  resolveProviderModelDiscoveryUrl,
  type ProviderModelItemsResult,
  type ProviderModelsApiItem,
} from "./model-discovery";
import { MODEL_DISCOVERY_MAX_MODELS, MODEL_DISCOVERY_MAX_RESPONSE_BYTES } from "./model-discovery-limits";
import {
  effectiveGoogleMode,
  getProviderRegistryEntry,
  mergeRegistryStaticHeaders,
  providerMatchesRegistryTransport,
  registryEntryForProviderDestination,
} from "./registry";
import { resolveProviderTransport } from "./xai-transport";
import { resolveProviderHeaders } from "./provider-header-resolve";

const VERTEX_PUBLISHER_MODEL_PREFIX = "publishers/google/models/";
const VERTEX_GENERATIVE_MODEL_ID = /^(?:gemini|gemma)-/i;
const VERTEX_NON_CHAT_SKU = /(?:^|-)embedding(?:-|$)|-tts(?:-|$)|-transcribe(?:-|$)|(?:^|-)live(?:-|$)/i;
const VERTEX_TRAILING_API_VERSION = /\/v1(?:beta1?)?$/i;

/** The same Google authorities inference constructs; a base URL never grants credential access. */
function vertexDiscoveryOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return undefined;
    const host = "aiplatform.googleapis.com";
    if (url.hostname === host) return url.origin;
    const suffix = `-${host}`;
    if (url.hostname.endsWith(suffix)
      && googleVertexLocationConfigError(url.hostname.slice(0, -suffix.length)) === null) return url.origin;
  } catch {
    // An invalid destination is unavailable discovery, without resolving a credential.
  }
  return undefined;
}

/** Time budget for one Vertex discovery: ADC token resolution, then every follow-up page. */
const VERTEX_DISCOVERY_TIMEOUT_MS = 8_000;
/** Request ceiling for one listing, first page included (pageSize=300, so 1,500 rows). */
export const VERTEX_DISCOVERY_MAX_PAGES = 5;
const VERTEX_PAGE_TOKEN_MAX_LENGTH = 4_096;

/** Vertex SKUs whose model card lists function calling as "Not supported". */
const VERTEX_NO_FUNCTION_CALLING_MODELS = new Set([
  "gemini-3.1-flash-lite-image",
  "gemini-3.1-flash-image",
  "gemini-3-pro-image",
  "gemini-3-pro-image-preview",
  "gemini-2.5-flash-image",
  "gemini-2.5-flash-image-preview",
  "gemini-2.0-flash-preview-image-generation",
]);

/** Image-output Gemini SKUs (`-image` / `-image-generation` segments). */
const VERTEX_IMAGE_OUTPUT_SKU = /-image(?:-|$)/i;

/** Whether a discovered Vertex publisher model can run a client's function-calling loop. */
function vertexModelSupportsFunctionCalling(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return !VERTEX_NO_FUNCTION_CALLING_MODELS.has(lower) && !VERTEX_IMAGE_OUTPUT_SKU.test(lower);
}

/** Whether every configured API key (or the actively selected pool key) is paused on a Vertex row. */
function isVertexApiKeyPoolPaused(provider: OcxProviderConfig | undefined): boolean {
  if (!provider || provider.authMode === "oauth" || provider.authMode === "forward" || provider.authMode === "local") {
    return false;
  }
  const pool = provider.apiKeyPool;
  if (!pool?.length) return false;
  if (pool.every(entry => entry.disabled === true)) return true;
  const ref = provider._apiKeyAttempt?.reference ?? provider.apiKey;
  if (!ref?.trim()) return false;
  return pool.some(entry => entry.disabled === true && entry.key === ref)
    && !pool.some(entry => !entry.disabled && entry.key === ref);
}

/** A `keychain:` or `$ENV` reference names one credential; it never widens to ambient ones. */
function isExplicitKeyReference(value: string | undefined): value is string {
  return typeof value === "string" && (value.startsWith("keychain:") || value.startsWith("$"));
}

/**
 * The credential a Vertex discovery request uses, chosen in the same order and on the same bytes as
 * inference, so discovery can never publish another account's roster under this provider.
 * `usableResolvedApiKey` (routed-config): a `gcp-sa:` marker passes through verbatim; anything else
 * is resolved (`keychain:` / `$ENV`) and a blank result counts as no key.
 */
type VertexDiscoveryCredential =
  | { kind: "api-key"; key: string | undefined; ambient?: true }
  | { kind: "adc"; marker?: string };

export function selectVertexDiscoveryCredential(provider: OcxProviderConfig): VertexDiscoveryCredential {
  const configured = provider.apiKey;
  const reference = provider._apiKeyAttempt?.reference ?? configured;
  // A routed row already carries the resolved value beside its reference; never resolve it twice.
  const alreadyResolved = provider._apiKeyAttempt !== undefined && reference !== configured;
  let value: string | undefined;
  if (alreadyResolved || (typeof configured === "string" && configured.startsWith(GCP_CREDENTIAL_MARKER_PREFIX))) {
    value = configured;
  } else {
    const resolved = resolveProviderApiKey(configured);
    value = typeof resolved === "string" && resolved.trim().length > 0 ? resolved : undefined;
  }
  if (isExplicitKeyReference(reference)
    && (!value?.trim() || value === "N/A" || value.startsWith("<") || reference === "keychain:")) {
    return { kind: "api-key", key: undefined };
  }
  if (value?.startsWith(GCP_CREDENTIAL_MARKER_PREFIX)) return { kind: "adc", marker: value };
  const key = value && !value.startsWith("<") && value !== "N/A" ? value : undefined;
  if (key) return { kind: "api-key", key };
  const ambientKey = process.env.GOOGLE_CLOUD_API_KEY;
  return ambientKey ? { kind: "api-key", key: ambientKey, ambient: true } : { kind: "adc" };
}

/** Capture the credential incarnation for aggregate gather admission without refreshing it. */
export function captureVertexDiscoveryCredentialIdentity(provider: OcxProviderConfig, includeAdc: boolean) {
  if (!vertexDiscoveryOrigin(provider.baseUrl) || isVertexApiKeyPoolPaused(provider)) return undefined;
  const selection = selectVertexDiscoveryCredential(provider);
  if (selection.kind === "api-key") {
    return selection.ambient && selection.key ? captureVertexAmbientKey(selection.key) : selection.key;
  }
  if (!includeAdc) return undefined;
  let markerAccount: string | undefined;
  try {
    markerAccount = gcpCredentialMarkerAccount(selection.marker);
  } catch {
    // A malformed marker degrades discovery without opening the host ADC scope.
    return undefined;
  }
  return {
    adcGeneration: observeVertexAdcGeneration(markerAccount),
    ambientGeneration: selection.marker ? undefined : captureVertexAmbientKey("").generation,
  };
}

/** Whether a Vertex provider row authenticates discovery with an API key rather than GCP ADC. */
function usesVertexApiKeyForDiscovery(provider: OcxProviderConfig): boolean {
  return selectVertexDiscoveryCredential(provider).kind === "api-key";
}

/** Synchronous Vertex discovery credential snapshot for passive (`observed`) catalog gathers. */
export function resolveObservedVertexDiscoveryToken(provider: OcxProviderConfig): string | undefined {
  return resolveObservedVertexDiscoveryAuth(provider)?.token;
}

/** The passive gather's credential with its authority bound, for the same send-time checks. */
export function resolveObservedVertexDiscoveryAuth(provider: OcxProviderConfig): VertexDiscoveryAuth | undefined {
  const origin = vertexDiscoveryOrigin(provider.baseUrl);
  if (!origin || provider.authMode === "forward" || isVertexApiKeyPoolPaused(provider)) return undefined;
  const selection = selectVertexDiscoveryCredential(provider);
  return selection.kind === "api-key" ? apiKeyDiscoveryAuth(selection, origin) : undefined;
}

/**
 * A resolved discovery credential bound to the selection that produced it. The token alone cannot
 * say where it belongs: an ADC bearer placed in `x-goog-api-key` would leak to the wrong scheme.
 */
export interface VertexDiscoveryAuth {
  token: string;
  kind: "api-key" | "adc";
  marker?: string;
}

function sameVertexSelection(left: VertexDiscoveryCredential, right: VertexDiscoveryCredential): boolean {
  if (left.kind === "api-key") return right.kind === "api-key" && left.key === right.key;
  return right.kind === "adc" && left.marker === right.marker;
}

// An API-key auth. A key read from `GOOGLE_CLOUD_API_KEY` is bound to the ambient-key authority observed
// when it was read (`captureVertexAmbientKey`, the record inference binds), so an A→B→A change of the
// variable invalidates it even though the bytes match again.
function apiKeyDiscoveryAuth(selection: { key: string | undefined; ambient?: true }, origin: string): VertexDiscoveryAuth | undefined {
  if (!selection.key) return undefined;
  const auth: VertexDiscoveryAuth = { token: selection.key, kind: "api-key" };
  if (selection.ambient) bindVertexRequestAuthority(auth, origin, selection.key, { ambientKey: captureVertexAmbientKey(selection.key) });
  return auth;
}

/**
 * Resolve the Vertex model-discovery credential (API key or GCP ADC access token) with its kind. An
 * ADC token is bound to the source and generation that minted it through the same
 * `bindVertexRequestAuthority` record inference uses, so a replaced host ADC file or a credential
 * replaced behind the same `gcp-sa:` marker invalidates it before the next send.
 */
export async function resolveVertexDiscoveryAuth(
  provider: OcxProviderConfig,
  signal: AbortSignal = vertexDiscoveryDeadline(),
  options: { forceExchange?: boolean } = {},
): Promise<VertexDiscoveryAuth | undefined> {
  const origin = vertexDiscoveryOrigin(provider.baseUrl);
  if (!origin || provider.authMode === "forward" || isVertexApiKeyPoolPaused(provider)) return undefined;
  const selection = selectVertexDiscoveryCredential(provider);
  if (selection.kind === "api-key") return apiKeyDiscoveryAuth(selection, origin);
  let authority: Awaited<ReturnType<typeof getVertexAccessTokenWithAuthority>>;
  try {
    const markerAccount = gcpCredentialMarkerAccount(selection.marker);
    authority = await getVertexAccessTokenWithAuthority({
      signal,
      ...(markerAccount ? { markerAccount } : {}),
      ...(options.forceExchange ? { forceExchange: true } : {}),
    });
  } catch {
    return undefined;
  }
  if (origin !== vertexDiscoveryOrigin(provider.baseUrl)
    || !sameVertexSelection(selection, selectVertexDiscoveryCredential(provider))) return undefined;
  const auth: VertexDiscoveryAuth = { token: authority.token, kind: "adc", ...(selection.marker ? { marker: selection.marker } : {}) };
  bindVertexRequestAuthority(auth, origin, `Bearer ${authority.token}`, {
    source: authority.source,
    generation: authority.generation,
    ...(authority.markerAccount ? { markerAccount: authority.markerAccount } : {}),
  });
  return auth;
}

/** The token from `resolveVertexDiscoveryAuth`, for callers that only need to know one exists. */
export async function resolveVertexDiscoveryToken(
  provider: OcxProviderConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return (await resolveVertexDiscoveryAuth(provider, signal))?.token;
}

/**
 * Send-time check, run before every discovery request (`beforeSend`): the actual URL stays on the
 * approved Google origin, and the row still selects the credential this token came from, an ADC
 * token's source and generation are still current (the check inference runs before dispatch), and the
 * outgoing headers carry it in that scheme's header and not the other one.
 */
export function vertexDiscoveryAuthIsCurrent(
  provider: OcxProviderConfig,
  auth: VertexDiscoveryAuth,
  headers: Record<string, string>,
  url: string,
): boolean {
  const origin = vertexDiscoveryOrigin(provider.baseUrl);
  if (!origin || vertexDiscoveryOrigin(url) !== origin
    || provider.authMode === "forward" || isVertexApiKeyPoolPaused(provider)) return false;
  // Recheck ADC source/generation and the ambient-key generation after destination admission,
  // before comparing the current selection, exactly as inference checks them.
  if (!vertexRequestAuthorityIsCurrent(auth, origin)) return false;
  const current = selectVertexDiscoveryCredential(provider);
  const issued: VertexDiscoveryCredential = auth.kind === "api-key"
    ? { kind: "api-key", key: auth.token }
    : { kind: "adc", ...(auth.marker ? { marker: auth.marker } : {}) };
  if (!sameVertexSelection(issued, current)) return false;
  const header = (name: string): string | undefined =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const bearer = `Bearer ${auth.token}`;
  return auth.kind === "api-key"
    ? header("x-goog-api-key") === auth.token && header("authorization") !== bearer
    : header("authorization") === bearer && header("x-goog-api-key") !== auth.token;
}

/** Build the Vertex AI Publisher Models discovery request (`GET /v1beta1/publishers/google/models`). */
export function buildVertexModelsDiscoveryRequest(
  effectiveProvider: OcxProviderConfig,
  apiKey: string | undefined,
  headers: Record<string, string>,
  resolveUrl: (defaultUrl: string) => string,
): { url: string; headers: Record<string, string> } {
  const base = effectiveProvider.baseUrl.replace(/\/+$/, "").replace(VERTEX_TRAILING_API_VERSION, "");
  // Keep a credential-free request available for catalog capture/fallback, but never attach
  // a Google credential to a destination outside the origin admitted before resolution.
  const url = resolveUrl(`${base}/v1beta1/publishers/google/models?pageSize=300`);
  const origin = vertexDiscoveryOrigin(effectiveProvider.baseUrl);
  if (!origin || vertexDiscoveryOrigin(url) !== origin) return { url, headers };
  if (usesVertexApiKeyForDiscovery(effectiveProvider)) {
    if (apiKey) headers["x-goog-api-key"] = apiKey;
  } else {
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const project = effectiveProvider.project?.trim()
      || process.env.GOOGLE_CLOUD_PROJECT?.trim()
      || process.env.GCLOUD_PROJECT?.trim();
    if (project && project.toLowerCase() !== "auto") {
      headers["x-goog-user-project"] = project;
    }
  }
  // Vertex ModelGardenService.ListPublisherModels enforces a maximum pageSize of 300
  // (values > 300 return HTTP 400 INVALID_ARGUMENT); later pages follow nextPageToken.
  return {
    url,
    headers,
  };
}

/**
 * Build a Vertex AI Publisher Models request when the provider row resolves to non-OAuth `vertex` mode,
 * or return `undefined` so callers delegate to the default `buildModelsRequest` builder.
 */
export function buildVertexProviderModelsRequest(
  providerName: string,
  prov: OcxProviderConfig,
  apiKey: string | undefined,
): { method?: "POST"; url: string; headers: Record<string, string> } | undefined {
  if (prov.authMode === "oauth") return undefined;
  const effectiveProvider = resolveProviderTransport(providerName, prov);
  if (effectiveGoogleMode(providerName, effectiveProvider) !== "vertex") return undefined;
  const registryStaticHeaders = providerMatchesRegistryTransport(providerName, effectiveProvider)
    ? getProviderRegistryEntry(providerName)?.staticHeaders
    : undefined;
  const headers: Record<string, string> = {
    ...(mergeRegistryStaticHeaders(registryStaticHeaders, resolveProviderHeaders(effectiveProvider.headers)) ?? {}),
  };
  const resolveUrl = (defaultUrl: string): string => resolveProviderModelDiscoveryUrl(
    providerName,
    prov,
    effectiveProvider.baseUrl,
    defaultUrl,
  );
  return buildVertexModelsDiscoveryRequest(effectiveProvider, apiKey, headers, resolveUrl);
}

type VertexPublisherModelListing =
  | { ok: true; value: unknown }
  | { ok: false; reason: "incomplete"; diagnostic: string; httpStatus?: number; responseTooLarge?: true };

/** Wrap a discovery response so the bytes actually read from its body can be counted. */
export function countDiscoveryResponseBytes(response: Response): { response: Response; bytes: () => number } {
  let total = 0;
  if (!response.body) return { response, bytes: () => total };
  const counted = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      controller.enqueue(chunk);
    },
  }));
  return { response: new Response(counted, { status: response.status, headers: response.headers }), bytes: () => total };
}

/** The single deadline one Vertex discovery shares across ADC, the first request and every page. */
export function vertexDiscoveryDeadline(cancel?: AbortSignal): AbortSignal {
  const budget = AbortSignal.timeout(VERTEX_DISCOVERY_TIMEOUT_MS);
  return cancel ? AbortSignal.any([cancel, budget]) : budget;
}

function nextVertexPageToken(page: Record<string, unknown>): string | undefined | null {
  const token = page.nextPageToken;
  if (token === undefined || token === "") return undefined;
  return typeof token === "string" && token.length <= VERTEX_PAGE_TOKEN_MAX_LENGTH ? token : null;
}

/** Follow `nextPageToken` across Vertex `publisherModels` pages and merge them into one envelope. */
export async function collectVertexPublisherModelPages(
  firstUrl: string,
  firstValue: unknown,
  limits: { maxModels: number; maxResponseBytes: number; firstPageBytes?: number; signal?: AbortSignal },
  fetchPage: (url: string, signal: AbortSignal) => Promise<Response>,
): Promise<VertexPublisherModelListing> {
  const first = firstValue !== null && typeof firstValue === "object" && !Array.isArray(firstValue)
    ? firstValue as Record<string, unknown>
    : undefined;
  // Google omits an empty repeated field, so a token-only first page is an empty Vertex page.
  const tokenOnlyFirstPage = first !== undefined && first.publisherModels === undefined
    && typeof first.nextPageToken === "string" && Object.keys(first).every(key => key === "nextPageToken");
  if (!first || (!Array.isArray(first.publisherModels) && !tokenOnlyFirstPage)) return { ok: true, value: firstValue };
  let token = nextVertexPageToken(first);
  if (token === undefined) return { ok: true, value: firstValue };

  const maxRows = Math.min(limits.maxModels, MODEL_DISCOVERY_MAX_MODELS);
  const maxBytes = Math.min(limits.maxResponseBytes, MODEL_DISCOVERY_MAX_RESPONSE_BYTES);
  const rows: unknown[] = Array.isArray(first.publisherModels) ? [...first.publisherModels] : [];
  let bytes = limits.firstPageBytes ?? new TextEncoder().encode(JSON.stringify(firstValue)).byteLength;
  const seenTokens = new Set<string>();
  const signal = limits.signal ?? vertexDiscoveryDeadline();
  const incomplete = (diagnostic: string, httpStatus?: number, responseTooLarge?: true): VertexPublisherModelListing =>
    ({ ok: false, reason: "incomplete", httpStatus, ...(responseTooLarge && { responseTooLarge }), diagnostic: `${diagnostic} after ${seenTokens.size + 1} page(s) and ${rows.length} row(s)` });

  while (token !== undefined) {
    if (token === null) return incomplete("returned a malformed nextPageToken");
    if (seenTokens.has(token)) return incomplete("repeated a nextPageToken");
    if (seenTokens.size + 1 >= VERTEX_DISCOVERY_MAX_PAGES) return incomplete(`exceeded the ${VERTEX_DISCOVERY_MAX_PAGES}-request page limit`);
    if (rows.length > maxRows) return incomplete(`exceeded the ${maxRows}-row model limit`);
    if (bytes >= maxBytes) return incomplete(`exceeded the ${maxBytes}-byte listing limit`, undefined, true);
    seenTokens.add(token);
    const pageUrl = new URL(firstUrl);
    pageUrl.searchParams.set("pageToken", token);
    let page: Record<string, unknown> | undefined;
    try {
      const response = await fetchPage(pageUrl.toString(), signal);
      if (!response.ok) {
        try { void response.body?.cancel().catch(() => undefined); } catch { /* best effort */ }
        return incomplete(`page request failed with HTTP ${response.status}`, response.status);
      }
      const counted = countDiscoveryResponseBytes(response);
      const read = await readBoundedDiscoveryJson(counted.response, maxBytes - bytes);
      bytes += counted.bytes();
      if (!read.ok) {
        return read.reason === "response_too_large"
          ? incomplete(`exceeded the ${maxBytes}-byte listing limit`, undefined, true)
          : incomplete("returned an invalid page");
      }
      const value = read.value;
      page = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch {
      return incomplete(signal.aborted ? "exceeded the discovery time budget" : "page request failed");
    }
    // Google omits an empty repeated field, so an empty Vertex page is `{}` or carries only its
    // token. Anything else without `publisherModels` (a gateway `data[]`, an error body) is not a
    // Vertex page, and treating it as an empty last page would publish page one as the whole roster.
    const vertexPage = page !== undefined && (Array.isArray(page.publisherModels)
      || (page.publisherModels === undefined && Object.keys(page).every(key => key === "nextPageToken")));
    if (!page || !vertexPage) {
      return incomplete("returned a malformed page");
    }
    if (Array.isArray(page.publisherModels)) rows.push(...page.publisherModels);
    token = nextVertexPageToken(page);
  }
  if (rows.length > maxRows) return incomplete(`exceeded the ${maxRows}-row model limit`);
  return { ok: true, value: { publisherModels: rows } };
}

type ReasoningLadders = Readonly<Record<string, readonly string[]>> | undefined;

/** The reasoning ladders the Google adapter will serialize for this row. */
function vertexReasoningLadders(providerName: string, provider: OcxProviderConfig): ReasoningLadders {
  const entry = providerMatchesRegistryTransport(providerName, provider)
    ? getProviderRegistryEntry(providerName)
    : registryEntryForProviderDestination(provider);
  return entry?.modelReasoningEfforts;
}

/**
 * Extracts and normalizes generative Gemini/Gemma model items from a Vertex AI
 * `/v1beta1/publishers/google/models` response payload (`{ publisherModels: [...] }`).
 */
function extractGoogleVertexModelItems(
  value: unknown,
  maxModels: number,
  ladders?: ReasoningLadders,
): ProviderModelItemsResult {
  const envelope = extractModelEnvelopeRows(value, maxModels, ["publisherModels"]);
  if (!envelope.ok) return envelope;

  const items: ProviderModelsApiItem[] = [];
  const seen = new Set<string>();
  for (const raw of envelope.rows) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      continue;
    }
    const name = Reflect.get(raw, "name");
    if (!isValidModelDiscoveryModelId(name)) continue;
    const id = name.startsWith(VERTEX_PUBLISHER_MODEL_PREFIX)
      ? name.slice(VERTEX_PUBLISHER_MODEL_PREFIX.length)
      : name;
    if (!isValidModelDiscoveryModelId(id) || seen.has(id)) continue;
    if (!VERTEX_GENERATIVE_MODEL_ID.test(id) || VERTEX_NON_CHAT_SKU.test(id)) continue;
    if (!vertexModelSupportsFunctionCalling(id)) continue;
    seen.add(id);

    const meta = getModelMetadata("google", id) ?? getModelMetadataCaseInsensitive("google", id);
    const efforts = ladders && Object.hasOwn(ladders, id) ? ladders[id] : undefined;
    items.push({
      id,
      owned_by: "google",
      ...(meta?.contextWindow !== undefined
        ? { context_length: meta.contextWindow, max_input_tokens: meta.contextWindow }
        : {}),
      ...(meta?.maxTokens !== undefined ? { max_output_tokens: meta.maxTokens } : {}),
      ...(meta?.input?.length ? { input_modalities: [...meta.input] } : {}),
      ...(efforts?.length ? { reasoning_efforts: [...efforts] } : {}),
    });
  }
  return { ok: true, items, rawCount: envelope.rows.length };
}

/**
 * Dispatch native Google model-list extraction for AI Studio (`models[]`) or Vertex AI
 * (`publisherModels[]`), returning `undefined` when the payload uses an OpenAI-compatible
 * gateway envelope (`data[]` or top-level array) so callers fall back cleanly.
 */
export function extractGoogleNativeModelItems(
  providerName: string,
  provider: OcxProviderConfig,
  value: unknown,
  maxModels: number,
): ProviderModelItemsResult | undefined {
  const googleMode = effectiveGoogleMode(providerName, provider);
  const result = googleMode === "ai-studio"
    ? extractGoogleAiStudioModelItems(value, maxModels)
    : googleMode === "vertex"
      ? extractGoogleVertexModelItems(value, maxModels, vertexReasoningLadders(providerName, provider))
      : undefined;
  if (!result) return undefined;
  return result.ok || result.reason === "too_many_models" ? result : undefined;
}
