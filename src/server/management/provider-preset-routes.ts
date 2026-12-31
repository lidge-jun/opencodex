
































import { deriveProviderPresets, providerConfigSeed } from "../../providers/derive";






























import { getProviderRegistryEntry, providerCapabilityError, unavailableProviders } from "../../providers/registry";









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
if (url.pathname === "/api/provider-presets" && req.method === "GET") {
    return jsonResponse({ providers: deriveProviderPresets(),
      ...(unavailableProviders.size ? { unavailable: [...unavailableProviders.values()].map(({ providerId, code }) => ({ id: providerId, code })) } : {}),
    });
  }
  return null;
}

const routes = [handleProviderroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/provider-presets$/, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
