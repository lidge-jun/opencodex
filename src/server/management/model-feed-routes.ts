import { modelFeedStatus } from "../../model-feed/reader";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";

export function handleModelFeedRoutes(ctx: ManagementContext): Response | null {
  if (ctx.req.method !== "GET" || ctx.url.pathname !== "/api/model-feed/status") return null;
  return jsonResponse({ ok: true, modelFeed: modelFeedStatus(ctx.config.modelFeed) }, 200, ctx.req, ctx.config);
}
