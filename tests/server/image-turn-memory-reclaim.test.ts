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

/**
 * #10279: overlapping image-heavy sessions grew the proxy to gigabytes. Every turn dropped several copies of its body,
 * and the only forced collection waited for a moment with no active turn, which overlapping sessions never have.
 */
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

  function watch(collect: () => void, clock: { now: number }) {
    jest.useFakeTimers();
    const watchdog = startMemoryWatchdog({
      intervalMs: 24 * 60 * 60_000, now: () => clock.now, getActiveTurnCount: () => 3, forceGc: collect, warn: () => {},
    });
    const advance = (ms: number) => { clock.now += ms; jest.advanceTimersByTime(ms); };
    return { watchdog, advance };
  }

  test("collects once per 32 MiB of settled bodies while other turns are active", () => {
    let collections = 0;
    const { watchdog, advance } = watch(() => { collections++; }, { now: 1_000 });
    watchdog.noteSettledRequestBytes(32 * MIB - 1);
    advance(60_000);
    expect(collections).toBe(0);
    watchdog.noteSettledRequestBytes(1);
    watchdog.noteSettledRequestBytes(55 * MIB);
    // Not inside the settling turn's own cleanup, and once for turns that settle together.
    expect(collections).toBe(0);
    advance(100);
    expect(collections).toBe(1);
    expect(watchdog.snapshot().gcRuns).toBe(1);
    advance(60_000);
    expect(collections).toBe(1);
  });

  test("rests twenty times as long as the last collection took, and at least a second", () => {
    const clock = { now: 1_000 };
    let collections = 0, cost = 0;
    const { watchdog, advance } = watch(() => { collections++; clock.now += cost; }, clock);
    const next = () => watchdog.noteSettledRequestBytes(55 * MIB);
    next(); advance(100);
    expect(collections).toBe(1);
    next(); advance(999);
    expect(collections).toBe(1);
    cost = 400;
    advance(1);
    expect(collections).toBe(2);
    next(); advance(7_999);
    expect(collections).toBe(2);
    advance(1);
    expect(collections).toBe(3);
  });

  test("shares one count and one rest with the idle collection", () => {
    jest.useFakeTimers();
    const clock = { now: 1_000 };
    let collections = 0, turns = 0;
    const watchdog = startMemoryWatchdog({
      intervalMs: 1_000, now: () => clock.now, getActiveTurnCount: () => turns, forceGc: () => { collections++; }, warn: () => {},
      heapStats: () => ({ heapSize: 0, heapCapacity: 64 * MIB }),
    });
    const advance = (ms: number) => { clock.now += ms; jest.advanceTimersByTime(ms); };
    advance(950);
    watchdog.noteSettledRequestBytes(55 * MIB);
    // The idle rule fires first and takes the settled bytes with it.
    advance(50);
    expect(collections).toBe(1);
    advance(30_000);
    expect(collections).toBe(1);
    turns = 1;
    watchdog.noteSettledRequestBytes(55 * MIB);
    advance(100);
    expect(collections).toBe(2);
    // And the other way round: the idle interval counts from the settled collection.
    turns = 0;
    advance(59_900);
    expect(collections).toBe(2);
    advance(1_000);
    expect(collections).toBe(3);
  });

  test("the idle collection also waits out the rest a slow settled collection earned", () => {
    jest.useFakeTimers();
    const clock = { now: 1_000 };
    let collections = 0, turns = 1;
    const watchdog = startMemoryWatchdog({
      intervalMs: 1_000, now: () => clock.now, getActiveTurnCount: () => turns, warn: () => {},
      // Four seconds earn the longest rest, 60 s from the end, so it outlasts the idle rule's 60 s from the start.
      forceGc: () => { collections++; clock.now += 4_000; },
      heapStats: () => ({ heapSize: 0, heapCapacity: 64 * MIB }),
    });
    const advance = (ms: number) => { clock.now += ms; jest.advanceTimersByTime(ms); };
    watchdog.noteSettledRequestBytes(55 * MIB);
    advance(100);
    expect(collections).toBe(1);
    turns = 0;
    for (let second = 0; second < 58; second++) advance(1_000);
    expect(clock.now).toBeGreaterThan(61_100);
    expect(collections).toBe(1);
    for (let second = 0; second < 3; second++) advance(1_000);
    expect(collections).toBe(2);
  });

  test("ignores sizes that are not a size, survives a failing collection and stops with the watchdog", () => {
    let collections = 0;
    const { watchdog, advance } = watch(() => { collections++; throw new Error("gc failed"); }, { now: 1_000 });
    for (const bytes of [Number.NaN, Number.POSITIVE_INFINITY, -64 * MIB, 0]) watchdog.noteSettledRequestBytes(bytes);
    advance(60_000);
    expect(collections).toBe(0);
    watchdog.noteSettledRequestBytes(55 * MIB);
    advance(100);
    expect(collections).toBe(1);
    expect(watchdog.snapshot().gcRuns).toBe(0);
    watchdog.noteSettledRequestBytes(55 * MIB);
    watchdog.stop();
    advance(60_000);
    watchdog.noteSettledRequestBytes(55 * MIB);
    advance(60_000);
    expect(collections).toBe(1);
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
    saveConfig({
      ...getDefaultConfig(), port: 0, hostname: "127.0.0.1", defaultProvider: "fixture", websockets: true, codexAutoStart: false,
      providers: { fixture: {
        adapter: "openai-responses", baseUrl: "http://127.0.0.1:" + upstream.port + "/v1", authMode: "key", apiKey: "fixture-key",
        allowPrivateNetwork: true, liveModels: false, models: ["fixture"], modelInputModalities: { fixture: ["text", "image"] },
      } },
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
  const post = async (imageBytes: number) => {
    const response = await fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(create(imageBytes)),
    });
    expect(response.status).toBe(200);
    return response;
  };
  const openSocket = async () => {
    const socket = new WebSocket(new URL("/v1/responses", server.url).href.replace("http:", "ws:"));
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("websocket failed")); });
    return socket;
  };
  const completed = (socket: WebSocket) => new Promise<void>((resolve, reject) => {
    socket.onmessage = event => {
      const text = String(event.data);
      if (text.includes('"response.completed"')) resolve();
      else if (text.includes('"type":"error"') || text.includes('"response.failed"')) reject(new Error(text.slice(0, 300)));
    };
  });

  test("an HTTP image turn that ends is collected while another turn is still running", async () => {
    const running = await post(0);
    await settled(() => held.length === 1);
    const image = await post(36 * MIB);
    await settled(() => held.length === 2);
    expect(received[1]).toBeGreaterThan(36 * MIB);
    expect(collections).toBe(0);
    held.pop()!();
    expect(await image.text()).toContain("response.completed");
    await settled(() => collections === 1);
    expect(getActiveTurnCount()).toBe(1);
    held.pop()!();
    expect(await running.text()).toContain("response.completed");
  }, 30_000);

  test("a WebSocket image turn that ends is collected while another turn is still running", async () => {
    const running = await openSocket(), image = await openSocket();
    const runningDone = completed(running), imageDone = completed(image);
    running.send(JSON.stringify({ type: "response.create", ...create(0) }));
    await settled(() => held.length === 1);
    image.send(JSON.stringify({ type: "response.create", ...create(36 * MIB) }));
    await settled(() => held.length === 2);
    expect(received[1]).toBeGreaterThan(36 * MIB);
    expect(collections).toBe(0);
    held.pop()!();
    await imageDone;
    await settled(() => collections === 1);
    expect(getActiveTurnCount()).toBe(1);
    held.pop()!();
    await runningDone;
    running.close();
    image.close();
  }, 30_000);

  test.each([["websocket", "fixture/fixture"], ["http", "fixture/fixture"], ["websocket", "combo/images"], ["http", "combo/images"]] as const)("a small %s message to %s that continues an image conversation counts the history it restores", async (transport, model) => {
    const running = await openSocket(), socket = await openSocket();
    const runningDone = completed(running);
    running.send(JSON.stringify({ type: "response.create", ...create(0) }));
    await settled(() => held.length === 1);
    const turn = async (body: Record<string, unknown>) => {
      const count = received.length;
      const done = transport === "websocket" ? completed(socket) : undefined;
      if (done) socket.send(JSON.stringify({ type: "response.create", ...body }));
      const response = done ? undefined : await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      await settled(() => held.length === 2);
      expect(received).toHaveLength(count + 1);
      held.pop()!();
      if (done) await done; else expect(await response!.text()).toContain("response.completed");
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

  test("a running WebSocket turn holds its images and the outbound body, and no serialized copy between them", async () => {
    const socket = await openSocket();
    const warm = completed(socket);
    socket.send(JSON.stringify({ type: "response.create", ...create(0) }));
    await settled(() => held.length === 1);
    held.pop()!();
    await warm;
    const live = () => { Bun.gc(true); return heapStats().extraMemorySize; };
    const before = live();
    const body = 24 * MIB;
    const done = completed(socket);
    socket.send(JSON.stringify({ type: "response.create", ...create(body) }));
    await settled(() => held.length === 1);
    // The parsed strings and the outbound JSON are two copies. Serializing the turn into its own request held two more.
    let copies = Infinity;
    for (let i = 0; i < 40 && copies >= 2.5; i++) { await Bun.sleep(25); copies = (live() - before) / body; }
    expect(copies).toBeLessThan(2.5);
    held.pop()!();
    await done;
    socket.close();
  }, 30_000);
});
