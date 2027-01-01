import { afterEach, expect, test } from "bun:test";
import { setSseIdleKeepaliveMsForTests, SSE_IDLE_KEEPALIVE_MS, withSseIdleKeepalive, type SseKeepaliveClock } from "../../src/lib/sse-idle-keepalive";

class FakeClock implements SseKeepaliveClock {
  time = 0;
  next = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, ms: number) => {
    const id = ++this.next;
    this.timers.set(id, { at: this.time + ms, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  clearTimeout = (id: ReturnType<typeof setTimeout>) => { this.timers.delete(id as unknown as number); };
  async advance(ms: number) {
    this.time += ms;
    for (const [id, timer] of this.timers) if (timer.at <= this.time) { this.timers.delete(id); timer.callback(); }
    await Promise.resolve();
    await Promise.resolve();
  }
}
const enc = new TextEncoder();
const dec = new TextDecoder();
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

// Bun skips the finally of a case that times out, so the servers and homes are released here.
let releaseServerCase: (() => Promise<void>) | undefined;
afterEach(async () => {
  setSseIdleKeepaliveMsForTests(null);
  const release = releaseServerCase;
  releaseServerCase = undefined;
  await release?.();
});

test("the default interval is 15 seconds", async () => {
  expect(SSE_IDLE_KEEPALIVE_MS).toBe(15_000);
  const clock = new FakeClock();
  const reader = withSseIdleKeepalive(new ReadableStream<Uint8Array>(), { clock }).getReader();
  const read = reader.read();
  await flush();
  await clock.advance(14_999);
  expect(clock.timers.size).toBe(1);
  await clock.advance(1);
  expect(dec.decode((await read).value)).toBe(": opencodex keepalive\n\n");
  await reader.cancel();
});

test("idle comments preserve bytes, reset on data, and reuse one pending read", async () => {
  const clock = new FakeClock();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let pulls = 0;
  const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, pull() { pulls++; } }, { highWaterMark: 0 });
  const reader = withSseIdleKeepalive(source, { idleMs: 10, clock }).getReader();
  const first = reader.read();
  await flush();
  controller.enqueue(enc.encode("data: a\n\n"));
  expect(dec.decode((await first).value)).toBe("data: a\n\n");
  const second = reader.read();
  await flush();
  await clock.advance(9);
  expect(clock.timers.size).toBe(1);
  controller.enqueue(enc.encode("data: b\r\n\r\n"));
  expect(dec.decode((await second).value)).toBe("data: b\r\n\r\n");
  const third = reader.read();
  await flush();
  await clock.advance(9);
  expect(clock.timers.size).toBe(1);
  await clock.advance(1);
  expect(dec.decode((await third).value)).toBe(": opencodex keepalive\n\n");
  const priorPulls = pulls;
  for (let i = 0; i < 3; i++) {
    const next = reader.read();
    await flush();
    await clock.advance(10);
    expect(dec.decode((await next).value)).toBe(": opencodex keepalive\n\n");
  }
  expect(pulls).toBe(priorPulls);
  await reader.cancel("client gone");
  expect(clock.timers.size).toBe(0);
});

test("partial frames and terminal frames never get an inserted comment", async () => {
  const clock = new FakeClock();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const reader = withSseIdleKeepalive(source, { idleMs: 10, clock }).getReader();
  controller.enqueue(enc.encode("data: part"));
  expect(dec.decode((await reader.read()).value)).toBe("data: part");
  let settled = false;
  const next = reader.read().then(value => { settled = true; return value; });
  await flush();
  await clock.advance(10);
  await clock.advance(10);
  expect(settled).toBe(false);
  controller.enqueue(enc.encode("ial\n\n"));
  expect(dec.decode((await next).value)).toBe("ial\n\n");
  controller.enqueue(enc.encode("data: [DO"));
  expect(dec.decode((await reader.read()).value)).toBe("data: [DO");
  controller.enqueue(enc.encode("NE]\n\n"));
  expect(dec.decode((await reader.read()).value)).toBe("NE]\n\n");
  const final = reader.read();
  await flush();
  expect(clock.timers.size).toBe(0);
  await clock.advance(100);
  controller.close();
  expect((await final).done).toBe(true);
  expect(clock.timers.size).toBe(0);
});

test("close, error and cancel clear an armed timer", async () => {
  for (const action of ["close", "error", "cancel"] as const) {
    const clock = new FakeClock();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const reader = withSseIdleKeepalive(source, { idleMs: 10, clock }).getReader();
    const read = reader.read();
    await flush();
    expect(clock.timers.size).toBe(1);
    if (action === "close") { controller.close(); expect((await read).done).toBe(true); }
    if (action === "error") { controller.error(new Error("upstream")); await expect(read).rejects.toThrow("upstream"); }
    if (action === "cancel") { await reader.cancel(); expect((await read).done).toBe(true); }
    await flush();
    expect(clock.timers.size).toBe(0);
  }
});

test("translated Chat route sends a comment while the Responses upstream is silent", async () => {
  setSseIdleKeepaliveMsForTests(200);
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { installIsolatedCodexHome } = await import("../helpers/isolated-codex-home");
  const { saveConfig } = await import("../../src/config");
  const { createServerTracker } = await import("../helpers/leftover-servers");
  const oldHome = process.env.OPENCODEX_HOME;
  const codexHome = installIsolatedCodexHome("ocx-keepalive-");
  const dir = mkdtempSync(join(tmpdir(), "ocx-keepalive-"));
  process.env.OPENCODEX_HOME = dir;
  const upstream = Bun.serve({ port: 0, idleTimeout: 30, fetch() {
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n'));
      },
    }), { headers: { "content-type": "text/event-stream" } });
  } });
  const { startServer, stopLeftoverServers } = createServerTracker();
  releaseServerCase = async () => {
    try { await stopLeftoverServers(); } finally {
      upstream.stop(true);
      codexHome.restore();
      if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true });
    }
  };
  saveConfig({ port: 0, defaultProvider: "mock", providers: { mock: {
    adapter: "openai-responses", baseUrl: `${upstream.url.toString().replace(/\/$/, "")}/v1`, apiKey: "k", allowPrivateNetwork: true,
  } } } as import("../../src/types").OcxConfig);
  const proxy = startServer(0);
  const response = await fetch(new URL("/v1/chat/completions", proxy.url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "mock/test-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const timeout = setTimeout(() => { void reader.cancel("test timeout"); }, 17_000);
  const decoder = new TextDecoder();
  let pending = "";
  let sawAssistantRole = false;
  let sawKeepalive = false;
  try {
    while (!sawAssistantRole || !sawKeepalive) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      while (true) {
        const separator = /\r?\n\r?\n/.exec(pending);
        if (!separator || separator.index === undefined) break;
        const frame = pending.slice(0, separator.index);
        pending = pending.slice(separator.index + separator[0].length);
        if (frame.includes('"role":"assistant"')) sawAssistantRole = true;
        if (frame.includes(": opencodex keepalive")) sawKeepalive = true;
      }
    }
    expect(sawAssistantRole).toBe(true);
    expect(sawKeepalive).toBe(true);
  } finally {
    clearTimeout(timeout);
    await reader.cancel();
  }
}, 45_000);

test("Responses passthrough sends idle comments after response.created", async () => {
  setSseIdleKeepaliveMsForTests(200);
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { installIsolatedCodexHome } = await import("../helpers/isolated-codex-home");
  const { saveConfig } = await import("../../src/config");
  const { createServerTracker } = await import("../helpers/leftover-servers");
  const oldHome = process.env.OPENCODEX_HOME;
  const codexHome = installIsolatedCodexHome("ocx-responses-keepalive-");
  const dir = mkdtempSync(join(tmpdir(), "ocx-responses-keepalive-"));
  process.env.OPENCODEX_HOME = dir;
  const upstream = Bun.serve({ port: 0, idleTimeout: 30, fetch() {
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(enc.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n'));
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const { startServer, stopLeftoverServers } = createServerTracker();
  releaseServerCase = async () => {
    try { await stopLeftoverServers(); } finally {
      upstream.stop(true);
      codexHome.restore();
      if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
      rmSync(dir, { recursive: true, force: true });
    }
  };
  saveConfig({ port: 0, defaultProvider: "mock", providers: { mock: {
    adapter: "openai-responses", baseUrl: `${upstream.url.toString().replace(/\/$/, "")}/v1`, apiKey: "k", allowPrivateNetwork: true,
  } } } as import("../../src/types").OcxConfig);
  const proxy = startServer(0);
  const response = await fetch(new URL("/v1/responses", proxy.url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "mock/test-model", stream: true, input: "hi" }),
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const timeout = setTimeout(() => { void reader.cancel("test timeout"); }, 17_000);
  let received = "";
  try {
    while (!received.includes(": opencodex keepalive")) {
      const next = await reader.read();
      if (next.done) break;
      received += dec.decode(next.value, { stream: true });
    }
    expect(received).toContain("response.created");
    expect(received).toContain(": opencodex keepalive");
  } finally { clearTimeout(timeout); await reader.cancel(); }
}, 45_000);
