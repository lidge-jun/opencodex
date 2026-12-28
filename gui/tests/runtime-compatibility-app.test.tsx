import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { RuntimeCompatibilityBanner } from "../src/components/runtime-compatibility-banner";
import { installChunkRecovery, loadChunk, resetChunkRecoveryForTests } from "../src/lib/chunk-recovery";
import { resetRuntimeCompatibilityForTests } from "../src/runtime-compatibility";
import { hasUnsavedInput, installUnsavedInputTracking, resetUnsavedInputForTests } from "../src/unsaved-input";
import { createFakeProxy, N, N_MINUS_1, N_PLUS_1, SHA_A, SHA_B, type FakeBuild } from "./helpers/runtime-server";

/** The whole dashboard over a fake network: App, the auth wrapper, the guard, the banner. */
const names = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "__APP_VERSION__", "__APP_BUILD_SHA__", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Map<string, PropertyDescriptor | undefined>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let reloads: number;

beforeEach(() => {
  previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
});

afterEach(async () => {
  if (root) { const current = root; await act(async () => current.unmount()); root = null; }
  const { resetApiAuthFetchForTests } = await import("../src/api");
  resetApiAuthFetchForTests();
  resetRuntimeCompatibilityForTests();
  resetUnsavedInputForTests();
  resetChunkRecoveryForTests();
  clearClientResourceStoresForTests();
  win.close();
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const CLAUDE_CODE = {
  authMode: "auto", autoConnectSupported: false, systemEnv: false, fastMode: null, maxContextTokens: null, autoContext: true,
  autoCompactWindow: null, injectAgents: true, smallFastModel: "", effectiveModelEnv: {}, available: [], aliases: [], modelMap: {}, port: 10100,
  enabled: false, cliFirstParty: false, desktopFirstParty: false, cliFirstPartyApplied: false, interceptEligible: false, interceptRunning: false, sharedProxy: "none",
};

type FakeProxy = ReturnType<typeof createFakeProxy>;

/** prepare registers the answers a page asks for as soon as it is shown. */
async function openDashboard(
  server: FakeBuild, hash: string, dashboard: { version: string; buildSha?: string } = { version: N }, prepare: (proxy: FakeProxy) => void = () => {},
): Promise<FakeProxy> {
  win = new Window({ url: "http://localhost/" + hash });
  reloads = 0;
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperty(win.location, "reload", { configurable: true, value: () => { reloads += 1; } });
  for (const name of ["document", "window", "navigator", "localStorage", "sessionStorage"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? win : win[name] });
  }
  for (const [name, value] of [["IS_REACT_ACT_ENVIRONMENT", true], ["__APP_VERSION__", dashboard.version], ["__APP_BUILD_SHA__", dashboard.buildSha ?? null]] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const proxy = createFakeProxy(server);
  let current = server;
  const swap = proxy.swap;
  proxy.swap = next => { current = next; swap(next); };
  proxy.route("GET /api/system/health", () => Response.json({ status: "ok", service: "opencodex", version: current.version, uptime: 1, pid: 1 }));
  proxy.route("GET /api/providers", () => Response.json([]));
  proxy.route("GET /api/claude-code", () => Response.json(CLAUDE_CODE));
  prepare(proxy);

  const [{ createRoot }, api, { LanguageProvider }, { default: App }, { installRuntimeWriteGuard }] = await Promise.all([
    import("react-dom/client"), import("../src/api"), import("../src/i18n/provider"), import("../src/App"), import("../src/runtime-compatibility"),
  ]);
  api.resetApiAuthFetchForTests(async () => null);
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: proxy.fetch });
  // App installs both at import time; repeat it for a module that an earlier test loaded.
  api.installApiAuthFetch();
  installRuntimeWriteGuard();
  api.installApiSessionFromHtml("machine", proxy.sessionHtml());
  api.installApiSessionFromHtml("shared", proxy.sessionHtml());
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: win.fetch });
  installUnsavedInputTracking();
  host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><App /></LanguageProvider>);
  });
  return proxy;
}

async function until(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what + "\n" + document.body.textContent?.slice(0, 600));
    await act(async () => { await Bun.sleep(10); });
  }
}
const banner = () => host.querySelector<HTMLElement>(".runtime-banner");
const button = (label: string) => [...document.querySelectorAll("button")].find(item =>
  item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
async function click(label: string): Promise<void> {
  await until(() => !!button(label), label);
  await act(async () => { button(label)!.click(); });
}
const versionChips = () => [...host.querySelectorAll(".ver, .sidebar-version, .sidebar-version-pair")].map(chip => chip.textContent);
const CONNECT = "Toggle Claude connection";

test("matching builds show one version and no banner, and changes are saved", async () => {
  const proxy = await openDashboard({ version: N, buildSha: SHA_A }, "#claude/code", { version: N, buildSha: SHA_A });
  await click(CONNECT);
  await until(() => proxy.writes().length > 0, "the write");
  expect(banner()).toBeNull();
  expect(new Set(versionChips())).toEqual(new Set(["v" + N]));
});

test("an open page whose server becomes N+1 turns read-only and asks for a refresh", async () => {
  const proxy = await openDashboard({ version: N }, "#claude/code");
  await until(() => !!button(CONNECT), CONNECT);
  proxy.swap({ version: N_PLUS_1 });

  await click(CONNECT);
  await until(() => banner() !== null, "the banner");
  expect(proxy.writes()).toEqual([]);
  expect(banner()!.textContent).toContain("opencodex " + N_PLUS_1 + " is running now, but this page is from " + N + ".");
  expect(banner()!.querySelector('[role="alert"]')!.textContent).toBe("Your last change was not sent.");
  expect(banner()!.textContent).toContain("did not save");
  expect(new Set(versionChips())).toEqual(new Set(["v" + N + " / v" + N_PLUS_1]));
  expect(host.querySelector(".ver--mismatch")!.getAttribute("title")).toBe("Dashboard v" + N + ", server v" + N_PLUS_1);
  // Reading goes on, and nothing reloads until the user asks.
  expect(button(CONNECT)).toBeDefined();
  expect(reloads).toBe(0);
  await click("Refresh page");
  expect(reloads).toBe(1);
});

test("a newer page on v2.100.38 keeps the old changes and holds back the new ones", async () => {
  const proxy = await openDashboard({ version: N_MINUS_1, capabilities: false }, "#claude/code");
  await until(() => banner() !== null, "the banner");
  expect(banner()!.textContent).toContain("The server is " + N_MINUS_1 + " and this page is " + N + ".");
  // Pressing a control must not change the banner: the page would move before the button is released.
  const shown = banner()!.innerHTML;
  await until(() => !!button(CONNECT), CONNECT);
  await act(async () => { button(CONNECT)!.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("pointerdown", { bubbles: true })); });
  expect(hasUnsavedInput()).toBe(true);
  expect(banner()!.innerHTML).toBe(shown);
  await click(CONNECT);
  await until(() => proxy.writes().length === 1, "the write v2.100.38 supports");
  let refused!: Response;
  await act(async () => { refused = await fetch("/api/feature-safety", { method: "PUT", body: "{}" }); });
  expect(refused.status).toBe(426);
  expect(proxy.writes()).toHaveLength(1);
  expect(banner()!.querySelector('[role="alert"]')!.textContent).toBe("Your last change was not sent.");
});

test("the page says so when a refresh did not help", async () => {
  const refreshed = await openDashboard({ version: N_PLUS_1 }, "#home");
  await until(() => banner() !== null, "the banner");
  await click("Refresh page");
  sessionStorage.setItem("ocx.dashboard-refresh", N_PLUS_1 + "+");
  await act(async () => { await fetch("/api/settings", { method: "PUT", body: "{}" }); });
  await until(() => banner()!.textContent!.includes("Refreshing did not fix the version mismatch"), "the follow-up text");
  expect(refreshed.writes()).toEqual([]);
});

test("a source checkout with another commit is marked on the version, without a banner", async () => {
  await openDashboard({ version: N, buildSha: SHA_B }, "#home", { version: N, buildSha: SHA_A });
  await until(() => host.querySelector(".ver--mismatch") !== null, "the marked version");
  expect(host.querySelector(".ver--mismatch")!.getAttribute("title"))
    .toBe("v" + N + ": the dashboard is build aaaaaaa, the server is build bbbbbbb");
  expect(banner()).toBeNull();
});

test("after an update started here the page waits while it holds unsaved input, then reloads by itself", async () => {
  const job = { id: "job-1", status: "running", restart: true, currentVersion: N, latestVersion: N_PLUS_1 };
  const proxy = await openDashboard({ version: N }, "#dashboard/update", { version: N }, fake => {
    fake.route("GET /api/update/check", () => Response.json({
      currentVersion: N, latestVersion: N_PLUS_1, channel: "latest", installer: "npm", command: "npm i", updateAvailable: true, canUpdate: true, releaseNotesUrl: "",
    }));
    fake.route("POST /api/update/run", () => Response.json({ job }));
    fake.route("GET /api/update/status", () => Response.json({ job: { ...job, status: "succeeded" } }));
  });
  const install = () => document.querySelector<HTMLButtonElement>("#dashboard-update-dialog .modal-actions .btn-primary");
  await until(() => install()?.disabled === false, "the update dialog");
  await act(async () => { install()!.click(); });
  await until(() => proxy.writes().some(write => write.path === "/api/update/run"), "the update request");
  // Using the update dialog itself leaves nothing unsaved.
  expect(hasUnsavedInput()).toBe(false);

  const field = document.createElement("textarea");
  host.querySelector(".main-inner > :last-child")!.append(field);
  await act(async () => { field.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("input", { bubbles: true })); });
  proxy.swap({ version: N_PLUS_1 });
  // Well before the 30 second poll.
  await until(() => banner() !== null, "the banner");
  expect(reloads).toBe(0);

  resetUnsavedInputForTests();
  await until(() => reloads > 0, "the reload");
}, 15_000);

test("a newer Hub is described as view-only, an older one only as missing newer actions", async () => {
  await openDashboard({ version: N }, "#home");
  const { LanguageProvider } = await import("../src/i18n/provider");
  const text = async (state: "newer-server" | "older-server", version: string, blocked: "hub" | null) => {
    await act(async () => root!.render(
      <LanguageProvider>
        <RuntimeCompatibilityBanner compatibility={{
          dashboard: { version: N, buildSha: null }, serving: { state: "compatible", server: { version: N, buildSha: null } },
          hub: { state, server: { version, buildSha: null } }, blocked,
        }} />
      </LanguageProvider>,
    ));
    return banner()?.textContent ?? null;
  };
  expect(await text("newer-server", N_PLUS_1, null)).toContain("Hub settings can only be viewed here.");
  expect(await text("older-server", N_MINUS_1, "hub")).toContain("Actions the Hub does not have yet are off here.");
  expect(await text("older-server", N_MINUS_1, "hub")).not.toContain("only be viewed");
  expect(await text("older-server", N_MINUS_1, null)).toBeNull();
});

test("a missing part is reported with its refresh while a warning that a refresh cannot help is shown", async () => {
  await openDashboard({ version: N }, "#home");
  const { LanguageProvider } = await import("../src/i18n/provider");
  installChunkRecovery({ readBuild: async () => null });
  const missing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module: /assets/de-old.js"));
  const show = async (hub: "newer-server" | null, blocked: "older-server" | null, serving: "compatible" | "older-server" = "compatible") => {
    await act(async () => root!.render(
      <LanguageProvider>
        <RuntimeCompatibilityBanner compatibility={{
          dashboard: { version: N, buildSha: null }, serving: { state: serving, server: { version: serving === "compatible" ? N : N_MINUS_1, buildSha: null } },
          hub: hub && { state: hub, server: { version: N_PLUS_1, buildSha: null } }, blocked,
        }} />
      </LanguageProvider>,
    ));
    return banner()!;
  };
  const shown = await show("newer-server", null);
  expect(shown.querySelector("button")).toBeNull();
  await act(async () => { await loadChunk(missing, { part: "locale:de" }).catch(() => {}); });
  expect(shown.textContent).toContain("Hub settings can only be viewed here.");
  expect(shown.textContent).toContain("A file for the language or an animation could not be loaded.");
  await act(async () => { shown.querySelector("button")!.click(); });
  expect(reloads).toBe(1);
  expect((await show(null, "older-server")).querySelector("button")).not.toBeNull();
  const older = await show(null, null, "older-server");
  expect(older.textContent).toContain("could not be loaded");
  expect(older.querySelectorAll("button")).toHaveLength(1);
  await show(null, "older-server");
  await act(async () => { await loadChunk(async () => "ok", { part: "locale:de" }); });
  expect(banner()!.textContent).not.toContain("could not be loaded");
  expect(banner()!.querySelector("button")).toBeNull();
});

test("switching to a Hub that does not answer drops what was known about the previous one", async () => {
  await openDashboard({ version: N }, "#home");
  await act(async () => root!.unmount());
  const [{ createRoot }, api, { standaloneApiTargets }, { useRuntimeCompatibility }, { installRuntimeWriteGuard }] = await Promise.all([
    import("react-dom/client"), import("../src/api"), import("../src/api-targets"), import("../src/use-runtime-compatibility"), import("../src/runtime-compatibility"),
  ]);
  const hubs: Record<string, FakeProxy | undefined> = { "http://hub-a.test": createFakeProxy({ version: N_PLUS_1 }, "http://hub-a.test") };
  api.resetApiAuthFetchForTests(async () => null);
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.origin === "http://localhost") return Response.json({}, { status: 404 });
    if (!hubs[url.origin]) throw new TypeError("Failed to fetch");
    return url.pathname === "/api/settings" || url.pathname.includes("capabilities") || url.pathname === "/healthz"
      ? hubs[url.origin]!.fetch(input, init) : Response.json({}, { status: 404 });
  }) as typeof fetch });
  const local = standaloneApiTargets("");
  const manage = (origin: string) => {
    api.configureApiTargets({ ...local, connected: true, usageTopology: "hub",
      shared: { id: "shared", baseUrl: origin, serverOrigin: origin, bootstrapPath: origin + "/opencodex-session", transport: "direct" } });
    api.installApiSessionFromHtml("shared", createFakeProxy({ version: N }, origin).sessionHtml()
      .replace('content="' + origin + '"><meta name="opencodex-session-server', 'content="http://localhost"><meta name="opencodex-session-server'));
  };
  manage("http://hub-a.test");
  api.installApiAuthFetch();
  installRuntimeWriteGuard();
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: win.fetch });
  function Shell({ hubKey }: { hubKey: string }) {
    const { hub, blocked } = useRuntimeCompatibility({ enabled: true, hubKey, hubReady: true, healthVersion: null });
    return <output>{JSON.stringify({ hub: hub?.server.version ?? null, blocked })}</output>;
  }
  root = createRoot(host);
  await act(async () => root!.render(<Shell hubKey="http://hub-a.test" />));
  const shown = () => JSON.parse(host.querySelector("output")!.textContent!) as { hub: string | null; blocked: string | null };
  await until(() => shown().hub === N_PLUS_1, "the first Hub");
  await act(async () => { await fetch("http://hub-a.test/api/settings", { method: "PUT", body: "{}" }); });
  expect(shown()).toEqual({ hub: N_PLUS_1, blocked: "hub" });
  manage("http://hub-b.test");
  await act(async () => root!.render(<Shell hubKey="http://hub-b.test" />));
  expect(shown()).toEqual({ hub: null, blocked: null });
});
