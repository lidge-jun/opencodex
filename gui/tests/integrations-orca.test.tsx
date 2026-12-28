import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let container: HTMLElement;
let root: Root | undefined;
let apiBase: string;
let orcaMode: boolean | undefined;
let orcaSaveDelay: Promise<void> | undefined;
let orcaReplyDelay: Promise<void> | undefined;
let orcaRead: (() => Response | Promise<Response>) | undefined;
const requests: { url: string; method: string; body: unknown }[] = [];

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previous;
  testWindow = new Window({ url: "http://localhost/#integrations" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  // The client resource cache is keyed by API base. Each case starts with an empty store.
  apiBase = `http://orca-${crypto.randomUUID()}.invalid`;
  orcaMode = undefined;
  orcaSaveDelay = undefined;
  orcaReplyDelay = undefined;
  orcaRead = undefined;
  requests.length = 0;
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url.endsWith("/api/orca/route")) {
      if (method === "GET" && orcaRead) return orcaRead();
      if (method === "PUT") {
        await orcaSaveDelay;
        orcaMode = body.enabled;
        const reply = Response.json({ supported: true, enabled: orcaMode });
        await orcaReplyDelay;
        return reply;
      }
      return Response.json({ supported: orcaMode !== undefined, enabled: orcaMode });
    }
    if (url.endsWith("/api/orca/launch")) return Response.json({ error: "running" }, { status: 409 });
    if (url.endsWith("/api/native-integrations")) {
      return Response.json({ clients: [{
        clientId: "codex", installed: true, state: "current", configPath: "/tmp/codex/config.toml",
        desiredEnabled: true, disableBlocked: null,
      }] });
    }
    if (url.endsWith("/api/startup-health")) return Response.json({ routingInjected: true, status: "healthy" });
    if (url.endsWith("/api/client-integrations")) return Response.json({ clients: [] });
    if (url.endsWith("/journal")) return Response.json({ operations: [] });
    if (url.endsWith("/api/keys")) return Response.json({ keys: [] });
    return Response.json({}, { status: 404 });
  };
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    fetch: { configurable: true, value: mockFetch },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
  });
  Object.defineProperty(testWindow, "fetch", { configurable: true, value: mockFetch });
  container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(container as never);
});

afterEach(async () => {
  try {
    await act(async () => { root?.unmount(); });
  } finally {
    root = undefined;
    testWindow.close();
    for (const key of globals) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

async function mount() {
  const [{ createRoot }, { LanguageProvider }, { default: Integrations }] = await Promise.all([
    import("react-dom/client"), import("../src/i18n/provider"), import("../src/pages/Integrations"),
  ]);
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><Integrations apiBase={apiBase} /></LanguageProvider>);
  });
}

test("Orca preserves the shared route on a host without the local launcher", async () => {
  await mount();
  const codex = container.querySelector('.integration-card[data-client="codex"]')!;
  const card = codex.nextElementSibling!;
  expect(card.getAttribute("data-client")).toBe("orca");
  expect(container.querySelectorAll('.integration-card[data-client="orca"]')).toHaveLength(1);
  expect(card.querySelector(".badge")?.textContent).toBe("Shares Codex settings");
  expect(card.querySelectorAll('[role="switch"]')).toHaveLength(0);
  expect(codex.textContent).not.toContain("Orca");
  const link = card.querySelector<HTMLButtonElement>(".integration-card-link")!;
  expect(link.textContent).toBe("Orca");
  link.focus();
  await act(async () => {
    link.click();
    await testWindow.happyDOM.waitUntilComplete();
  });
  expect(testWindow.location.hash).toBe("#integrations/orca");
  expect(testWindow.document.activeElement?.id).toBe("integrations-tab-orca");
  expect(container.querySelector("#integrations-tab-orca")?.getAttribute("aria-selected")).toBe("true");
  const panel = container.querySelector<HTMLElement>("#integrations-panel-orca")!;
  expect(panel.hidden).toBe(false);
  expect(panel.textContent).toContain("Codex");
  expect([...panel.querySelectorAll("a")].map(link => link.getAttribute("href"))).toEqual(["#usage", "#logs"]);
  expect(panel.querySelectorAll('[role="switch"]')).toHaveLength(0);
  expect(requests.filter(request => request.method !== "GET")).toEqual([]);
  await act(async () => { panel.querySelector<HTMLButtonElement>("button")!.click(); });
  expect(testWindow.location.hash).toBe("#integrations/codex");
});

test("a pending Orca read does not claim a shared route", async () => {
  let finish!: (response: Response) => void;
  orcaRead = () => new Promise<Response>(resolve => { finish = resolve; });
  await mount();
  const card = container.querySelector('.integration-card[data-client="orca"]')!;
  expect(card.querySelector(".badge")?.textContent).toBe("Checking…");
  expect(card.querySelector('[role="switch"]')).toBeNull();
  await act(async () => { finish(Response.json({ supported: true, enabled: true })); });
  expect(card.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
});

test("an older dashboard server without an Orca route still uses the shared settings explanation", async () => {
  orcaRead = () => new Response(null, { status: 404 });
  await mount();
  const card = container.querySelector('.integration-card[data-client="orca"]')!;
  expect(card.querySelector(".badge")?.textContent).toBe("Shares Codex settings");
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(card.querySelector('[role="switch"]')).toBeNull();
});

test("a failed Orca read offers a safe retry in the overview and in the tab, even with a cached setting", async () => {
  orcaRead = () => Response.json({ error: "orca_unavailable" }, { status: 503 });
  await mount();
  const card = container.querySelector('.integration-card[data-client="orca"]')!;
  async function retry(surface: Element, mode: boolean) {
    expect(surface.textContent).not.toContain("Shares Codex settings");
    expect(surface.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t confirm the Orca settings");
    expect(surface.querySelector('[role="switch"]')).toBeNull();
    expect(surface.textContent).not.toContain("Launch Orca");
    orcaRead = undefined;
    orcaMode = mode;
    const button = [...surface.querySelectorAll("button")].find(b => b.textContent === "Retry")!;
    await act(async () => { button.click(); });
    expect(surface.querySelector('[role="alert"]')).toBeNull();
    expect(surface.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe(String(mode));
  }
  await retry(card, false);
  orcaRead = () => Response.json({ supported: true, enabled: "invalid" });
  await act(async () => {
    card.querySelector<HTMLButtonElement>(".integration-card-link")!.click();
    await testWindow.happyDOM.waitUntilComplete();
  });
  await retry(container.querySelector("#integrations-panel-orca")!, true);
  expect(requests.filter(r => r.method !== "GET")).toEqual([]);
});

test("Orca saves a launch preference independently, requires a separate click and never kills a running app", async () => {
  orcaMode = false;
  await mount();
  const card = container.querySelector('.integration-card[data-client="orca"]')!;
  const toggle = card.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(card.textContent).toContain("connect directly");
  await act(async () => { toggle.click(); });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(card.textContent).toContain("pooled GPT usage");
  expect(card.querySelector(".badge")?.getAttribute("data-integration-state")).toBe("current");
  expect(requests.filter(r => r.method !== "GET")).toEqual([
    { url: apiBase + "/api/orca/route", method: "PUT", body: { enabled: true } },
  ]);
  await act(async () => {
    card.querySelector<HTMLButtonElement>(".integration-card-link")!.click();
    await testWindow.happyDOM.waitUntilComplete();
  });
  const panel = container.querySelector<HTMLElement>("#integrations-panel-orca")!;
  expect(panel.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  expect(testWindow.document.activeElement?.id).toBe("integrations-tab-orca");
  expect([...panel.querySelectorAll("a")].map(link => link.getAttribute("href"))).toEqual(["#usage", "#logs"]);
  expect(panel.textContent).toContain("Only Codex requests identified as coming from Orca");
  expect(panel.textContent).toContain("Select the local computer");
  const launch = [...panel.querySelectorAll("button")].find(b => b.textContent === "Launch Orca")!;
  await act(async () => { launch.click(); });
  expect(panel.textContent).toContain("already running");
  expect(requests.filter(r => r.method !== "GET")).toEqual([
    { url: apiBase + "/api/orca/route", method: "PUT", body: { enabled: true } },
    { url: apiBase + "/api/orca/launch", method: "POST", body: { enabled: true } },
  ]);
  await act(async () => { panel.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
  expect(panel.textContent).toContain("connect directly");
  expect(panel.textContent).not.toContain("Select the local computer");
  expect(orcaMode).toBe(false);
});

test("a late overview reply cannot replace the newer Orca preference saved in the tab", async () => {
  orcaMode = false;
  let finish!: () => void;
  orcaReplyDelay = new Promise<void>(resolve => { finish = resolve; });
  await mount();
  const card = container.querySelector('.integration-card[data-client="orca"]')!;
  await act(async () => { card.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
  expect(orcaMode).toBe(true);
  orcaReplyDelay = undefined;
  await act(async () => {
    card.querySelector<HTMLButtonElement>(".integration-card-link")!.click();
    await testWindow.happyDOM.waitUntilComplete();
  });
  const panel = container.querySelector("#integrations-panel-orca")!;
  const toggle = panel.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => { toggle.click(); });
  expect(orcaMode).toBe(false);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => { finish(); });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(requests.filter(r => r.method === "PUT").map(r => r.body)).toEqual([{ enabled: true }, { enabled: false }]);
});

test("the Orca tab receives a save that finishes after leaving the overview", async () => {
  orcaMode = false;
  let finish!: () => void;
  orcaSaveDelay = new Promise<void>(resolve => { finish = resolve; });
  await mount();
  const card = container.querySelector('.integration-card[data-client="orca"]')!;
  await act(async () => { card.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
  await act(async () => {
    card.querySelector<HTMLButtonElement>(".integration-card-link")!.click();
    await testWindow.happyDOM.waitUntilComplete();
  });
  const panel = container.querySelector<HTMLElement>("#integrations-panel-orca")!;
  expect(panel.hidden).toBe(false);
  await act(async () => { finish(); });
  expect(orcaMode).toBe(true);
  expect(panel.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  expect(requests.filter(r => r.method !== "GET")).toHaveLength(1);
});
