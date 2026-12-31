








import { providerGcpCredentialInputResponse, removeProviderWithGcpCredentials } from "./provider-gcp-credential-routes";





import {
  DEFAULT_SUBAGENT_MODELS,
  adoptPersistedProviderIntoLiveConfig,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  modelDisplayNamesConfigError,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  nonBlankStringArrayConfigError,
  normalizeNonBlankStringArray,
  normalizeAutoReviewModelOverrides,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  requestPacingConfigError,
  readConfigAdmissionSnapshot,
  saveConfigPreservingClaudeCode,
  upstreamHttpVersionConfigError,
  validateConfigCandidate,
  withConfigMutationLockSync,
} from "../../config";





import { releaseRemovedProviderCredentials } from "./provider-credential-release";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { shadowInterceptProviderDependency } from "./shadow-call-validation";


import { comboDependsOnProviderRoute } from "./decision-model-validation";






import { clearModelCache, getProviderDiscoveryStatus } from "../../codex/model-cache";








import { providerCapabilityError } from "../../providers/registry";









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













import type { ManagementContext } from "./context";




import { dispatchManagementRoute } from "./route-dispatcher";


async function handleProviderroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/providers/openrouter-endpoints" && req.method === "GET") {
    return (await import("./openrouter-endpoints-route")).handleOpenRouterEndpointsRoute(ctx);
  }
  return null;
}

async function handleProviderroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/providers/test-completion" && req.method === "POST") return (await import("./provider-completion-test")).handleProviderCompletionTestRoute(ctx);
  return null;
}

async function handleProviderroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/providers/probe-capabilities" && req.method === "POST") return (await import("./provider-capability-probe")).handleProviderCapabilityProbeRoute(ctx);
  return null;
}

async function handleProviderroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname === "/api/providers/test" && ctx.req.method === "POST") {
    return (await import("./provider-test-probe")).handleProviderTestRoute(ctx);
  }
  return null;
}

async function handleProviderroutesRoute4(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/providers" && req.method === "DELETE") {
    const name = url.searchParams.get("name")?.trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    const fallbackDefault = name === config.defaultProvider
      ? Object.entries(config.providers)
        .find(([provider, providerConfig]) => provider !== name && providerConfig.disabled !== true && !providerCapabilityError(provider, providerConfig))
        ?.[0]
      : undefined;
    if (name === config.defaultProvider && !fallbackDefault) {
      return jsonResponse({
        error: "cannot delete the default provider when no enabled replacement remains",
        code: "last_provider",
      }, 409);
    }
    const dependentCombos = Object.entries(config.combos ?? {})
      .filter(([, combo]) => comboDependsOnProviderRoute(config, combo, name))
      .map(([id]) => id)
      .sort((a, b) => a.localeCompare(b));
    if (dependentCombos.length > 0) {
      return jsonResponse({
        error: `cannot delete provider "${name}" while combos depend on it`,
        code: "provider_has_dependent_combos",
        combos: dependentCombos,
      }, 409);
    }
    const { saveConfigPreservingClaudeCode: save } = await import("../../config");
    // Deleting still succeeds; the response names the shadow-call target left without a provider.
    const shadowDependency = shadowInterceptProviderDependency(config, name);
    const droppedCustomModels = removeProviderWithGcpCredentials(config, name, fallbackDefault, save);
    await releaseRemovedProviderCredentials(config, name);
    reconcileLiveStateStores();
    const { clearModelCache: clearCache } = await import("../../codex/model-cache");
    clearCache(name);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({
      success: true,
      ...(fallbackDefault ? { defaultProvider: fallbackDefault } : {}),
      ...(droppedCustomModels > 0 ? { droppedCustomModels } : {}),
      ...(shadowDependency ? { dependentShadowIntercept: shadowDependency } : {}),
      catalogRefresh,
    });
  }
  return null;
}

const routes = [handleProviderroutesRoute0, handleProviderroutesRoute1, handleProviderroutesRoute2, handleProviderroutesRoute3, handleProviderroutesRoute4] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/providers(?:\/(?:openrouter-endpoints|test-completion|probe-capabilities|test))?$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^\/api\/providers(?:\/(?:openrouter-endpoints|test-completion|probe-capabilities|test))?$/, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "*", path: /^\/api\/providers(?:\/(?:openrouter-endpoints|test-completion|probe-capabilities|test))?$/, handle: (_ctx, _match) => routes[2](ctx) },
    { method: "*", path: /^\/api\/providers(?:\/(?:openrouter-endpoints|test-completion|probe-capabilities|test))?$/, handle: (_ctx, _match) => routes[3](ctx) },
    { method: "*", path: /^\/api\/providers(?:\/(?:openrouter-endpoints|test-completion|probe-capabilities|test))?$/, handle: (_ctx, _match) => routes[4](ctx) },
  ]);
}
