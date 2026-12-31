import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { handleRouteFamily as handleComboSuggestions } from "./combo-suggestion-routes-split";
import { handleRouteFamily as handleComboVerify } from "./combo-verify-routes";
import { handleRouteFamily as handleComboRead } from "./combo-read-routes";
import { handleRouteFamily as handleComboWrite } from "./combo-write-routes";
import { handleRouteFamily as handleComboDelete } from "./combo-delete-routes";

const routes = [handleComboSuggestions, handleComboVerify, handleComboRead, handleComboWrite, handleComboDelete] as const;

export async function handleComboRoutes(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, routes.map(handle => ({
    method: "*",
    path: /^\/api\/(?:combo-suggestions|combos)/,
    handle: routeCtx => handle(routeCtx),
  })));
}
