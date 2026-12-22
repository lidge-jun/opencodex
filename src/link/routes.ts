import { matchVideoRoute } from "../lib/video-routes";

/** The caller's upstream Codex account key read (#9414); the child sends the link key as the dedicated header. */
export const UPSTREAM_ACCOUNT_PATH = "/v1/upstream-account";

const CONTEXT_PATHS = new Set([
  "/v1/alpha/history/v2/list_windows",
  "/v1/alpha/history/v2/list_items",
  "/v1/alpha/history/v2/read_item",
  "/v1/alpha/history/v2/search_contents",
  "/v1/alpha/notes/v2/thread_hint",
  "/v1/alpha/notes/v2/list_files_by_prefix",
  "/v1/alpha/notes/v2/read_file",
  "/v1/alpha/notes/v2/search_contents",
  "/v1/alpha/notes/v2/append_to_file",
  "/v1/alpha/notes/v2/write_file",
]);

// Shared fixture: tests/fixtures/link/ocx-child-conformance.json. Home classifies Bun's normalized
// pathname, so dot segments cannot reach this check; native Child classifies the raw target and
// rejects dot segments in canonical_path.
function canonicalLinkDataPath(pathname: string): boolean {
  if (pathname.endsWith("/") || pathname.includes("//")) return false;
  for (let i = 0; i < pathname.length; i += 1) {
    if (pathname[i] !== "%") continue;
    const escape = pathname.slice(i + 1, i + 3);
    if (!/^[0-9a-f]{2}$/i.test(escape)) return false;
    if (escape.toLowerCase() === "2f" || escape.toLowerCase() === "5c") return false;
    i += 2;
  }
  return true;
}

/** The link socket is an HTTP data plane; every upgrade header is rejected first. */
export function linkRouteAllowed(url: URL, req: Request): boolean {
  if (req.headers.has("upgrade")) return false;
  const { pathname } = url;
  if (!canonicalLinkDataPath(pathname)) return false;
  if (pathname === "/readyz") return req.method === "GET";
  if (pathname === "/v1/catalog" || pathname === "/v1/hub-state") {
    return req.method === "GET" || req.method === "HEAD";
  }
  if (pathname === "/v1/usage" || pathname === "/v1/models" || pathname === UPSTREAM_ACCOUNT_PATH) return req.method === "GET";
  if (pathname === "/v1/responses" || pathname === "/v1/responses/compact"
    || pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens"
    || pathname === "/v1/chat/completions" || pathname === "/v1/audio/transcriptions"
    || pathname === "/v1/alpha/search" || pathname === "/v1/memories/trace_summarize" || pathname === "/v1/images/generations"
    || pathname === "/v1/images/edits" || pathname === "/v1/live"
    || pathname === "/v1/realtime/calls" || CONTEXT_PATHS.has(pathname)) {
    return req.method === "POST";
  }
  if (pathname === "/v1/videos" || pathname.startsWith("/v1/videos/")) return matchVideoRoute(req.method, pathname) !== undefined;
  return req.method === "GET" && pathname.startsWith("/v1/opencodex/artifacts/");
}
