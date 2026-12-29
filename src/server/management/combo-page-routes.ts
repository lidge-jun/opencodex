import type { ManagementContext } from "./context";

const comboPagePaths = new Set(["/api/combo-reply-labels", "/api/combo-suggestions", "/api/combo-suggestions/save"]);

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
