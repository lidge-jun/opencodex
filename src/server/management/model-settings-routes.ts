import { dispatchManagementRoute } from "./route-dispatcher";
import type { ModelRouteShared } from "./model-route-support";
import { handleModelSettings } from "./model-settings-apply";

async function handleModelRoute0(shared: ModelRouteShared): Promise<Response | null> {
  const { req, url } = shared.ctx;
  if (url.pathname === "/api/model-settings" && req.method === "PUT") return handleModelSettings(shared);
  return null;
}

const routes = [handleModelRoute0] as const;

export async function handleRouteFamily(shared: ModelRouteShared, _match?: RegExpMatchArray): Promise<Response | null> {
  return dispatchManagementRoute(shared.ctx, [
    { method: "*", path: /^\/api\/model-settings$/, handle: (_ctx, _match) => routes[0](shared) },
  ]);
}
