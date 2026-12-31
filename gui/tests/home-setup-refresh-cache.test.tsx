import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { writeHomeUsageCache } from "../src/home-session-cache";
import { LanguageProvider } from "../src/i18n/provider";
import Home from "../src/pages/Home";

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36";
let dom: DomHarness | null = null;
let win: Window;
let root: Root | undefined;

const PROTECTED_STARTUP = {
  status: "protected",
  routingKind: "opencodex-local",
  routingInjected: true,
  localRoutingDependency: true,
  autostartEnabled: true,
  rebootSafe: true,
  protection: "service",
  serviceInstalled: true,
  serviceViable: true,
  serviceEnabled: true,
  serviceRunning: true,
  serviceStale: false,
  serviceConflict: false,
  serviceSupported: true,
  shimInstalled: false,
  shimHealthy: false,
  shimCoverage: "none",
  platform: "darwin",
  recommendedCommand: null,
  diagnosticStale: false,
  commands: {
    installService: "ocx service install",
    repairService: "ocx service repair",
    installShim: "ocx shim install",
    restoreNative: "ocx restore",
  },
};

const PROFILE_STATUS = {
  ok: true,
  connected: true,
  unreadable: false,
  profile: {
    handle: "jun-dev",
    displayName: "Jun",
    avatar: "teal",
    connectedAt: "2026-11-01T00:00:00.000Z",
    lastSentDay: "2026-11-08",
    pendingDelete: false,
    revoked: false,
  },
  telemetryEffective: true,
  nextDay: null,
};

const PROFILE_RANK = {
  ok: true,
  rank: {
    periods: {
      day: { rank: 2, of: 50, tokens: 1_000_000, requests: 25 },
      week: { rank: 4, of: 90, tokens: 5_000_000, requests: 120 },
      month: { rank: 10, of: 200, tokens: 20_000_000, requests: 400 },
    },
    families: [{ family: "gpt-6", requests: 100, tokens: 4_000_000 }],
  },
};

function installWindow(userAgent = BROWSER_UA) {
  const prevFetch = dom ? globalThis.fetch : undefined;
  dom?.restore();
  dom = installDom({
    url: "http://localhost/#home",
    windowOptions: { settings: { navigator: { userAgent } } },
    lang: "en",
    windowGlobals: ["sessionStorage"],
    saveGlobals: ["fetch"],
    ...(prevFetch ? { fetch: prevFetch } : {}),
  });
  win = dom.window;
}

beforeEach(() => {
  installWindow(BROWSER_UA);
  clearClientResourceStoresForTests();
});

afterEach(async () => {
  await unmount();
  clearClientResourceStoresForTests();
  await dom?.teardown();
  dom = null;
});

async function unmount() {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = undefined;
  document.body.innerHTML = "";
}

async function mount(node: ReactNode, waitMs = 30): Promise<HTMLElement> {
  await unmount();
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider>{node}</LanguageProvider>);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  });
  return host;
}

async function flush(ms = 30) {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms));
  });
}

function fullMockFetch(overrides?: {
  onPath?: (path: string, url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost/");
    const custom = overrides?.onPath?.(url.pathname, url, init);
    if (custom !== undefined) return custom;
    if (url.pathname === "/api/system/health") {
      return Response.json({ status: "ok", version: "2.100.6", uptime: 7500 });
    }
    if (url.pathname === "/api/usage") {
      return Response.json({ summary: { requests: 42, totalTokens: 12_500 }, days: [{ requests: 42, totalTokens: 12_500 }] });
    }
    if (url.pathname === "/api/config") {
      return Response.json({
        providers: {
          openai: { apiKey: "sk-secret-value-12345", baseUrl: "https://api.openai.com/v1" },
          anthropic: { apiKey: "sk-ant-secret-99999" },
        },
      });
    }
    if (url.pathname === "/api/startup-health") {
      return Response.json(PROTECTED_STARTUP);
    }
    if (url.pathname === "/api/logs") {
      return Response.json({
        logs: [
          {
            timestamp: Date.now() - 60_000,
            status: 200,
            provider: "openai",
            model: "gpt-6",
            upstreamError: "secret-upstream-token-payload",
          },
        ],
      });
    }
    if (url.pathname === "/api/telemetry/profile") {
      return Response.json(PROFILE_STATUS);
    }
    if (url.pathname === "/api/telemetry/profile/rank") {
      return Response.json(PROFILE_RANK);
    }
    if (url.pathname === "/api/settings") {
      return Response.json({ codexRuntime: { version: "1.0.0" } });
    }
    return Response.json({});
  }) as typeof fetch;
}

function progressBarFill(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>('div[style*="scaleX("]');
}

function sessionStorageDump(): string {
  const entries: string[] = [];
  for (let i = 0; i < win.sessionStorage.length; i += 1) {
    const key = win.sessionStorage.key(i);
    if (key) entries.push(`${key}=${win.sessionStorage.getItem(key) ?? ""}`);
  }
  return entries.join("\n");
}

test("Home warm refresh renders full ready state immediately while fetches stay pending and stores no secrets", async () => {
  const apiBase = "http://home-warm";
  globalThis.fetch = fullMockFetch({ onPath: path => path === "/api/usage" ? Response.json({
    summary: { requests: 42, totalTokens: 12_500 },
    usageLedgerFull: true, usageSummaryOnlyRequests: 3, unrelated: "private-usage-field",
  }) : undefined });
  const first = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(first.textContent).toContain("Everything is running");
  expect(first.textContent).toContain("3 of 3 done");
  expect(first.textContent).toContain("The usage ledger is full");
  expect(first.textContent).toContain("Usage totals include requests whose details could not be saved to disk.");

  // Simulate full browser reload / revisit: unmount + drop all in-memory stores.
  await unmount();
  clearClientResourceStoresForTests();

  // Hold every endpoint pending on reload.
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const reloaded = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);

  expect(reloaded.textContent).toContain("Everything is running");
  expect(reloaded.textContent).toContain("v2.100.6");
  expect(reloaded.textContent).toContain("2h 5m");
  expect(reloaded.textContent).toContain("42");
  expect(reloaded.textContent).toContain("12.5K");
  expect(reloaded.textContent).toContain("The usage ledger is full");
  expect(reloaded.textContent).toContain("Usage totals include requests whose details could not be saved to disk.");
  expect(reloaded.textContent).toContain("@jun-dev");
  expect(reloaded.textContent).toContain("#2 of 50");
  expect(reloaded.textContent).toContain("3 of 3 done");
  expect(reloaded.textContent).toContain("All set. opencodex is ready to use.");
  expect(reloaded.textContent).toContain("Providers");
  expect(reloaded.textContent).toContain("2");
  expect(reloaded.querySelector("ol")).toBeNull();
  const fill = progressBarFill(reloaded);
  expect(fill).not.toBeNull();
  expect(fill?.style.transform).toBe("scaleX(1)");

  const dumped = sessionStorageDump();
  expect(dumped).not.toContain("private-usage-field");
  expect(dumped).not.toContain("sk-secret-value-12345");
  expect(dumped).not.toContain("sk-ant-secret-99999");
  expect(dumped).not.toContain("secret-upstream-token-payload");
});

test("Home keeps a cached ledger warning through a legacy read error and clears it on recovery", async () => {
  const apiBase = "http://home-ledger";
  writeHomeUsageCache(apiBase, { summary: { requests: 42, totalTokens: 12_500 }, usageLedgerFull: true });
  globalThis.fetch = fullMockFetch({ onPath: path => path === "/api/usage" ? Response.json({ error: "read_failed" }) : undefined });
  const home = <Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />;
  const failed = await mount(home);
  expect(failed.textContent).toContain("The usage ledger is full");
  expect(failed.textContent).toContain("12.5K");
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = fullMockFetch();
  const recovered = await mount(home);
  expect(recovered.textContent).not.toContain("The usage ledger is full");
  expect(sessionStorageDump()).not.toContain("usageLedgerFull");
});

test("aborted background revalidation keeps caches, apiBase isolates them, and corrupt JSON is ignored", async () => {
  const apiA = "http://target-a";
  const apiB = "http://target-b";
  globalThis.fetch = fullMockFetch();
  await mount(<Home apiBase={apiA} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  const keysBeforeAbort = Array.from({ length: win.sessionStorage.length }, (_, i) => win.sessionStorage.key(i)!).sort();
  expect(keysBeforeAbort.length).toBeGreaterThanOrEqual(6);

  // Remount with pending fetches, then unmount immediately (aborting every in-flight fetch).
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  await mount(<Home apiBase={apiA} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  await unmount();

  const keysAfterAbort = Array.from({ length: win.sessionStorage.length }, (_, i) => win.sessionStorage.key(i)!).sort();
  expect(keysAfterAbort).toEqual(keysBeforeAbort);

  // Target B does not read Target A's caches.
  clearClientResourceStoresForTests();
  const hostB = await mount(<Home apiBase={apiB} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  expect(hostB.textContent).not.toContain("v2.100.6");
  expect(hostB.textContent).not.toContain("3 of 3 done");

  // Corrupt JSON in Target B's caches is ignored safely.
  await unmount();
  clearClientResourceStoresForTests();
  for (const prefix of [
    "ocx.startup-checklist.v1:",
    "ocx.home.config-summary.v1:",
    "ocx.home.health.v1:",
    "ocx.home.usage7d.v1:",
    "ocx.home.failures.v1:",
    "ocx.telemetry-profile.status.v1:",
    "ocx.telemetry-profile.rank.v1:",
  ]) {
    win.sessionStorage.setItem(`${prefix}${apiB}${prefix.includes("rank") ? ":jun-dev" : ""}`, "{not-valid-json");
  }
  win.sessionStorage.setItem(`ocx.home.failures.v1:${apiB}`, JSON.stringify([{ bad: true }]));
  globalThis.fetch = fullMockFetch();
  const cleanB = await mount(<Home apiBase={apiB} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(cleanB.textContent).toContain("Everything is running");
  expect(cleanB.textContent).toContain("3 of 3 done");
});

test("session invalidation purges warm caches and a subsequent Home mount stays cold", async () => {
  const { denyUsageSession, resetApiAuthFetchForTests, usageSessionSnapshot } = await import("../src/api");
  resetApiAuthFetchForTests();
  globalThis.fetch = fullMockFetch();
  await mount(<Home apiBase="" navigate={() => {}} />);
  await flush();
  expect(sessionStorage.getItem("ocx.home.config-summary.v1:")).not.toBeNull();
  await unmount();
  const otherKeys = ["ocx.startup-checklist.v1:", "ocx.startup.page.v1:", "ocx.home.health.v1:", "ocx.setup.usageAll.v1:", "ocx.home.failures.v1:", "ocx.telemetry-profile.status.v1:", "ocx.telemetry-profile.rank.v1::alice"];
  for (const key of otherKeys) sessionStorage.setItem(key, "{}");
  denyUsageSession(usageSessionSnapshot().generation);
  for (const key of otherKeys) expect(sessionStorage.getItem(key)).toBeNull();
  expect(sessionStorage.getItem("ocx.home.config-summary.v1:")).toBeNull();
  expect(sessionStorage.getItem("ocx.home.usage7d.v1:")).toBeNull();
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const host = await mount(<Home apiBase="" navigate={() => {}} />);
  expect(host.textContent).not.toContain("12.5K");
  resetApiAuthFetchForTests();
});

test("a Home response from an earlier session cannot repopulate its cache", async () => {
  const { denyUsageSession, resetApiAuthFetchForTests, usageSessionSnapshot } = await import("../src/api");
  resetApiAuthFetchForTests();
  let resolveUsage!: (response: Response) => void;
  globalThis.fetch = fullMockFetch({ onPath: path => path === "/api/usage" ? new Promise<Response>(resolve => { resolveUsage = resolve; }) : undefined });
  await mount(<Home apiBase="" navigate={() => {}} />);
  denyUsageSession(usageSessionSnapshot().generation);
  resetApiAuthFetchForTests(); // A new session exists before the older response arrives.
  await act(async () => { resolveUsage(Response.json({ summary: { requests: 99, totalTokens: 123 } })); });
  expect(sessionStorage.getItem("ocx.home.usage7d.v1:")).toBeNull();
  resetApiAuthFetchForTests();
});
