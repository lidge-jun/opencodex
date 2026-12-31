import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import Usage from "../src/pages/Usage";
import { type SourceClient } from "../src/components/v2-usage/usage-source";
import { configureApiTargets, installApiAuthFetch, installApiSessionFromHtml, logoutApiSession, resetApiAuthFetchForTests, SESSION_UNAVAILABLE_EVENT, usageSessionSnapshot } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";

let dom: DomHarness;
let win: Window;
let root: Root;
let host: HTMLElement;
let calls: { url: string; init?: RequestInit }[];
const originalFetch = globalThis.fetch;
let serial = 0;
const counts: Record<SourceClient, number> = { all: 90, codex: 30, orca: 9, claude_code: 20, claude_desktop: 10, grok: 3, opencode: 4, hermes: 4, aside: 5, antigravity: 2, agy: 1, t3code: 7, goat: 8, "openviking-vlm": 0, "openviking-planner": 0, vikingbot: 0, other: 6, unknown: 12 };
function echo(url: string) {
  const query = new URL(url).searchParams;
  return { client: query.get("client"), device: query.get("device") === "key" ? { kind: "key", id: query.get("apiKeyId") } : { kind: query.get("device") } };
}
function report(url: string) {
  return { sourceFilter: echo(url), legacyUnclassifiedRequests: 2, range: new URL(url).searchParams.get("range"), surface: "all", since: null, generatedAt: Date.now(), historyTruncated: false, truncatedPrefixBytes: 0, entriesTruncated: false, entriesDropped: 0,
    summary: { requests: 0, measuredRequests: 0, reportedRequests: 0, unreportedRequests: 0, unsupportedRequests: 0, estimatedRequests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, coverageRatio: 0 }, days: [], models: [], providers: [] };
}
function facets(url: string) {
  return { sourceFilter: echo(url), window: { since: Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - 29), until: Date.now(), timeZone: "UTC" }, apps: counts,
    devices: [{ device: { kind: "all" }, requests: 30 }, { device: { kind: "no-key" }, requests: 10 },
      { device: { kind: "key", id: "key-a" }, requests: 12 }, { device: { kind: "unconfigured" }, requests: 8 }],
    legacyUnclassifiedRequests: 2, usageIncomplete: false };
}
function markedReport(url: string, marker: string) {
  const body = report(url);
  return { ...body, summary: { ...body.summary, requests: 1 }, models: [{ provider: "openai", model: marker, requests: 1,
    measuredRequests: 0, reportedRequests: 0, estimatedRequests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, shareRatio: 0 }] };
}
const response = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });
beforeEach(() => {
  dom = installDom({ lang: "en", windowGlobals: ["sessionStorage", "ResizeObserver"], saveGlobals: ["fetch"] });
  win = dom.window;
  resetApiAuthFetchForTests();
  calls = [];
  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); calls.push({ url, init });
      if (url.includes("source-facets")) return response(facets(url));
      if (url.includes("/devices")) return response({ devices: [{ apiKeyId: "key-a", alias: "Laptop" }] });
      return response(report(url));
    }) as typeof fetch);
});
afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try { globalThis.fetch = originalFetch; resetApiAuthFetchForTests(); } finally { await dom.teardown(); }
  }
});
async function mount(props: { connected?: boolean; apiKeyId?: string; topology?: "home" | "hub" | "link" | "unknown" } = {}, apiBase = `http://picker-${++serial}`) {
  host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  await act(async () => { root = createRoot(host); root.render(<LanguageProvider><Usage apiBase={apiBase} {...props} /></LanguageProvider>); });
}
async function click(button: HTMLButtonElement) { await act(async () => button.click()); }
function trigger() { return host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!; }
function radio(name: string) { return [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(button => button.textContent?.includes(name))!; }
function installSharedSession(token: string) {
  configureApiTargets(standaloneApiTargets(""));
  const html = `<meta name="opencodex-session-token" content="${token}"><meta name="opencodex-session-csrf" content="csrf"><meta name="opencodex-session-origin" content="http://localhost"><meta name="opencodex-session-server-origin" content="http://localhost">`;
  expect(installApiSessionFromHtml("shared", html)).toBe(true);
}
test("Orca waits for the first valid app list and keeps its last known support during a refresh", async () => {
  const original = globalThis.fetch;
  const first = Promise.withResolvers<Response>();
  const refresh = Promise.withResolvers<Response>();
  const { orca: _orca, ...apps } = counts;
  const reads: string[] = [];
  dom.setFetch((async (input, init) => {
    const url = String(input);
    if (!url.includes("source-facets")) return original(input, init);
    reads.push(url);
    if (reads.length === 1) return first.promise;
    if (reads.length === 2) return response({ ...facets(url), apps });
    return reads.length === 3 ? refresh.promise : original(input, init);
  }) as typeof fetch);
  await mount();
  await click(trigger());
  expect(radio("Grok").disabled).toBe(false);
  for (const app of ["Orca", "GOAT", "T3 Code"]) expect(radio(app).disabled).toBe(true);
  await click(radio("Orca"));
  expect(calls.some(call => call.url.includes("client=orca"))).toBe(false);
  await act(async () => first.resolve(new Response(null, { status: 503 })));
  expect(radio("Orca").disabled).toBe(true);
  await act(async () => win.dispatchEvent(new win.Event("focus")));
  expect(radio("Orca").disabled).toBe(true);
  for (const app of ["GOAT", "T3 Code"]) expect(radio(app).disabled).toBe(false);
  await act(async () => win.dispatchEvent(new win.Event("focus")));
  expect(reads).toHaveLength(3);
  expect(radio("Orca").disabled).toBe(true);
  expect(radio("GOAT").disabled).toBe(false);
  await act(async () => refresh.resolve(response(facets(reads[2]!))));
  expect(radio("Orca").disabled).toBe(false);
  const appsGroup = radio("Orca").closest('[role="radiogroup"]')!;
  const tabStops = [...appsGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .filter(button => !button.disabled && button.tabIndex === 0);
  expect(tabStops).toHaveLength(1);
  expect(tabStops[0]).toBe(radio("All apps"));
  await click(radio("Orca"));
  expect(calls.some(call => call.url.includes("/api/usage?") && call.url.includes("client=orca"))).toBe(true);
});

test("a linked device can filter Orca usage without fetching the hub inventory", async () => {
  await mount({ connected: true, apiKeyId: "key-a", topology: "link" });
  await click(trigger());
  expect(radio("Orca").disabled).toBe(false);
  await click(radio("Orca"));
  expect(calls.some(call => call.url.includes("client=orca&device=key&apiKeyId=key-a"))).toBe(true);
  expect(calls.some(call => call.url.includes("source-facets") || call.url.includes("/devices"))).toBe(false);
});

test("logout immediately clears reports and aliases and fences a late successful report", async () => {
  installSharedSession("ocx_session_test_logout");
  let release: ((response: Response) => void) | undefined;
  let pendingUrl = "";
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return Promise.resolve(response(facets(url)));
    if (url.includes("/devices")) return Promise.resolve(response({ devices: [{ apiKeyId: "key-a", alias: "Private laptop" }] }));
    if (url.includes("client=grok")) { pendingUrl = url; return new Promise<Response>(resolve => { release = resolve; }); }
    return Promise.resolve(response(report(url)));
  }) as typeof fetch;
  Object.defineProperty(win, "fetch", { configurable: true, value: async () => new Response(null, { status: 200 }) });
  await mount(); await click(trigger());
  expect(document.body.textContent).toContain("Private laptop");
  await click(radio("Grok"));
  expect(release).toBeDefined();
  sessionStorage.setItem("ocx.usage.v2:old", "private historical usage");
  await act(async () => { expect(await logoutApiSession("shared")).toBe(true); });
  expect(document.body.textContent).not.toContain("Private laptop");
  expect(sessionStorage.getItem("ocx.usage.v2:old")).toBeNull();
  await act(async () => release!(response(report(pendingUrl))));
  expect(host.textContent).not.toContain("No usage recorded yet");
  expect(host.textContent).toContain("Could not load usage data");
});

test.each([401])("a %s report response revokes previously shown usage and source inventory", async status => {
  installSharedSession(`ocx_session_test_${status}`);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return response(facets(url));
    if (url.includes("/devices")) return response({ devices: [{ apiKeyId: "key-a", alias: "Private laptop" }] });
    if (url.includes("client=grok")) return new Response(null, { status });
    return response(report(url));
  }) as typeof fetch;
  await mount(); await click(trigger());
  expect(document.body.textContent).toContain("Private laptop");
  await click(radio("Grok"));
  expect(document.body.textContent).not.toContain("Private laptop");
  expect(host.textContent).not.toContain("No usage recorded yet");
  expect(host.textContent).toContain("Could not load usage data");
});

test.each([401])("a %s facet denial clears active report, counts, and inventory immediately", async status => {
  installSharedSession(`ocx_session_facet_${status}`);
  let rejectFacets = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return rejectFacets ? new Response(null, { status }) : response(facets(url));
    if (url.includes("/devices")) return response({ devices: [{ apiKeyId: "key-a", alias: "Private laptop" }] });
    return response(report(url));
  }) as typeof fetch;
  await mount(); await click(trigger());
  expect(host.textContent).toContain("No usage recorded yet");
  expect(document.body.textContent).toContain("Private laptop");
  rejectFacets = true;
  await act(async () => win.dispatchEvent(new win.Event("focus")));
  expect(host.textContent).not.toContain("No usage recorded yet");
  expect(document.body.textContent).not.toContain("Private laptop");
  expect(radio("Codex").textContent).not.toContain("30");
});

test("a session expiring during facet refresh clears previously shown device aliases", async () => {
  installSharedSession("ocx_session_facet_expiry");
  let release: ((value: Response) => void) | undefined;
  let scans = 0;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) {
      if (++scans === 1) return Promise.resolve(response(facets(url)));
      return new Promise<Response>(resolve => { release = resolve; });
    }
    if (url.includes("/devices")) return Promise.resolve(response({ devices: [{ apiKeyId: "key-a", alias: "Private laptop" }] }));
    return Promise.resolve(response(report(url)));
  }) as typeof fetch;
  await mount(); await click(trigger());
  expect(document.body.textContent).toContain("Private laptop");
  await act(async () => win.dispatchEvent(new win.Event("focus")));
  expect(release).toBeDefined();
  await act(async () => release!(Response.json({ error: "session_expired" }, { status: 401 })));
  expect(document.body.textContent).not.toContain("Private laptop");
  expect(host.textContent).not.toContain("No usage recorded yet");
  expect(usageSessionSnapshot().blocked).toBe(true);
});

test("a new shared session rejects a previous session's late success", async () => {
  installSharedSession("ocx_session_old");
  let release: ((response: Response) => void) | undefined;
  let initialUrl = "";
  let first = true;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (first) { first = false; initialUrl = url; return new Promise<Response>(resolve => { release = resolve; }); }
    return Promise.resolve(response(report(url)));
  }) as typeof fetch;
  await mount();
  expect(release).toBeDefined();
  await act(async () => installSharedSession("ocx_session_new"));
  expect(host.textContent).toContain("No usage recorded yet");
  await act(async () => release!(response(markedReport(initialUrl, "stale-session-model"))));
  expect(host.textContent).toContain("No usage recorded yet");
  expect(host.textContent).not.toContain("stale-session-model");
});

test("policy 403 responses do not revoke the Usage session", async () => {
  installSharedSession("ocx_session_policy");
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: async () => new Response(null, { status: 403 }) });
  installApiAuthFetch();
  await win.fetch("http://localhost/api/link/candidates");
  expect(usageSessionSnapshot().blocked).toBe(false);
  await win.fetch("http://localhost/api/usage/source-facets?client=all&device=all");
  expect(usageSessionSnapshot().blocked).toBe(false);
  await win.fetch("http://localhost/api/usage/devices");
  expect(usageSessionSnapshot().blocked).toBe(false);
  await win.fetch("http://localhost/api/usage?client=all&device=all");
  expect(usageSessionSnapshot().blocked).toBe(false);
});

test("a stale 403 cannot revoke a replacement shared session", async () => {
  installSharedSession("ocx_session_stale");
  let release: ((response: Response) => void) | undefined;
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: () => new Promise<Response>(resolve => { release = resolve; }) });
  installApiAuthFetch();
  const old = win.fetch("http://localhost/api/usage?client=all&device=all");
  installSharedSession("ocx_session_replacement");
  release!(new Response(null, { status: 403 }));
  expect((await old).status).toBe(403);
  expect(usageSessionSnapshot().blocked).toBe(false);
});

test("Usage 401 hides old data while renewing the session and then recovers", async () => {
  installSharedSession("ocx_session_expired");
  let unavailableEvents = 0;
  window.addEventListener(SESSION_UNAVAILABLE_EVENT, () => { unavailableEvents++; });
  let expired = false;
  const usageTokens: (string | null)[] = [];
  let releaseBootstrap: (() => void) | undefined;
  const raw = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/opencodex-session") {
      await new Promise<void>(resolve => { releaseBootstrap = resolve; });
      return new Response('<meta name="opencodex-session-token" content="ocx_session_renewed"><meta name="opencodex-session-csrf" content="csrf"><meta name="opencodex-session-origin" content="http://localhost"><meta name="opencodex-session-server-origin" content="http://localhost">');
    }
    if (url.pathname === "/api/usage/source-facets") return response(facets(url.href));
    if (url.pathname === "/api/usage/devices") return response({ devices: [] });
    if (url.pathname === "/api/usage") {
      usageTokens.push(token);
      if (expired && token !== "ocx_session_renewed") return new Response(null, { status: 401 });
      return response({ ...report(url.href), range: url.searchParams.get("range") });
    }
    return new Response(null, { status: 404 });
  };
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: raw });
  installApiAuthFetch(); globalThis.fetch = win.fetch.bind(win) as typeof fetch;
  await mount({}, "http://localhost");
  expect(host.textContent).toContain("No usage recorded yet");
  await click(trigger()); expired = true;
  await click(radio("Grok"));
  expect(host.textContent).not.toContain("No usage recorded yet");
  expect(releaseBootstrap).toBeDefined();
  await act(async () => { releaseBootstrap!(); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(usageSessionSnapshot().blocked).toBe(false);
  expect(usageTokens).toContain("ocx_session_renewed");
  expect(unavailableEvents).toBe(0);
  expect(host.textContent).toContain("No usage recorded yet");
  expect(host.textContent).not.toContain("Could not load usage data");
});

test("an already-aborted Usage 401 cannot revoke or recover the current session", async () => {
  installSharedSession("ocx_session_active");
  let release: ((response: Response) => void) | undefined;
  let requests = 0;
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: () => { requests++; return new Promise<Response>(resolve => { release = resolve; }); } });
  installApiAuthFetch();
  const controller = new AbortController();
  const old = win.fetch("http://localhost/api/usage?client=codex&device=all", { signal: controller.signal });
  controller.abort(); release!(new Response(null, { status: 401 }));
  expect((await old).status).toBe(401);
  expect(usageSessionSnapshot().blocked).toBe(false);
  expect(requests).toBe(1);
});

test("an aborted prior facet 401 cannot revoke the selected source's session", async () => {
  let release: ((response: Response) => void) | undefined;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets") && url.includes("client=all")) return new Promise<Response>(resolve => { release = resolve; });
    if (url.includes("source-facets")) return Promise.resolve(response(facets(url)));
    if (url.includes("/devices")) return Promise.resolve(response({ devices: [] }));
    return Promise.resolve(response({ ...report(url), range: new URL(url).searchParams.get("range") }));
  }) as typeof fetch;
  await mount(); await click(trigger());
  await click(radio("Grok"));
  expect(radio("Grok").textContent).toContain("3");
  await act(async () => release!(new Response(null, { status: 401 })));
  expect(usageSessionSnapshot().blocked).toBe(false);
  expect(radio("Grok").textContent).toContain("3");
});
