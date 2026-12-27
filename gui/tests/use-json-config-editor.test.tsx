import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { useJsonConfigEditor, type Config } from "../src/hooks/useJsonConfigEditor";
import { configureApiTargets, resetApiAuthFetchForTests } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";

const originalFetch = globalThis.fetch;
const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalNavigator = globalThis.navigator;
const originalAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");

const config: Config = {
  port: 10100,
  defaultProvider: "alpha",
  providers: {
    alpha: {
      adapter: "openai-chat",
      baseUrl: "https://alpha.example.test/v1",
      defaultModel: "alpha-old",
      modelContextWindows: { "alpha-old": 131_072 },
      modelReasoningEfforts: { "alpha-old": ["low", "high"] },
      noVisionModels: ["alpha-old"],
      allowPrivateNetwork: true,
      hasApiKey: true,
      hasHeaders: true,
      vertexCredentialKind: "marker",
      // Every display-only field the server adds must be stripped, including the two an
      // OAuth row and the canonical ChatGPT forward row carry (PUT rejected them before).
      canonicalOpenAiForward: true,
      initialModelSelection: { version: 1, registrationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "pending" },
      note: "derived registry note",
    },
    beta: {
      adapter: "anthropic",
      baseUrl: "https://beta.example.test/v1",
      hasApiKey: false,
      knownSubscriptionOAuth: true,
    },
  },
} as Config;

type Editor = ReturnType<typeof useJsonConfigEditor>;
type RequestRecord = { url: string; method: string; body: unknown };

let testWindow: Window;
let host: HTMLElement;
let root: Root | null;
let editor: Editor | null;
let requests: RequestRecord[];
let responseFactory: () => Promise<Response>;
let configRefreshes: number;
let quotaRefreshes: number;
let savedCallbacks: number;
let addedProviderNames: string[];
let notifications: Array<{ message: string; ok?: boolean }>;

function Harness({ initialConfig }: { initialConfig: Config }) {
  const currentEditor = useJsonConfigEditor({
    apiBase: "/editor",
    vllmCatalogAdapter: "openai-chat",
    config: initialConfig,
    notify: (message, ok) => { notifications.push({ message, ok }); },
    fetchConfig: async () => { configRefreshes += 1; },
    fetchProviderQuotas: async () => { quotaRefreshes += 1; },
    onSaved: added => { savedCallbacks += 1; addedProviderNames = added; },
    t: key => key,
  });
  useEffect(() => { editor = currentEditor; }, [currentEditor]);
  return null;
}

async function mountHook(initialConfig = config): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<Harness initialConfig={initialConfig} />);
  });
}

beforeEach(() => {
  testWindow = new Window({ url: "http://localhost" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  configureApiTargets(standaloneApiTargets("/editor"));
  host = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(host as never);
  root = null;
  editor = null;
  requests = [];
  configRefreshes = 0;
  quotaRefreshes = 0;
  savedCallbacks = 0;
  addedProviderNames = [];
  notifications = [];
  responseFactory = async () => Response.json({ success: true });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    });
    return responseFactory();
  }) as typeof fetch;
});

afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  // A bare GUI suite shares the target registry with subsequent modal tests.
  resetApiAuthFetchForTests();
  if (originalAct) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", originalAct);
  else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await testWindow.happyDOM?.close?.();
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: originalDocument },
    window: { configurable: true, value: originalWindow },
    navigator: { configurable: true, value: originalNavigator },
  });
  globalThis.fetch = originalFetch;
});

test("Save sends one atomic provider PUT with baseline and next, then refreshes", async () => {
  await mountHook();
  await act(async () => { editor!.openJsonEditor(); });

  const baseline = {
    defaultProvider: "alpha",
    providers: {
      alpha: {
        adapter: "openai-chat",
        baseUrl: "https://alpha.example.test/v1",
        defaultModel: "alpha-old",
        modelContextWindows: { "alpha-old": 131_072 },
        modelReasoningEfforts: { "alpha-old": ["low", "high"] },
        noVisionModels: ["alpha-old"],
        allowPrivateNetwork: true,
        note: "derived registry note",
      },
      beta: {
        adapter: "anthropic",
        baseUrl: "https://beta.example.test/v1",
      },
    },
  };
  expect(JSON.parse(editor!.draft)).toEqual(baseline);

  const next = structuredClone(baseline);
  next.defaultProvider = "beta";
  next.providers.alpha.defaultModel = "alpha-new";
  await act(async () => { editor!.setDraft(JSON.stringify(next, null, 2)); });

  let saved = false;
  await act(async () => { saved = await editor!.saveConfig(); });

  expect(saved).toBe(true);
  expect(requests).toEqual([{
    url: "/editor/api/providers",
    method: "PUT",
    body: { baseline, next },
  }]);
  expect(requests.some(request => request.url.endsWith("/api/config") && request.method === "PUT")).toBe(false);
  expect(requests.some(request => ["POST", "PATCH", "DELETE"].includes(request.method))).toBe(false);
  expect(configRefreshes).toBe(1);
  expect(quotaRefreshes).toBe(1);
  expect(savedCallbacks).toBe(1);
});

test("a new vllm Responses adapter needs confirmation before the JSON editor writes", async () => {
  await mountHook();
  await act(async () => { editor!.openJsonEditor(); });
  const next = JSON.parse(editor!.draft);
  next.providers.vllm = { adapter: "openai-responses", baseUrl: "http://localhost:8000/v1" };
  await act(async () => { editor!.setDraft(JSON.stringify(next)); });
  await act(async () => { expect(await editor!.saveConfig()).toBe(false); });
  expect(requests).toHaveLength(0);
  expect(editor!.jsonSaving).toBe(false);
  await act(async () => { editor!.vllmConfirmation!.onBack(); });
  expect(editor!.vllmConfirmation).toBeNull();
  expect(editor!.jsonIsDirty).toBe(true);
  expect(requests).toHaveLength(0);

  await act(async () => { editor!.requestCloseJsonEditor(); });
  await act(async () => { expect(await editor!.saveConfig()).toBe(false); });
  await act(async () => { editor!.vllmConfirmation!.onConfirm(); });
  expect(editor!.vllmConfirmation).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body).toMatchObject({ next });
});

test("a model override alone does not prompt for vllm's matching Chat default", async () => {
  await mountHook();
  await act(async () => { editor!.openJsonEditor(); });
  const next = JSON.parse(editor!.draft);
  next.providers.vllm = {
    adapter: "openai-chat", baseUrl: "http://localhost:8000/v1", modelAdapters: { "org/model": "openai-responses" },
  };
  await act(async () => { editor!.setDraft(JSON.stringify(next)); });
  await act(async () => { expect(await editor!.saveConfig()).toBe(true); });
  expect(editor!.vllmConfirmation).toBeNull();
  expect(requests).toHaveLength(1);
});

test("editing another provider leaves an existing vllm mismatch alone", async () => {
  const vllm = { adapter: "openai-responses", baseUrl: "http://localhost:8000/v1" };
  await mountHook({ ...config, providers: { ...config.providers, vllm } });
  await act(async () => { editor!.openJsonEditor(); });
  const next = JSON.parse(editor!.draft);
  next.providers.alpha.defaultModel = "alpha-new";
  await act(async () => { editor!.setDraft(JSON.stringify(next)); });
  await act(async () => { expect(await editor!.saveConfig()).toBe(true); });
  expect(editor!.vllmConfirmation).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body).toMatchObject({ next: { providers: { vllm } } });
});

test("successful batch registration reports new names for model-selection guidance", async () => {
  await mountHook();
  await act(async () => { editor!.openJsonEditor(); });
  const next = JSON.parse(editor!.draft);
  next.providers.gamma = { adapter: "openai-chat", baseUrl: "https://gamma.example.test/v1" };
  await act(async () => { editor!.setDraft(JSON.stringify(next)); });
  await act(async () => { expect(await editor!.saveConfig()).toBe(true); });
  expect(addedProviderNames).toEqual(["gamma"]);
  expect(savedCallbacks).toBe(1);
});

test("parse failures stay distinct from server failures and failed saves do not refresh", async () => {
  await mountHook();
  await act(async () => { editor!.openJsonEditor(); });
  await act(async () => { editor!.setDraft("{bad json"); });

  await act(async () => { expect(await editor!.saveConfig()).toBe(false); });
  expect(requests).toHaveLength(0);
  expect(notifications.at(-1)).toEqual({ message: "prov.invalidJson", ok: false });

  await act(async () => { editor!.restoreJsonEditor(); });
  const changed = JSON.parse(editor!.draft);
  changed.providers.alpha.note = "changed before the stale-baseline save";
  await act(async () => { editor!.setDraft(JSON.stringify(changed)); });
  responseFactory = async () => Response.json({ error: "stale baseline" }, { status: 409 });
  await act(async () => { expect(await editor!.saveConfig()).toBe(false); });

  expect(notifications.at(-1)).toEqual({ message: "stale baseline", ok: false });
  responseFactory = async () => { throw new Error("network down"); };
  await act(async () => { expect(await editor!.saveConfig()).toBe(false); });
  expect(notifications.at(-1)).toEqual({ message: "prov.saveFailed", ok: false });
  expect(configRefreshes).toBe(0);
  expect(quotaRefreshes).toBe(0);
  expect(savedCallbacks).toBe(0);
});
