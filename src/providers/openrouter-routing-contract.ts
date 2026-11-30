/**
 * Dependency-free OpenRouter routing contract shared by the proxy and the dashboard bundle:
 * the canonical destination check, the endpoint-list route path, and the shape of one row of
 * that list. Keep it free of runtime imports; the dashboard compiles it without Node types.
 */

/** Management route listing the inference providers OpenRouter can serve one model through. */
export const OPENROUTER_ENDPOINTS_PATH = "/api/providers/openrouter-endpoints";

/** One OpenRouter provider-routing preference (`openRouterRouting` / `modelOpenRouterRouting` value). */
export interface OpenRouterProviderRouting {
  /** OpenRouter provider slugs to try first, in priority order. */
  order?: string[];
  /** Restrict routing to these OpenRouter provider slugs. */
  only?: string[];
  /** Whether OpenRouter may use providers outside `order`. Defaults to OpenRouter's policy. */
  allowFallbacks?: boolean;
}

/** True only for `https://openrouter.ai/api/v1` (an optional trailing slash is equivalent). */
export function isCanonicalOpenRouterTarget(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.origin === "https://openrouter.ai"
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && url.pathname.replace(/\/+$/, "") === "/api/v1";
  } catch {
    return false;
  }
}

/** One OpenRouter endpoint as `GET /api/providers/openrouter-endpoints` reports it. */
export interface OpenRouterEndpointSummary {
  /** The value OpenRouter's `provider.order` and `provider.only` accept for this endpoint. */
  tag: string;
  providerName: string;
  quantization?: string;
  contextLength?: number;
  maxCompletionTokens?: number;
  /** USD per million tokens. */
  inputPerMillion?: number;
  cacheReadPerMillion?: number;
  outputPerMillion?: number;
  /** OpenRouter publishes time-of-day price overrides; the listed prices are the base rate. */
  variablePricing: boolean;
  /** Percentage over the last 30 minutes, when OpenRouter reports one. */
  uptimeLast30m?: number;
  supportsTools: boolean;
  supportsReasoning: boolean;
}
