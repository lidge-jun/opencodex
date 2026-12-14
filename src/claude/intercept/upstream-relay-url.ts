/**
 * Known full API endpoint path suffixes that operators sometimes paste into
 * `claudeCode.anthropicBaseUrl` (e.g. a full OpenAI or Messages URL). Stripping
 * them before joining `/v1/messages` avoids double-path 404s like
 * `.../v1/chat/completions/v1/messages` or `.../v1/messages/v1/messages`, while
 * preserving gateway prefixes such as `/claude`, `/anthropic`, or `/zen/go`.
 * Ordered longest/most-specific first; matched case-insensitively.
 */
const FULL_CLAUDE_ENDPOINT_SUFFIXES = [
  "/v1/messages/count_tokens",
  "/v1/messages",
  "/v1/chat/completions",
  "/chat/completions",
] as const;

/** Strip a known full endpoint suffix and trailing slashes from a URL pathname. */
export function stripClaudeEndpointSuffix(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  const lower = trimmed.toLowerCase();
  for (const suffix of FULL_CLAUDE_ENDPOINT_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      return trimmed.slice(0, trimmed.length - suffix.length).replace(/\/+$/, "");
    }
  }
  return trimmed;
}

/**
 * Canonical base URL for native Anthropic Messages passthrough: trims trailing slashes,
 * strips known full endpoint suffixes and trailing `/v1` while keeping gateway prefixes
 * (including `/claude`), and drops fragments.
 * Falls back to trimming trailing slashes if `baseUrl` is not a valid URL.
 */
export function normalizeNativeAnthropicBaseUrl(baseUrl: string): string {
  const raw = baseUrl.trim();
  try {
    const parsed = new URL(raw);
    let path = stripClaudeEndpointSuffix(parsed.pathname);
    if (path.toLowerCase().endsWith("/v1")) {
      path = path.slice(0, path.length - 3).replace(/\/+$/, "");
    }
    parsed.pathname = path || "/";
    parsed.hash = "";
    const href = parsed.href;
    return parsed.pathname === "/" && !parsed.search ? href.replace(/\/$/, "") : href;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

/** Join a request to the configured relay without changing its destination authority. */
export function upstreamRelayUrl(base: string, requestUrl: string): URL {
  const upstream = new URL(base);
  const request = new URL(requestUrl);
  upstream.pathname = upstream.pathname.replace(/\/$/, "") + request.pathname;
  upstream.search = [upstream.search.slice(1), request.search.slice(1)].filter(Boolean).join("&");
  upstream.hash = "";
  return upstream;
}
