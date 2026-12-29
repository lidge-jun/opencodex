import type { ManagementContext } from "./context";

const comboPagePaths = new Set(["/api/combo-reply-labels", "/api/combo-suggestions", "/api/combo-suggestions/save"]);

/**
 * Only the Combos page reads its suggestion and reply label settings, so their routes load on demand.
 * Undefined means the path belongs to neither. The caller then continues synchronously with its own routes.
 */
export function handleComboPageRoutes(ctx: ManagementContext): Promise<Response | null> | undefined {
  return comboPagePaths.has(ctx.url.pathname) ? loadComboPageRoutes(ctx) : undefined;
}

async function loadComboPageRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { pathname } = ctx.url;
  if (pathname === "/api/combo-reply-labels") {
    const { handleReplyLabelRoutes } = await import("./reply-label-routes");
    return handleReplyLabelRoutes(ctx);
  }
  if (pathname === "/api/combo-suggestions" || pathname === "/api/combo-suggestions/save") {
    const { handleComboSuggestionRoutes } = await import("./combo-suggestion-routes");
    return handleComboSuggestionRoutes(ctx);
  }
  return null;
}
