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

test("the table names the inference provider beside the model, and only for rows that have one", async () => {
  mockLogs([row("served-row", { inferenceProvider: "ModelRun" }), row("plain-row")]);
  const { root, container } = await mountLogs();
  try {
    const served = rowFor(container, "served-row");
    expect(served.textContent).toContain("via ModelRun");
    expect(served.querySelector(".badge")?.getAttribute("title")).toBe("Inference provider");
    expect(served.querySelector("td[title]")?.getAttribute("title")).toContain("Inference provider=ModelRun");
    const plain = rowFor(container, "plain-row");
    expect(plain.textContent).not.toContain("via ");
    expect(plain.querySelector("td[title]")?.getAttribute("title") ?? "").not.toContain("Inference provider");
  } finally { await act(async () => { root.unmount(); }); }
});

test("the detail dialog shows the provider of the request and of each attempt", async () => {
  const attempt = (ordinal: number, inferenceProvider?: string) => ({
    ordinal, provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", adapter: "openai-chat",
    status: 200, durationMs: 600, sendCount: 1, recoveryKinds: [], usageStatus: "reported",
    ...(inferenceProvider ? { inferenceProvider } : {}),
  });
  mockLogs([row("detail-row", { inferenceProvider: "StepFun", attempts: [attempt(1, "ModelRun"), attempt(2, "StepFun")] })]);
  const { root, container } = await mountLogs();
  try {
    await act(async () => { rowFor(container, "detail-row").querySelector<HTMLButtonElement>(".log-detail-btn")!.click(); });
    const summary = [...document.querySelectorAll(".log-detail-grid")].map(grid => grid.textContent ?? "").join("\n");
    expect(summary).toContain("Inference provider");
    expect(summary).toContain("StepFun");
    const attempts = document.querySelector(".log-detail-attempts")!.textContent ?? "";
    expect(attempts).toContain("Inference provider ModelRun");
    expect(attempts).toContain("Inference provider StepFun");
  } finally { await act(async () => { root.unmount(); }); }
});
