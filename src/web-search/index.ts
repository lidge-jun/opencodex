import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../types";
import { modelInList, toolChoiceToolPredicate } from "../types";
import { requiresVisionPreprocessing } from "../vision";
import type { SidecarSettings } from "./executor";
import type { CodexAuthPolicyConfig } from "../codex/auth-context";
import { isCodexReserveRequestEligible } from "../codex/loopback-target";
import type { DataPlaneAdmission } from "../server/auth-cors";
import { resolveAdmissionModelScope, routeAllowedByScope } from "../server/admission-model-scope";
import type { ResolvedOpenAiForwardSidecar } from "../providers/openai-sidecar";
import { resolveSidecarAuth, resolveAnthropicHelperInstance, withAnthropicHelperRefusal } from "../sidecar/auth";
import { validateXaiSearchOptions, type XaiSearchOptions } from "./xai-executor";
import type { OcxWebSearchSidecarConfig } from "../types";
import { DEFAULT_STALL_TIMEOUT_SEC, providerConnectTimeoutMs, providerStallTimeoutSec } from "../stall-timeout";
import { buildWebSearchTool, extractHostedWebSearch, WEB_SEARCH_TOOL_NAME } from "./synthetic-tool";
import {
  findAnthropicSidecarProvider,
  findGeminiSidecarProvider,
  findXaiSidecarProvider,
  findRoutedWebSearchSidecar,
  resolveSidecarBackend,
  xaiSearchOptionsFromConfig,
  type AnthropicSidecarProvider,
  type RoutedWebSearchSidecar,
  type WebSearchBackendId,
} from "./sidecar-providers";

export { runWithWebSearch } from "./loop";
export { buildWebSearchTool, extractHostedWebSearch, WEB_SEARCH_TOOL_NAME };
export { runAnthropicWebSearch, parseAnthropicSidecarSSE } from "./anthropic-executor";
export { runXaiWebSearch, parseXaiResponsesSSE, validateXaiSearchOptions, type XaiSearchOptions } from "./xai-executor";
export { runGeminiWebSearch, mapCcaGroundedResponse } from "./gemini-executor";
export { runExaWebSearch, mapExaSearchResponse } from "./exa-executor";
export { runRoutedWebSearch } from "./routed-executor";
export {
  findAnthropicSidecarProvider,
  findGeminiSidecarProvider,
  findXaiSidecarProvider,
  findRoutedWebSearchSidecar,
  resolveSidecarBackend,
  xaiSearchOptionsFromConfig,
  type AnthropicSidecarProvider,
  type RoutedWebSearchSidecar,
  type WebSearchBackendId,
};

const DEFAULT_SIDECAR_MODEL = "gpt-5.6-luna";
// Default Claude model for the anthropic-backed sidecar (used when cfg.model is unset).
const DEFAULT_ANTHROPIC_SIDECAR_MODEL = "claude-sonnet-5";
// Default Grok model for the xai-backed sidecar (probe-verified with hosted tools, devlog 003).
const DEFAULT_XAI_SIDECAR_MODEL = "grok-4.6";
// Default Gemini model for the gemini-backed sidecar (CCA grounding probe, devlog 002).
const DEFAULT_GEMINI_SIDECAR_MODEL = "gemini-3.8-flash";
// "low" is the lightest effort the ChatGPT backend allows with web_search ("minimal" is rejected:
// "tools cannot be used with reasoning.effort 'minimal'") — keeps the sidecar fast/cheap.
const DEFAULT_SIDECAR_REASONING = "low";
const DEFAULT_MAX_SEARCHES = 3;
// Per-search sidecar deadline. Lowered from 200_000 to 60_000 (#398): a hung
// hosted web_search used to run the full 200s, so the client cancelled first
// (turn 499) or the forced-answer routed iteration failed (502). Hosted-search
// p90 is ~43s, so 60s bounds hangs while leaving tail margin. `cfg.timeoutMs`
// still overrides. Distinct from DEFAULT_ROUTED_MODEL_STALL_TIMEOUT_MS below,
// which is the routed-model body-inactivity budget (unchanged).
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_ROUTED_MODEL_STALL_TIMEOUT_MS = 200_000;
const MAX_ROUTED_MODEL_STALL_TIMEOUT_MS = 2_147_483_647;
const STALL_MARGIN_SEC = 30;

/**
 * Resolve the config-file-only routed-model raw-byte inactivity budget. Runtime config loading is
 * deliberately permissive, so malformed values fall back locally without rejecting or rewriting
 * the caller's config object.
 */
export function resolveRoutedModelStallTimeoutMs(value: unknown): number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 1
    && value <= MAX_ROUTED_MODEL_STALL_TIMEOUT_MS
    ? value
    : DEFAULT_ROUTED_MODEL_STALL_TIMEOUT_MS;
}

function finiteCeil(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.ceil(value))
    : fallback;
}

/**
 * Effective bridge stall deadline (seconds) for the web-search loop. The loop's silent work units
 * are individually bounded by the configured bridge stall, response-header connect timeout,
 * routed-model response-body inactivity timeout, or sidecar timeout. The stall deadline must cover
 * the largest unit plus a margin;
 * otherwise a legitimately slow search trips the bridge's default upstream_stall_timeout and
 * kills the whole turn. Stays finite so a genuine hang is still cut off.
 */
export function webSearchStallTimeoutSec(
  configuredSec: number | undefined,
  connectTimeoutMs: number | undefined,
  routedModelStallTimeoutMs: number,
  sidecarTimeoutMs: number = routedModelStallTimeoutMs,
): number {
  const largestUnitSec = Math.max(
    finiteCeil(configuredSec, DEFAULT_STALL_TIMEOUT_SEC),
    finiteCeil(connectTimeoutMs, 0) / 1000,
    finiteCeil(routedModelStallTimeoutMs, 0) / 1000,
    finiteCeil(sidecarTimeoutMs, 0) / 1000,
  );
  return Math.min(Number.MAX_VALUE, Math.ceil(largestUnitSec) + STALL_MARGIN_SEC);
}

export interface SidecarPlan {
  /** Which executor runs the search. Anthropic does not require a forward provider. */
  backend: WebSearchBackendId;
  /** Present for the openai backend (ChatGPT forward path); undefined for anthropic. */
  forwardSidecar?: ResolvedOpenAiForwardSidecar;
  /** Present for the anthropic backend (stored-OAuth /v1/messages path); undefined for openai. */
  anthropicSidecar?: AnthropicSidecarProvider;
  /** Present for the xai backend (stored Grok OAuth /v1/responses path). */
  xaiSidecar?: { providerName: string; provider: OcxProviderConfig };
  /** Present for the gemini backend (Antigravity CCA grounding path). */
  geminiSidecar?: { providerName: string; provider: OcxProviderConfig };
  /** Present for the routed backend (the operator-named keyed openai-responses provider). */
  routedSidecar?: { providerName: string; provider: OcxProviderConfig };
  /** Opt-in x_search options for the xai backend (validated at the management layer and again in the executor). */
  xaiSearchOptions?: XaiSearchOptions;
  /** Presence marker for the exa backend — the API key itself never rides the plan. */
  exaConfigured?: true;
  hostedTool: Record<string, unknown>;
  settings: SidecarSettings;
  maxSearches: number;
  /** Resolved routed-model response-body raw-byte inactivity deadline (ms). */
  routedModelStallTimeoutMs: number;
  /** Effective bridge stall deadline for the sidecar turn (see webSearchStallTimeoutSec). */
  stallTimeoutSec: number;
  /** Stream leading routed-model output live until the first tool-call boundary (opt-in). */
  streamRoutedModelOutput: boolean;
}

export function shouldResolveOpenAiWebSearchSidecar(
  config: OcxConfig,
  parsed: OcxParsedRequest,
  isPassthrough: boolean,
): boolean {
  if (!parsed._webSearch || isPassthrough) return false;
  if (!toolChoiceToolPredicate(parsed.options.toolChoice)(buildWebSearchTool())) return false;
  const cfg = config.webSearchSidecar ?? {};
  return cfg.enabled !== false && cfg.useProviderSearch !== true && resolveSidecarBackend(cfg.backend) === "openai";
}

/**
 * Decide whether the web-search sidecar should handle this request, returning the plan if so. Active
 * when: web_search was requested (`parsed._webSearch`), the route is NOT the passthrough adapter
 * (native gpt already searches server-side), a forward provider exists, the sidecar isn't disabled,
 * and the caller forwarded ChatGPT auth. Returns undefined otherwise (request takes the normal path).
 */
export function planWebSearch(
  config: OcxConfig,
  parsed: OcxParsedRequest,
  isPassthrough: boolean,
  provider: OcxProviderConfig,
  modelId: string,
  openAiSidecar?: ResolvedOpenAiForwardSidecar,
  options: {
    admission?: DataPlaneAdmission;
    codexAuthPolicy?: CodexAuthPolicyConfig;
    providerName?: string;
    routedTransport?: "http" | "runTurn";
  } = {},
): SidecarPlan | undefined {
  if (!parsed._webSearch || isPassthrough) return undefined;
  if (!toolChoiceToolPredicate(parsed.options.toolChoice)(buildWebSearchTool())) return undefined;
  const cfg = config.webSearchSidecar ?? {};
  if (cfg.enabled === false || cfg.useProviderSearch === true) return undefined;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const routedModelStallTimeoutMs = resolveRoutedModelStallTimeoutMs(cfg.routedModelStallTimeoutMs);
  // Only the HTTP loop waits for response headers under this deadline.
  const connectTimeoutMs = options.routedTransport === "runTurn"
    ? undefined : providerConnectTimeoutMs(config, provider) ?? 200_000;
  // Shared auth state (#2188): presence only — backend PREFERENCE stays with
  // resolveSidecarBackend's explicit-or-openai contract.
  const backend = resolveSidecarBackend(cfg.backend);
  // Only the anthropic backend can be refused; an unavailable selected pool means no plan, so the
  // main request takes the normal path instead of failing or borrowing another pool.
  const auth = withAnthropicHelperRefusal("web-search", () => resolveSidecarAuth(config, resolveAnthropicHelperInstance(config,
    { backendFamily: backend, anthropicInstance: cfg.anthropicInstance, parentProviderName: options.providerName })));
  if (!auth) return undefined;
  const anthropicSidecar = auth.isAnthropicAuth && auth.anthropicProviderName && auth.anthropicProvider
    ? { providerName: auth.anthropicProviderName, provider: auth.anthropicProvider, config }
    : undefined;
  const maxSearches = cfg.maxSearchesPerTurn ?? DEFAULT_MAX_SEARCHES;
  const stallTimeoutSec = webSearchStallTimeoutSec(
    providerStallTimeoutSec(config, provider),
    connectTimeoutMs,
    routedModelStallTimeoutMs,
    timeoutMs,
  );
  // A target proven unable to accept image input receives verbalized image results instead of
  // search-result images. A genuinely unknown custom target keeps the established pass-through.
  const describeImages = requiresVisionPreprocessing(config, provider, modelId, options.providerName);
  const reasoning = cfg.reasoning ?? DEFAULT_SIDECAR_REASONING;
  const streamRoutedModelOutput = cfg.streamRoutedModelOutput === true;

  // Anthropic backend authenticates with the STORED credential — no forward provider or ChatGPT login gate.
  // resolveSidecarBackend only returns "anthropic" when it was explicitly configured OR a usable credential
  // exists; an EXPLICIT anthropic choice with no usable credential FAILS CLOSED (no plan) rather than
  // silently borrowing ChatGPT credentials (audit round-2 F1).
  if (backend === "anthropic") {
    if (!anthropicSidecar) return undefined;
    return {
      backend: "anthropic",
      anthropicSidecar,
      hostedTool: parsed._webSearch,
      settings: { model: cfg.model ?? DEFAULT_ANTHROPIC_SIDECAR_MODEL, reasoning, timeoutMs, describeImages },
      maxSearches,
      routedModelStallTimeoutMs,
      stallTimeoutSec,
      streamRoutedModelOutput,
    };
  }

  // xAI backend (L7): explicit-only, authenticated by the STORED Grok OAuth credential.
  // Same fail-closed stance as anthropic — an explicit choice with no usable credential
  // produces no plan instead of borrowing another login.
  if (backend === "xai") {
    const xaiSidecar = findXaiSidecarProvider(config);
    if (!xaiSidecar) return undefined;
    const xaiOptions = xaiSearchOptionsFromConfig(cfg);
    if (validateXaiSearchOptions(xaiOptions)) return undefined;
    return {
      backend: "xai",
      xaiSidecar,
      xaiSearchOptions: xaiOptions,
      hostedTool: parsed._webSearch,
      settings: { model: cfg.model ?? DEFAULT_XAI_SIDECAR_MODEL, reasoning, timeoutMs, describeImages },
      maxSearches,
      routedModelStallTimeoutMs,
      stallTimeoutSec,
      streamRoutedModelOutput,
    };
  }

  // Gemini backend (L8): explicit-only, authenticated by the stored Antigravity CCA
  // OAuth credential; requires the discovered projectId. Fail-closed like the others.
  if (backend === "gemini") {
    const geminiSidecar = findGeminiSidecarProvider(config);
    if (!geminiSidecar) return undefined;
    return {
      backend: "gemini",
      geminiSidecar,
      hostedTool: parsed._webSearch,
      settings: { model: cfg.model ?? DEFAULT_GEMINI_SIDECAR_MODEL, reasoning, timeoutMs, describeImages },
      maxSearches,
      routedModelStallTimeoutMs,
      stallTimeoutSec,
      streamRoutedModelOutput,
    };
  }

  // exa (L9): explicit-only, keyed by the operator-supplied exaApiKey. The KEY never
  // rides the plan object — core.ts reads it from config at unpack time; the plan
  // carries only a presence marker. Fail-closed without a key.
  if (backend === "exa") {
    if (!cfg.exaApiKey) return undefined;
    return {
      backend: "exa",
      exaConfigured: true,
      hostedTool: parsed._webSearch,
      settings: { model: cfg.model ?? DEFAULT_SIDECAR_MODEL, reasoning, timeoutMs, describeImages },
      maxSearches,
      routedModelStallTimeoutMs,
      stallTimeoutSec,
      streamRoutedModelOutput,
    };
  }

  // routed (L10): explicit-only, dispatched to the operator-NAMED keyed openai-responses
  // provider with its own API key. The namespaced sidecar model ("provider/model") resolves
  // here — vision routed parity — and the deployment must implement the hosted web_search
  // tool (Azure: GPT-4-and-later deployments). Fail-closed when the model is not
  // namespaced or names an ineligible provider: no plan, request takes the normal path.
  if (backend === "routed") {
    const routedSidecar = findRoutedWebSearchSidecar(config);
    if (!routedSidecar) return undefined;
    if (!routeAllowedByScope(resolveAdmissionModelScope(config, options.admission), {
      providerName: routedSidecar.providerName, modelId: routedSidecar.model,
    })) return undefined;
    return {
      backend: "routed",
      routedSidecar: { providerName: routedSidecar.providerName, provider: routedSidecar.provider },
      hostedTool: parsed._webSearch,
      settings: { model: routedSidecar.model, reasoning, timeoutMs, describeImages },
      maxSearches,
      routedModelStallTimeoutMs,
      stallTimeoutSec,
      streamRoutedModelOutput,
    };
  }

  // OpenAI backend: needs a ChatGPT login (main) and a forward provider to reach server-side web_search.
  if (!openAiSidecar) return undefined;
  return {
    backend: "openai",
    forwardSidecar: openAiSidecar,
    hostedTool: parsed._webSearch,
    settings: {
      model: cfg.model ?? DEFAULT_SIDECAR_MODEL, reasoning, timeoutMs, describeImages,
      ...(isCodexReserveRequestEligible(options.codexAuthPolicy ?? config, options.admission) ? { reserveCompatibility: true } : {}),
    },
    maxSearches,
    routedModelStallTimeoutMs,
    stallTimeoutSec,
    streamRoutedModelOutput,
  };
}
