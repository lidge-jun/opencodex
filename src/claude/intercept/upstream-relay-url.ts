/** Join a request to the configured relay without changing its destination authority. */
export function upstreamRelayUrl(base: string, requestUrl: string): URL {
  const upstream = new URL(base);
  const request = new URL(requestUrl);
  upstream.pathname = upstream.pathname.replace(/\/$/, "") + request.pathname;
  upstream.search = [upstream.search.slice(1), request.search.slice(1)].filter(Boolean).join("&");
  upstream.hash = "";
  return upstream;
}
