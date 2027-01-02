import { MANAGEMENT_ROUTES, type RouteDeprecation } from "./route-registry";

const DEPRECATED_ROUTES = new Map<string, RouteDeprecation>();
for (const route of MANAGEMENT_ROUTES) {
  if (route.deprecated) {
    DEPRECATED_ROUTES.set(`${route.method} ${route.path}`, route.deprecated);
  }
}

function replacementPath(replacement: string): string | null {
  const space = replacement.indexOf(" ");
  if (space <= 0) return null;
  const path = replacement.slice(space + 1).trim();
  return path.startsWith("/") ? path : null;
}

function deprecatedManagementRoute(method: string, pathname: string): RouteDeprecation | undefined {
  return DEPRECATED_ROUTES.get(`${method.toUpperCase()} ${pathname}`);
}

export function applyRouteDeprecationHeaders(method: string, pathname: string, response: Response): Response {
  const deprecation = deprecatedManagementRoute(method, pathname);
  if (!deprecation) return response;
  const successor = replacementPath(deprecation.replacement);
  const successorLink = successor ? `<${successor}>; rel="successor-version"` : null;
  try {
    response.headers.set("Deprecation", "true");
    if (successorLink) response.headers.append("Link", successorLink);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("Deprecation", "true");
    if (successorLink) headers.append("Link", successorLink);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
