import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { jsonResponse } from "../auth-cors";
import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { handleRouteFamily as handleConfigReads } from "./config-read-routes";
import { handleRouteFamily as handleConfigActions } from "./config-action-routes";
import { handleRouteFamily as handleConfigSettings } from "./config-settings-routes";
import { handleRouteFamily as handleConfigMutations } from "./config-mutation-settings-routes";
import { handleRouteFamily as handleConfigSidecar } from "./config-sidecar-routes";

const routes = [handleConfigReads, handleConfigActions, handleConfigSettings, handleConfigMutations, handleConfigSidecar] as const;

export async function handleConfigRoutes(ctx: ManagementContext): Promise<Response | null> {
  try {
    return await dispatchManagementRoute(ctx, routes.map(handle => ({
      method: "*",
      path: /^\/api\/(?:config|settings|startup-health|startup-action|windows-tray|diagnostics\/project-config|sync|update|shadow-call-settings|auto-review-settings|sidecar-settings)/,
      handle: routeCtx => handle(routeCtx),
    })));
  } catch (error) {
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
  }
}

export { syncEnabledClientIntegrations } from "./config-routes-support";
