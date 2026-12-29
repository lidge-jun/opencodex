import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { comboSidecarEnrollmentReconciled, isPublishedComboSaveResponse, reconciledComboFromLive, reconciledDeleteFromLive } from "../src/combo-save-reconcile";
import type { ComboItem } from "../src/combo-workspace-data";
import { LanguageProvider } from "../src/i18n/provider";
import Combos from "../src/pages/Combos";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let originalFetch: typeof globalThis.fetch;
let testWindow: Window;
let root: Root | undefined;

const requested: ComboItem = {
  id: "quota",
  revision: "fixture-revision",
  model: "combo/quota",
  alias: null,
  nativeAlias: false,
  displayName: null,
  strategy: "jev",
  stickyLimit: 1,
  defaultEffort: null,
  decisionQuotaSignals: true,
  targets: [{ provider: "openai", model: "gpt-6-astra", clientKey: "fixture" }],
};

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  originalFetch = globalThis.fetch;
  testWindow = new Window({ url: "http://combo-save-reconcile/#models/combos" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow.window },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
  });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  testWindow.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
  });
}

test("published combo response reconciles the quota signal to the live ON state", async () => {
  let liveSignals = false;
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos" && init?.method === "PUT") {
      puts += 1;
      liveSignals = true;
      return Response.json({
        ok: true,
        success: true,
        published: true,
        warning: "config_bookkeeping_failed",
        bookkeepingError: { code: "config_bookkeeping_failed" },
        id: "quota",
        model: "combo/quota",
        combo: { ...requested },
      });
    }
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: liveSignals }] });
    if (url.pathname === "/api/config") return Response.json({ providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" },
    } });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"], inputModalities: ["text", ...(liveSignals ? ["image"] : [])], inputModalitiesDeclared: ["text"], visionSidecarConsumer: liveSignals }]);
    if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider><Combos apiBase="http://combo-save-reconcile" /></LanguageProvider>); });
  await flush();

  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  await act(async () => { host.querySelector<HTMLElement>("details.cwi-policies > summary")!.click(); });
  const signals = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!;
  expect(signals.getAttribute("aria-checked")).toBe("false");
  await act(async () => { signals.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();

  expect(puts).toBe(1);
  expect(signals.getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("The combo is active.");
});

test("an unknown save remains blocked after the Combos page remounts", async () => {
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos" && init?.method === "PUT") {
      puts += 1;
      return Response.json({ published: true, code: "config_save_state_unknown" }, { status: 409 });
    }
    if (url.pathname === "/api/combos" || url.pathname === "/api/combos/verify") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    if (url.pathname === "/api/config") return Response.json({ providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" },
    } });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"] }]);
    if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  const render = () => <LanguageProvider><Combos apiBase="http://combo-unknown-remount" /></LanguageProvider>;
  await act(async () => { root!.render(render()); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  expect(puts).toBe(1);

  await act(async () => { root!.unmount(); });
  root = createRoot(host);
  await act(async () => { root!.render(render()); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-create")?.disabled ?? true).toBe(true);
  const verify = host.querySelector<HTMLButtonElement>(".combos-workspace-shell-banner .btn")!;
  await act(async () => { verify.click(); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(false);
});

test("blocked session storage keeps combo mutations fail closed", async () => {
  const blockedStorage = {
    getItem: () => { throw new Error("storage blocked"); },
    setItem: () => { throw new Error("storage blocked"); },
    removeItem: () => { throw new Error("storage blocked"); },
  };
  Object.defineProperty(testWindow, "sessionStorage", {
    configurable: true,
    get: () => blockedStorage,
  });
  Object.defineProperty(testWindow, "localStorage", { configurable: true, get: () => blockedStorage });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    if (url.pathname === "/api/config") return Response.json({ providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" },
    } });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"] }]);
    if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider><Combos apiBase="http://combo-storage-blocked" /></LanguageProvider>); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
});

test("storage that reads but cannot write keeps the latch after remount", async () => {
  const blockedStorage = {
    getItem: () => null,
    setItem: () => { throw new Error("storage quota"); },
    removeItem: () => {},
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    if (url.pathname === "/api/config") return Response.json({ providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" },
    } });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"] }]);
    if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const render = () => <LanguageProvider><Combos apiBase="http://combo-storage-quota" /></LanguageProvider>;
  root = createRoot(host);
  await act(async () => { root!.render(render()); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  await act(async () => { root!.unmount(); });
  Object.defineProperty(testWindow, "sessionStorage", { configurable: true, get: () => blockedStorage });
  root = createRoot(host);
  await act(async () => { root!.render(render()); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
});

test("an older verified refresh cannot clear a newer unknown save", async () => {
  const authoritative: Array<(response: Response) => void> = [];
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos" && init?.method === "PUT") {
      puts += 1;
      return Response.json({ published: true, code: "config_save_state_unknown" }, { status: 409 });
    }
    if (url.pathname === "/api/combos/verify" && init?.method === "POST") {
      return new Promise<Response>(resolve => { authoritative.push(resolve); });
    }
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    if (url.pathname === "/api/config") return Response.json({ providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" },
    } });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"] }]);
    if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider><Combos apiBase="http://combo-refresh-race" /></LanguageProvider>); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  const verify = () => host.querySelector<HTMLButtonElement>(".combos-workspace-shell-banner .btn")!;
  await act(async () => { verify().click(); verify().click(); });
  expect(authoritative).toHaveLength(2);
  await act(async () => { authoritative[1]!(Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] })); });
  await flush();
  const signal = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!;
  await act(async () => { signal.click(); });
  await flush();
  if (host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled) {
    await act(async () => { signal.click(); });
    await flush();
  }
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  expect(puts).toBe(2);
  await act(async () => { authoritative[0]!(Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] })); });
  await flush();
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
});

test("reconciliation rejects a live row that still has quota signals off", () => {
  expect(isPublishedComboSaveResponse({ published: true, warning: "config_bookkeeping_failed" })).toBe(true);
  expect(reconciledComboFromLive(requested, [{ ...requested, decisionQuotaSignals: false }])).toBeUndefined();
  expect(reconciledComboFromLive(requested, [{ ...requested, decisionQuotaSignals: true }])).toMatchObject({ decisionQuotaSignals: true });
  expect(reconciledComboFromLive(requested, [{
    ...requested,
    targets: [{ provider: "openai", model: "different-model", clientKey: "fixture" }],
  }])).toBeUndefined();
  expect(reconciledComboFromLive(requested, [requested, { ...requested, id: "old-quota", model: "combo/old-quota" }], "old-quota")).toBeUndefined();
  expect(reconciledDeleteFromLive("quota", [{ ...requested, id: "other" }])).toBe(true);
  expect(reconciledDeleteFromLive("quota", [requested])).toBe(false);
  expect(reconciledComboFromLive({
    ...requested,
    decisionModel: " gpt-6-astra ",
    targets: [{ provider: " openai ", model: " gpt-6-astra ", modelProfile: " reasoning  " }],
  }, [{
    ...requested,
    decisionModel: "gpt-6-astra",
    targets: [{ provider: "openai", model: "gpt-6-astra", modelProfile: "reasoning" }],
  }])).toBeDefined();
  const sidecarTarget = [{ provider: "openai", model: "gpt-6-astra" }];
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text"], inputModalitiesDeclared: ["text"] }])).toBe(false);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text", "image"], inputModalitiesDeclared: ["text"], visionSidecarConsumer: true }])).toBe(true);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text", "image"], visionSidecarConsumer: true }], new Set(["openai/gpt-6-astra"]))).toBe(true);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text", "image"], visionSidecarConsumer: true }])).toBe(false);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [])).toBe(false);
});
