














































import type { ManagementContext } from "./context";











import { dispatchManagementRoute } from "./route-dispatcher";


async function handleComboroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/combo-suggestions" || url.pathname === "/api/combo-suggestions/save") {
    const { handleComboSuggestionRoutes } = await import("./combo-suggestion-routes");
    return handleComboSuggestionRoutes(ctx);
  }
  return null;
}

const routes = [handleComboroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/combo-suggestions(?:\/save)?$/, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
