import type { ManagementContext } from "./context";

export function pathInManagementNamespace(pathname: string, prefix: string, includeChildren = true): boolean {
  return pathname === prefix || (includeChildren && pathname.startsWith(`${prefix}/`));
}

export async function handleColabRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/colab")) return null;
  if (pathInManagementNamespace(ctx.url.pathname, "/api/colab/clients")) {
    const { handleColabClientRoutes } = await import("./colab-client-routes");
    return handleColabClientRoutes(ctx);
  }
  const { handleColabRoutes } = await import("./colab-routes");
  return handleColabRoutes(ctx);
}

const COLAB_CONTENT_PATH = /^\/api\/colab\/(?:run|runtimes\/[a-z0-9-]{1,63}\/files)$/;

export function managementBodyTooLarge(req: Request, pathname: string): boolean {
  if (req.method !== "POST" && req.method !== "PUT" && req.method !== "PATCH") return false;
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  return Number.isFinite(contentLength) && contentLength > 2 * 1024 * 1024 && !COLAB_CONTENT_PATH.test(pathname);
}
