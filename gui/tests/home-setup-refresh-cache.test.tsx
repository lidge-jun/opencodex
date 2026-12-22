import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { TelemetryProfileCard } from "../src/components/telemetry-profile-card";
import { LanguageProvider } from "../src/i18n/provider";
import Home from "../src/pages/Home";
import SetupHub from "../src/pages/SetupHub";
import Startup from "../src/pages/Startup";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) OpenCodexDesktop/2.100.6";
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36";
const GLOBALS = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;

let saved: Record<(typeof GLOBALS)[number], PropertyDescriptor | undefined>;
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

const STALE_STARTUP = {
  ...PROTECTED_STARTUP,
  status: "at-risk",
  rebootSafe: false,
  protection: "none",
  diagnosticStale: true,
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
  win = new Window({ url: "http://localhost/#home", settings: { navigator: { userAgent } } });
  win.localStorage.setItem("ocx-lang", "en");
  for (const name of GLOBALS.filter(key => key !== "fetch")) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(win, name),
    });
  }
}

beforeEach(() => {
  saved = Object.fromEntries(GLOBALS.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  installWindow(BROWSER_UA);
  clearClientResourceStoresForTests();
});

afterEach(async () => {
  await unmount();
  clearClientResourceStoresForTests();
  win.close();
  for (const name of GLOBALS) {
    if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!);
    else Reflect.deleteProperty(globalThis, name);
  }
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
  globalThis.fetch = fullMockFetch();
  const first = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(first.textContent).toContain("Everything is running");
  expect(first.textContent).toContain("3 of 3 done");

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
  expect(dumped).not.toContain("sk-secret-value-12345");
  expect(dumped).not.toContain("sk-ant-secret-99999");
  expect(dumped).not.toContain("secret-upstream-token-payload");
});

test("SetupHub warm revisit cross-seeds from Home caches and renders 4 of 4 done while pending", async () => {
  const apiBase = "http://setup-cross-seed";
  globalThis.fetch = fullMockFetch();
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  await unmount();
  clearClientResourceStoresForTests();

  // Never visited SetupHub yet; hold all fetches pending.
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const hub = await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />, 0);
  expect(hub.textContent).toContain("4 of 4 done");
  expect(hub.textContent).toContain("All set. opencodex is ready to use.");
  const bar = hub.querySelector('[role="progressbar"]');
  expect(bar?.getAttribute("aria-valuenow")).toBe("4");
  expect(progressBarFill(hub)?.style.transform).toBe("scaleX(1)");
  const stepRows = [...hub.querySelectorAll<HTMLElement>("li[data-step]")];
  expect(stepRows).toHaveLength(4);
  expect(stepRows.every(row => row.textContent?.includes("Done"))).toBe(true);
});

test("SetupHub direct revisit uses setup-usage cache even when 7d usage is zero", async () => {
  const apiBase = "http://setup-direct";
  globalThis.fetch = fullMockFetch({
    onPath: (path, url) => {
      if (path === "/api/usage" && url.searchParams.get("range") === "all") {
        return Response.json({ summary: { requests: 12 } });
      }
      if (path === "/api/usage") {
        return Response.json({ summary: { requests: 0, totalTokens: 0 } });
      }
      return undefined;
    },
  });
  await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />);
  await unmount();
  clearClientResourceStoresForTests();

  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const hub = await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />, 0);
  expect(hub.textContent).toContain("4 of 4 done");
  expect(hub.textContent).toContain("All set. opencodex is ready to use.");
});

test("cold load hides partial checklist bar and avoids false error flashes while startup-health is pending", async () => {
  const apiBase = "http://cold-load";
  let releaseStartup!: (res: Response) => void;
  let releaseHealth!: (res: Response) => void;
  let releaseLogs!: (res: Response) => void;

  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/startup-health") {
        return new Promise<Response>(resolve => { releaseStartup = resolve; });
      }
      if (path === "/api/system/health") {
        return new Promise<Response>(resolve => { releaseHealth = resolve; });
      }
      if (path === "/api/logs") {
        return new Promise<Response>(resolve => { releaseLogs = resolve; });
      }
      return undefined;
    },
  });

  const host = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  // While health, logs, and startup-health are still pending:
  expect(host.textContent).not.toContain("The proxy is not answering");
  expect(host.textContent).not.toContain("Recent errors unavailable");
  expect(host.textContent).not.toContain("Everything is running");
  expect(host.textContent).not.toContain("of 3 done");
  expect(progressBarFill(host)).toBeNull();
  expect(host.querySelector("ol")).toBeNull();

  // Resolve logs first while health is still pending: headline must stay Loading…, not "Everything is running".
  await act(async () => {
    releaseLogs(Response.json({ logs: [] }));
  });
  await flush();
  expect(host.querySelector("h1")?.textContent).toBe("Loading…");
  expect(host.textContent).not.toContain("Everything is running");
  expect(host.textContent).not.toContain("The proxy is not answering");

  // Resolve health next, keeping startup-health pending:
  await act(async () => {
    releaseHealth(Response.json({ status: "ok", version: "2.100.6", uptime: 120 }));
  });
  await flush();
  expect(host.textContent).toContain("Everything is running");
  expect(host.textContent).not.toContain("2 of 3 done");
  expect(progressBarFill(host)).toBeNull();
  expect(host.querySelector("ol")).toBeNull();

  // Now resolve startup-health: jumps straight to 3 of 3 done at scaleX(1).
  await act(async () => {
    releaseStartup(Response.json(PROTECTED_STARTUP));
  });
  await flush();
  expect(host.textContent).toContain("3 of 3 done");
  expect(host.textContent).toContain("All set. opencodex is ready to use.");
  expect(progressBarFill(host)?.style.transform).toBe("scaleX(1)");

  // Repeat cold-load check on SetupHub.
  await unmount();
  clearClientResourceStoresForTests();
  win.sessionStorage.clear();

  let releaseHubStartup!: (res: Response) => void;
  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/startup-health") {
        return new Promise<Response>(resolve => { releaseHubStartup = resolve; });
      }
      return undefined;
    },
  });
  const hub = await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />);
  expect(hub.textContent).not.toContain("3 of 4 done");
  expect(hub.textContent).not.toContain("of 4 done");
  expect(hub.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBeNull();
  expect(progressBarFill(hub)).toBeNull();

  await act(async () => {
    releaseHubStartup(Response.json(PROTECTED_STARTUP));
  });
  await flush();
  expect(hub.textContent).toContain("4 of 4 done");
  expect(hub.textContent).toContain("All set. opencodex is ready to use.");
  expect(hub.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("4");
  expect(progressBarFill(hub)?.style.transform).toBe("scaleX(1)");
});

test("desktop shell skips /api/startup-health on both Home and SetupHub", async () => {
  win.close();
  installWindow(DESKTOP_UA);
  let startupCalls = 0;
  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/startup-health") {
        startupCalls += 1;
        return Response.json(PROTECTED_STARTUP);
      }
      return undefined;
    },
  });

  const homeHost = await mount(<Home apiBase="http://desktop-shell" navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(homeHost.textContent).toContain("2 of 2 done");
  expect(startupCalls).toBe(0);

  const hubHost = await mount(<SetupHub apiBase="http://desktop-shell" navigate={() => {}} />);
  expect(hubHost.textContent).toContain("3 of 3 done");
  expect(startupCalls).toBe(0);
});

test("stale startup health is never cached and live failures override and clear caches", async () => {
  const apiBase = "http://hygiene-failures";
  globalThis.fetch = fullMockFetch({
    onPath: (path) => (path === "/api/startup-health" ? Response.json(STALE_STARTUP) : undefined),
  });
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(win.sessionStorage.getItem(`ocx.startup-checklist.v1:${apiBase}`)).toBeNull();

  // Populate clean caches first.
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = fullMockFetch();
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(win.sessionStorage.getItem(`ocx.startup-checklist.v1:${apiBase}`)).not.toBeNull();
  expect(win.sessionStorage.getItem(`ocx.home.health.v1:${apiBase}`)).not.toBeNull();
  expect(win.sessionStorage.getItem(`ocx.home.failures.v1:${apiBase}`)).not.toBeNull();
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${apiBase}`)).not.toBeNull();

  // Reload and return live 503 on health + logs and 403 on telemetry profile.
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/system/health") return Response.json({ error: "down" }, { status: 503 });
      if (path === "/api/logs") return Response.json({ error: "unavailable" }, { status: 503 });
      if (path === "/api/telemetry/profile") return Response.json({ error: "forbidden" }, { status: 403 });
      return undefined;
    },
  });
  const host = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(host.textContent).toContain("The proxy is not answering");
  expect(host.textContent).toContain("Recent errors unavailable");
  expect(host.querySelector('[data-testid="telemetry-profile-card"]')).toBeNull();
  expect(win.sessionStorage.getItem(`ocx.home.health.v1:${apiBase}`)).toBeNull();
  expect(win.sessionStorage.getItem(`ocx.home.failures.v1:${apiBase}`)).toBeNull();
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${apiBase}`)).toBeNull();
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

test("visiting Startup.tsx populates startup-checklist cache so Home immediately shows 3 of 3 done", async () => {
  const apiBase = "http://startup-to-home";
  globalThis.fetch = fullMockFetch();
  await mount(<Startup apiBase={apiBase} />);
  expect(win.sessionStorage.getItem(`ocx.startup-checklist.v1:${apiBase}`)).not.toBeNull();

  // Seed config + usage too, then load Home with /api/startup-health held pending.
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  await unmount();
  clearClientResourceStoresForTests();
  win.sessionStorage.removeItem(`ocx.startup-checklist.v1:${apiBase}`);
  // Leave only ocx.startup.page.v1 (populated by Startup.tsx) to verify fallback too.
  expect(win.sessionStorage.getItem(`ocx.startup.page.v1:${apiBase}`)).not.toBeNull();

  globalThis.fetch = fullMockFetch({
    onPath: (path) => (path === "/api/startup-health" ? new Promise<Response>(() => {}) : undefined),
  });
  const host = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  expect(host.textContent).toContain("3 of 3 done");
  expect(host.textContent).toContain("All set. opencodex is ready to use.");
  expect(progressBarFill(host)?.style.transform).toBe("scaleX(1)");
});

test("Home failure cache keeps only sanitized failure summaries and strips upstreamError", async () => {
  const apiBase = "http://home-failure-sanitize";
  const failedAt = Date.now() - 30_000;
  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/logs") {
        return Response.json({
          logs: [
            {
              timestamp: failedAt,
              status: 502,
              provider: "openai",
              model: "gpt-6",
              upstreamError: "secret-failure-upstream-payload",
              errorCode: "upstream_502",
            },
          ],
        });
      }
      return undefined;
    },
  });

  const first = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(first.textContent).toContain("502");
  expect(first.textContent).toContain("openai · gpt-6");

  const dumped = sessionStorageDump();
  expect(dumped).not.toContain("secret-failure-upstream-payload");
  expect(dumped).not.toContain("upstream_502");

  await unmount();
  clearClientResourceStoresForTests();

  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const reloaded = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  expect(reloaded.textContent).toContain("502");
  expect(reloaded.textContent).toContain("openai · gpt-6");
});

test("invalidated startup checklist blocks Startup page-cache fallback until a fresh health response arrives", async () => {
  const apiBase = "http://startup-invalidated-fallback";
  globalThis.fetch = fullMockFetch();
  await mount(<Startup apiBase={apiBase} />);
  expect(win.sessionStorage.getItem(`ocx.startup.page.v1:${apiBase}`)).not.toBeNull();
  expect(win.sessionStorage.getItem(`ocx.startup-checklist.v1:${apiBase}`)).not.toBeNull();

  // Non-OK /api/startup-health invalidates checklist cache while preserving ocx.startup.page.v1.
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = fullMockFetch({
    onPath: (path) => (path === "/api/startup-health" ? Response.json({ error: "unavailable" }, { status: 503 }) : undefined),
  });
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(win.sessionStorage.getItem(`ocx.startup.page.v1:${apiBase}`)).not.toBeNull();

  // Next reload with pending /api/startup-health must NOT restore 3 of 3 done from ocx.startup.page.v1.
  await unmount();
  clearClientResourceStoresForTests();
  let releaseStartup!: (res: Response) => void;
  globalThis.fetch = fullMockFetch({
    onPath: (path) => (path === "/api/startup-health" ? new Promise<Response>(resolve => { releaseStartup = resolve; }) : undefined),
  });
  const pendingHost = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(pendingHost.textContent).not.toContain("3 of 3 done");
  expect(progressBarFill(pendingHost)).toBeNull();

  // Fresh successful response clears the invalidation marker and re-enables warm seeding.
  await act(async () => {
    releaseStartup(Response.json(PROTECTED_STARTUP));
  });
  await flush();
  expect(pendingHost.textContent).toContain("3 of 3 done");

  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const restoredHost = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  expect(restoredHost.textContent).toContain("3 of 3 done");
  expect(restoredHost.textContent).toContain("All set. opencodex is ready to use.");
});

test("TelemetryProfileCard clears cached status after connect or disconnect even when follow-up refresh fails", async () => {
  const buttonByText = (host: HTMLElement, label: string): HTMLButtonElement => {
    const btn = [...host.querySelectorAll("button")].find(candidate => candidate.textContent?.trim() === label);
    if (!btn) throw new Error(`Missing button: ${label}`);
    return btn as HTMLButtonElement;
  };
  const typeInput = async (host: HTMLElement, name: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const clickEl = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    });
    await flush();
  };

  // Connect path: unconnected cache is cleared immediately on POST success even if refresh 503s.
  const connectBase = "http://profile-connect-invalidate";
  let failRefreshAfterConnect = false;
  globalThis.fetch = fullMockFetch({
    onPath: (path, _url, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/telemetry/profile" && method === "POST") {
        failRefreshAfterConnect = true;
        return Response.json({ ok: true, connected: true, profile: PROFILE_STATUS.profile });
      }
      if (path === "/api/telemetry/profile") {
        return failRefreshAfterConnect
          ? new Response("down", { status: 503 })
          : Response.json({ ok: true, connected: false, unreadable: false, profile: null, telemetryEffective: true, nextDay: null });
      }
      return undefined;
    },
  });
  const connectHost = await mount(<TelemetryProfileCard apiBase={connectBase} />);
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${connectBase}`)).not.toBeNull();
  await clickEl(buttonByText(connectHost, "Connect"));
  await typeInput(connectHost, "handle", "jun-dev");
  await typeInput(connectHost, "displayName", "Jun");
  await clickEl(connectHost.querySelector('button[aria-label="teal"]')!);
  await clickEl(connectHost.querySelector('input[name="acknowledgePublic"]')!);
  await clickEl(connectHost.querySelector('button[type="submit"]')!);
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${connectBase}`)).toBeNull();
  expect(connectHost.textContent).toContain("@jun-dev");
  expect(connectHost.textContent).toContain("Disconnect");

  // Disconnect (deleted) path: live UI clears @jun-dev even if refresh 503s, and an in-flight rank fetch cannot re-cache.
  await unmount();
  clearClientResourceStoresForTests();
  const deletedBase = "http://profile-disconnect-deleted";
  let failRefreshAfterDelete = false;
  let resolveLateRank!: (res: Response) => void;
  globalThis.fetch = fullMockFetch({
    onPath: (path, _url, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/telemetry/profile/rank") {
        return new Promise<Response>(resolve => { resolveLateRank = resolve; });
      }
      if (path === "/api/telemetry/profile" && method === "DELETE") {
        failRefreshAfterDelete = true;
        return Response.json({ ok: true, status: "deleted", deleted: true });
      }
      if (path === "/api/telemetry/profile" && failRefreshAfterDelete) {
        return new Response("down", { status: 503 });
      }
      return undefined;
    },
  });
  const deletedHost = await mount(<TelemetryProfileCard apiBase={deletedBase} />);
  await clickEl(buttonByText(deletedHost, "Disconnect"));
  await clickEl(buttonByText(deletedHost, "Delete profile"));
  expect(deletedHost.textContent).not.toContain("@jun-dev");
  expect(buttonByText(deletedHost, "Connect")).toBeTruthy();
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${deletedBase}`)).toBeNull();

  await act(async () => {
    resolveLateRank(Response.json(PROFILE_RANK));
  });
  await flush();
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.rank.v1:${deletedBase}:jun-dev`)).toBeNull();

  // Disconnect (deletion_pending) path: status & rank caches are cleared even if follow-up refresh 503s, while pending banner stays.
  await unmount();
  clearClientResourceStoresForTests();
  const disconnectBase = "http://profile-disconnect-invalidate";
  let failRefreshAfterDisconnect = false;
  globalThis.fetch = fullMockFetch({
    onPath: (path, _url, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/telemetry/profile" && method === "DELETE") {
        failRefreshAfterDisconnect = true;
        return Response.json({ ok: true, status: "deletion_pending", deleted: false });
      }
      if (path === "/api/telemetry/profile" && failRefreshAfterDisconnect) {
        return new Response("down", { status: 503 });
      }
      return undefined;
    },
  });
  const disconnectHost = await mount(<TelemetryProfileCard apiBase={disconnectBase} />);
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${disconnectBase}`)).not.toBeNull();
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.rank.v1:${disconnectBase}:jun-dev`)).not.toBeNull();

  await clickEl(buttonByText(disconnectHost, "Disconnect"));
  await clickEl(buttonByText(disconnectHost, "Delete profile"));
  expect(disconnectHost.textContent).toContain("Deletion is pending");
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.status.v1:${disconnectBase}`)).toBeNull();
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.rank.v1:${disconnectBase}:jun-dev`)).toBeNull();

  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const reloadedDisconnect = await mount(<TelemetryProfileCard apiBase={disconnectBase} />, 0);
  expect(reloadedDisconnect.textContent).not.toContain("@jun-dev");
});

test("pagehide teardown preserves caches while a cancelled beforeunload still applies invalidations", async () => {
  const apiBase = "http://unload-preserves-cache";
  globalThis.fetch = fullMockFetch();
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);

  await unmount();
  clearClientResourceStoresForTests();

  const rejectors: Array<(reason?: unknown) => void> = [];
  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/startup-health" || path === "/api/system/health" || path === "/api/logs") {
        return new Promise<Response>((_resolve, reject) => {
          rejectors.push(reject);
        });
      }
      return undefined;
    },
  });
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  expect(rejectors).toHaveLength(3);

  await act(async () => {
    win.dispatchEvent(new win.Event("pagehide") as unknown as Event);
    for (const reject of rejectors) reject(new TypeError("Failed to fetch"));
  });
  await flush();

  await act(async () => {
    win.dispatchEvent(new win.Event("pageshow") as unknown as Event);
  });
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const reloaded = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />, 0);
  expect(reloaded.textContent).toContain("Everything is running");
  expect(reloaded.textContent).toContain("3 of 3 done");
  expect(reloaded.textContent).toContain("All set. opencodex is ready to use.");

  // A cancelled `beforeunload` (without `pagehide`) must NOT suppress later invalidations.
  await act(async () => {
    win.dispatchEvent(new win.Event("beforeunload") as unknown as Event);
  });
  await unmount();
  clearClientResourceStoresForTests();
  globalThis.fetch = fullMockFetch({
    onPath: (path) => (path === "/api/startup-health" ? Response.json({ error: "unavailable" }, { status: 503 }) : undefined),
  });
  const afterCancelledBeforeUnload = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(afterCancelledBeforeUnload.textContent).not.toContain("3 of 3 done");
});

test("SetupHub cross-seed lets newer positive 7d usage override older all-time zero, while newer authoritative all-time zero wins", async () => {
  const apiBase = "http://setup-usage-freshness";
  const seed = (key: string, data: unknown, cachedAt: number) => {
    win.sessionStorage.setItem(key, JSON.stringify({ __ocxCachedAt: cachedAt, data }));
  };
  seed(`ocx.home.config-summary.v1:${apiBase}`, { providerCount: 2 }, 1_000);
  seed(`ocx.startup-checklist.v1:${apiBase}`, PROTECTED_STARTUP, 1_000);
  seed(`ocx.setup.usageAll.v1:${apiBase}`, { summary: { requests: 0 } }, 1_000);
  seed(`ocx.home.usage7d.v1:${apiBase}`, { summary: { requests: 5, totalTokens: 500 } }, 2_000);

  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const newerHomeHost = await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />, 0);
  expect(newerHomeHost.textContent).toContain("4 of 4 done");
  expect(newerHomeHost.textContent).toContain("All set. opencodex is ready to use.");

  await unmount();
  clearClientResourceStoresForTests();
  seed(`ocx.setup.usageAll.v1:${apiBase}`, { summary: { requests: 0 } }, 3_000);
  const newerZeroHost = await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />, 0);
  expect(newerZeroHost.textContent).toContain("2 of 4 done");
  expect(newerZeroHost.textContent).not.toContain("4 of 4 done");
});

test("failed /api/startup-health network check clears autostart done state and Desktop hint even when warm-cached", async () => {
  const apiBase = "http://startup-error-clears-done";
  globalThis.fetch = fullMockFetch();
  await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  await unmount();
  clearClientResourceStoresForTests();

  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/startup-health") return Promise.reject(new Error("network down"));
      return undefined;
    },
  });
  const homeHost = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(homeHost.textContent).not.toContain("3 of 3 done");
  expect(homeHost.textContent).not.toContain("All set. opencodex is ready to use.");

  await unmount();
  clearClientResourceStoresForTests();
  win.sessionStorage.setItem(`ocx.startup-checklist.v1:${apiBase}`, JSON.stringify({
    __ocxCachedAt: Date.now(),
    data: {
      status: "at-risk",
      diagnosticStale: false,
      desktop: { owned: true, loginState: "unknown", running: true, viable: false },
    },
  }));
  const hintHost = await mount(<Home apiBase={apiBase} navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} />);
  expect(hintHost.textContent).not.toContain("Start at Login is checked");

  await unmount();
  clearClientResourceStoresForTests();
  win.sessionStorage.setItem(`ocx.startup-checklist.v1:${apiBase}`, JSON.stringify({
    __ocxCachedAt: Date.now(),
    data: PROTECTED_STARTUP,
  }));
  const hubHost = await mount(<SetupHub apiBase={apiBase} navigate={() => {}} />);
  expect(hubHost.querySelector('li[data-step="autostart"]')?.textContent).not.toContain("Done");
});

test("TelemetryProfileCard waits for live status confirmation before fetching rank so a switched profile cannot pollute the old handle's cache", async () => {
  const apiBase = "http://profile-handle-switch";
  const aliceStatus = {
    ok: true,
    connected: true,
    unreadable: false,
    profile: { ...PROFILE_STATUS.profile, handle: "alice", displayName: "Alice" },
    telemetryEffective: true,
    nextDay: null,
  };
  const bobStatus = {
    ok: true,
    connected: true,
    unreadable: false,
    profile: { ...PROFILE_STATUS.profile, handle: "bob", displayName: "Bob" },
    telemetryEffective: true,
    nextDay: null,
  };
  const aliceRank = {
    ok: true,
    rank: {
      periods: {
        day: { rank: 1, of: 10, tokens: 100_000, requests: 10 },
        week: { rank: 1, of: 10, tokens: 100_000, requests: 10 },
        month: { rank: 1, of: 10, tokens: 100_000, requests: 10 },
      },
      families: [{ family: "gpt-6", requests: 10, tokens: 100_000 }],
    },
  };
  const bobRank = {
    ok: true,
    rank: {
      periods: {
        day: { rank: 9, of: 99, tokens: 900_000, requests: 90 },
        week: { rank: 9, of: 99, tokens: 900_000, requests: 90 },
        month: { rank: 9, of: 99, tokens: 900_000, requests: 90 },
      },
      families: [{ family: "claude-opus", requests: 90, tokens: 900_000 }],
    },
  };
  win.sessionStorage.setItem(`ocx.telemetry-profile.status.v1:${apiBase}`, JSON.stringify({ __ocxCachedAt: Date.now(), data: aliceStatus }));
  win.sessionStorage.setItem(`ocx.telemetry-profile.rank.v1:${apiBase}:alice`, JSON.stringify({ __ocxCachedAt: Date.now(), data: aliceRank.rank }));

  let rankCalls = 0;
  let resolveStatus!: (res: Response) => void;
  globalThis.fetch = fullMockFetch({
    onPath: (path) => {
      if (path === "/api/telemetry/profile") {
        return new Promise<Response>(resolve => { resolveStatus = resolve; });
      }
      if (path === "/api/telemetry/profile/rank") {
        rankCalls += 1;
        return Response.json(bobRank);
      }
      return undefined;
    },
  });

  const host = await mount(<TelemetryProfileCard apiBase={apiBase} />, 0);
  expect(host.textContent).toContain("@alice");
  expect(host.textContent).toContain("#1 of 10");
  expect(rankCalls).toBe(0);

  await act(async () => {
    resolveStatus(Response.json(bobStatus));
  });
  await flush(40);

  expect(host.textContent).toContain("@bob");
  expect(host.textContent).toContain("#9 of 99");
  expect(rankCalls).toBe(1);
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.rank.v1:${apiBase}:alice`)).toContain('"rank":1,"of":10');
  expect(win.sessionStorage.getItem(`ocx.telemetry-profile.rank.v1:${apiBase}:bob`)).toContain('"rank":9,"of":99');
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
