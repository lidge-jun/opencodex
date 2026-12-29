/**
 * `GET /api/unified-quotas`: unified quota projection (`ocx.unified-quotas/1`) combining
 * Codex OAuth cache, provider reports, per-account OAuth/CLI caches, passive API-key limits,
 * and server-side Meta Muse 429 observations while keeping each configured provider separate.
 */
import type { ManagementContext } from "./context";
import { jsonResponse } from "../auth-cors";

export async function handleUnifiedQuotaRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname === "/api/unified-quotas" && req.method === "GET") {
    const provider = url.searchParams.get("provider")?.trim() || undefined;
    const refreshParam = url.searchParams.get("refresh");
    const refresh = refreshParam === "1" || refreshParam === "true";
    const { projectUnifiedQuotas } = await import("../../providers/quota-unified/unified-projection");
    const snapshot = await projectUnifiedQuotas(config, {
      ...(provider ? { provider } : {}),
      refresh,
    });
    const response = jsonResponse(snapshot, 200, req, config);
    response.headers.set("cache-control", "no-store");
    return response;
  }
  return null;
}
