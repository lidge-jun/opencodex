import { useWindowFakeTimers } from "./helpers/window-fake-timers";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import Logs from "../src/pages/Logs";
import { chooseOption, selectTrigger, selectValue } from "./helpers/custom-select";

let dom: DomHarness;
let testWindow: Window;
const originalFetch = globalThis.fetch;

const sampleLog = {
  requestId: "req-1",
  timestamp: 1_700_000_000_000,
  model: "gpt-test",
  provider: "openai",
  status: 200,
  durationMs: 42,
  usageStatus: "reported",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  displayMetrics: {
    tokPerSecond: { kind: "unavailable", reason: "invalid_duration" },
    cost: { kind: "unavailable", reason: "price_unmatched" },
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
  dom = installDom({ url: "http://localhost/#logs", windowGlobals: ["sessionStorage"], saveGlobals: ["ResizeObserver"] });
  testWindow = dom.window;
  useWindowFakeTimers(testWindow);
  installLayoutStubs(testWindow);
  jest.useFakeTimers({ now: 1_700_000_000_000 });
  clearClientResourceStoresForTests();
});

afterEach(async () => {
  jest.useRealTimers();
  try {
    await dom.teardown();
  } finally {
    globalThis.fetch = originalFetch;
    clearClientResourceStoresForTests();
  }
});

async function mountLogs(apiBase = "http://localhost"): Promise<{ root: Root; container: HTMLElement }> {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  await act(async () => {
    root = dom.trackRoot(createRoot(container));
    root.render(
      <LanguageProvider>
        <Logs apiBase={apiBase} />
      </LanguageProvider>,
    );
  });
  // Let virtualizer observe + measure after first paint.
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

async function advanceSilentRefresh(ms = 2000): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 2000) {
    await act(async () => {
      jest.advanceTimersByTime(Math.min(2000, ms - elapsed));
    });
    await flushMicrotasks();
    await act(async () => {
      jest.advanceTimersByTime(0);
      await Promise.resolve();
    });
  }
}

function clickRetry(container: HTMLElement): void {
  const retry = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Retry");
  expect(retry).toBeTruthy();
  retry!.click();
}

function expectTableLoaded(container: HTMLElement, model: string): void {
  expect(container.querySelector(".logs-table")).not.toBeNull();
  expect(container.textContent).not.toContain("No requests yet.");
  expect(container.textContent).not.toContain("Could not load request logs.");
  expect(container.textContent).toContain(model);
}

const PROXY_NOW = 1_800_000_000_000;

function visibleRequestIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".logs-table tbody .log-reqid")].map(node => node.textContent ?? "");
}

async function changeLogSelect(container: HTMLElement, label: string, value: string): Promise<void> {
  await chooseOption(selectTrigger(container, `.logs-filter-container [role="combobox"][aria-label="${label}"]`), value);
  await flushMicrotasks();
}

function trackFilterClock() {
  const originalSet = window.setInterval.bind(window);
  const originalClear = window.clearInterval.bind(window);
  const live = new Map<number, ReturnType<typeof globalThis.setInterval>>();
  const started: number[] = [];
  const cleared: number[] = [];
  let nextId = -1;
  const setSpy = jest.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
    if (delay !== 30_000 || typeof handler !== "function") return originalSet(handler, delay, ...args);
    const id = nextId--;
    live.set(id, globalThis.setInterval(() => handler(...args), delay));
    started.push(id);
    return id;
  });
  const clearSpy = jest.spyOn(window, "clearInterval").mockImplementation(id => {
    const timer = id === undefined ? undefined : live.get(id);
    if (timer === undefined) return originalClear(id);
    globalThis.clearInterval(timer);
    live.delete(id!);
    cleared.push(id!);
  });
  return {
    live, started, cleared,
    restore() {
      for (const timer of live.values()) globalThis.clearInterval(timer);
      setSpy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}

function proxyLogEnvelope(generatedAt: unknown, logs: unknown[]) {
  return { generatedAt, timeZone: "UTC", total: logs.length, logs };
}

function cursorLogEnvelope(generatedAt: unknown, logs: unknown[], cursor: string, reset = false) {
  return { ...proxyLogEnvelope(generatedAt, logs), cursor, reset };
}

test("Logs: malformed polls preserve cursor/cache, back off, and explicit retry reads a full snapshot", async () => {
  let failing = false;
  const urls: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(url);
    if (failing) return jsonResponse({ logs: [], cursor: "poison", reset: "false" });
    return jsonResponse({
      ...cursorLogEnvelope(PROXY_NOW, url.includes("cursor=") ? [] : [sampleLog], "good"),
      ...(urls.length === 1 ? { usageLedgerFull: true } : {}),
    });
  }) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    await flushMicrotasks();
    failing = true;
    await advanceSilentRefresh();
    const count = urls.length;
    await advanceSilentRefresh();
    expect(urls).toHaveLength(count);
    await advanceSilentRefresh(14000);
    expect(container.textContent).toContain("Could not load request logs.");
    expect(container.textContent).toContain("The usage ledger is full");
    expect(visibleRequestIds(container)).toEqual(["req-1"]);
    expect(urls.slice(1).every(url => url.includes("cursor=good"))).toBe(true);
    const cached = JSON.parse(sessionStorage.getItem("ocx.logs.list.v1:http://localhost")!);
    expect(cached.logs).toHaveLength(1);
    expect(cached.usageLedgerFull).toBe(true);
    failing = false;
    await act(async () => { clickRetry(container); });
    await flushMicrotasks();
    expect(urls.at(-1)).toBe("http://localhost/api/logs?limit=2000");
    expectTableLoaded(container, "gpt-test");
    expect(container.textContent).not.toContain("The usage ledger is full");
  } finally {
    await act(async () => { root.unmount(); });
  }
});

test("Logs: A to B to A and remount start without a cached cursor", async () => {
  const urls: string[] = [];
  let pending: Response | undefined;
  globalThis.fetch = (async input => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(url);
    if (pending) return pending;
    if (url.startsWith("http://native/")) return jsonResponse({
      ...proxyLogEnvelope(PROXY_NOW, []), total: 2,
      usageLedgerFull: true, usageSummaryOnlyRequests: 2, usagePersistenceWarning: true,
    });
    const name = url.startsWith("http://proxy-a/") ? "a" : "b";
    return jsonResponse({
      ...cursorLogEnvelope(PROXY_NOW, url.includes("cursor=") ? [] : [{ ...sampleLog, requestId: name }], `cursor-${name}`),
      ...(name === "a" ? { usageSummaryOnlyRequests: 1, unrelated: "private-envelope-field" } : {}),
    });
  }) as typeof fetch;
  const first = await mountLogs("http://proxy-a");
  try {
    await flushMicrotasks();
    await advanceSilentRefresh();
    expect(urls.at(-1)).toContain("cursor=cursor-a");
    for (const name of ["b", "a"]) {
      const start = urls.length;
      await renderLogsAt(first.root, `http://proxy-${name}`);
      await advanceSilentRefresh();
      expect(urls[start]).toBe(`http://proxy-${name}/api/logs?limit=2000`);
      expect(visibleRequestIds(first.container)).toEqual([name]);
      expect(first.container.textContent?.includes("Usage totals include requests whose details could not be saved to disk.")).toBe(name === "a");
    }
    await renderLogsAt(first.root, "http://native");
    expect(visibleRequestIds(first.container)).toEqual([]);
    expect(first.container.textContent).toContain("The usage ledger is full");
    expect(first.container.textContent).toContain("Usage totals include requests whose details could not be saved to disk.");
  } finally {
    await act(async () => { first.root.unmount(); });
  }
  const start = urls.length;
  clearClientResourceStoresForTests();
  const delayed = delayedLogBody();
  pending = delayed.response;
  const remount = await mountLogs("http://proxy-a");
  try {
    await advanceSilentRefresh();
    expect(urls[start]).toBe("http://proxy-a/api/logs?limit=2000");
    expect(visibleRequestIds(remount.container)).toEqual(["a"]);
    expect(remount.container.textContent).toContain("Usage totals include requests whose details could not be saved to disk.");
    const cacheKey = "ocx.logs.list.v1:http://proxy-a";
    expect(sessionStorage.getItem(cacheKey)).not.toContain("private-envelope-field");
    expect(sessionStorage.getItem(cacheKey)).not.toContain("cursor-a");
    await act(async () => { delayed.resolve(proxyLogEnvelope(PROXY_NOW, [sampleLog])); });
    await flushMicrotasks();
    expect(visibleRequestIds(remount.container)).toEqual(["req-1"]);
    expect(remount.container.textContent).not.toContain("Usage totals include requests whose details could not be saved to disk.");
    expect(sessionStorage.getItem(cacheKey)).not.toContain("usageSummaryOnlyRequests");
  } finally {
    await act(async () => { remount.root.unmount(); });
  }
});

test("Logs: a failed refresh keeps only valid warnings on the corresponding cached rows", async () => {
  const key = "ocx.logs.list.v1:";
  sessionStorage.setItem(key + "http://full", JSON.stringify({ logs: [], usageLedgerFull: true }));
  sessionStorage.setItem(key + "http://invalid", JSON.stringify({
    logs: [sampleLog], usageLedgerFull: "yes", usageSummaryOnlyRequests: -1,
  }));
  sessionStorage.setItem(key + "http://legacy", JSON.stringify([sampleLog]));
  globalThis.fetch = (async input => String(input).includes("/api/logs")
    ? new Response(null, { status: 503 }) : jsonResponse({ timeZone: "UTC" })) as typeof fetch;
  const { root, container } = await mountLogs("http://full");
  try {
    await flushMicrotasks();
    expect(container.textContent).toContain("The usage ledger is full");
    for (const name of ["invalid", "legacy"]) {
      await renderLogsAt(root, "http://" + name);
      expect(visibleRequestIds(container)).toEqual(["req-1"]);
      expect(container.textContent).not.toContain("The usage ledger is full");
      expect(container.textContent).not.toContain("Usage totals include requests");
    }
    await renderLogsAt(root, "http://full");
    expect(visibleRequestIds(container)).toEqual([]);
    expect(container.textContent).toContain("The usage ledger is full");
  } finally {
    await act(async () => { root.unmount(); });
  }
});

async function renderLogsAt(root: Root, apiBase: string): Promise<void> {
  await act(async () => {
    root.render(<LanguageProvider><Logs apiBase={apiBase} /></LanguageProvider>);
  });
  await flushMicrotasks();
}

test("Logs: switching apiBase clears the old proxy anchor for a legacy envelope", async () => {
  const browserNow = PROXY_NOW + 6 * 60 * 60_000;
  const wall = jest.spyOn(Date, "now").mockReturnValue(browserNow);
  const monotonicClock = jest.spyOn(performance, "now").mockReturnValue(1000);
  globalThis.fetch = (async input => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    if (url.startsWith("http://proxy-a/")) return jsonResponse(proxyLogEnvelope(PROXY_NOW, [
      { ...sampleLog, requestId: "proxy-a", timestamp: PROXY_NOW - 60_000 },
    ]));
    return jsonResponse({ logs: [
      { ...sampleLog, requestId: "legacy-old", timestamp: browserNow - 20 * 60_000 },
      { ...sampleLog, requestId: "legacy-fresh", timestamp: browserNow - 5 * 60_000 },
    ] });
  }) as typeof fetch;
  let mounted: Awaited<ReturnType<typeof mountLogs>> | undefined;
  try {
    mounted = await mountLogs("http://proxy-a");
    const { root, container } = mounted;
    await flushMicrotasks();
    await changeLogSelect(container, "Time", "15m");
    expect(visibleRequestIds(container)).toEqual(["proxy-a"]);
    await renderLogsAt(root, "http://proxy-b");
    expect(selectValue(selectTrigger(container, '[role="combobox"][aria-label="Time"]'))).toBe("15m");
    expect(visibleRequestIds(container)).toEqual(["legacy-fresh"]);
  } finally {
    try {
      if (mounted) await act(async () => { mounted!.root.unmount(); });
    } finally {
      wall.mockRestore();
      monotonicClock.mockRestore();
    }
  }
});

// The response headers have arrived, but its body reader deliberately ignores abort.
// This reaches the loader's side-effect boundary after the resource-store guard fired.
function delayedLogBody() {
  let resolve!: (body: unknown) => void;
  const body = new Promise<unknown>(done => { resolve = done; });
  const response = jsonResponse({});
  response.json = () => body;
  return { response, resolve };
}

test("Logs: a late body from an aborted old apiBase cannot poison the new proxy clock", async () => {
  const late = delayedLogBody();
  const urls: string[] = [];
  let oldSignal: AbortSignal | undefined;
  let oldRequests = 0;
  const wall = jest.spyOn(Date, "now").mockReturnValue(PROXY_NOW + 6 * 60 * 60_000);
  let monotonic = 1000;
  const monotonicClock = jest.spyOn(performance, "now").mockImplementation(() => monotonic);
  const clock = trackFilterClock();
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(url);
    if (url.startsWith("http://proxy-a/")) {
      oldRequests++;
      oldSignal = init?.signal ?? undefined;
      return late.response;
    }
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, url.includes("cursor=") ? [] : [
      { ...sampleLog, requestId: "proxy-b", timestamp: PROXY_NOW - 60_000 },
    ], "cursor-b"));
  }) as typeof fetch;
  let mounted: Awaited<ReturnType<typeof mountLogs>> | undefined;
  try {
    mounted = await mountLogs("http://proxy-a");
    const { root, container } = mounted;
    await flushMicrotasks();
    expect(oldRequests).toBe(1);
    await renderLogsAt(root, "http://proxy-b");
    expect(oldSignal?.aborted).toBe(true);
    await changeLogSelect(container, "Time", "15m");
    await changeLogSelect(container, "Model", "gpt-test");
    await changeLogSelect(container, "Provider", "openai");
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["proxy-b"]);
    await act(async () => { late.resolve(cursorLogEnvelope(PROXY_NOW + 12 * 60 * 60_000, [], "poison", true)); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["proxy-b"]);
    expect(JSON.parse(sessionStorage.getItem("ocx.logs.list.v1:http://proxy-b")!)).toHaveLength(1);
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await advanceSilentRefresh();
    expect(urls.at(-1)).toContain("cursor=cursor-b");
    expect(selectValue(selectTrigger(container, '[role="combobox"][aria-label="Model"]'))).toBe("gpt-test");
    expect(selectValue(selectTrigger(container, '[role="combobox"][aria-label="Provider"]'))).toBe("openai");
    monotonic += 30_000;
    await act(async () => { jest.advanceTimersByTime(30_000); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["proxy-b"]);
  } finally {
    try {
      if (mounted) await act(async () => { mounted!.root.unmount(); });
    } finally {
      clock.restore();
      wall.mockRestore();
      monotonicClock.mockRestore();
    }
  }
});

test("Logs: aborting an in-flight refresh before pausing cannot replace the accepted clock", async () => {
  const late = delayedLogBody();
  const urls: string[] = [];
  let requests = 0;
  let lateSignal: AbortSignal | undefined;
  const wall = jest.spyOn(Date, "now").mockReturnValue(PROXY_NOW - 6 * 60 * 60_000);
  let monotonic = 1000;
  const monotonicClock = jest.spyOn(performance, "now").mockImplementation(() => monotonic);
  const clock = trackFilterClock();
  globalThis.fetch = (async (input, init) => {
    if (!String(input).includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(String(input));
    requests++;
    if (requests === 2) {
      lateSignal = init?.signal ?? undefined;
      return late.response;
    }
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, String(input).includes("cursor=") ? [] : [
      { ...sampleLog, requestId: "current", timestamp: PROXY_NOW - 60_000 },
    ], "accepted-cursor"));
  }) as typeof fetch;
  let mounted: Awaited<ReturnType<typeof mountLogs>> | undefined;
  try {
    mounted = await mountLogs();
    const { container } = mounted;
    await flushMicrotasks();
    await changeLogSelect(container, "Time", "15m");
    await advanceSilentRefresh();
    expect(requests).toBe(2);
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await flushMicrotasks();
    expect(lateSignal?.aborted).toBe(true);
    const pausedRequests = requests;
    await act(async () => { late.resolve(cursorLogEnvelope(PROXY_NOW + 12 * 60 * 60_000, [], "poison", true)); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["current"]);
    monotonic += 30_000;
    await act(async () => { jest.advanceTimersByTime(30_000); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["current"]);
    expect(requests).toBe(pausedRequests);
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await advanceSilentRefresh();
    expect(urls.at(-1)).toContain("cursor=accepted-cursor");
  } finally {
    try {
      if (mounted) await act(async () => { mounted!.root.unmount(); });
    } finally {
      clock.restore();
      wall.mockRestore();
      monotonicClock.mockRestore();
    }
  }
});
