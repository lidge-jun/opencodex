/**
 * Dispatcher arm for the reads a client makes about its own data key: the hub usage it has
 * produced, the upstream account behind its relayed Codex quota, the quota windows of the provider
 * it is scoped to, and its own policy status. Each
 * handler admits the presenting key and checks the origin itself, and each is imported on first
 * use, so a proxy nobody queries this way loads none of them.
 */
import type { OcxConfig } from "../../types";
import type { RequestPolicyView } from "../auth-cors";

/**
 * Returns undefined, synchronously, when the request is not one of these reads, so the routes
 * after this arm keep their admission capture in the same turn.
 */
export function dispatchKeyScopedRead(
  req: Request,
  url: URL,
  config: OcxConfig,
  policy: RequestPolicyView,
): Promise<Response> | undefined {
  if (req.method !== "GET") return undefined;
  switch (url.pathname) {
    case "/v1/usage":
      return import("../hub-usage").then(({ handleHubUsage }) => handleHubUsage(req, config, policy));
    case "/v1/upstream-account":
      return import("../hub-upstream-account").then(({ handleHubUpstreamAccount }) => handleHubUpstreamAccount(req, config, policy));
    case "/v1/usage/windows":
      return import("../hub-usage-windows").then(({ handleHubUsageWindows }) => handleHubUsageWindows(req, config, policy));
    case "/v1/key/info":
      return import("../api-key-budgets/key-info").then(({ handleApiKeyInfo }) => handleApiKeyInfo(req, config, policy));
    default:
      return undefined;
  }
}
