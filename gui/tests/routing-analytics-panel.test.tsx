/** @jsxImportSource react */
/** The analytics section reports a running history build instead of claiming there is no data. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { RoutingAnalyticsPanel } from "../src/components/RoutingAnalyticsPanel";
import { LanguageProvider } from "../src/i18n/provider";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(k => [k, Reflect.get(globalThis, k)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#models/routing" });
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? testWindow.window : testWindow[key] });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  testWindow.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

const READY = {
  totalRequests: 12, successRate: 0.75, fallbackRate: 0, confidence: "medium", historyTruncated: false, cooldownTriggeringFailures: 0,
  durationMs: { sampleCount: 12 }, firstOutputMs: { sampleCount: 0, coverage: null }, breakdown: [],
};

/** Answers each request only when the test says so. */
function gatedFetch() {
  const waiting: Array<{ answer: (response: Response) => void; signal: AbortSignal | null | undefined }> = [];
  let arrived: (() => void) | undefined;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>(resolve => {
    waiting.push({ answer: resolve, signal: init?.signal });
    arrived?.();
  })) as typeof fetch;
  return {
    waiting,
    next: async () => {
      if (waiting.length === 0) await new Promise<void>(resolve => { arrived = resolve; });
      return waiting.shift()!;
    },
  };
}

async function mount(active = true) {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  const element = (on: boolean) => (
    <LanguageProvider><RoutingAnalyticsPanel apiBase="http://localhost" active={on} reloadToken={0} pollMs={0} /></LanguageProvider>
  );
  await act(async () => { root = createRoot(container); root.render(element(active)); });
  return { container, root, setActive: (on: boolean) => act(async () => { root.render(element(on)); }) };
}

test("shows the build progress, then the analytics once the index is ready", async () => {
  const requests = gatedFetch();
  const { container, root } = await mount();
  try {
    expect(container.textContent).toContain("Loading");
    const first = await requests.next();
    await act(async () => {
      first.answer(Response.json({ error: { code: "request_history_building", message: "x", progress: { percent: 25 } } }, { status: 503 }));
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("25%");
    expect(container.textContent).not.toContain("No analytics yet");
    const second = await requests.next();
    await act(async () => { second.answer(Response.json(READY)); });
    expect(container.textContent).toContain("75%");
    expect(container.querySelector('[role="status"]')).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test("a failed read says so and can be retried", async () => {
  const requests = gatedFetch();
  const { container, root } = await mount();
  try {
    const first = await requests.next();
    await act(async () => { first.answer(Response.json({ error: { code: "request_history_unavailable", message: "x" } }, { status: 503 })); });
    expect(container.textContent).not.toContain("No analytics yet");
    await act(async () => { container.querySelector("button")!.click(); });
    const second = await requests.next();
    await act(async () => { second.answer(Response.json(null)); });
    expect(container.textContent).toContain("No analytics yet");
  } finally { await act(async () => root.unmount()); }
});

test("a hidden tab cancels its read and starts none", async () => {
  const requests = gatedFetch();
  const { root, setActive } = await mount(false);
  try {
    expect(requests.waiting).toHaveLength(0);
    await setActive(true);
    const first = await requests.next();
    await setActive(false);
    expect(first.signal?.aborted).toBe(true);
    expect(requests.waiting).toHaveLength(0);
  } finally { await act(async () => root.unmount()); }
});
