import type { ManagementContext } from "./context";
import { jsonResponse } from "../auth-cors";

export async function handleQuotaPoolRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  // Any query (including a stray refresh=1) is ignored: the read has no active form.
  if (url.pathname === "/api/quota-pool" && req.method === "GET") {
    const { readQuotaPool } = await import("../../quota-pool/assemble");
    const result = await readQuotaPool(config);
    const response = result.ok
      ? jsonResponse(result.pool, 200, req, config)
      : jsonResponse({ error: result.error }, 503, req, config);
    response.headers.set("cache-control", "no-store");
    return response;
  }
  return null;
}
