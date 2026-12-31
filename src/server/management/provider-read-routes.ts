







import { providerHasStoredApiKey } from "../../providers/api-keys";









import { agyAcpProviderFields } from "./provider-agy-acp-fields";

















import { effectiveGoogleMode, providerCodexAccountMode, providerMatchesRegistryTransport } from "../../providers/registry";




import { clearAccountQuotaCache, clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { clearPassiveKeyLimits, listPassiveKeyLimits, passiveProviderOwnership } from "../../providers/passive-key-observation";
import { deriveServerMuseLimitObservation, MUSE_PROVIDER_ID } from "../../providers/quota-unified/muse-observation";
import { isPassiveRead } from "../../lib/passive-read";
import { projectOpenAiPrepaidBalance } from "../../providers/quota-unified/openai-prepaid-projection";
import { providerRoutingQuota } from "./provider-routing-quota";



import { handleProviderKeyPacingRoutes } from "./provider-key-pacing-routes";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider, supportsNativeResponsesCompactEndpoint, supportsNativeResponsesCompactionTrigger } from "../../providers/openai-tiers";



import { clearModelCache, getProviderDiscoveryStatus } from "../../codex/model-cache";
import { getCodexModelEntitlementStatus } from "../../codex/model-entitlements";








import { providerFastOptInEntry } from "../../providers/fast-opt-in";





import { filterRequestLogs, getRequestLogEntries, type RequestLogEntry } from "../request-log";


import {
  isAllowedRequestOrigin,
  jsonResponse,
  parseProviderEditorConfigDTO,
  providerEditorConfigDTO,
  providerManagementConfigError,
  publicProviderBaseUrl,
  safeConfigDTO,
  type ProviderEditorConfigDTO,
} from "../auth-cors";
import { codexDaybreakModelOptionsResponse, codexDaybreakProviderSummary, providerCatalogCapabilityConfigError } from "./provider-capability-config";







import {
  XAI_RESPONSES_OPT_IN_MODELS,
  XAI_RESPONSES_DEFAULT_VERSION,
  xaiResponsesOptInState,
} from "../../providers/xai-responses-opt-in";




import type { ManagementContext } from "./context";


import { providerTlsProfileDiagnostic } from "../../lib/provider-tls-profile";

import { dispatchManagementRoute } from "./route-dispatcher";


async function handleProviderroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/provider-quotas" && req.method === "GET") {
    const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const snapshot = await fetchProviderQuotaReports(config, forceRefresh);
    const now = Date.now();
    const reports = snapshot.reports.some(report => report.provider === MUSE_PROVIDER_ID)
      ? snapshot.reports
      : (() => {
          const muse = deriveServerMuseLimitObservation(config, getRequestLogEntries(), now);
          return muse ? [...snapshot.reports, muse.report] : snapshot.reports;
        })();
    // Remote Link and Hub reads arrive passively, and another device never learns the organization.
    const openaiPrepaidBalance = projectOpenAiPrepaidBalance(config, snapshot.reports, { withholdOrganization: isPassiveRead() });
    return jsonResponse({
      ...snapshot,
      passiveKeyLimits: listPassiveKeyLimits(config),
      ...(openaiPrepaidBalance ? { openaiPrepaidBalance } : {}),
      reports: reports.map(report => ({
        ...report,
        routingQuota: providerRoutingQuota(config, report.provider, now),
      })),
    });
  }
  return null;
}

async function handleProviderroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
const keyPacingResponse = handleProviderKeyPacingRoutes(ctx);
if (keyPacingResponse) return keyPacingResponse;
  return null;
}

async function handleProviderroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/providers/daybreak-models" && req.method === "GET") return jsonResponse(await codexDaybreakModelOptionsResponse(config), 200, req, config);
  return null;
}

async function handleProviderroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/providers" && req.method === "GET") {
    return jsonResponse(Object.entries(config.providers).map(([name, p]) => ({
      name, adapter: p.adapter, baseUrl: publicProviderBaseUrl(p.baseUrl), defaultModel: p.defaultModel,
      hasApiKey: providerHasStoredApiKey(p),
      // Presence only (#959 review): header names and values never leave the process. The one exception is
      // an `org-` identifier from OpenAI-Organization, shown on this device only (openai-prepaid-projection.ts).
      hasHeaders: !!p.headers && Object.keys(p.headers).length > 0,
      allowPrivateNetwork: p.allowPrivateNetwork === true,
      ...(p.videoApi ? { videoApi: p.videoApi } : {}),
      preserveResponsesReasoningContent: p.preserveResponsesReasoningContent,
      promoteAdditionalTools: p.promoteAdditionalTools,
      forwardAdvisorTool: p.forwardAdvisorTool,
      liveModels: p.liveModels !== false, modelDiscovery: p.modelDiscovery,
      requestPacing: p.requestPacing,
      models: p.models ?? [],
      contextWindow: p.contextWindow, inferContextWindow: p.inferContextWindow,
      modelContextWindows: p.modelContextWindows, modelContextTiers: p.modelContextTiers, githubCopilotHost: p.githubCopilotHost,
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
      upstreamWebsocketCooldown: p.upstreamWebsocketCooldown,
      authMode: p.authMode,
      apiKeyTransport: p.apiKeyTransport,
      disabled: p.disabled === true,
      codexAccountMode: providerCodexAccountMode(name, p),
      ...(supportsNativeResponsesCompactEndpoint(name, p) && supportsNativeResponsesCompactionTrigger(p)
        ? { nativeOnlyCompaction: true }
        : {}),
      ...codexDaybreakProviderSummary(name, p),
      ...agyAcpProviderFields(name, p),
      ...(name === "xai" ? { xaiResponsesOptInState: xaiResponsesOptInState(p) } : {}),
      // Only opt-in Fast lanes (Anthropic fast mode bills usage credits) get a dashboard switch.
      ...(providerFastOptInEntry(name, p) ? { fastOptIn: { enabled: p.fastEnabled === true } } : {}),
      discovery: p.liveModels === false ? undefined : getProviderDiscoveryStatus(name), ...providerTlsProfileDiagnostic(name, p),
      ...(name === "openai" && isCanonicalOpenAiForwardProvider(p)
        ? { entitlement: getCodexModelEntitlementStatus(config) }
        : {}),
    })));
  }
  return null;
}

const routes = [handleProviderroutesRoute0, handleProviderroutesRoute1, handleProviderroutesRoute2, handleProviderroutesRoute3] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^(?:\/api\/provider-quotas|\/api\/provider-request-pacing|\/api\/providers|\/api\/providers\/daybreak-models)$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^(?:\/api\/provider-quotas|\/api\/provider-request-pacing|\/api\/providers|\/api\/providers\/daybreak-models)$/, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "*", path: /^(?:\/api\/provider-quotas|\/api\/provider-request-pacing|\/api\/providers|\/api\/providers\/daybreak-models)$/, handle: (_ctx, _match) => routes[2](ctx) },
    { method: "*", path: /^(?:\/api\/provider-quotas|\/api\/provider-request-pacing|\/api\/providers|\/api\/providers\/daybreak-models)$/, handle: (_ctx, _match) => routes[3](ctx) },
  ]);
}
