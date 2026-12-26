/**
 * GET /api/providers. Writes stay in the provider route handler.
 */
import { getCodexModelEntitlementStatus } from "../../codex/model-entitlements";
import { getProviderDiscoveryStatus } from "../../codex/model-cache";
import { providerTlsProfileDiagnostic } from "../../lib/provider-tls-profile";
import { isCanonicalOpenAiForwardProvider, supportsNativeResponsesCompactEndpoint, supportsNativeResponsesCompactionTrigger } from "../../providers/openai-tiers";
import { providerCodexAccountMode } from "../../providers/registry";
import { providerFastOptInEntry } from "../../providers/fast-opt-in";
import { providerHasStoredApiKey } from "../../providers/api-keys";
import { xaiResponsesOptInState } from "../../providers/xai-responses-opt-in";
import { jsonResponse, publicProviderBaseUrl } from "../auth-cors";
import { codexDaybreakProviderSummary } from "./provider-capability-config";
import type { ManagementContext } from "./context";

export function handleProviderListRoute(ctx: ManagementContext): Response {
  const { config } = ctx;
    return jsonResponse(Object.entries(config.providers).map(([name, p]) => ({
      name, adapter: p.adapter, baseUrl: publicProviderBaseUrl(p.baseUrl), defaultModel: p.defaultModel,
      hasApiKey: providerHasStoredApiKey(p),
      // Presence only (#959 review): header names and values never leave the process.
      hasHeaders: !!p.headers && Object.keys(p.headers).length > 0,
      allowPrivateNetwork: p.allowPrivateNetwork === true,
      ...(p.videoApi ? { videoApi: p.videoApi } : {}),
      preserveResponsesReasoningContent: p.preserveResponsesReasoningContent,
      promoteAdditionalTools: p.promoteAdditionalTools,
      forwardAdvisorTool: p.forwardAdvisorTool,
      liveModels: p.liveModels !== false,
      requestPacing: p.requestPacing,
      models: p.models ?? [],
      contextWindow: p.contextWindow, inferContextWindow: p.inferContextWindow,
      modelContextWindows: p.modelContextWindows, modelContextTiers: p.modelContextTiers,
      modelCapabilities: p.modelCapabilities, modelCapabilityProbes: p.modelCapabilityProbes,
      pinnedReasoningEffort: p.pinnedReasoningEffort, modelPinnedReasoningEfforts: p.modelPinnedReasoningEfforts,
      modelAutoCompactTokenLimits: p.modelAutoCompactTokenLimits, modelSupportsServiceTier: p.modelSupportsServiceTier,
      modelSuppressSyntheticMax: p.modelSuppressSyntheticMax, noStructuredOutputModels: p.noStructuredOutputModels,
      noJsonSchemaModels: p.noJsonSchemaModels,
      unsupportedHostedTools: p.unsupportedHostedTools,
      unsupportedHostedToolsWithClientTools: p.unsupportedHostedToolsWithClientTools,
      retainModels: p.retainModels, embeddingModels: p.embeddingModels,
      omitReasoningEffortWithToolsModels: p.omitReasoningEffortWithToolsModels,
      upstreamHttpVersion: p.upstreamHttpVersion,
      transientRetryOn5xx: p.transientRetryOn5xx,
      upstreamWebsocket: p.upstreamWebsocket, // Unset keeps upstream WebSocket enabled for canonical OpenAI.
      authMode: p.authMode,
      apiKeyTransport: p.apiKeyTransport,
      disabled: p.disabled === true,
      codexAccountMode: providerCodexAccountMode(name, p),
      ...(supportsNativeResponsesCompactEndpoint(name, p) && supportsNativeResponsesCompactionTrigger(p)
        ? { nativeOnlyCompaction: true }
        : {}),
      ...codexDaybreakProviderSummary(name, p),
      ...(name === "xai" ? { xaiResponsesOptInState: xaiResponsesOptInState(p) } : {}),
      // Only opt-in Fast lanes (Anthropic fast mode bills usage credits) get a dashboard switch.
      ...(providerFastOptInEntry(name, p) ? { fastOptIn: { enabled: p.fastEnabled === true } } : {}),
      discovery: p.liveModels === false ? undefined : getProviderDiscoveryStatus(name), ...providerTlsProfileDiagnostic(name, p),
      ...(name === "openai" && isCanonicalOpenAiForwardProvider(p)
        ? { entitlement: getCodexModelEntitlementStatus(config) }
        : {}),
    })));
}
