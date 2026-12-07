/**
 * GET /api/providers/openrouter-endpoints?name=<provider>&model=<OpenRouter model id>
 *
 * Lists the inference providers OpenRouter can serve one model through, with what an operator
 * needs to choose a routing preference: the endpoint tag that `order` and `only` accept, the
 * quantization, the per-million prices for input, cache reads and output, the context window and
 * recent uptime. It feeds the dashboard's OpenRouter routing picker.
 *
 * Read-only and credential-free: OpenRouter publishes this list anonymously, so no key is sent.
 * The URL is built from a fixed origin and an allowlisted, per-segment-encoded model id, and the
 * request goes through the provider row's own outbound policy (destination checks, proxy settings).
 */
import type { OcxProviderConfig } from "../../types";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { providerOutboundGet, ProviderOutboundPolicyError, providerRedirectError } from "../../lib/provider-outbound";
import { isCanonicalOpenRouterTarget, type OpenRouterEndpointSummary } from "../../providers/openrouter-routing-contract";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";

export type { OpenRouterEndpointSummary };
export const OPENROUTER_ENDPOINTS_TIMEOUT_MS = 10_000;
/** A 60-endpoint model answers in about 40 KiB; this leaves room without trusting the upstream. */
export const OPENROUTER_ENDPOINTS_MAX_BYTES = 1024 * 1024;
const OPENROUTER_API = "https://openrouter.ai/api/v1";
/** OpenRouter ids: `vendor/model`, optional `~` alias prefix and `:variant` suffix. */
const MODEL_ID = /^[A-Za-z0-9._~:+@-]+(?:\/[A-Za-z0-9._~:+@-]+)*$/;
const MAX_MODEL_ID_LENGTH = 256;

export interface OpenRouterEndpointsDependencies {
  outboundGet?: typeof providerOutboundGet;
  timeoutMs?: number;
  /** The body reader's own idle deadline (its default otherwise); shortened by tests. */
  bodyInactivityTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The model id when it is safe to place in the upstream path, otherwise null. */
export function openRouterEndpointsModelId(raw: string | null): string | null {
  const model = raw?.trim() ?? "";
  if (!model || model.length > MAX_MODEL_ID_LENGTH || !MODEL_ID.test(model)) return null;
  if (model.split("/").some(segment => segment === "." || segment === "..")) return null;
  return model;
}

export function openRouterEndpointsUrl(model: string): string {
  return `${OPENROUTER_API}/models/${model.split("/").map(encodeURIComponent).join("/")}/endpoints`;
}

/** OpenRouter prices are decimal strings in USD per token. */
function perMillion(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed * 1e12) / 1e6;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nonBlankString(value: unknown, maxLength = 128): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= maxLength ? value.trim() : undefined;
}

/** Project OpenRouter's endpoint list onto the fields the routing picker shows. */
export function summarizeOpenRouterEndpoints(payload: unknown): OpenRouterEndpointSummary[] | null {
  if (!isRecord(payload) || !isRecord(payload.data) || !Array.isArray(payload.data.endpoints)) return null;
  const summaries: OpenRouterEndpointSummary[] = [];
  const seen = new Set<string>();
  for (const endpoint of payload.data.endpoints) {
    if (!isRecord(endpoint)) continue;
    const tag = nonBlankString(endpoint.tag);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    const pricing = isRecord(endpoint.pricing) ? endpoint.pricing : {};
    const parameters = Array.isArray(endpoint.supported_parameters) ? endpoint.supported_parameters : [];
    const uptime = endpoint.uptime_last_30m;
    const inputPerMillion = perMillion(pricing.prompt);
    const cacheReadPerMillion = perMillion(pricing.input_cache_read);
    const outputPerMillion = perMillion(pricing.completion);
    const quantization = nonBlankString(endpoint.quantization, 32);
    const contextLength = positiveInteger(endpoint.context_length);
    const maxCompletionTokens = positiveInteger(endpoint.max_completion_tokens);
    summaries.push({
      tag,
      providerName: nonBlankString(endpoint.provider_name) ?? tag,
      ...(quantization && quantization !== "unknown" ? { quantization } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
      ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
      ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
      ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
      variablePricing: Array.isArray(pricing.overrides) && pricing.overrides.length > 0,
      ...(typeof uptime === "number" && Number.isFinite(uptime) ? { uptimeLast30m: uptime } : {}),
      supportsTools: parameters.includes("tools"),
      supportsReasoning: parameters.includes("reasoning") || parameters.includes("reasoning_effort"),
    });
  }
  return summaries;
}

/**
 * Settle with `work`, or reject as soon as `signal` aborts. The outbound helper resolves DNS before
 * it hands the signal to fetch, so a stalled lookup would otherwise outlive the route's deadline. A
 * response that arrives after the abort is cancelled.
 */
function untilAborted(work: Promise<Response>, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(
      response => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) void response.body?.cancel().catch(() => {});
        else resolve(response);
      },
      error => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export async function handleOpenRouterEndpointsRoute(
  { req, url, config }: Pick<ManagementContext, "req" | "url" | "config">,
  deps: OpenRouterEndpointsDependencies = {},
): Promise<Response> {
  const name = url.searchParams.get("name") ?? "";
  const provider: OcxProviderConfig | undefined = Object.hasOwn(config.providers, name) ? config.providers[name] : undefined;
  if (!provider) return jsonResponse({ error: "unknown provider" }, 404);
  if (!isCanonicalOpenRouterTarget(provider.baseUrl)) {
    return jsonResponse({ error: "provider is not the canonical OpenRouter API", code: "not_openrouter" }, 400);
  }
  const model = openRouterEndpointsModelId(url.searchParams.get("model"));
  if (!model) return jsonResponse({ error: "invalid OpenRouter model id", code: "invalid_model" }, 400);

  const target = openRouterEndpointsUrl(model);
  const deadline = AbortSignal.timeout(deps.timeoutMs ?? OPENROUTER_ENDPOINTS_TIMEOUT_MS);
  const signal = AbortSignal.any([req.signal, deadline]);
  let response: Response;
  try {
    response = await untilAborted((deps.outboundGet ?? providerOutboundGet)(name, provider, target, {
      headers: { accept: "application/json" },
      signal,
    }, { isCanonicalUrl: (_name, requestUrl) => requestUrl === target }), signal);
  } catch (error) {
    if (error instanceof ProviderOutboundPolicyError) {
      return jsonResponse({ error: "OpenRouter destination refused by policy", code: "destination_refused" }, 502);
    }
    return deadline.aborted
      ? jsonResponse({ error: "OpenRouter did not answer in time", code: "timeout" }, 504)
      : jsonResponse({ error: "OpenRouter could not be reached", code: "network" }, 502);
  }
  // providerRedirectError cancels the redirect body itself.
  if (await providerRedirectError(response, target)) {
    return jsonResponse({ error: "OpenRouter redirect refused", code: "redirect" }, 502);
  }
  if (response.status === 404) {
    void response.body?.cancel().catch(() => {});
    return jsonResponse({ error: "OpenRouter does not list this model", code: "model_not_found" }, 404);
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return jsonResponse({ error: `OpenRouter answered HTTP ${response.status}`, code: "http_status", status: response.status }, 502);
  }
  let summaries: OpenRouterEndpointSummary[] | null = null;
  try {
    const body = await readBoundedResponseBody(response, {
      signal,
      maxBytes: OPENROUTER_ENDPOINTS_MAX_BYTES,
      ...(deps.bodyInactivityTimeoutMs !== undefined ? { inactivityTimeoutMs: deps.bodyInactivityTimeoutMs } : {}),
    });
    // The reader returns its own deadline instead of throwing: a body that stalls after prompt
    // headers is a timeout, not an unreadable list.
    if (body.timedOut) return jsonResponse({ error: "OpenRouter did not answer in time", code: "timeout" }, 504);
    if (body.oversized) return jsonResponse({ error: "OpenRouter endpoint list is too large", code: "too_large" }, 502);
    if (!body.truncated) summaries = summarizeOpenRouterEndpoints(JSON.parse(body.text) as unknown);
  } catch {
    if (deadline.aborted) return jsonResponse({ error: "OpenRouter did not answer in time", code: "timeout" }, 504);
  }
  if (!summaries) return jsonResponse({ error: "OpenRouter returned an unreadable endpoint list", code: "invalid_response" }, 502);
  return jsonResponse({ provider: name, model, endpoints: summaries });
}
