import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import {
  createRequestContainerBudget,
  MAX_ACTIVE_REQUEST_CONTAINERS,
  requestContainerBudget,
  UNCHARGED_REQUEST_CONTAINERS,
} from "../../src/server/request-container-budget";
import { createWebsocketHandler } from "../../src/server/index/websocket-handler";
import { getActiveTurnCount } from "../../src/server/lifecycle";
import * as forwardHeaders from "../../src/server/ws-bridge";
import { observeRequestLogsForTests } from "../../src/server/request-log";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";

/** The largest real session measured for the per-request limit. */
const LARGEST_SESSION = 11_138;
const LARGE = 30_000;
const list = (count: number) => "[" + Array.from({ length: count - 1 }, () => "[]").join(",") + "]";
const charged = () => requestContainerBudget.metrics().charged;

async function settled(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

describe("the budget", () => {
  test("does not charge a request of ordinary size, however full it is", () => {
    const budget = createRequestContainerBudget(100_000);
    const full = budget.tryCharge(100_000)!;
    for (let i = 0; i < 256; i++) expect(budget.tryCharge(UNCHARGED_REQUEST_CONTAINERS)).not.toBeNull();
    expect(budget.metrics()).toEqual({ charged: 100_000, peak: 100_000, refused: 0 });
    full.release();
  });

  test("refuses what does not fit and accepts it again after a release", () => {
    const budget = createRequestContainerBudget(100_000);
    const first = budget.tryCharge(60_000)!;
    expect(budget.tryCharge(40_001)).toBeNull();
    expect(budget.metrics()).toEqual({ charged: 60_000, peak: 60_000, refused: 1 });
    first.release();
    first.release();
    expect(budget.metrics().charged).toBe(0);
    budget.tryCharge(40_001)!.release();
    expect(budget.metrics().charged).toBe(0);
  });

  test("always accepts a request that is alone", () => {
    const budget = createRequestContainerBudget(50_000);
    const alone = budget.tryCharge(1_000_000)!;
    expect(alone).not.toBeNull();
    alone.release();
    expect(budget.metrics().charged).toBe(0);
  });

  test("tracks each owner's charge and tells waiting on others from exceeding the limit alone", () => {
    const budget = createRequestContainerBudget(100_000);
    const turn = {};
    const own = budget.tryCharge(60_000, turn)!;
    expect(budget.fitsWithoutOthers(40_000, turn)).toBe(true);
    expect(budget.fitsWithoutOthers(40_001, turn)).toBe(false);
    const other = budget.tryCharge(30_000)!;
    expect(budget.tryCharge(40_000, turn)).toBeNull();
    expect(budget.fitsWithoutOthers(40_000, turn)).toBe(true);
    expect(budget.fitsWithoutOthers(40_001, turn)).toBe(false);
    other.release();
    own.release();
    expect(budget.fitsWithoutOthers(1_000_000, turn)).toBe(true);
    expect(budget.metrics().charged).toBe(0);
    const second = budget.tryCharge(90_000, turn)!;
    expect(budget.fitsWithoutOthers(20_001, turn)).toBe(false);
    second.release();
    expect(budget.metrics().charged).toBe(0);
  });
});

describe("over the real listener", () => {
  let home: string;
  let previousHome: string | undefined;
  let codexHome: IsolatedCodexHome;
  let server: ReturnType<typeof startServer>;
  let upstream: ReturnType<typeof Bun.serve>;
  let answer: (model: string, hit: number) => Response | Promise<Response>;
  let hits: Array<{ model: string; charged: number }> = [];
  let logs: Array<{ status: number; errorCode?: string }> = [];
  let stopLogs: () => void;

  let streamed = false;
  const ok = () => streamed ? new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]}\n\n'
    + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ) : Response.json({
    id: "c", object: "chat.completion", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  /** A stream that sends one token and stays open until the proxy cancels it. */
  const open = () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":null}]}\n\n'));
    },
  }), { headers: { "content-type": "text/event-stream" } });

  beforeAll(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-request-container-budget-"));
    process.env.OPENCODEX_HOME = home;
    codexHome = installIsolatedCodexHome("ocx-request-container-budget-codex-");
    upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
      const model = new URL(req.url).pathname.split("/")[1]!;
      streamed = (await req.json() as { stream?: boolean }).stream === true;
      hits.push({ model, charged: charged() });
      return answer(model, hits.length);
    } });
    const provider = (name: string) => ({
      adapter: "openai-chat", baseUrl: "http://127.0.0.1:" + upstream.port + "/" + name, apiKey: "synthetic", allowPrivateNetwork: true, models: ["m"],
    });
    saveConfig({
      ...getDefaultConfig(), websockets: true, defaultProvider: "one", providers: { one: provider("one"), two: provider("two") },
      combos: { pair: { strategy: "failover", targets: [{ provider: "one", model: "m" }, { provider: "two", model: "m" }] } },
    } as Parameters<typeof saveConfig>[0]);
    server = startServer(0);
  });
  beforeEach(() => {
    hits = [];
    logs = [];
    answer = ok;
    clearComboSelectionState();
    clearComboTargetCooldowns();
    stopLogs = observeRequestLogsForTests(entry => logs.push({ status: entry.status, errorCode: entry.errorCode }));
    expect(charged()).toBe(0);
  });
  afterEach(async () => {
    stopLogs();
    await settled(() => charged() === 0);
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

  const user = '[{"role":"user","content":"hi"}]';
  const url = (path: string) => "http://127.0.0.1:" + server.port + path;
  const post = (path: string, body: BodyInit, init: RequestInit = {}) => fetch(url(path), {
    method: "POST", body, ...init, headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...init.headers },
  } as RequestInit);
  const chat = (count: number, extra = "", model = "one/m") =>
    '{"model":"' + model + '","messages":' + user + extra + ',"list":' + list(count) + "}";

  const routes: Array<[path: string, body: (model: string) => string]> = [
    ["/v1/responses", model => '{"model":"' + model + '","input":"hi","list":' + list(LARGE) + "}"],
    ["/v1/responses/compact", model => '{"model":"' + model + '","input":"hi","list":' + list(LARGE) + "}"],
    ["/v1/chat/completions", model => chat(LARGE, "", model)],
    ["/v1/messages", model => '{"model":"' + model + '","max_tokens":8,"messages":' + user + ',"list":' + list(LARGE) + "}"],
    ["/v1/messages/count_tokens", model => '{"model":"' + model + '","messages":' + user + ',"list":' + list(LARGE) + "}"],
    ["/v1beta/models/combo%2Fpair:generateContent", () => '{"contents":[{"parts":[{"text":"hi"}]}],"list":' + list(LARGE) + "}"],
    ["/v1beta/models/one%2Fm:countTokens", () => '{"contents":[{"parts":[{"text":"hi"}]}],"list":' + list(LARGE) + "}"],
    ["/v1/images/generations", model => '{"model":"' + model + '","prompt":"hi","list":' + list(LARGE) + "}"],
    ["/v1/embeddings", model => '{"model":"' + model + '","input":"hi","list":' + list(LARGE) + "}"],
    ["/v1/alpha/search", model => '{"model":"' + model + '","list":' + list(LARGE) + "}"],
    ["/v1/images/edits", model => '{"model":"' + model + '","prompt":"hi","list":' + list(LARGE) + "}"],
    ["/v1/videos", model => '{"model":"' + model + '","prompt":"hi","list":' + list(LARGE) + "}"],
    ["/v1/memories/trace_summarize", model => '{"model":"' + model + '","list":' + list(LARGE) + "}"],
    ["/v1beta/interactions", model => '{"model":"' + model + '","input":"hi","list":' + list(LARGE) + "}"],
    ["/api/chat", model => '{"model":"' + model + '","messages":' + user + ',"list":' + list(LARGE) + "}"],
    ["/api/generate", model => '{"model":"' + model + '","prompt":"hi","list":' + list(LARGE) + "}"],
    ["/v1/live", () => '{"sdp":"v=0","session":{"model":"m","list":' + list(LARGE) + "}}"],
  ];

  test.each(routes)("%s answers 503 while the budget is full, without a provider or a cooldown", async (path, body) => {
    const others = requestContainerBudget.tryCharge(MAX_ACTIVE_REQUEST_CONTAINERS)!;
    const before = requestContainerBudget.metrics().refused;
    try {
      const response = await post(path, body("combo/pair"));
      const json = JSON.parse(await response.text() || "{}") as { type?: string; error: { type?: string; code?: unknown; message: string } };
      expect({ status: response.status, retryAfter: response.headers.get("retry-after"), hits: hits.length })
        .toEqual({ status: 503, retryAfter: "5", hits: 0 });
      if (path.startsWith("/v1/messages")) {
        expect(json.type).toBe("error");
        expect(json.error.type).toBe("overloaded_error");
      } else if (path.startsWith("/api/")) {
        expect(json).toMatchObject({ error: "server temporarily unavailable; retry later" });
      } else if (!path.startsWith("/v1beta")) expect(json.error.code).toBe("server_busy");
      expect(requestContainerBudget.metrics()).toMatchObject({ charged: MAX_ACTIVE_REQUEST_CONTAINERS, refused: before + 1 });
      expect(logs.filter(row => row.status !== 503)).toEqual([]);
      expect(logs.length).toBeLessThanOrEqual(1);
    } finally {
      others.release();
    }
    expect(charged()).toBe(0);
    const after = await post("/v1/chat/completions", chat(LARGE, "", "combo/pair"));
    await after.text();
    expect(after.status).toBe(200);
    expect(hits.map(hit => hit.model)).toEqual(["one"]);
  }, 30_000);

  test("token counting for Gemini returns the charge with its answer", async () => {
    const charges = spyOn(requestContainerBudget, "tryCharge");
    try {
      const response = await post("/v1beta/models/one%2Fm:countTokens", '{"contents":[{"parts":[{"text":"hi"}]}],"list":' + list(LARGE) + "}");
      expect(response.status).toBe(200);
      expect(charges.mock.calls.length).toBe(1);
      expect(charges.mock.calls[0]![0]).toBeGreaterThanOrEqual(LARGE);
    } finally {
      charges.mockRestore();
    }
    expect(charged()).toBe(0);
  }, 30_000);

  test("20 of the largest real sessions run at once while the budget is full", async () => {
    const others = requestContainerBudget.tryCharge(MAX_ACTIVE_REQUEST_CONTAINERS)!;
    try {
      const statuses = await Promise.all(Array.from({ length: 20 }, async () => {
        const response = await post("/v1/chat/completions", chat(LARGEST_SESSION));
        await response.text();
        return response.status;
      }));
      expect(statuses).toEqual(Array.from({ length: 20 }, () => 200));
      expect(charged()).toBe(MAX_ACTIVE_REQUEST_CONTAINERS);
    } finally {
      others.release();
    }
  }, 30_000);

  test("a success and a provider error both return the whole charge", async () => {
    for (const status of [200, 400, 500]) {
      answer = () => status === 200 ? ok() : Response.json({ error: { message: "fixture" } }, { status });
      await (await post("/v1/chat/completions", chat(LARGE))).text();
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every(hit => hit.charged >= LARGE)).toBe(true);
      await settled(() => charged() === 0);
      hits = [];
    }
  }, 30_000);

  test("a combo fallback and a retry do not charge the request again", async () => {
    answer = model => model === "one" ? Response.json({ error: { message: "fixture" } }, { status: 503 }) : ok();
    for (const [path, body] of routes.slice(0, 4).filter(([path]) => path !== "/v1/responses/compact")) {
      hits = [];
      clearComboTargetCooldowns();
      clearComboSelectionState();
      const response = await post(path, body("combo/pair"));
      await response.text();
      expect(response.status).toBe(200);
      expect(hits.at(-1)!.model).toBe("two");
      expect(hits.length).toBeGreaterThan(1);
      expect(new Set(hits.map(hit => hit.charged)).size).toBe(1);
      expect(hits[0]!.charged).toBeGreaterThanOrEqual(LARGE);
      expect(hits[0]!.charged).toBeLessThan(LARGE + 100);
      await settled(() => charged() === 0);
    }
  }, 60_000);

  test("a client that leaves while streaming returns the charge", async () => {
    answer = open;
    const client = new AbortController();
    const response = await post("/v1/chat/completions", chat(LARGE, ',"stream":true'), { signal: client.signal });
    const reader = response.body!.getReader();
    await reader.read();
    expect(charged()).toBeGreaterThanOrEqual(LARGE);
    client.abort();
    await reader.read().catch(() => undefined);
    await settled(() => charged() === 0);
  }, 30_000);

  test("a client that leaves before the provider answers returns the charge", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    answer = async () => { await held; return ok(); };
    const client = new AbortController();
    const pending = post("/v1/chat/completions", chat(LARGE), { signal: client.signal }).catch(() => undefined);
    await settled(() => hits.length === 1);
    expect(charged()).toBeGreaterThanOrEqual(LARGE);
    client.abort();
    await pending;
    await settled(() => charged() === 0);
    release();
  }, 30_000);

  test("a client that leaves during the upload is never charged", async () => {
    const client = new AbortController();
    let sent = 0;
    const pending = post("/v1/chat/completions", new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent++ < 4) controller.enqueue(new TextEncoder().encode("[],".repeat(LARGE)));
        else await new Promise(() => undefined);
      },
    }), { signal: client.signal, duplex: "half" } as RequestInit).catch(() => undefined);
    await settled(() => sent > 4);
    client.abort();
    await pending;
    expect(charged()).toBe(0);
    expect(hits.length).toBe(0);
  }, 30_000);

  describe("on a WebSocket", () => {
    const connect = async () => {
      const ws = new WebSocket(url("/v1/responses").replace("http:", "ws:"));
      const frames: Array<{ type?: string; status?: number; error?: { code?: string } }> = [];
      ws.addEventListener("message", event => frames.push(JSON.parse(String(event.data))));
      await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
      return { ws, frames };
    };
    const create = '{"type":"response.create","model":"one/m","input":"hi","stream":true,"list":' + list(LARGE) + "}";

    test("closing the socket in the middle of a turn returns the charge", async () => {
      answer = open;
      const { ws } = await connect();
      ws.send(create);
      await settled(() => hits.length === 1);
      expect(hits[0]!.charged).toBeGreaterThanOrEqual(LARGE);
      expect(hits[0]!.charged).toBeLessThan(LARGE + 100);
      ws.close();
      await settled(() => charged() === 0);
    }, 30_000);

    test("a frame that does not fit gets a 503 and the next one on the same socket works", async () => {
      const { ws, frames } = await connect();
      const others = requestContainerBudget.tryCharge(MAX_ACTIVE_REQUEST_CONTAINERS)!;
      try {
        ws.send(create);
        await settled(() => frames.some(frame => frame.type === "error"));
      } finally {
        others.release();
      }
      const refusal = frames.find(frame => frame.type === "error")!;
      expect(refusal.status).toBe(503);
      expect(refusal.error?.code).toBe("server_busy");
      expect(hits.length).toBe(0);
      expect(charged()).toBe(0);
      ws.send(create);
      await settled(() => hits.length === 1);
      ws.close();
      await settled(() => charged() === 0);
    }, 30_000);

    test("a frame whose request cannot be built returns the charge and its turn", async () => {
      const turns = getActiveTurnCount();
      const spy = spyOn(forwardHeaders, "buildWsTurnForwardHeaders").mockImplementationOnce(() => { throw new Error("fixture"); });
      try {
        const { ws, frames } = await connect();
        ws.send(create);
        await settled(() => charged() === 0 && getActiveTurnCount() === turns && spy.mock.calls.length === 1);
        await settled(() => frames.some(frame => frame.type === "error" && frame.status === 502));
        ws.send(create);
        await settled(() => frames.some(frame => frame.type === "response.completed"));
        ws.close();
      } finally {
        spy.mockRestore();
      }
    }, 30_000);

    test("a frame that fails before its turn starts leaves nothing behind", () => {
      const turns = getActiveTurnCount();
      const handler = createWebsocketHandler({ config: getDefaultConfig() } as Parameters<typeof createWebsocketHandler>[0]);
      const data: Record<string, unknown> = {
        kind: "responses", lastModel: "before",
        responsesActivity: { touch() {}, beginTurn() { throw new Error("fixture activity failure"); } },
      };
      const socket = { data, readyState: 1, send: () => 1, getBufferedAmount: () => 0, close() {} };
      expect(() => handler.message(socket as unknown as Parameters<typeof handler.message>[0], create)).toThrow("fixture activity failure");
      expect({ charged: charged(), turns: getActiveTurnCount(), dispatched: data.hasDispatchedTurn, model: data.lastModel, cancel: data.cancel })
        .toEqual({ charged: 0, turns, dispatched: false, model: "before", cancel: undefined });
    });

    test("a refused first frame leaves the next one the first turn of the socket", async () => {
      const turns: boolean[] = [];
      const original = forwardHeaders.buildWsTurnForwardHeaders;
      const spy = spyOn(forwardHeaders, "buildWsTurnForwardHeaders").mockImplementation((headers, frame, options) => {
        turns.push(options?.isSubsequentTurn === true);
        return original(headers, frame, options);
      });
      try {
        const { ws, frames } = await connect();
        const others = requestContainerBudget.tryCharge(MAX_ACTIVE_REQUEST_CONTAINERS)!;
        try {
          ws.send(create);
          await settled(() => frames.some(frame => frame.type === "error"));
        } finally {
          others.release();
        }
        ws.send(create);
        await settled(() => frames.some(frame => frame.type === "response.completed"));
        ws.send(create);
        await settled(() => hits.length === 2);
        ws.close();
        expect(turns).toEqual([false, false, true]);
      } finally {
        spy.mockRestore();
      }
    }, 30_000);
  });
});
