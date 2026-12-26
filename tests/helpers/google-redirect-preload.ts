/**
 * Preloaded into every OpenCodex process a Colab end-to-end test starts. Requests to Google go to
 * the pretend one of the test, and every other address but this computer's is refused. So no test
 * process can reach Google, the internet or the user's own proxy, and no product code needs a way to
 * change where a credential is sent.
 */
const port = process.env.OCX_TEST_GOOGLE_PORT;
const front = `http://127.0.0.1:${port}`;
const realFetch = globalThis.fetch;
const HOSTS = /(?:^|\.)(?:googleapis\.com|runtime\.colab-fake\.invalid)$/;
/** Where an OpenCodex of the user listens by default. */
const DEFAULT_PROXY_PORT = "10100";

globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (port && HOSTS.test(url.hostname)) {
    const headers = new Headers(init?.headers);
    headers.set("x-test-url", url.href);
    return realFetch(front, { ...init, headers });
  }
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port !== DEFAULT_PROXY_PORT) return realFetch(input, init);
  throw Object.assign(new TypeError(`The test allows no request to ${url.host}`), { code: "ECONNREFUSED" });
}, { preconnect: realFetch.preconnect });

const RealWebSocket = globalThis.WebSocket;

globalThis.WebSocket = new Proxy(RealWebSocket, {
  construct(_target, [address, options]: [string, { headers?: Record<string, string> }?]) {
    const url = new URL(address);
    if (port && HOSTS.test(url.hostname)) {
      return new RealWebSocket(front.replace("http:", "ws:"), { ...options, headers: { ...options?.headers, "x-test-url": url.href } } as unknown as string[]);
    }
    throw new TypeError(`The test allows no WebSocket to ${url.host}`);
  },
});

// Windows has no signal another process can send, so the test asks here for what Ctrl-C does.
if (port && process.argv.includes("start")) {
  void realFetch(`${front}/stop`, { timeout: false } as BunFetchRequestInit).then(response => { if (response.ok) process.emit("SIGINT", "SIGINT"); }, () => undefined);
}
