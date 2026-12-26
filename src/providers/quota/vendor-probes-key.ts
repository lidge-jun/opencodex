import { getProviderRegistryEntry, registryEntryForProviderDestination } from "../registry";
import {
  keyReport,
  TERMINAL_QUOTA_FAILURE,
  type ProviderQuotaProbeResult,
} from "./report-cache";
import type { AccountQuotaMode } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { volcengineArkPlanForBaseUrl } from "../volcengine-ark-plan";
import {
  isCanonicalCommandCodeBaseUrl,
  isCanonicalKimiCodeBaseUrl,
  normalizedBaseUrl,
} from "./canonical-code-base-url";
export { isCanonicalCommandCodeBaseUrl, isCanonicalKimiCodeBaseUrl, normalizedBaseUrl };
import { probeVolcenginePlanQuota } from "./volcengine";

// A quota probe must use the provider's inference route so it neither reports a false healthy path nor leaks a key through another exit.
import { fetchOllamaCloudQuota, parseOllamaCloudBalance, parseOllamaCloudQuota } from './vendor-probes-ollama';
export { fetchOllamaCloudQuota, parseOllamaCloudBalance, parseOllamaCloudQuota };
import { fetchZaiQuota, parseZaiQuotaLimits } from './vendor-probes-zai';
export { fetchZaiQuota, parseZaiQuotaLimits };
import { fetchMinimaxQuota } from './vendor-probes-minimax';
export { fetchMinimaxQuota };
import { fetchMoonshotQuota } from './vendor-probes-moonshot';
export { fetchMoonshotQuota };
import { fetchVeniceQuota } from './vendor-probes-venice';
export { fetchVeniceQuota };
import { fetchSyntheticQuota } from './vendor-probes-synthetic';
export { fetchSyntheticQuota };
import { fetchDeepInfraQuota } from './vendor-probes-deepinfra';
export { fetchDeepInfraQuota };
import { fetchNeuralwattQuota } from './vendor-probes-neuralwatt';
export { fetchNeuralwattQuota };
import { parseAbliterationCredits, fetchAbliterationQuota, isCanonicalAbliterationBaseUrl } from './vendor-probes-abliteration';
export { parseAbliterationCredits, fetchAbliterationQuota, isCanonicalAbliterationBaseUrl };
import { parseBf16AccountMe, fetchBf16Quota } from './vendor-probes-bf16';
export { parseBf16AccountMe, fetchBf16Quota };
import { fetchOpenRouterQuota } from './vendor-probes-openrouter';
export { fetchOpenRouterQuota };
import { fetchDeepSeekQuota } from './vendor-probes-deepseek';
export { fetchDeepSeekQuota };
import { fetchClineQuota } from './vendor-probes-cline';
export { fetchClineQuota };
import { fetchMistralQuota } from './vendor-probes-mistral';
export { fetchMistralQuota };
import { fetchOpenCodeGoQuota } from './vendor-probes-opencode-go';
export { fetchOpenCodeGoQuota };
import { fetchA6apiQuota } from './vendor-probes-a6api';
export { fetchA6apiQuota };
import { kimiCodeQuotaBaseUrl, resolveKimiQuotaBearer, fetchKimiQuota } from './vendor-probes-kimi';
export { kimiCodeQuotaBaseUrl, resolveKimiQuotaBearer, fetchKimiQuota };
import { resolveCommandCodeQuotaBearer, fetchCommandCodeQuota } from './vendor-probes-command-code';
export { resolveCommandCodeQuotaBearer, fetchCommandCodeQuota };
import {
  isCanonicalA6apiBaseUrl,
  isCanonicalBf16BaseUrl,
  isCanonicalClineBaseUrl,
  isCanonicalDeepInfraBaseUrl,
  isCanonicalDeepSeekBaseUrl,
  isCanonicalMinimaxBaseUrl,
  isCanonicalMistralBaseUrl,
  isCanonicalMoonshotBaseUrl,
  isCanonicalNeuralwattBaseUrl,
  isCanonicalOllamaCloudBaseUrl,
  isCanonicalOpenRouterBaseUrl,
  isCanonicalSyntheticBaseUrl,
  isCanonicalVeniceBaseUrl,
  isCanonicalZaiBaseUrl,
} from "./vendor-probes-shared";
export {
  A6API_BASE_URL,
  BF16_ME_URL,
  CLINE_BASE_URL,
  DEEPINFRA_BASE_URL,
  DEEPSEEK_BASE_URL,
  MISTRAL_BASE_URL,
  MOONSHOT_BASE_URL,
  NEURALWATT_BASE_URL,
  OPENCODE_GO_USAGE_URL,
  OPENROUTER_BASE_URL,
  SYNTHETIC_BASE_URL,
  VENICE_BASE_URL,
  ZAI_CN_BASE_URL,
  isCanonicalA6apiBaseUrl,
  isCanonicalBf16BaseUrl,
  isCanonicalClineBaseUrl,
  isCanonicalDeepInfraBaseUrl,
  isCanonicalDeepSeekBaseUrl,
  isCanonicalMinimaxBaseUrl,
  isCanonicalMistralBaseUrl,
  isCanonicalMoonshotBaseUrl,
  isCanonicalNeuralwattBaseUrl,
  isCanonicalOllamaCloudBaseUrl,
  isCanonicalOpenCodeGoBaseUrl,
  isCanonicalOpenRouterBaseUrl,
  isCanonicalSyntheticBaseUrl,
  isCanonicalVeniceBaseUrl,
  isCanonicalZaiBaseUrl,
  quotaFetch,
  quotaResetAt,
  zaiQuotaMonitorHost,
} from "./vendor-probes-shared";

type KeyQuotaReader = (name: string, provider: OcxProviderConfig) => Promise<ProviderQuotaProbeResult>;

/** Same selector drives cheap capabilities and uncached reads; never resolves credentials. */
export function keyQuotaReaderForProvider(name: string, provider: OcxProviderConfig): KeyQuotaReader | null {
  if (provider.disabled === true || (provider.authMode ?? "key") !== "key") return null;
  if (kimiCodeQuotaBaseUrl(provider)) {
    return async (id, config) => {
      const bearer = await resolveKimiQuotaBearer(config);
      return bearer ? fetchKimiQuota(id, config, bearer) : null;
    };
  }
  // The canonical-URL guard alone decides eligibility: a key-auth provider registered under any
  // name (e.g. a second Command Code account) still probes, and a lookalike host dispatches nothing.
  if (isCanonicalCommandCodeBaseUrl(provider.baseUrl)) {
    return async (id, config) => {
      const bearer = await resolveCommandCodeQuotaBearer(config);
      return bearer ? fetchCommandCodeQuota(id, config, bearer) : null;
    };
  }
  if (registryEntryForProviderDestination(provider)?.id === "opencode-go") return fetchOpenCodeGoQuota;
  if (isCanonicalA6apiBaseUrl(provider.baseUrl)) return fetchA6apiQuota;
  if (name === "openrouter" && isCanonicalOpenRouterBaseUrl(provider.baseUrl)) return fetchOpenRouterQuota;
  if (name === "deepseek" && isCanonicalDeepSeekBaseUrl(provider.baseUrl)) return fetchDeepSeekQuota;
  // The canonical-URL guard alone decides eligibility, so a custom provider name that points
  // at Mistral's own origin still probes, and a Mistral-named lookalike still dispatches nothing.
  if (isCanonicalMistralBaseUrl(provider.baseUrl)) return fetchMistralQuota;
  if (name === "cline-pass" && isCanonicalClineBaseUrl(provider.baseUrl)) return fetchClineQuota;
  if (isCanonicalOllamaCloudBaseUrl(provider.baseUrl ?? getProviderRegistryEntry(name)?.baseUrl)) return fetchOllamaCloudQuota;
  // #4201: the Responses preset is the same domestic GLM Coding Plan subscription on the OpenAI
  // Responses wire, so it reads the same monitor endpoint. Eligibility stays a name list AND the
  // canonical-URL guard: the guard is what keeps BigModel's bare-key Authorization from reaching a
  // lookalike host, so a same-named custom destination still dispatches nothing.
  if (["zai", "glm", "glm-cn", "zhipu-bigmodel-coding", "zhipu-bigmodel-responses"].includes(name) && isCanonicalZaiBaseUrl(provider.baseUrl)) return fetchZaiQuota;
  if (["minimax", "minimax-cn"].includes(name) && isCanonicalMinimaxBaseUrl(provider.baseUrl)) return fetchMinimaxQuota;
  if (name === "moonshot" && isCanonicalMoonshotBaseUrl(provider.baseUrl)) return fetchMoonshotQuota;
  // The canonical-URL guard alone decides eligibility so custom Venice aliases also probe.
  if (isCanonicalVeniceBaseUrl(provider.baseUrl)) return fetchVeniceQuota;
  if (isCanonicalSyntheticBaseUrl(provider.baseUrl)) return fetchSyntheticQuota;
  if (name === "deepinfra" && isCanonicalDeepInfraBaseUrl(provider.baseUrl)) return fetchDeepInfraQuota;
  if (name === "neuralwatt" && isCanonicalNeuralwattBaseUrl(provider.baseUrl)) return fetchNeuralwattQuota;
  // Abliteration has no registry preset, so it is usually a custom provider under any name; the
  // canonical-URL guard alone decides eligibility and keeps the key off lookalike hosts.
  if (isCanonicalAbliterationBaseUrl(provider.baseUrl)) return fetchAbliterationQuota;
  // bf16.ai has no registry preset either; match strictly on the canonical api.bf16.ai origin.
  if (isCanonicalBf16BaseUrl(provider.baseUrl)) return fetchBf16Quota;
  if (volcengineArkPlanForBaseUrl(provider.baseUrl) !== null) {
    return async (id, config) => {
      const outcome = await probeVolcenginePlanQuota(id, config);
      if (outcome.kind === "terminal") return TERMINAL_QUOTA_FAILURE;
      if (outcome.kind === "unavailable") return null;
      return keyReport(id, outcome.source, outcome.quota, config, outcome.credentialId);
    };
  }
  return null;
}

export function providerApiKeyQuotaMode(name: string, provider: OcxProviderConfig): AccountQuotaMode {
  return keyQuotaReaderForProvider(name, provider) ? "probe" : "unsupported";
}
