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
