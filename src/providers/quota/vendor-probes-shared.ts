/**
 * Quota-probe fetch and canonical URL checks.
 *
 * vendor-probes-key.ts dispatches the probes and re-exports these. The probe
 * modules import this file, not the dispatcher, so the registry is not a cycle.
 */
import { isCanonicalOllamaCloudUrl } from "../../adapters/ollama-native-url";
import { providerEgressFetchInit, resolveProviderEgress } from "../../lib/provider-egress";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import { normalizeResetAt } from "../quota-wire";
import type { OcxProviderConfig } from "../../types";
import { normalizedBaseUrl } from "./canonical-code-base-url";

export async function quotaFetch(providerName: string, config: OcxProviderConfig, url: string, init: RequestInit): Promise<Response> {
  const egress = resolveProviderEgress({ providerName, provider: config, url });
  return configuredOutboundFetch(url, { ...init, ...providerEgressFetchInit(egress) });
}

export const A6API_BASE_URL = "https://api.a6api.com";
const OPENCODE_GO_BASE_URL = "https://opencode.ai/zen/go/v1";
export const OPENCODE_GO_USAGE_URL = `${OPENCODE_GO_BASE_URL}/usage`;
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const MISTRAL_BASE_URL = "https://api.mistral.ai";
export const CLINE_BASE_URL = "https://api.cline.bot";
const ZAI_BASE_URL = "https://api.z.ai";
export const ZAI_CN_BASE_URL = "https://open.bigmodel.cn";
export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";
export const SYNTHETIC_BASE_URL = "https://api.synthetic.new/v2";
export const DEEPINFRA_BASE_URL = "https://api.deepinfra.com";
export const NEURALWATT_BASE_URL = "https://api.neuralwatt.com/v1";
const BF16_BASE_URL = "https://api.bf16.ai";
export const BF16_ME_URL = `${BF16_BASE_URL}/v1/me`;

export function isCanonicalA6apiBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === A6API_BASE_URL || normalized === `${A6API_BASE_URL}/v1`;
}

export function isCanonicalOpenCodeGoBaseUrl(baseUrl: string): boolean {
  return normalizedBaseUrl(baseUrl) === OPENCODE_GO_BASE_URL;
}

export function isCanonicalOpenRouterBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === OPENROUTER_BASE_URL;
}

export function isCanonicalDeepSeekBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === DEEPSEEK_BASE_URL || normalized === `${DEEPSEEK_BASE_URL}/v1`;
}

/** Only the exact HTTPS origin, optionally with the `/v1` API root: no credentials, port, query or fragment. */
export function isCanonicalMistralBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === MISTRAL_BASE_URL || normalized === `${MISTRAL_BASE_URL}/v1`;
}


export function isCanonicalClineBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === CLINE_BASE_URL || normalized === `${CLINE_BASE_URL}/api/v1`;
}

export function isCanonicalOllamaCloudBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    return isCanonicalOllamaCloudUrl(baseUrl);
  } catch {
    return false;
  }
}

export function zaiQuotaMonitorHost(baseUrl: string): string | null {
  // Admission and destination selection must share one mapping: admitting a new
  // international wire must never fall through to the CN host/authentication scheme.
  switch (normalizedBaseUrl(baseUrl)) {
    case ZAI_BASE_URL:
    case `${ZAI_BASE_URL}/api/coding/paas/v4`:
    case `${ZAI_BASE_URL}/api/anthropic`:
    case `${ZAI_BASE_URL}/api/v1`:
      return ZAI_BASE_URL;
    case ZAI_CN_BASE_URL:
    case `${ZAI_CN_BASE_URL}/api/coding/paas/v4`:
    case `${ZAI_CN_BASE_URL}/api/v1`:
      return ZAI_CN_BASE_URL;
    default:
      return null;
  }
}

export function isCanonicalZaiBaseUrl(baseUrl: string): boolean {
  return zaiQuotaMonitorHost(baseUrl) !== null;
}

export function isCanonicalMinimaxBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === "https://api.minimax.io/v1" || normalized === "https://api.minimaxi.com/v1";
}

export function isCanonicalMoonshotBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === MOONSHOT_BASE_URL || normalized === "https://api.moonshot.cn/v1";
}

export function isCanonicalVeniceBaseUrl(baseUrl: string): boolean {
  return normalizedBaseUrl(baseUrl) === VENICE_BASE_URL;
}

export function isCanonicalSyntheticBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === SYNTHETIC_BASE_URL || normalized === "https://api.synthetic.new/openai/v1";
}

export function isCanonicalDeepInfraBaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === DEEPINFRA_BASE_URL || normalized === `${DEEPINFRA_BASE_URL}/v1/openai`;
}

export function isCanonicalNeuralwattBaseUrl(baseUrl: string): boolean {
  return normalizedBaseUrl(baseUrl) === NEURALWATT_BASE_URL;
}

export function isCanonicalBf16BaseUrl(baseUrl: string): boolean {
  const normalized = normalizedBaseUrl(baseUrl);
  return normalized === BF16_BASE_URL || normalized === `${BF16_BASE_URL}/v1`;
}

export function quotaResetAt(row: Record<string, unknown>): number | undefined {
  return normalizeResetAt(row.resetTime ?? row.resetAt ?? row.reset_time ?? row.reset_at);
}
