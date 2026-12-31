





























































import { handleSidecarSettingsRoutes } from "./sidecar-settings-routes";















import { getCachedStartupHealth, getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";





import type { ManagementContext } from "./context";


import { dispatchManagementRoute } from "./route-dispatcher";


async function handleConfigroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
const sidecarRoute = await handleSidecarSettingsRoutes(ctx);
if (sidecarRoute) return sidecarRoute;
  return null;
}

const routes = [handleConfigroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/sidecar-settings$/, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
