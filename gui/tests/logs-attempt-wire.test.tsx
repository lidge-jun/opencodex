import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import Logs from "../src/pages/Logs";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
const originalFetch = globalThis.fetch;

function installLayoutStubs(win: Window): void {
  const proto = win.HTMLElement.prototype as unknown as HTMLElement;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get() { return 1200; } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return 1200; } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true,
    value() {
      return { x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800, toJSON() { return this; } };
    },
  });
  class ResizeObserverStub {
    #cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.#cb = cb; }
    observe(target: Element) {
      this.#cb([{
        target,
        contentRect: { x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800, toJSON() { return this; } },
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: ResizeObserverStub });
  Object.defineProperty(win, "ResizeObserver", { configurable: true, value: ResizeObserverStub });
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#logs" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  installLayoutStubs(testWindow);
  jest.useFakeTimers({ now: 1_700_000_000_000 });
  clearClientResourceStoresForTests();
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

async function mountLogs(): Promise<{ root: Root; container: HTMLElement }> {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><Logs apiBase="http://localhost" /></LanguageProvider>);
  });
  await act(async () => {
    jest.advanceTimersByTime(0);
    await Promise.resolve();
  });
  return { root, container };
}

function row(requestId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId, timestamp: 1_700_000_000_000, provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214",
    status: 200, durationMs: 1200, usageStatus: "reported",
    usage: { inputTokens: 10, outputTokens: 20 },
    ...extra,
  };
}

function mockLogs(rows: Record<string, unknown>[]) {
  globalThis.fetch = (async input => {
    if (!String(input).includes("/api/logs")) return new Response(null, { status: 404 });
    return Response.json({ logs: rows, generatedAt: 1_700_000_000_000, timeZone: "UTC" });
  }) as typeof fetch;
}

function rowFor(container: HTMLElement, id: string): HTMLTableRowElement {
  const found = [...container.querySelectorAll<HTMLTableRowElement>(".logs-table tbody tr")]
    .find(candidate => candidate.textContent?.includes(id));
  expect(found).toBeDefined();
  return found!;
}

import type { TFn } from "../src/i18n/shared";
import { attemptWireSummary, requestTimingRows } from "../src/pages/logs-attempt-wire";

/**
 * #9434: an expanded request reads local pacing wait, send-to-headers (or first WebSocket event)
 * and first visible output apart, and each attempt names the transport that actually served it.
 * Rows written before the measurements existed show nothing new; a missing value reads unavailable.
 */
const t = ((key: string, vars?: Record<string, string | number>) =>
  "<" + key + ">" + (vars ? JSON.stringify(vars) : "")) as TFn;

test("an attempt's caption names WSS reuse, frame and first event, or HTTPS/SSE with the fallback, body and headers", () => {
  expect(attemptWireSummary({ transport: "wss", wsReused: true, wsFrame: "incremental", requestBytes: 473, firstEventMs: 120, pacingWaitMs: 0 }, t, "en"))
    .toBe('WSS · <logs.detail.wire.reused> · <logs.detail.wire.frame.incremental> · <logs.detail.wire.frameBytes>{"size":"473 B"} · <logs.detail.wire.firstEventAt>{"ms":"120ms"} · <logs.detail.wire.pacingAt>{"ms":"0ms"}');
  expect(attemptWireSummary({ transport: "https", wsFallback: "upgrade-refused", requestBytes: 2_470_000, bodyEncoding: "zstd", responseHeadersMs: 300 }, t, "en"))
    .toBe('HTTPS/SSE · <logs.detail.wire.fallback>{"reason":"<logs.detail.wire.fallback.upgrade-refused>"} · <logs.detail.wire.codedBodyBytes>{"size":"2.4 MiB","encoding":"zstd"} · <logs.detail.wire.headersAt>{"ms":"300ms"}');
  expect(attemptWireSummary({ transport: "https", requestBytes: 10, bodyEncoding: "identity" }, t, "en"))
    .toBe('HTTPS/SSE · <logs.detail.wire.bodyBytes>{"size":"10 B"}');
  // Values the page cannot vouch for read as unmeasured, and an unknown reason or coding is not printed.
  expect(attemptWireSummary({ transport: "https", wsFallback: "recent-disconnects" }, t, "en"))
    .toBe('HTTPS/SSE · <logs.detail.wire.fallback>{"reason":"<logs.detail.wire.fallback.recent-disconnects>"}');
  expect(attemptWireSummary({ transport: "https", wsFallback: "upstream said things", requestBytes: -1, bodyEncoding: "<b>", responseHeadersMs: 1.5 }, t, "en"))
    .toBe("HTTPS/SSE");
  expect(attemptWireSummary(undefined, t, "en")).toBeNull();
  expect(attemptWireSummary({}, t, "en")).toBeNull();
});

test("request timing rows come from the last attempt that recorded a send, and only for rows that measured something", () => {
  expect(requestTimingRows({ attempts: [{ ordinal: 1 }] }, t)).toEqual([]);
  const rows = requestTimingRows({ requestBody: { receiveMs: 4 }, attempts: [
    { ordinal: 2, wire: { transport: "https", responseHeadersMs: 300, pacingWaitMs: 40 } },
    { ordinal: 1, wire: { transport: "wss", firstEventMs: 120 } },
  ] }, t);
  expect(rows.map(row => [row.label, row.value])).toEqual([
    ["<logs.detail.wire.requestRead>", "4ms"],
    ["<logs.detail.wire.pacingWait>", "40ms"],
    ["<logs.detail.wire.toHeaders>", "300ms"],
  ]);
  expect(requestTimingRows({ attempts: [{ ordinal: 1, wire: { transport: "wss" } }] }, t).map(row => [row.label, row.value])).toEqual([
    ["<logs.detail.wire.requestRead>", "<logs.detail.wire.unavailable>"],
    ["<logs.detail.wire.pacingWait>", "<logs.detail.wire.unavailable>"],
    ["<logs.detail.wire.toFirstEvent>", "<logs.detail.wire.unavailable>"],
  ]);
});

test("the detail dialog shows the timing breakdown and each attempt's transport", async () => {
  const attempt = (ordinal: number, wire: Record<string, unknown>) => ({
    ordinal, provider: "openai", model: "gpt-6.2-sol", adapter: "openai-responses",
    status: ordinal === 1 ? 429 : 200, durationMs: 600, sendCount: 1, recoveryKinds: [], usageStatus: "reported", wire,
  });
  mockLogs([
    row("wire-row", { provider: "openai", model: "gpt-6.2-sol", firstOutputMs: 900, requestBody: { wireBytes: 9, encoding: "identity", decodedBytes: 9, receiveMs: 4 },
      attempts: [
        attempt(1, { transport: "wss", wsReused: true, wsFrame: "incremental", requestBytes: 473, firstEventMs: 120 }),
        attempt(2, { transport: "https", wsFallback: "upgrade-refused", requestBytes: 2_470_000, bodyEncoding: "zstd", responseHeadersMs: 300, pacingWaitMs: 40 }),
      ] }),
    row("old-row"),
  ]);
  const { root, container } = await mountLogs();
  try {
    await act(async () => { rowFor(container, "wire-row").querySelector<HTMLButtonElement>(".log-detail-btn")!.click(); });
    const performance = document.querySelector(".log-detail-performance-grid")!.textContent ?? "";
    expect(performance).toContain("TTFT900ms");
    expect(performance).toContain("Request read + decode4ms");
    expect(performance).toContain("Local pacing wait40ms");
    expect(performance).toContain("Send → response headers300ms");
    const attempts = document.querySelector(".log-detail-attempts")!.textContent ?? "";
    expect(attempts).toContain("WSS · reused socket · incremental frame · 473 B frame · first event 120ms");
    expect(attempts).toContain("HTTPS/SSE · after WebSocket: upgrade refused · 2.4 MiB zstd body · headers 300ms · pacing 40ms");
    await act(async () => { document.querySelector<HTMLButtonElement>(".log-detail-dialog button[aria-label]")?.click(); });
  } finally { await act(async () => { root.unmount(); }); }
  const fresh = await mountLogs();
  try {
    await act(async () => { rowFor(fresh.container, "old-row").querySelector<HTMLButtonElement>(".log-detail-btn")!.click(); });
    const performance = document.querySelector(".log-detail-performance-grid")!.textContent ?? "";
    expect(performance).not.toContain("Local pacing wait");
    expect(performance).not.toContain("Unavailable");
  } finally { await act(async () => { fresh.root.unmount(); }); }
});

