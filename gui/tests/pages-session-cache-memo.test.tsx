import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import ApiKeys from "../src/pages/ApiKeys";
import ClaudeDesktop from "../src/pages/ClaudeDesktop";
import Combos from "../src/pages/Combos";
import Debug from "../src/pages/Debug";
import Grok from "../src/pages/Grok";
import Storage from "../src/pages/Storage";
import { writeSessionListCache, writeSessionListCacheEntry } from "../src/session-list-cache";

const API = "http://memo-bench.local";
const globals = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "sessionStorage",
  "HTMLElement",
  "Element",
  "ResizeObserver",
  "IS_REACT_ACT_ENVIRONMENT",
  "fetch",
] as const;

let savedGlobals: Record<(typeof globals)[number], unknown>;
let win: Window;
const originalJsonParse = JSON.parse;

function installLayoutStubs(targetWindow: Window): void {
  const proto = targetWindow.HTMLElement.prototype as unknown as HTMLElement;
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
}

function Wrapper({ tick, renderChild }: { tick: number; renderChild: () => ReactElement }) {
  return <div data-tick={tick}>{renderChild()}</div>;
}

beforeEach(() => {
  savedGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof savedGlobals;
  clearClientResourceStoresForTests();
  win = new Window({ url: "http://localhost/" });
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  installLayoutStubs(win);
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win.window },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    HTMLElement: { configurable: true, value: win.HTMLElement },
    Element: { configurable: true, value: win.Element },
    ResizeObserver: { configurable: true, value: ResizeObserverStub },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  Object.defineProperty(win, "ResizeObserver", { configurable: true, value: ResizeObserverStub });
  win.localStorage.setItem("ocx-lang", "en");

  const desktopProfile = {
    version: 1 as const,
    assignments: {},
    defaults: { opus: null, fable: null, sonnet: null, haiku: null },
  };
  writeSessionListCacheEntry(`ocx.combos.workspace.v2:${API}`, {
    combos: [{
      id: "combo-1",
      model: "combo/combo-1",
      alias: null,
      nativeAlias: false,
      displayName: null,
      strategy: "failover",
      stickyLimit: 0,
      defaultEffort: null,
      targets: [{ provider: "openai", model: "gpt-5.4" }],
    }],
    providers: [{ name: "openai", adapter: "openai", defaultModel: "gpt-5.4", models: ["gpt-5.4"] }],
    models: [{ provider: "openai", id: "gpt-5.4", namespaced: "openai/gpt-5.4", reasoningEfforts: ["low", "medium", "high"] }],
    capabilityModels: [],
    cataloguedComboIds: ["combo-1"],
    hiddenModels: [],
    routingRevision: "1",
  });
  writeSessionListCacheEntry(`ocx.apikeys.list.v2:${API}`, {
    keys: [{
      id: "key-1",
      name: "Key 1",
      prefix: "ocx_1",
      createdAt: "2026-12-01T00:00:00.000Z",
      usage: { requests: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    }],
    endpoints: {
      baseUrl: API,
      responses: `${API}/v1/responses`,
      chatCompletions: `${API}/v1/chat/completions`,
      messages: `${API}/v1/messages`,
      models: `${API}/v1/models`,
    },
    surfaces: [],
    authMatrix: { bearer: true, xApiKey: true, xGoogApiKey: false, queryKey: false },
  });
  writeSessionListCacheEntry(`ocx.apikeys.models.v1:${API}`, [{
    id: "gpt-5.4",
    displayName: "gpt-5.4",
    provider: "openai",
    native: true,
    custom: false,
  }]);
  writeSessionListCacheEntry(`ocx.grok.status.v1:${API}`, {
    configPath: "/tmp/grok.json",
    present: true,
    baseUrl: API,
    models: [],
    enabled: true,
    excluded: [],
    candidates: [{ id: "grok-4", alias: "grok-4" }],
  });
  writeSessionListCache(`ocx.debug.settings.v1:${API}`, {
    enabled: false,
    usage: false,
    injection: false,
    claude: false,
    runtimeOverride: {},
    env: { debug: false, usage: false, injection: false, claude: false },
  });
  writeSessionListCacheEntry(`ocx.claude-desktop.v1:${API}`, {
    data: { profile: desktopProfile, models: [], rendered: [], port: 10100 },
    profile: desktopProfile,
  });
  writeSessionListCacheEntry(`ocx.claude-desktop.status.v1:${API}`, {
    desiredEnabled: true,
    applied: true,
    appliedAt: null,
    stale: false,
    health: { lastRequestAt: null, requestCount: 1, errorCount: 0 },
  });
  writeSessionListCache(`ocx.storage.report.v1:${API}`, {
    codexHome: "/tmp/codex",
    generatedAt: Date.now(),
    total: { bytes: 0, fileCount: 0 },
    buckets: [],
  });
  writeSessionListCache(`ocx.storage.cleanup-policy.v1:${API}`, {
    policy: { enabled: false, maxBytes: 1024 * 1024 * 1024, maxAgeDays: 30, targetMode: "percent", percent: 25, reduceGb: 4, thresholdGb: 5 },
    targetMode: "percent",
    percent: "25",
    reduceGb: "4",
    thresholdGb: "5",
  });

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/combos")) return Response.json({ combos: [], cataloguedComboIds: [] });
      if (url.includes("/api/config")) return Response.json({ providers: {} });
      if (url.includes("/api/models")) return Response.json({ models: [], hiddenModels: [] });
      if (url.includes("/api/providers/quotas")) return Response.json({ reports: [] });
      if (url.includes("/api/providers")) return Response.json([]);
      if (url.includes("/api/vision-sidecar")) return Response.json({ enabled: false });
      if (url.includes("/api/keys")) return Response.json({ keys: [], endpoints: {}, authMatrix: { bearer: true, xApiKey: true, xGoogApiKey: false, queryKey: false } });
      if (url.includes("/v1/models")) return Response.json({ data: [] });
      if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0, totalTokens: 0 } });
      if (url.includes("/api/grok")) return Response.json({ configPath: "/tmp/grok.json", present: true, baseUrl: API, models: [], candidates: [], excluded: [] });
      if (url.includes("/api/debug/logs")) return Response.json([]);
      if (url.includes("/api/debug")) return Response.json({ enabled: false, usage: false, injection: false, claude: false, runtimeOverride: {}, env: {} });
      if (url.includes("/api/claude-desktop/status")) return Response.json({ desiredEnabled: true, applied: true, appliedAt: null, stale: false, health: { lastRequestAt: null, requestCount: 1, errorCount: 0 } });
      if (url.includes("/api/claude-desktop")) return Response.json({ profile: desktopProfile, models: [], rendered: [], port: 10100 });
      if (url.includes("/api/storage/trash")) return Response.json({ entries: [] });
      if (url.includes("/api/storage/policy")) return Response.json({ enabled: false, targetMode: "percent", percent: 25, reduceGb: 4, thresholdGb: 5 });
      if (url.includes("/api/storage")) return Response.json({ codexHome: "/tmp/codex", generatedAt: Date.now(), total: { bytes: 0, fileCount: 0 }, buckets: [] });
      return Response.json({});
    },
  });
});

afterEach(async () => {
  JSON.parse = originalJsonParse;
  clearClientResourceStoresForTests();
  for (const key of globals) {
    const val = savedGlobals[key];
    if (val === undefined) Reflect.deleteProperty(globalThis, key);
    else Object.defineProperty(globalThis, key, { configurable: true, value: val });
  }
  await win.happyDOM.close();
});

test("re-rendering cached workspace pages triggers zero JSON.parse session cache reads", async () => {
  let parseCount = 0;
  JSON.parse = function countedParse(
    this: unknown,
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown,
  ) {
    parseCount += 1;
    return originalJsonParse.call(this, text, reviver);
  } as typeof JSON.parse;

  const pages: Array<[string, () => ReactElement]> = [
    ["Combos", () => <Combos apiBase={API} active={false} />],
    ["ApiKeys", () => <ApiKeys apiBase={API} active={false} />],
    ["Grok", () => <Grok apiBase={API} active={false} />],
    ["Debug", () => <Debug apiBase={API} active={false} />],
    ["ClaudeDesktop", () => <ClaudeDesktop apiBase={API} active={false} />],
    ["Storage", () => <Storage apiBase={API} />],
  ];

  for (const [name, renderPage] of pages) {
    clearClientResourceStoresForTests();
    const container = document.createElement("div");
    document.body.append(container);
    let root!: Root;
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <Wrapper tick={0} renderChild={renderPage} />
        </LanguageProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 40));
    });

    const beforeRerenders = parseCount;
    for (let tick = 1; tick <= 5; tick++) {
      await act(async () => {
        root.render(
          <LanguageProvider>
            <Wrapper tick={tick} renderChild={renderPage} />
          </LanguageProvider>,
        );
      });
    }
    const parsesDuringRerenders = parseCount - beforeRerenders;
    expect({ page: name, parsesDuringRerenders }).toEqual({ page: name, parsesDuringRerenders: 0 });

    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test("a kept-mounted tab reopens with the latest cache payload and timestamp", async () => {
  const nextApi = "http://memo-other.local";
  const seed = (apiBase: string, configPath: string) => ({
    configPath, present: true, baseUrl: apiBase, models: [], candidates: [], excluded: [],
  });
  const key = (apiBase: string) => `ocx.grok.status.v1:${apiBase}`;
  // A legacy payload must revalidate unless a newer timestamped payload arrives.
  writeSessionListCache(key(API), seed(API, "/previous/grok.json"));
  writeSessionListCacheEntry(key(nextApi), seed(nextApi, "/other/grok.json"));
  const requested: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response(null, { status: 503 });
    },
  });

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (apiBase: string, active: boolean) => act(async () => {
    root.render(<LanguageProvider><Grok apiBase={apiBase} active={active} /></LanguageProvider>);
  });
  try {
    await render(API, false);
    expect(container.textContent).toContain("/previous/grok.json");
    writeSessionListCacheEntry(key(API), seed(API, "/latest/grok.json"));
    await render(API, true);
    expect(container.textContent).toContain("/latest/grok.json");
    expect(requested).toEqual([]);

    await render(nextApi, true);
    expect(container.textContent).toContain("/other/grok.json");
    expect(requested).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("Storage seeds the cleanup policy for the new target before revalidation succeeds", async () => {
  const nextApi = "http://storage-other.local";
  writeSessionListCache(`ocx.storage.report.v1:${nextApi}`, {
    codexHome: "/other/codex", generatedAt: Date.now(), total: { bytes: 0, fileCount: 0 }, buckets: [],
  });
  writeSessionListCache(`ocx.storage.cleanup-policy.v1:${nextApi}`, {
    policy: {
      enabled: true, trigger: { archivedBytesOver: 17 * 1024 ** 3 },
      target: { removeOldestPercent: 25 }, schedule: "manual", mode: "quarantine",
    },
    targetMode: "percent", thresholdGb: "17", percent: "25", reduceGb: "4",
  });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(null, { status: 503 }),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (apiBase: string) => act(async () => {
    root.render(<LanguageProvider><Storage apiBase={apiBase} /></LanguageProvider>);
  });
  const threshold = () => container.querySelector<HTMLInputElement>("#storage-policy-threshold")?.value;
  try {
    await render(API);
    expect(threshold()).toBe("5");
    await render(nextApi);
    expect(threshold()).toBe("17");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
