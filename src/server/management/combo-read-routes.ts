










































import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";



import type { ManagementContext } from "./context";









import { resolveComboTargetProvider } from "../../combos/target-provider";

import { dispatchManagementRoute } from "./route-dispatcher";
import { sparseComboConfig, CONFIG_BOOKKEEPING_WARNING, configSaveStateUnknownResponse, publishedComboWarning, adoptPublishedCombos, publishedPutResponse, publishedDeleteResponse, parseVisionSidecarTargets, assertStoredRevision, revisionConflictResponse, comboListResponse, ComboWriteExpired, ComboRevisionConflict } from "./combo-routes-support";

async function handleComboroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/combos" && req.method === "GET") {
    const selectors = url.searchParams.getAll("fallbackTarget");
    if (selectors.length) {
      if (selectors.length > 64 || selectors.some(selector => selector.length > 512)) {
        return jsonResponse({ error: "Too many or oversized fallback targets" }, 400);
      }
      const { routeComboTargetModel } = await import("../../router");
      const { resolveComboTargetProvider } = await import("../../combos/target-provider");
      const { comboTargetRequiresConsent } = await import("../responses/combo-admission-snapshot");
      const routes = Object.fromEntries([...new Set(selectors)].map(selector => {
        const slash = selector.indexOf("/");
        const provider = selector.slice(0, slash);
        const model = selector.slice(slash + 1);
        const resolved = resolveComboTargetProvider(config, { provider });
        if (slash < 1 || !model || !resolved.provider || resolved.provider.disabled) return [selector, null];
        try {
          const route = routeComboTargetModel(config, { provider, model });
          return [selector, {
            provider: route.providerName, model: route.modelId,
            requiresConsent: comboTargetRequiresConsent(config, { provider, model }, true, route),
          }];
        } catch {
          return [selector, null];
        }
      }));
      return jsonResponse({ routes });
    }
    return comboListResponse(config);
  }
  return null;
}

const routes = [handleComboroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/combos$/, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
