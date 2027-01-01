import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { handleRouteFamily as handleOauthReadRoutes } from "./oauth-account-read-routes";
import { handleRouteFamily as handleOauthLoginRoutes } from "./oauth-account-login-routes";
import { handleRouteFamily as handleOauthMutationRoutes } from "./oauth-account-mutation-routes";
import { handleRouteFamily as handleOauthPoolRoutes } from "./oauth-account-pool-routes";
import { handleRouteFamily as handleOauthProbeRoutes } from "./oauth-account-probe-routes";
export { issueApiKeyInProcess, revokeApiKeyInProcess, type IssuedApiKey } from "./provider-key-routes";

const routes = [handleOauthReadRoutes, handleOauthLoginRoutes, handleOauthMutationRoutes, handleOauthPoolRoutes, handleOauthProbeRoutes] as const;

export async function handleOauthAccountRoutes(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/(?:providers|status|accounts|logout)|\/api\/key-providers)$/, handle: routeCtx => routes[0](routeCtx) },
    { method: "*", path: /^\/api\/oauth\/login(?:\/(?:cancel|code))?$/, handle: routeCtx => routes[1](routeCtx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: routeCtx => routes[2](routeCtx) },
    { method: "*", path: /^\/api\/pool\/settings$/, handle: routeCtx => routes[3](routeCtx) },
    { method: "*", path: /^\/api\/oauth\/accounts\/(?:probe|import)$/, handle: routeCtx => routes[4](routeCtx) },
  ]);
}
