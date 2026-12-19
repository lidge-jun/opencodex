import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import Logs from "../src/pages/Logs";
import {
  formatClientDeliveryBytes,
  formatClientDeliveryRate,
} from "../src/client-delivery-live-format";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
const originalFetch = globalThis.fetch;

const liveSnapshot = {
  requestId: "ocx-live-1",
  timestamp: 1_700_000_000_000,
  model: "claude-test",
  provider: "openai",
  clientDelivery: { stream: "true" },
  upstreamGeneration: { semanticBytes: 0, relayedEvents: 2, genStartMs: 50 },
  sampledAt: 1_700_000_001_000,
  elapsedMs: 1000,
};

const advancedSnapshot = {
  ...liveSnapshot,
  clientDelivery: { stream: "true", mode: "sse", textDeltas: 2, firstTextMs: 1200, lastTextMs: 1800 },
  upstreamGeneration: { semanticBytes: 2048, relayedEvents: 8, genStartMs: 1000, lastOutputMs: 1900 },
  sampledAt: 1_700_000_003_000,
  elapsedMs: 3000,
};

const finishedRow = {
  requestId: "ocx-live-1",
  timestamp: 1_700_000_000_000,
  model: "claude-test",
  provider: "openai",
  status: 200,
  durationMs: 5000,
  usageStatus: "reported",
  protocolTrace: {
    v: 1, inbound: "messages", mode: "translated",
    requestPath: ["messages", "responses"], responsePath: ["responses", "messages"],
    reasonCodes: [], contractVersion: "2026-09-25.2",
  },
  clientDelivery: { stream: "true", mode: "sse", textDeltas: 2, firstTextMs: 1200, lastTextMs: 1800 },
  displayMetrics: {
    tokPerSecond: { kind: "unavailable", reason: "usage_missing" },
    cost: { kind: "unavailable", reason: "usage_missing" },
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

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
      return {
        x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800,
        toJSON() { return this; },
      };
    },
  });

  class ResizeObserverStub {
    #cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.#cb = cb; }
    observe(target: Element) {
      this.#cb(
        [{
          target,
          contentRect: {
            x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800,
            toJSON() { return this; },
          },
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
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
  jest.useFakeTimers({ now: 1_700_000_001_000 });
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
    root.render(
      <LanguageProvider>
        <Logs apiBase="http://localhost" />
      </LanguageProvider>,
    );
  });
  await act(async () => {
    jest.advanceTimersByTime(0);
    await Promise.resolve();
  });
  return { root, container };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

test("live helper formats observed bytes and rate without inventing a rate for unavailable timing", () => {
  expect(formatClientDeliveryBytes(0)).toBe("0 B");
  expect(formatClientDeliveryBytes(2048)).toBe("2.0 KiB");
  expect(formatClientDeliveryRate(2048, 2000, 0)).toBe("1.0 KiB/s");
  expect(formatClientDeliveryRate(2048, 2000, undefined)).toBeUndefined();
  expect(formatClientDeliveryRate(2048, 2000, 2000)).toBeUndefined();
});

test("Logs shows active requests, polls live detail progress, and retains final counters", async () => {
  let finish = false;
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/settings") return jsonResponse({ timeZone: "UTC" });
    if (url.pathname !== "/api/logs") return new Response(null, { status: 404 });
    if (url.searchParams.has("requestId")) {
      return jsonResponse({
        generatedAt: 1_700_000_003_000,
        timeZone: "UTC",
        total: finish ? 1 : 0,
        logs: finish ? [finishedRow] : [],
        active: finish ? [] : [advancedSnapshot],
        cursor: "cursor",
        reset: false,
      });
    }
    return jsonResponse({
      generatedAt: 1_700_000_001_000,
      timeZone: "UTC",
      total: 0,
      logs: [],
      active: [liveSnapshot],
      cursor: "cursor",
      reset: false,
    });
  }) as typeof fetch;

  const { root, container } = await mountLogs();
  await flushMicrotasks();

  expect(container.textContent).toContain("Active requests");
  expect(container.textContent).toContain("ocx-live-1");
  expect(container.textContent).toContain("Waiting for response");
  const liveButton = container.querySelector<HTMLButtonElement>('button[aria-label*="ocx-live-1"]');
  expect(liveButton).not.toBeNull();
  await act(async () => { liveButton!.click(); });
  await flushMicrotasks();

  expect(document.querySelector("dialog")?.textContent).toContain("Live request");
  expect(document.querySelector("dialog")?.textContent).toContain("SSE stream");
  expect(document.querySelector("dialog")?.textContent).toContain("Since last text");
  expect(document.querySelector("dialog")?.textContent).toContain("2.0 KiB");
  expect(document.querySelector("dialog")?.textContent).toContain("1.0 KiB/s");

  finish = true;
  await act(async () => { jest.advanceTimersByTime(1000); });
  await flushMicrotasks();
  expect(document.querySelector("dialog")?.textContent).toContain("Request finished");
  expect(document.querySelector("dialog")?.textContent).toContain("SSE stream");

  await act(async () => { root.unmount(); });
});

test("an older Messages row without clientDelivery says unavailable rather than zero", async () => {
  const older = {
    requestId: "ocx-old-1",
    timestamp: 1_700_000_000_000,
    model: "claude-old",
    provider: "openai",
    status: 200,
    durationMs: 42,
    usageStatus: "reported",
    protocolTrace: {
      v: 1, inbound: "messages", mode: "translated",
      requestPath: ["messages", "responses"], responsePath: ["responses", "messages"],
      reasonCodes: [], contractVersion: "2026-09-25.2",
    },
    displayMetrics: {
      tokPerSecond: { kind: "unavailable", reason: "usage_missing" },
      cost: { kind: "unavailable", reason: "usage_missing" },
    },
  };
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/settings") return jsonResponse({ timeZone: "UTC" });
    if (url.pathname === "/api/logs") return jsonResponse({
      generatedAt: 1_700_000_001_000,
      timeZone: "UTC",
      total: 1,
      logs: [older],
      active: [],
      cursor: "cursor",
      reset: false,
    });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { root, container } = await mountLogs();
  await flushMicrotasks();
  const detailButton = container.querySelector<HTMLButtonElement>(".log-detail-btn");
  expect(detailButton).not.toBeNull();
  await act(async () => { detailButton!.click(); });
  const delivery = document.querySelector<HTMLElement>('[aria-labelledby="log-detail-client-delivery"]');
  expect(delivery?.textContent).toContain("Not recorded for this request.");
  expect(delivery?.textContent).not.toContain("No text sent");
  await act(async () => { root.unmount(); });
});
