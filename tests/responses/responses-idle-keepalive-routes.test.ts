import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setSseIdleKeepaliveMsForTests } from "../../src/lib/sse-idle-keepalive";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { createServerTracker } from "../helpers/leftover-servers";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Real-server coverage for #9973: whatever serves POST /v1/responses, a client with an idle timeout
// must keep receiving bytes while the upstream is silent, and the stall deadline must still end it.
const KEEPALIVE = ": opencodex keepalive\n\n";
const CREATED = { type: "response.created", response: { id: "r1", status: "in_progress", output: [] } };
const enc = new TextEncoder();
const RealFetch = globalThis.fetch;
const RealWebSocket = globalThis.WebSocket;
const { startServer, stopLeftoverServers } = createServerTracker();
let dir: string;
let codexHome: ReturnType<typeof installIsolatedCodexHome>;
let oldHome: string | undefined;

beforeEach(() => {
  // Several comments fit before the stall; sse-idle-keepalive.test.ts pins the shipped interval.
  setSseIdleKeepaliveMsForTests(500);
  oldHome = process.env.OPENCODEX_HOME;
  codexHome = installIsolatedCodexHome("ocx-idle-routes-");
  dir = mkdtempSync(join(tmpdir(), "ocx-idle-routes-"));
  process.env.OPENCODEX_HOME = dir;
});
afterEach(async () => {
  setSseIdleKeepaliveMsForTests(null);
  globalThis.fetch = RealFetch;
  globalThis.WebSocket = RealWebSocket;
  await stopLeftoverServers();
  codexHome.restore();
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
  await flushConfigDirHardeningForTests();
  removeTreeWithRetry(dir);
});

/** A 200 SSE head, optionally one event, then nothing. */
function silentStream(created: boolean): Response {
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    if (created) controller.enqueue(enc.encode("event: response.created\ndata: " + JSON.stringify(CREATED) + "\n\n"));
  } }), { headers: { "content-type": "text/event-stream" } });
}

function config(extra: Partial<OcxConfig>, upstreamWebsocket: boolean): OcxConfig {
  return { port: 0, defaultProvider: "openai", stallTimeoutSec: 3, ...extra, providers: { ...extra.providers,
    openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      codexAccountMode: "direct", upstreamWebsocket },
  } } as unknown as OcxConfig;
}

async function collect(proxy: URL, model: string, codex = false): Promise<{ status: number; body: string }> {
  const response = await RealFetch(new URL("/v1/responses", proxy), {
    method: "POST",
    headers: { "content-type": "application/json", ...(codex
      ? { authorization: "Bearer " + fakeChatGptJwt({ chatgpt_account_id: "acct-1" }), "chatgpt-account-id": "acct-1" } : {}) },
    body: JSON.stringify({ model, stream: true, store: false, instructions: "x",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
    signal: AbortSignal.timeout(35_000),
  });
  return { status: response.status, body: await response.text() };
}

function expectKeptAliveUntilStall(result: { status: number; body: string }): void {
  expect(result.status).toBe(200);
  const keepalive = result.body.indexOf(KEEPALIVE);
  const stalled = result.body.indexOf("upstream_stall_timeout");
  expect(keepalive).toBeGreaterThanOrEqual(0);
  expect(stalled).toBeGreaterThan(keepalive);
}

test("HTTP upstreams: every /v1/responses route stays alive during silence and still stalls out", async () => {
  const upstream = Bun.serve({ port: 0, idleTimeout: 60,
    fetch: request => silentStream(!new URL(request.url).pathname.startsWith("/headers-only")) });
  let codexSends = 0;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "chatgpt.com") return RealFetch(input, init);
    codexSends += 1;
    return Promise.resolve(silentStream(true));
  }) as typeof fetch;
  try {
    const base = upstream.url.toString().replace(/\/$/, "");
    const keyed = (baseUrl: string) => ({ adapter: "openai-responses", baseUrl, apiKey: "k", allowPrivateNetwork: true });
    saveConfig(config({
      providers: { mock: keyed(base + "/v1"), quiet: keyed(base + "/headers-only/v1") },
      combos: { duo: { strategy: "failover", targets: [{ provider: "mock", model: "test-model" }] } },
    } as unknown as Partial<OcxConfig>, false));
    const proxy = startServer(0).url;
    const [keyedResult, headersOnly, combo, codex] = await Promise.all([
      collect(proxy, "mock/test-model"), collect(proxy, "quiet/test-model"),
      collect(proxy, "combo/duo"), collect(proxy, "gpt-6.2-sol", true),
    ]);
    expect(codexSends).toBe(1);
    for (const result of [keyedResult, headersOnly, combo, codex]) expectKeptAliveUntilStall(result);
  } finally { upstream.stop(true); }
}, 45_000);

test("Codex WebSocket upstream projected to SSE stays alive during silence and still stalls out", async () => {
  let sockets = 0;
  class SilentSocket {
    listeners = new Map<string, Array<(event: unknown) => void>>();
    constructor() { sockets += 1; queueMicrotask(() => this.emit("open", {})); }
    addEventListener(type: string, listener: (event: unknown) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
    }
    emit(type: string, event: unknown) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
    send() { queueMicrotask(() => this.emit("message", { data: JSON.stringify(CREATED) })); }
    close() {}
  }
  globalThis.WebSocket = SilentSocket as unknown as typeof WebSocket;
  saveConfig(config({}, true));
  const result = await collect(startServer(0).url, "gpt-6.2-sol", true);
  expect(sockets).toBe(1);
  expectKeptAliveUntilStall(result);
}, 45_000);
