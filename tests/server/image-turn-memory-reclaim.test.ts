import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { getActiveTurnCount } from "../../src/server/lifecycle";
import { getActiveMemoryWatchdog, startMemoryWatchdog } from "../../src/server/memory-watchdog";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";

const MIB = 1024 * 1024;

async function settled(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

describe("reclaim after settled turns", () => {
  afterEach(() => {
    getActiveMemoryWatchdog()?.stop();
    jest.useRealTimers();
  });

  function watch(turns = 3) {
    jest.useFakeTimers();
    const clock = { now: 1_000, turns, rss: MIB, external: 0, cost: 0, calls: 0, warnings: 0, fail: false };
    const watchdog = startMemoryWatchdog({
      intervalMs: 1_000, now: () => clock.now, getActiveTurnCount: () => clock.turns,
      sample: () => ({ at: clock.now, rss: clock.rss, external: clock.external, heapUsed: 0, heapTotal: 0, arrayBuffers: 0 }),
      heapStats: () => ({ heapSize: 0, heapCapacity: 64 * MIB }),
      warn: () => { clock.warnings++; },
      forceGc: () => {
        clock.calls++;
        clock.now += clock.cost;
        if (clock.fail) throw new Error("gc failed");
      },
    });
    function advance(ms: number, expectedCalls: number) {
      clock.now += ms;
      jest.advanceTimersByTime(ms);
      expect(clock.calls).toBe(expectedCalls);
    }
    return { clock, watchdog, advance, settle: () => watchdog.noteSettledRequestBytes(55 * MIB) };
  }

  test("collects once per 32 MiB of settled bodies while other turns are active", () => {
    const { watchdog, advance, settle } = watch();
    watchdog.noteSettledRequestBytes(32 * MIB - 1);
    advance(60_000, 0);
    watchdog.noteSettledRequestBytes(1);
    settle();
    advance(99, 0);
    advance(1, 1);
    expect(watchdog.snapshot().gcRuns).toBe(1);
    advance(60_000, 1);
  });

  test("active turns at high water collect before any settlement and share the cooldown", () => {
    const { clock, watchdog, advance, settle } = watch(6);
    clock.rss = 4096 * MIB - 1;
    advance(1_000, 0);
    clock.rss++;
    advance(1_000, 1);
    advance(59_999, 1);
    advance(1, 2);
    expect(watchdog.snapshot().gcRuns).toBe(2);
    expect(clock.warnings).toBe(1);
    clock.rss = MIB;
    advance(60_000, 2);
    settle();
    advance(100, 3);
    clock.external = 4096 * MIB;
    advance(59_900, 3);
    advance(1_000, 4);
    watchdog.stop();
    advance(60_000, 4);
  });

  test("rests twenty times as long as the last collection took, and at least a second", () => {
    const { clock, advance, settle } = watch();
    settle();
    advance(100, 1);
    settle();
    advance(999, 1);
    clock.cost = 400;
    advance(1, 2);
    settle();
    advance(7_999, 2);
    advance(1, 3);
  });

  test("shares one count and one rest with the idle collection", () => {
    const { clock, advance, settle } = watch(0);
    advance(950, 0);
    settle();
    advance(50, 1);
    advance(30_000, 1);
    clock.turns = 1;
    settle();
    advance(100, 2);
    clock.turns = 0;
    advance(59_900, 2);
    advance(1_000, 3);
  });

  test("the idle collection also waits out the rest a slow settled collection earned", () => {
    const { clock, advance, settle } = watch();
    clock.cost = 4_000;
    settle();
    advance(100, 1);
    clock.turns = 0;
    advance(58_000, 1);
    expect(clock.now).toBeGreaterThan(61_100);
    advance(3_000, 2);
  });

  test("ignores sizes that are not a size, survives a failing collection and stops with the watchdog", () => {
    const { clock, watchdog, advance, settle } = watch();
    clock.fail = true;
    for (const bytes of [Number.NaN, Number.POSITIVE_INFINITY, -64 * MIB, 0]) watchdog.noteSettledRequestBytes(bytes);
    advance(60_000, 0);
    settle();
    advance(100, 1);
    expect(watchdog.snapshot().gcRuns).toBe(0);
    settle();
    watchdog.stop();
    advance(60_000, 1);
    settle();
    advance(60_000, 1);
  });
});

describe("image turns that overlap", () => {
  const roots: string[] = [];
  const originalHome = process.env.OPENCODEX_HOME;
  let codexHome: IsolatedCodexHome;
  let upstream: ReturnType<typeof Bun.serve>;
  let server: ReturnType<typeof startServer>;
  let held: Array<() => void> = [];
  let received: number[] = [];
  let collections = 0;

  beforeAll(() => {
    codexHome = installIsolatedCodexHome("ocx-image-memory-");
  });
  afterAll(async () => {
    await drainAndRemoveFixtureRoots({
      roots: [...roots.map(path => ({ path })), { path: codexHome.path }],
      restoreEnvironment() {
        if (originalHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = originalHome;
        codexHome.restoreEnvironment();
      },
    });
  });

  beforeEach(() => {
    held = [];
    received = [];
    collections = 0;
    const encoder = new TextEncoder();
    // Answers with one delta, then keeps the turn open until the test lets it finish.
    upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, maxRequestBodySize: 256 * MIB, async fetch(request) {
      if (request.method !== "POST") return Response.json({ data: [] });
      let size = 0;
      for await (const chunk of request.body!) size += chunk.byteLength;
      const id = "resp_" + (received.push(size));
      const event = (value: { type: string } & Record<string, unknown>) =>
        encoder.encode("event: " + value.type + "\ndata: " + JSON.stringify(value) + "\n\n");
      const item = { id: "msg_" + id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
      if (request.url.endsWith("/chat/completions")) {
        const chunk = (delta: object, finish_reason: string | null) => encoder.encode("data: " + JSON.stringify({
          id, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }],
        }) + "\n\n");
        return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
          controller.enqueue(chunk({ role: "assistant", content: "ok" }, null));
          await new Promise<void>(resolve => { held.push(resolve); });
          controller.enqueue(chunk({}, "stop"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(event({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } }));
        controller.enqueue(event({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }));
        controller.enqueue(event({ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "ok" }));
        await new Promise<void>(resolve => { held.push(resolve); });
        controller.enqueue(event({ type: "response.output_item.done", output_index: 0, item }));
        controller.enqueue(event({ type: "response.completed", response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }));
        controller.close();
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const home = mkdtempSync(join(tmpdir(), "ocx-image-memory-"));
    roots.push(home);
    process.env.OPENCODEX_HOME = home;
    const provider = {
      adapter: "openai-responses", baseUrl: "http://127.0.0.1:" + upstream.port + "/v1", authMode: "key" as const, apiKey: "fixture-key",
      allowPrivateNetwork: true, liveModels: false, models: ["fixture"], modelInputModalities: { fixture: ["text", "image"] },
    };
    saveConfig({
      ...getDefaultConfig(), port: 0, hostname: "127.0.0.1", defaultProvider: "fixture", websockets: true, codexAutoStart: false,
      providers: { fixture: provider, translated: { ...provider, adapter: "openai-chat" } },
      combos: { images: { strategy: "failover", targets: [{ provider: "fixture", model: "fixture" }] } },
    });
    server = startServer(0);
    // The server's own wiring, with a counted collection.
    startMemoryWatchdog({ getActiveTurnCount, forceGc: () => { collections++; }, warn: () => {} });
  });
  afterEach(async () => {
    for (const finish of held.splice(0)) finish();
    await server.stop(true);
    upstream.stop(true);
    getActiveMemoryWatchdog()?.stop();
  });

  const create = (imageBytes: number) => ({
    model: "fixture/fixture", stream: true, store: false,
    input: [{ type: "message", role: "user", content: [
      { type: "input_text", text: "look" },
      ...(imageBytes > 0 ? [{ type: "input_image", image_url: "data:image/png;base64," + "iVBO".repeat(imageBytes / 4) }] : []),
    ] }],
  });
  const post = async (body: object) => {
    const response = await fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("response.completed");
  };
  const openSocket = async () => {
    const socket = new WebSocket(new URL("/v1/responses", server.url).href.replace("http:", "ws:"));
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("websocket failed")); });
    return socket;
  };
  function send(socket: WebSocket, body: object) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    socket.onmessage = event => {
      const text = String(event.data);
      if (text.includes('"response.completed"')) resolve();
      else if (text.includes('"type":"error"') || text.includes('"response.failed"')) reject(new Error(text.slice(0, 300)));
    };
    socket.send(JSON.stringify({ type: "response.create", ...body }));
    return promise;
  }

  async function overlap(running: Promise<void>, startImage: () => Promise<void>) {
    await settled(() => held.length === 1);
    const image = startImage();
    await settled(() => held.length === 2);
    expect(received[1]).toBeGreaterThan(36 * MIB);
    expect(collections).toBe(0);
    held.pop()!();
    await image;
    await settled(() => collections === 1);
    expect(getActiveTurnCount()).toBe(1);
    held.pop()!();
    await running;
  }

  test("an HTTP image turn that ends is collected while another turn is still running", () =>
    overlap(post(create(0)), () => post(create(36 * MIB))), 30_000);

  test("a WebSocket image turn that ends is collected while another turn is still running", async () => {
    const running = await openSocket(), image = await openSocket();
    await overlap(send(running, create(0)), () => send(image, create(36 * MIB)));
    running.close();
    image.close();
  }, 30_000);

  test.each([["websocket", "fixture/fixture"], ["http", "fixture/fixture"], ["websocket", "combo/images"], ["http", "combo/images"]] as const)("a small %s message to %s that continues an image conversation counts the history it restores", async (transport, model) => {
    const running = await openSocket(), socket = await openSocket();
    const runningDone = send(running, create(0));
    await settled(() => held.length === 1);
    const turn = async (body: Record<string, unknown>) => {
      const count = received.length;
      const done = transport === "websocket" ? send(socket, body) : post(body);
      await settled(() => held.length === 2);
      expect(received).toHaveLength(count + 1);
      held.pop()!();
      await done;
    };
    await turn({ ...create(36 * MIB), model, store: true });
    await settled(() => collections === 1);
    const id = "resp_" + received.length;
    await turn({ model, stream: true, store: true, previous_response_id: id, input: [{ type: "message", role: "user", content: "and now?" }] });
    expect(received.at(-1)).toBeGreaterThan(36 * MIB);
    await settled(() => collections === 2);
    expect(getActiveTurnCount()).toBe(1);
    held.pop()!();
    await runningDone;
    running.close();
    socket.close();
  }, 30_000);

  const live = () => { Bun.gc(true); return heapStats().extraMemorySize; };
  async function heldCopies(before: number, body: number): Promise<number> {
    let copies = Infinity;
    for (let i = 0; i < 40 && copies >= 1.5; i++) { await Bun.sleep(25); copies = (live() - before) / body; }
    return copies;
  }

  test.each([
    ["a combo", "/v1/responses", "combo/images"],
    ["the Chat bridge", "/v1/chat/completions", "fixture/fixture"],
    ["a translated adapter", "/v1/responses", "translated/fixture"],
  ])("a running HTTP turn through %s holds one copy of the image request", async (_route, path, model) => {
    const turn = async (bytes: number) => {
      const image = "data:image/png;base64," + "iVBO".repeat(bytes / 4);
      const response = await fetch(new URL(path, server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(path === "/v1/responses"
          ? { model, stream: true, store: false, input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: image }] }] }
          : { model, stream: true, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }] }] }),
      });
      expect(response.status).toBe(200);
      return response;
    };
    const finish = async (response: Response) => {
      held.pop()!();
      expect(await response.text()).toMatch(/response\.completed|\[DONE\]/);
    };
    await finish(await turn(4));
    const before = live();
    const body = 24 * MIB;
    const running = await turn(body);
    expect(received.at(-1)).toBeGreaterThan(body);
    expect(await heldCopies(before, body)).toBeLessThan(1.5);
    await finish(running);
  }, 30_000 /* Full collections over a 24 MiB turn are slow on shared runners. */);

  test("a running WebSocket turn releases the serialized image request while streaming", async () => {
    const socket = await openSocket();
    const warm = send(socket, create(0));
    await settled(() => held.length === 1);
    held.pop()!();
    await warm;
    const before = live();
    const body = 24 * MIB;
    const done = send(socket, create(body));
    await settled(() => held.length === 1);
    expect(await heldCopies(before, body)).toBeLessThan(1.5);
    held.pop()!();
    await done;
    socket.close();
  }, 30_000);
});
