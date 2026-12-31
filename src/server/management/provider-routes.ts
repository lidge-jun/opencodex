import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { handleRouteFamily as handleProviderRead } from "./provider-read-routes";
import { handleRouteFamily as handleProviderReload } from "./provider-reload-routes";
import { handleRouteFamily as handleProviderWrite } from "./provider-write-routes";
import { handleRouteFamily as handleProviderAuxiliary } from "./provider-auxiliary-routes";
import { handleRouteFamily as handleProviderContext } from "./provider-context-routes";
import { handleRouteFamily as handleProviderPreset } from "./provider-preset-routes";

const routes = [handleProviderRead, handleProviderReload, handleProviderWrite, handleProviderAuxiliary, handleProviderContext, handleProviderPreset] as const;

export async function handleProviderRoutes(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, routes.map(handle => ({
    method: "*",
    path: /^\/api\/(?:provider-quotas|provider-context-caps|provider-presets|provider-request-pacing|providers)/,
    handle: routeCtx => handle(routeCtx),
  })));
}
