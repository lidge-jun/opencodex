/**
 * Volcengine Ark subscription plan destination identification (Agent Plan & Coding Plan).
 *
 * Agent Plan (`/api/plan[/v3]`) and Coding Plan (`/api/coding[/v3]`) sit on Ark regional
 * hosts (`ark.<region>.volces.com`), share the same Volcengine AccessKey pair for control-plane
 * OpenAPI usage queries, and do NOT expose an unauthenticated/plan-key `/models` listing
 * (`/api/plan/v3/models` returns 401/404; `/api/coding/v3/models` returns the full PAYG catalog).
 * Pay-as-you-go endpoints (`/api/v3`, `/api/compatible`) are deliberately excluded.
 */

export type VolcengineArkPlan = "agent" | "coding";

const VOLCENGINE_ARK_HOST_RE = /^ark\.[a-z0-9-]+\.volces\.com$/i;
const VOLCENGINE_DEFAULT_REGION = "cn-beijing";

function parseArkUrl(baseUrl: string | undefined): URL | null {
  if (typeof baseUrl !== "string") return null;
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.port && parsed.port !== "443") return null;
  if (!VOLCENGINE_ARK_HOST_RE.test(parsed.hostname)) return null;
  return parsed;
}

/**
 * Identify whether `baseUrl` points at Volcengine Ark's Agent Plan (`/api/plan*`) or Coding Plan
 * (`/api/coding*`). Pay-as-you-go `/api/v3` and any non-Ark host return `null`.
 */
export function volcengineArkPlanForBaseUrl(baseUrl: string | undefined): VolcengineArkPlan | null {
  const parsed = parseArkUrl(baseUrl);
  if (!parsed) return null;
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  if (path === "/api/plan" || path.startsWith("/api/plan/")) return "agent";
  if (path === "/api/coding" || path.startsWith("/api/coding/")) return "coding";
  return null;
}

/** Extract the Volcengine region from an Ark data-plane base URL, defaulting to `cn-beijing`. */
export function volcengineArkRegionForBaseUrl(baseUrl: string | undefined): string {
  const parsed = parseArkUrl(baseUrl);
  if (!parsed) return VOLCENGINE_DEFAULT_REGION;
  const region = parsed.hostname
    .toLowerCase()
    .split(".")
    .find(part => part.startsWith("cn-") || part.startsWith("ap-"));
  return region ?? VOLCENGINE_DEFAULT_REGION;
}

/** Built-in registry id for an Ark subscription plan destination, or undefined. */
export function volcengineArkPlanRegistryId(
  baseUrl: string | undefined,
): "volcengine-agent-plan" | "volcengine-coding-plan" | undefined {
  const plan = volcengineArkPlanForBaseUrl(baseUrl);
  if (plan === "agent") return "volcengine-agent-plan";
  if (plan === "coding") return "volcengine-coding-plan";
  return undefined;
}
