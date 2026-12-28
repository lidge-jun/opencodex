import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { configureApiTargets, fetchDesktopSession, installApiAuthFetch, installApiSessionFromHtml, logoutApiSession, resetApiAuthFetchForTests } from "../src/api";
import { standaloneApiTargets, type ApiTargets } from "../src/api-targets";
import { READ_ONLY_POSTS, SESSION_WRITES, WRITES_MISSING_FROM_LEGACY } from "../../src/protocols/management-write-compatibility";
import {
  assessCompatibility, checkRuntimeCompatibility, compareVersions, installRuntimeWriteGuard, refreshDashboard, refreshDidNotHelp,
  resetRuntimeCompatibilityForTests, runtimeCompatibilitySnapshot,
} from "../src/runtime-compatibility";
import { runtimeVersionLabel } from "../src/runtime-version-label";
import type { ServerContract } from "../src/server-build";
import legacy from "./fixtures/management-writes-v2.100.38.json";
import { answerVersionCheck, createFakeProxy, N, N_MINUS_1, N_PLUS_1, SHA_A, SHA_B, type FakeBuild } from "./helpers/runtime-server";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "__APP_VERSION__", "__APP_BUILD_SHA__"] as const;
let previous: Map<string, PropertyDescriptor | undefined>;
let win: Window;

beforeEach(() => {
  previous = new Map(globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  win = new Window({ url: "http://localhost/" });
  for (const name of ["document", "window", "navigator", "localStorage", "sessionStorage"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? win : win[name] });
  }
  loadDashboard({ version: N });
  resetRuntimeCompatibilityForTests();
});

afterEach(() => {
  resetApiAuthFetchForTests();
  resetRuntimeCompatibilityForTests();
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  win.close();
});

function loadDashboard({ version, buildSha = null }: { version: string; buildSha?: string | null }): void {
  Object.defineProperty(globalThis, "__APP_VERSION__", { configurable: true, value: version });
  Object.defineProperty(globalThis, "__APP_BUILD_SHA__", { configurable: true, value: buildSha });
}

/** The production request path: the real auth wrapper with the real guard, over a fake network. */
function connect(proxy: ReturnType<typeof createFakeProxy>, targets: ApiTargets = standaloneApiTargets("")): void {
  resetApiAuthFetchForTests(async () => null);
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: proxy.fetch });
  configureApiTargets(targets);
  installApiAuthFetch();
  installRuntimeWriteGuard();
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: win.fetch });
  installApiSessionFromHtml("machine", proxy.sessionHtml());
  installApiSessionFromHtml("shared", proxy.sessionHtml());
}

/** Signed in with the admin token on a non-loopback bind, where the server issues no session by itself. */
function connectWithAdminToken(proxy: ReturnType<typeof createFakeProxy>, targets: ApiTargets = standaloneApiTargets("")): void {
  proxy.requireAdminToken();
  const required = win.document.createElement("meta");
  required.setAttribute("name", "opencodex-management-auth-required");
  required.setAttribute("content", "1");
  win.document.head.appendChild(required);
  resetApiAuthFetchForTests(async () => "admin-token");
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: proxy.fetch });
  configureApiTargets(targets);
  installApiAuthFetch();
  installRuntimeWriteGuard();
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: win.fetch });
}

const save = (path = "/api/settings", method = "PUT") => fetch(path, { method, headers: { "content-type": "application/json" }, body: "{}" });
const code = async (response: Response) => (await response.json() as { code?: string }).code;
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, "example");
const lastEvent = (type: string) => { win.dispatchEvent(new win.Event(type)); };

describe("comparison", () => {
  test("versions follow SemVer precedence, including previews", () => {
    expect(compareVersions("2.100.9", "2.100.10")).toBeLessThan(0);
    expect(compareVersions("2.100.38-preview.20261227.1", "2.100.38")).toBeLessThan(0);
    expect(compareVersions("2.100.38-preview.20261227.2", "2.100.38-preview.20261227.10")).toBeLessThan(0);
    expect(compareVersions("3.0.0", "2.100.38")).toBeGreaterThan(0);
    expect(compareVersions("2.100.38+one", "2.100.38+two")).toBe(0);
    expect(compareVersions("unknown", "2.100.38")).toBeNull();
  });

  test("each difference has one state, and what cannot be ordered is read-only", () => {
    const page = { version: N, buildSha: SHA_A };
    const server = (version: string | null, buildSha: string | null = SHA_A, contract: ServerContract = "current") => ({ version, buildSha, contract });
    expect(assessCompatibility(page, server(N))).toBe("compatible");
    expect(assessCompatibility(page, server(N, null, "health-only"))).toBe("compatible");
    expect(assessCompatibility(page, server(N_PLUS_1))).toBe("newer-server");
    expect(assessCompatibility(page, server("custom-build"))).toBe("newer-server");
    expect(assessCompatibility(page, server(N_MINUS_1, null, "legacy"))).toBe("older-server");
    expect(assessCompatibility(page, server(N, null, "legacy"))).toBe("legacy");
    expect(assessCompatibility(page, server(N, SHA_A, "unsupported"))).toBe("unsupported");
    expect(assessCompatibility(page, server(null, null, "denied"))).toBe("unknown");
  });

  test("another commit of the same version is a replacement only if the server changed while the page was open", () => {
    const page = { version: N, buildSha: SHA_A };
    expect(assessCompatibility(page, { version: N, buildSha: SHA_B, contract: "current" }, SHA_B)).toBe("build-unverified");
    expect(assessCompatibility(page, { version: N, buildSha: SHA_B, contract: "current" }, SHA_A)).toBe("rebuilt-server");
    expect(assessCompatibility({ version: N, buildSha: null }, { version: N, buildSha: SHA_B, contract: "current" }, SHA_A)).toBe("rebuilt-server");
  });
});

describe("N page, server replaced by N+1 (M01)", () => {
  test("a write right after the replacement is not sent, before any poll noticed it", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    expect((await save()).status).toBe(200);
    expect(proxy.writes()).toHaveLength(1);

    proxy.swap({ version: N_PLUS_1 });
    expect(runtimeCompatibilitySnapshot().serving.state).toBe("compatible");
    const refused = await save();
    expect(refused.status).toBe(426);
    expect(await refused.json()).toEqual({ error: "Not saved. This page is out of date. Refresh it and try again.", code: "dashboard_refresh_required" });
    expect(proxy.writes()).toHaveLength(1);
    expect(runtimeCompatibilitySnapshot()).toMatchObject({ serving: { state: "newer-server", server: { version: N_PLUS_1 } }, blocked: "refresh" });
  });

  test("a replacement between the check and the write is caught before the replay after sign-in", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    let replaced = false;
    proxy.before((method, path) => {
      if (method === "PUT" && path === "/api/settings" && !replaced) { replaced = true; proxy.swap({ version: N_PLUS_1 }); }
    });
    expect(await code(await save())).toBe("dashboard_refresh_required");
    expect(replaced).toBe(true);
    // The first attempt reached N+1 with the old token and was turned away; nothing was let in.
    expect(proxy.requests.filter(request => request.path === "/api/settings")).toEqual([
      { method: "PUT", path: "/api/settings", version: N_PLUS_1, admitted: false },
    ]);
    expect(proxy.writes()).toEqual([]);
  });

  test("a replay on a session that another request renewed meanwhile is checked as well", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    let replaced = false;
    proxy.before((method, path) => {
      if (method !== "PUT" || path !== "/api/settings" || replaced) return;
      replaced = true;
      proxy.swap({ version: N_PLUS_1 });
      installApiSessionFromHtml("shared", proxy.sessionHtml());
    });
    expect(await code(await save())).toBe("dashboard_refresh_required");
    expect(replaced).toBe(true);
    expect(proxy.writes()).toEqual([]);
  });

  for (const planeOfRenewal of ["the same", "another"] as const) {
    test("a check that N answered does not clear a write on a session N+1 issued to " + planeOfRenewal + " request", async () => {
      const proxy = createFakeProxy({ version: N });
      connect(proxy);
      let release!: () => void, asked!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const waiting = new Promise<void>(resolve => { asked = resolve; });
      let first = true;
      const inner = globalThis.fetch;
      Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await inner(input, init);
        if (first && String(input).endsWith("/api/system/capabilities")) { first = false; asked(); await held; }
        return response;
      }) as typeof fetch });
      const pending = save();
      await waiting;
      proxy.swap({ version: N_PLUS_1 });
      // This request signs in to N+1 while N's answer is still on its way.
      if (planeOfRenewal === "the same") await save("/api/protocols/plan", "POST");
      else await fetch("/api/providers");
      release();
      expect(await code(await pending)).toBe("dashboard_refresh_required");
      expect(proxy.writes().filter(write => write.path === "/api/settings")).toEqual([]);
    });
  }

  test("with an admin token, which N+1 accepts too, the write names the build it was checked against", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    connectWithAdminToken(proxy);
    expect((await save()).status).toBe(200);
    expect(proxy.writes().map(write => write.expectedBuild)).toEqual([N + "+"]);
    let replaced = false;
    proxy.before((method, path) => {
      if (method === "PUT" && path === "/api/settings" && !replaced) { replaced = true; proxy.swap({ version: N_PLUS_1 }); }
    });
    expect(await code(await save())).toBe("dashboard_refresh_required");
    expect(replaced).toBe(true);
    expect(proxy.writes()).toHaveLength(1);
    expect(runtimeCompatibilitySnapshot()).toMatchObject({ serving: { state: "newer-server" }, blocked: "refresh" });
  });

  test("a session that keeps changing during the check stops the write", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    proxy.before((method, path) => {
      if (path === "/api/system/capabilities") installApiSessionFromHtml("shared", proxy.sessionHtml());
    });
    expect(await code(await save())).toBe("server_version_unverified");
    expect(proxy.writes()).toEqual([]);
  });

  test("an expired session on the same build still signs in again and saves", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    let expired = false;
    proxy.before((method, path) => {
      if (method === "PUT" && path === "/api/settings" && !expired) { expired = true; proxy.swap({ version: N }); }
    });
    expect((await save()).status).toBe(200);
    expect(proxy.writes()).toHaveLength(1);
  });

  test("every registry write is refused; reads, previews and sign-out keep working", async () => {
    const proxy = createFakeProxy({ version: N_PLUS_1 });
    connect(proxy);
    proxy.route("GET /api/settings", () => Response.json({ port: 10100 }));
    const session = new Set(SESSION_WRITES.map(row => row.join(" ")));
    for (const route of MANAGEMENT_ROUTES) {
      if (!route.mutates || session.has(route.method + " " + route.path)) continue;
      expect([route.path, (await save(concrete(route.path), route.method)).status]).toEqual([route.path, 426]);
    }
    expect(proxy.writes()).toEqual([]);
    expect(await (await fetch("/api/settings")).json()).toEqual({ port: 10100 });
    for (const [method, path] of READ_ONLY_POSTS) expect((await save(concrete(path), method)).status).toBe(200);
    expect(proxy.writes()).toHaveLength(READ_ONLY_POSTS.length);
    expect(await logoutApiSession("shared")).toBe(true);
  });

  test("a server that requires an unknown feature is read-only even at the same version", async () => {
    const proxy = createFakeProxy({ version: N, required: ["management-read/1", "management-write/2"] });
    connect(proxy);
    expect(await code(await save())).toBe("dashboard_refresh_required");
    expect(runtimeCompatibilitySnapshot().serving.state).toBe("unsupported");
    expect(proxy.writes()).toEqual([]);
  });

  test("the same version rebuilt from another commit is noticed", async () => {
    loadDashboard({ version: N, buildSha: SHA_A });
    const proxy = createFakeProxy({ version: N, buildSha: SHA_A });
    connect(proxy);
    expect((await save()).status).toBe(200);
    proxy.swap({ version: N, buildSha: SHA_B });
    expect((await save()).status).toBe(426);
    expect(runtimeCompatibilitySnapshot().serving.state).toBe("rebuilt-server");
  });

  test("Desktop operations are checked without renewing their session", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    const path = "/api/codex/desktop-compatibility/settings";
    expect((await fetchDesktopSession(path, { method: "POST", body: "{}" })).status).toBe(200);
    proxy.swap({ version: N_PLUS_1 });
    expect((await fetchDesktopSession(path, { method: "POST", body: "{}" })).status).toBe(426);
    expect(proxy.writes()).toHaveLength(1);
    // The new server refused the old session, and no request signed in again.
    expect(proxy.requests.filter(request => !request.admitted).map(request => request.path)).toEqual(["/api/system/capabilities"]);
  });

  test("Desktop operations are refused by a server that requires an unknown feature", async () => {
    const proxy = createFakeProxy({ version: N, required: ["management-write/2"] });
    connect(proxy);
    for (const name of ["settings", "certificate", "runtime", "authorization"]) {
      const response = await fetchDesktopSession("/api/codex/desktop-compatibility/" + name, { method: "POST", body: "{}" });
      expect([name, response.status]).toEqual([name, 426]);
    }
    expect(proxy.writes()).toEqual([]);
  });
});

describe("N page, v2.100.38 server (M02)", () => {
  const server: FakeBuild = { version: N_MINUS_1, capabilities: false };

  test("no write v2.100.38 lacks is sent, and every write it has is", async () => {
    const proxy = createFakeProxy(server);
    connect(proxy);
    for (const [method, path] of WRITES_MISSING_FROM_LEGACY) {
      expect([path, await code(await save(concrete(path), method))]).toEqual([path, "server_too_old"]);
    }
    expect(proxy.writes()).toEqual([]);
    expect(runtimeCompatibilitySnapshot()).toMatchObject({ serving: { state: "older-server", server: { version: N_MINUS_1 } }, blocked: "older-server" });

    for (const row of legacy.writes) {
      const [method, path] = row.split(" ") as [string, string];
      expect([row, (await save(concrete(path), method)).status]).toEqual([row, 200]);
    }
    expect(proxy.writes()).toHaveLength(legacy.writes.length);
    expect(runtimeCompatibilitySnapshot().blocked).toBeNull();
  });

  test("with an admin token, a server newer than the page that replaces v2.100.38 refuses the write", async () => {
    const proxy = createFakeProxy(server);
    connectWithAdminToken(proxy);
    // v2.100.38 ignores the header on its own origin.
    expect((await save()).status).toBe(200);
    expect(proxy.writes().map(write => write.expectedBuild)).toEqual([N_MINUS_1 + "+"]);
    proxy.before((method, path) => { if (method === "PUT" && path === "/api/settings") { proxy.before(null); proxy.swap({ version: N_PLUS_1 }); } });
    expect(await code(await save())).toBe("dashboard_refresh_required");
    expect(proxy.writes()).toHaveLength(1);
  });

  test("shared account routes hold back Colab writes only on a legacy proxy", async () => {
    const proxy = createFakeProxy(server);
    connect(proxy);
    for (const [method, path] of [
      ["POST", "/api/oauth/login"], ["POST", "/api/oauth/login/code"], ["PUT", "/api/oauth/accounts/active"],
    ] as const) {
      const reply = await fetch(path, { method, body: JSON.stringify({ provider: "google-colab" }) });
      expect([path, await code(reply)]).toEqual([path, "server_too_old"]);
    }
    expect(await code(await save("/api/oauth/accounts?id=test&provider=google-colab", "DELETE"))).toBe("server_too_old");
    expect(await code(await save("/api/oauth/logout?provider=google%2Dcolab", "POST"))).toBe("server_too_old");
    expect(proxy.writes()).toEqual([]);
    expect((await save("/api/oauth/accounts?id=test&provider=openai", "DELETE")).status).toBe(200);
    expect((await save("/api/oauth/logout?provider=openai", "POST")).status).toBe(200);
    proxy.swap({ version: N });
    expect((await save("/api/colab/settings")).status).toBe(200);
    expect((await save("/api/oauth/logout?provider=google-colab", "POST")).status).toBe(200);
  });

  test("new fields and values on a route v2.100.38 has are held back, its own are sent", async () => {
    const proxy = createFakeProxy(server);
    connect(proxy);
    const send = (method: string, path: string, body: unknown) => fetch(path, { method, body: JSON.stringify(body) });
    for (const [method, path, body] of [
      ["PATCH", "/api/providers?name=agy", { restrictToLocalInteractive: true }],
      ["PATCH", "/api/providers?name=agy", { note: "known", quotaPolling: null }],
      ["PATCH", "/api/providers?name=agy", { accountPoolStrategy: "quota" }],
      ["PUT", "/api/pool/settings", { provider: "agy", strategy: "sticky-cache" }],
      ["POST", "/api/antigravity-acp/accounts?provider=agy", { action: "relogin", name: "work" }],
      ["POST", "/api/antigravity-acp/accounts?provider=agy", { action: "cancel_relogin", name: "work" }],
    ] as const) expect([path, body, await code(await send(method, path, body))]).toEqual([path, body, "server_too_old"]);
    expect(proxy.writes()).toEqual([]);
    for (const [method, path, body] of [
      ["PATCH", "/api/providers?name=agy", { note: "known" }],
      ["PUT", "/api/pool/settings", { provider: "openai", strategy: "quota" }],
      ["POST", "/api/antigravity-acp/accounts?provider=agy", { action: "use", name: "work" }],
    ] as const) expect((await send(method, path, body)).status).toBe(200);
    expect(proxy.writes()).toHaveLength(3);
  });

  test("a server without the capability route gets baseline writes only, even if its version looks equal", async () => {
    const proxy = createFakeProxy({ version: N, capabilities: false });
    connect(proxy);
    expect(await code(await save("/api/feature-safety"))).toBe("server_too_old");
    expect((await save()).status).toBe(200);
    expect(runtimeCompatibilitySnapshot().serving.state).toBe("legacy");
  });
});

describe("answers that prove nothing", () => {
  test("a server error stops the write and says it was not saved", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    const inner = proxy.fetch;
    resetApiAuthFetchForTests(async () => null);
    Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/api/system/capabilities") ? Promise.resolve(Response.json({}, { status: 503 })) : inner(input, init)) as typeof fetch });
    installApiAuthFetch();
    installRuntimeWriteGuard();
    Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: win.fetch });
    const refused = await save();
    expect([refused.status, await code(refused)]).toEqual([503, "server_version_unverified"]);
    expect(proxy.writes()).toEqual([]);
  });

  test("a server that hides its version after a good check gets no write from the remembered answer", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    expect((await save()).status).toBe(200);
    proxy.route("CHECK /api/system/capabilities", () => Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await code(await save())).toBe("server_version_unverified");
    expect(proxy.writes()).toHaveLength(1);
  });

  test("an address that answers 404 to every version check gets no write at all", async () => {
    const proxy = createFakeProxy({ version: N_MINUS_1, capabilities: false });
    connect(proxy);
    const notFound = () => Response.json({ error: "not_found" }, { status: 404 });
    proxy.route("CHECK /healthz", notFound);
    expect(await code(await save())).toBe("server_version_unverified");
    lastEvent("pagehide");
    expect(await code(await save())).toBe("server_version_unverified");
    lastEvent("pageshow");
    expect(proxy.writes()).toEqual([]);
    // A Hub's management ingress has only the authenticated health route, which is enough.
    proxy.route("GET /api/system/health", () => Response.json({ service: "opencodex", status: "ok", version: N_MINUS_1 }));
    expect((await save()).status).toBe(200);
    expect(await code(await save("/api/feature-safety"))).toBe("server_too_old");
  });

  test("without a session the caller gets the usual 401 and nothing is sent", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    proxy.requireAdminToken();
    proxy.swap({ version: N });
    expect((await save()).status).toBe(401);
    expect(proxy.requests.filter(request => request.path === "/api/settings")).toEqual([]);
  });

  test("an unreachable server rejects like the write itself would", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    proxy.stop();
    await expect(save()).rejects.toThrow(TypeError);
  });

  test("a slow answer from before the replacement does not overwrite the newer one", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    await checkRuntimeCompatibility("machine");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const inner = globalThis.fetch;
    let first = true;
    Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await inner(input, init);
      if (first) { first = false; await held; }
      return response;
    }) as typeof fetch });
    const slow = checkRuntimeCompatibility("machine");
    await Bun.sleep(1);
    proxy.swap({ version: N_PLUS_1 });
    await checkRuntimeCompatibility("machine");
    release();
    await slow;
    expect(runtimeCompatibilitySnapshot().serving.state).toBe("newer-server");
  });
});

describe("a write sent while the page unloads", () => {
  test("goes only to the process that was checked", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    await checkRuntimeCompatibility("machine");
    lastEvent("pagehide");
    const checksBefore = proxy.requests.length;
    expect((await fetch("/api/oauth/login/cancel", { method: "POST", body: "{}", keepalive: true })).status).toBe(200);
    // No version check was started; it could not finish on a closing page.
    expect(proxy.requests).toHaveLength(checksBefore + 1);
  });

  test("a replaced server rejects the old session, and nothing is replayed onto it", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    await checkRuntimeCompatibility("machine");
    lastEvent("pagehide");
    proxy.swap({ version: N_PLUS_1 });
    await fetch("/api/oauth/login/cancel", { method: "POST", body: "{}", keepalive: true });
    expect(proxy.writes()).toEqual([]);
  });

  for (const [name, answer] of [
    ["found no server identity", () => Response.json({}, { status: 404 })],
    ["was denied", () => Response.json({}, { status: 403 })],
    ["got a server error", () => Response.json({}, { status: 503 })],
  ] as const) {
    test("is dropped when the latest check " + name + ", even after an earlier good one", async () => {
      const proxy = createFakeProxy({ version: N });
      connect(proxy);
      expect((await save()).status).toBe(200);
      proxy.route("CHECK /api/system/capabilities", answer);
      proxy.route("CHECK /healthz", () => Response.json({}, { status: 404 }));
      expect(await code(await save())).toBe("server_version_unverified");
      lastEvent("pagehide");
      expect(await code(await save())).toBe("server_version_unverified");
      expect(proxy.writes()).toHaveLength(1);
    });
  }

  /** Signed in with the admin token and checked, like a page that has started a provider login. */
  async function checkedWithAdminToken(build: FakeBuild) {
    const proxy = createFakeProxy(build);
    connectWithAdminToken(proxy);
    await checkRuntimeCompatibility("machine");
    lastEvent("pagehide");
    return proxy;
  }
  const cancelLogin = () => fetch("/api/oauth/login/cancel", { method: "POST", body: "{}", keepalive: true });

  test("an admin token can still cancel a login, and only on the build that was checked", async () => {
    const proxy = await checkedWithAdminToken({ version: N });
    expect((await cancelLogin()).status).toBe(200);
    expect(proxy.requests.at(-1)).toMatchObject({ path: "/api/oauth/login/cancel", admitted: true, expectedBuild: N + "+" });
    proxy.swap({ version: N_PLUS_1 });
    expect((await cancelLogin()).status).toBe(412);
    expect(proxy.writes()).toHaveLength(1);
  });

  test("a session renewed since the check names the build too", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    await checkRuntimeCompatibility("machine");
    proxy.swap({ version: N_PLUS_1 });
    installApiSessionFromHtml("machine", proxy.sessionHtml());
    installApiSessionFromHtml("shared", proxy.sessionHtml());
    lastEvent("pagehide");
    expect((await cancelLogin()).status).toBe(412);
    expect(proxy.requests.at(-1)).toMatchObject({ version: N_PLUS_1, admitted: false, expectedBuild: N + "+" });
    expect(proxy.writes()).toEqual([]);
  });

  test("an admin token sends nothing but the cleanup, and that only to a server that compares builds", async () => {
    const proxy = await checkedWithAdminToken({ version: N });
    // A later server that dropped the comparison would accept anything that carries the token.
    proxy.swap({ version: N_PLUS_1, comparesBuilds: false });
    expect(await code(await save())).toBe("server_version_unverified");
    expect(proxy.writes()).toEqual([]);

    resetRuntimeCompatibilityForTests();
    const older = await checkedWithAdminToken({ version: N, comparesBuilds: false });
    expect(await code(await cancelLogin())).toBe("server_version_unverified");
    expect(older.writes()).toEqual([]);
  });

  for (const [name, signIn] of [["a session", connect], ["an admin token", connectWithAdminToken]] as const) {
    test("with " + name + ", a check still running when the page closes lets nothing onto the new server", async () => {
      const proxy = createFakeProxy({ version: N });
      signIn(proxy);
      await checkRuntimeCompatibility("machine");
      proxy.swap({ version: N_PLUS_1 });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      proxy.route("CHECK /api/system/capabilities", async () => { await held; return Response.json({}, { status: 503 }); });
      proxy.route("CHECK /healthz", async () => { await held; return Response.json({}, { status: 503 }); });
      const pending = checkRuntimeCompatibility("machine").catch(() => null);
      lastEvent("pagehide");
      const answers = [save(), cancelLogin()];
      await Bun.sleep(5);
      release();
      await Promise.all([pending, ...answers]);
      expect(proxy.writes()).toEqual([]);
    });
  }

  test("is dropped when the server was never checked", async () => {
    const proxy = createFakeProxy({ version: N });
    connect(proxy);
    lastEvent("pagehide");
    expect(await code(await save())).toBe("server_version_unverified");
    expect(proxy.writes()).toEqual([]);
  });
});

describe("a dashboard served from another origin", () => {
  const SERVER = "http://server.example";
  for (const [name, build] of [
    ["v2.100.38", { version: N_MINUS_1, capabilities: false }],
    ["a server with the capability route only", { version: N, comparesBuilds: false }],
  ] as const) {
    test(name + " gets no admin-token write, because the write could not name its build", async () => {
      const proxy = createFakeProxy(build);
      connectWithAdminToken(proxy, standaloneApiTargets(SERVER));
      const refused = await save(SERVER + "/api/settings");
      expect(refused.status).toBe(426);
      expect(await refused.json()).toMatchObject({ code: "server_cannot_compare_builds", error: expect.stringContaining("newer opencodex than " + build.version) });
      expect(proxy.writes()).toEqual([]);
    });
  }

  test("a server that advertises the comparison gets the write with the build named", async () => {
    const proxy = createFakeProxy({ version: N });
    connectWithAdminToken(proxy, standaloneApiTargets(SERVER));
    expect((await save(SERVER + "/api/settings")).status).toBe(200);
    expect(proxy.writes().map(write => write.expectedBuild)).toEqual([N + "+"]);
  });

  test("a dashboard session needs no build name anywhere", async () => {
    const proxy = createFakeProxy({ version: N, comparesBuilds: false });
    connect(proxy);
    expect((await save()).status).toBe(200);
    expect(proxy.writes().map(write => write.expectedBuild)).toEqual([undefined]);
  });
});

describe("a Hub managed directly", () => {
  const HUB = "http://hub.example";
  function connectToHub(hub: FakeBuild) {
    const local = standaloneApiTargets("");
    const sent: string[] = [];
    resetApiAuthFetchForTests(async () => null);
    Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const check = answerVersionCheck(url.origin === HUB ? hub : { version: N }, url.pathname);
      if (check) return check;
      sent.push((init?.method ?? "GET") + " " + url.href);
      return Response.json({ ok: true });
    }) as typeof fetch });
    configureApiTargets({ ...local, connected: true, usageTopology: "hub",
      shared: { id: "shared", baseUrl: HUB, serverOrigin: HUB, bootstrapPath: HUB + "/opencodex-session", transport: "direct" } });
    installApiAuthFetch();
    installRuntimeWriteGuard();
    Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: win.fetch });
    // A machine that manages a Hub holds a session the Hub issued when it was paired.
    installApiSessionFromHtml("shared", [
      ["token", "ocx_session_hub"], ["csrf", "csrf"], ["origin", "http://localhost"], ["server-origin", HUB],
    ].map(([name, content]) => '<meta name="opencodex-session-' + name + '" content="' + content + '">').join(""));
    return sent;
  }

  test("a newer Hub is read-only here while this machine's own writes continue", async () => {
    const sent = connectToHub({ version: N_PLUS_1 });
    expect(await code(await save(HUB + "/api/settings"))).toBe("hub_version_mismatch");
    expect((await save("/api/machine/sync", "POST")).status).toBe(200);
    expect(sent).toEqual(["POST http://localhost/api/machine/sync"]);
    expect(runtimeCompatibilitySnapshot()).toMatchObject({ serving: { state: "compatible" }, hub: { state: "newer-server" }, blocked: "hub" });
  });

  test("an older Hub gets only the writes it has", async () => {
    const sent = connectToHub({ version: N_MINUS_1, capabilities: false });
    expect(await code(await save(HUB + "/api/feature-safety"))).toBe("hub_version_mismatch");
    expect((await save(HUB + "/api/settings")).status).toBe(200);
    expect(sent).toEqual(["PUT " + HUB + "/api/settings"]);
  });
});

test("a refresh that did not help is recognized for the same server build only", async () => {
  const proxy = createFakeProxy({ version: N_PLUS_1 });
  connect(proxy);
  const status = await checkRuntimeCompatibility("machine");
  expect(refreshDidNotHelp(status)).toBe(false);
  let reloads = 0;
  Object.defineProperty(win, "location", { configurable: true, value: { reload: () => { reloads += 1; }, href: "http://localhost/", origin: "http://localhost" } });
  refreshDashboard(status);
  expect(reloads).toBe(1);
  expect(refreshDidNotHelp(status)).toBe(true);
  expect(refreshDidNotHelp({ ...status, server: { version: "2.100.41", buildSha: null } })).toBe(false);
});

test("a server this page cannot work with shows both builds even when the version is the same", () => {
  const label = (dashboardSha: string | null, serverSha: string | null) => runtimeVersionLabel({
    dashboard: { version: N, buildSha: dashboardSha }, hub: null, blocked: null,
    serving: { state: "unsupported", server: { version: N, buildSha: serverSha } },
  }, N, key => key);
  expect(label(SHA_A, SHA_B)).toMatchObject({ text: "v" + N + " (aaaaaaa / bbbbbbb)", mismatch: true });
  expect(label(SHA_A, SHA_A)).toMatchObject({ text: "v" + N, mismatch: false });
  expect(label(SHA_A, null)).toMatchObject({ text: "v" + N, mismatch: false });
});
