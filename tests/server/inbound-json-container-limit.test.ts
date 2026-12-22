import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { ServerWebSocket } from "bun";
import { startClaudeInterceptListener } from "../../src/claude/intercept/listener";
import { createLocalInterceptCa, issueLocalInterceptLeaf } from "../../src/claude/intercept/local-ca";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { MAX_JSON_BODY_CONTAINERS } from "../../src/lib/json-container-count";
import { startServer } from "../../src/server";
import type { ServeOptionsContext } from "../../src/server/index/serve-options";
import { createWebsocketHandler } from "../../src/server/index/websocket-handler";
import {
  markInternalRequestBody,
  readBoundedJsonRequestBody,
  TooManyJsonContainersError,
} from "../../src/server/request-decompress";
import type { WsData } from "../../src/server/ws-bridge";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";

const MIB = 1024 * 1024;
/** JSON text holding exactly this many arrays, the outer one included. */
const arrays = (count: number) => "[" + Array.from({ length: count - 1 }, () => "[]").join(",") + "]";
const OVER = arrays(MAX_JSON_BODY_CONTAINERS + 1);
const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("http://localhost/v1/responses", { method: "POST", headers, body });

describe("reading a JSON body", () => {
  test("accepts exactly the limit and refuses one more", async () => {
    const parsed = await readBoundedJsonRequestBody(post(arrays(MAX_JSON_BODY_CONTAINERS)), 64 * MIB) as unknown[];
    expect(parsed.length).toBe(MAX_JSON_BODY_CONTAINERS - 1);
    await expect(readBoundedJsonRequestBody(post(OVER), 64 * MIB)).rejects.toBeInstanceOf(TooManyJsonContainersError);
  });

  test("counts the decompressed body", async () => {
    // Text that does not compress keeps the body under the separate compression ratio limit.
    const noise = Array.from({ length: 8 }, () => Buffer.from(crypto.getRandomValues(new Uint8Array(65_536))).toString("base64")).join("");
    const body = zstdCompressSync(Buffer.from('{"text":"' + noise + '","list":' + OVER + "}"));
    await expect(readBoundedJsonRequestBody(post(body, { "content-encoding": "zstd" }), 64 * MIB))
      .rejects.toBeInstanceOf(TooManyJsonContainersError);
  });

  test("a large body made of text is accepted", async () => {
    const text = "[{\"".repeat(MAX_JSON_BODY_CONTAINERS);
    expect(await readBoundedJsonRequestBody(post(JSON.stringify({ text })), 64 * MIB)).toEqual({ text });
  });

  test("stops the upload once the limit is passed", async () => {
    const chunk = new TextEncoder().encode("[".repeat(65_536));
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent += chunk.length; controller.enqueue(chunk); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const req = new Request("http://localhost/v1/responses", { method: "POST", body, duplex: "half" } as RequestInit);
    await expect(readBoundedJsonRequestBody(req, 64 * MIB)).rejects.toBeInstanceOf(TooManyJsonContainersError);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(MAX_JSON_BODY_CONTAINERS + 4 * chunk.length);
  });

  test("does not count a request the proxy built from an accepted body again", async () => {
    const parsed = await readBoundedJsonRequestBody(markInternalRequestBody(post(OVER)), 64 * MIB) as unknown[];
    expect(parsed.length).toBe(MAX_JSON_BODY_CONTAINERS);
  });
});

test("the Claude intercept listener refuses a body it would parse for its model", async () => {
  const ca = createLocalInterceptCa();
  let forwarded = 0;
  const forward = async () => { forwarded++; return Response.json({}); };
  const listener = startClaudeInterceptListener({
    leaf: issueLocalInterceptLeaf(ca, ["127.0.0.1"]),
    upstreamBase: "https://api.anthropic.com",
    fetchImpl: forward as unknown as typeof fetch,
    dispatch: forward,
    // Asked twice, as a route decision may: the second answer must not read a cancelled body.
    routeRequest: async (_req, peekModel) => (await peekModel()) === "routed" && (await peekModel()) === "routed" ? "router" : "relay-native",
  });
  try {
    const send = (list: string) => fetch("https://127.0.0.1:" + listener.port + "/v1/messages", {
      method: "POST", body: '{"model":"routed","list":' + list + "}", tls: { ca: ca.certPem },
    });
    expect((await send("[]")).status).toBe(200);
    expect(forwarded).toBe(1);
    const refused = await send(OVER);
    expect(refused.status).toBe(413);
    expect((await refused.json() as { error: { type: string } }).error.type).toBe("request_too_large");
    expect(forwarded).toBe(1);

    // The rest of a refused upload is not read.
    const chunk = new Uint8Array(MIB).fill(0x5b);
    const total = 96;
    let sent = 0;
    const upload = await fetch("https://127.0.0.1:" + listener.port + "/v1/messages", {
      method: "POST", tls: { ca: ca.certPem }, duplex: "half",
      body: new ReadableStream<Uint8Array>({
        pull(controller) { if (sent++ < total) controller.enqueue(chunk); else controller.close(); },
      }, { highWaterMark: 0 }),
    } as RequestInit).then(response => response.status, () => "closed");
    expect([413, "closed"]).toContain(upload);
    expect(sent).toBeLessThan(total / 2);
    expect(forwarded).toBe(1);
  } finally { await listener.stop(true); }
}, 30_000);

test("a WebSocket frame over the limit gets a 413 error frame", () => {
  const sent: Array<{ status?: number; error?: { code?: string; message?: string } }> = [];
  const handler = createWebsocketHandler({ config: getDefaultConfig(), deps: {} } as unknown as ServeOptionsContext);
  const ws = { readyState: 1, data: {}, send: (text: string) => sent.push(JSON.parse(text)) } as unknown as ServerWebSocket<WsData>;
  handler.message(ws, '{"type":"response.create","secret":"private-text","input":' + OVER + "}");
  expect(sent.length).toBe(1);
  expect(sent[0]!.status).toBe(413);
  expect(sent[0]!.error?.code).toBe("inbound_body_too_large");
  expect(sent[0]!.error?.message).not.toContain("private-text");
});

describe("over HTTP, with a combo of two providers", () => {
  let home: string;
  let previousHome: string | undefined;
  let codexHome: IsolatedCodexHome;
  let upstreamHits = 0;
  let upstream: ReturnType<typeof Bun.serve>;
  let server: ReturnType<typeof startServer>;

  beforeAll(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-json-container-limit-"));
    process.env.OPENCODEX_HOME = home;
    codexHome = installIsolatedCodexHome("ocx-json-container-limit-codex-");
    upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      upstreamHits++;
      return Response.json({ error: { message: "fixture refusal" } }, { status: 400 });
    } });
    const provider = { adapter: "openai-chat", baseUrl: "http://127.0.0.1:" + upstream.port + "/v1", apiKey: "synthetic", allowPrivateNetwork: true, models: ["m"] };
    saveConfig({
      ...getDefaultConfig(), defaultProvider: "one", providers: { one: provider, two: provider },
      combos: { pair: { strategy: "failover", targets: [{ provider: "one", model: "m" }, { provider: "two", model: "m" }] } },
    } as Parameters<typeof saveConfig>[0]);
    server = startServer(0);
  });
  afterAll(async () => {
    await server.stop(true);
    await upstream.stop(true);
    await drainAndRemoveFixtureRoots({
      roots: [{ path: home }, { path: codexHome.path }],
      restoreEnvironment() {
        if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previousHome;
        codexHome.restoreEnvironment();
      },
    });
  });

  const user = '[{"role":"user","content":"private-text"}]';
  // Chat Completions answers every body it cannot read with 400, a body that is too large included.
  const routes: Array<[path: string, status: number, body: (list: string) => string]> = [
    ["/v1/responses", 413, list => '{"model":"combo/pair","input":"private-text","list":' + list + "}"],
    ["/v1/responses/compact", 413, list => '{"model":"combo/pair","input":"private-text","list":' + list + "}"],
    ["/v1/chat/completions", 400, list => '{"model":"combo/pair","messages":' + user + ',"list":' + list + "}"],
    ["/v1/messages", 413, list => '{"model":"combo/pair","max_tokens":8,"messages":' + user + ',"list":' + list + "}"],
    ["/v1/messages/count_tokens", 413, list => '{"model":"combo/pair","messages":' + user + ',"list":' + list + "}"],
    ["/v1beta/models/combo%2Fpair:generateContent", 413, list => '{"contents":[{"parts":[{"text":"private-text"}]}],"list":' + list + "}"],
  ];
  const send = (path: string, body: string) => fetch("http://127.0.0.1:" + server.port + path, {
    method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" }, body,
  });

  test("the combo reaches the provider when the body is small", async () => {
    upstreamHits = 0;
    await (await send("/v1/chat/completions", routes[2]![2]("[]"))).text();
    expect(upstreamHits).toBeGreaterThan(0);
  }, 30_000);

  for (const [path, status, body] of routes) {
    test(path + " refuses it without contacting a provider or repeating its content", async () => {
      upstreamHits = 0;
      const response = await send(path, body(OVER));
      const text = await response.text();
      expect({ status: response.status, upstreamHits }).toEqual({ status, upstreamHits: 0 });
      expect(JSON.parse(text).error.message).toMatch(path.startsWith("/v1beta") ? /too large/ : /more than 1000000 objects and arrays/);
      expect(text).not.toContain("private-text");
    }, 30_000);
  }
});
