

import { handleCodexFeatureRoutes, isCodexFeatureRoute } from "./agent-feature-routes";


































































import { managementInferencePort, type ManagementContext } from "./context";

import { dispatchManagementRoute } from "./route-dispatcher";
import { GROK_APPLY_JOIN_MS, grokApplyEncoder, grokApplyFlight, grokApplyHighWaterBytes, grokApplyTestHooks, runGrokApplyFlight, injectionModelOptions, applyDesktopBestEffort, GrokApplyBusyError, injectionModelView } from "./agent-settings-routes-support";

async function handleAgentsettingsroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (isCodexFeatureRoute(url.pathname, req.method)) {
    const featureRoute = await handleCodexFeatureRoutes(ctx);
    if (featureRoute) return featureRoute;
  }
  return null;
}

const routes = [handleAgentsettingsroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\//, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
