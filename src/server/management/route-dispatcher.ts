import type { ManagementContext } from "./context";

type ManagementRouteHandler = (
  ctx: ManagementContext,
  match: RegExpMatchArray | undefined,
) => Response | null | Promise<Response | null>;

export interface ManagementRoute {
  method: string | readonly string[];
  path: string | RegExp;
  handle: ManagementRouteHandler;
}

function methodMatches(method: string | readonly string[], actual: string): boolean {
  return method === "*" || (Array.isArray(method) ? method.includes(actual) : method === actual);
}

function pathMatch(path: string | RegExp, pathname: string): RegExpMatchArray | null | undefined {
  if (typeof path === "string") return path === pathname ? null : undefined;
  return pathname.match(path) ?? undefined;
}

export async function dispatchManagementRoute(
  ctx: ManagementContext,
  routes: readonly ManagementRoute[],
): Promise<Response | null> {
  for (const route of routes) {
    if (!methodMatches(route.method, ctx.req.method)) continue;
    const match = typeof route.path === "string"
      ? route.path === ctx.url.pathname ? null : undefined
      : pathMatch(route.path, ctx.url.pathname);
    if (match === undefined) continue;
    const response = await route.handle(ctx, match ?? undefined);
    if (response !== null) return response;
  }
  return null;
}
