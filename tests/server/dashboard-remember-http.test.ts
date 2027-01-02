/**
 * `dashboardRememberHttpOrigins`: Remember this device over plain HTTP, only at the exact private
 * origins the operator listed. Everything else about a remembered device stays as it was.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig, validateConfigCandidate } from "../../src/config";
import { parseDashboardRememberHttpOrigins } from "../../src/config/dashboard-remember-http";
import { configSchema } from "../../src/config/schema/config-schema";
import { startServer } from "../../src/server";
import { serveGuiFile } from "../../src/server/gui-static";
import { createManagementSessionControl, initializeManagementAuthState, issueGuiSession, requireManagementAuth } from "../../src/server/management-auth";
import type { ManagementContext } from "../../src/server/management/context";
import type { ServerIngress } from "../../src/server/index/serve-contract";
import { hasHumanDashboardSession } from "../../src/server/management/consent-session";
import { handleSessionRoutes } from "../../src/server/management/session-routes";
import { dashboardPageAccess } from "../../src/server/persistent-gui-session";
import type { OcxConfig } from "../../src/types";
import { hubConfig, remoteConfig } from "../helpers/management-auth-fixture";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const LAN = "http://192.168.1.20:10100";
let home: TempHome;
const credentials = { OPENCODEX_API_AUTH_TOKEN: "ocx_data_fixture", OPENCODEX_ADMIN_AUTH_TOKEN: "ocx_admin_fixture" };
let previous: Array<[string, string | undefined]>;
beforeEach(() => {
  home = createTempHome("ocx-remember-http-");
  previous = Object.keys(credentials).map(key => [key, process.env[key]]);
  Object.assign(process.env, credentials);
});
afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  home.remove();
});

const listed = (origins: string[] = [LAN], base: OcxConfig = remoteConfig()): OcxConfig => ({ ...base, dashboardRememberHttpOrigins: origins });

function request(path = "/api/session/remember", options: { origin?: string; method?: string; headers?: Record<string, string> } = {}) {
  const origin = options.origin ?? LAN;
  return new Request(origin + path, { method: options.method ?? "POST", headers: {
    Host: new URL(origin).host, Origin: origin, "User-Agent": "lan-fixture", "X-OpenCodex-API-Key": "ocx_admin_fixture", ...options.headers,
  } });
}

function remember(config: OcxConfig, req: Request) {
  const state = initializeManagementAuthState(config);
  const response = handleSessionRoutes({ req, url: new URL(req.url), config, principal: "admin-token",
    sessionControl: createManagementSessionControl(state) } as ManagementContext)!;
  return { state, response };
}

async function expectRefused(config: OcxConfig, req: Request) {
  const { response } = remember(config, req);
  expect(response.status).toBe(403);
  expect((await response.json()).code).toBe("remember_requires_direct_origin");
  expect(response.headers.get("set-cookie")).toBeNull();
}

describe("the setting", () => {
  test("accepts only http origins with a private IPv4 address", () => {
    for (const origin of ["http://10.0.0.5:10100", "http://172.16.0.1", "http://172.31.255.1:8080", LAN]) {
      expect(parseDashboardRememberHttpOrigins([origin])).toEqual(new Set([origin]));
      expect(parseDashboardRememberHttpOrigins([`${origin}/`])).toEqual(new Set([origin]));
    }
    // A browser drops the default port from its origin.
    expect(parseDashboardRememberHttpOrigins(["http://10.0.0.5:80"])).toEqual(new Set(["http://10.0.0.5"]));
    for (const value of [
      LAN, [], [1], ["https://192.168.1.20:10100"], ["http://nas.local:10100"], ["http://203.0.113.9:10100"], ["http://172.32.0.1"],
      ["http://127.0.0.1:10100"], ["http://169.254.1.1"], ["http://100.64.0.1"], ["http://[fd00::1]:10100"], ["http://192.168.1.20.example.test"],
      ["http://192.168.1.*:10100"], [`${LAN}/path`], [`${LAN}/dir/..`], [`${LAN}/.`], [`${LAN}?a`], [`${LAN}#a`], [`${LAN}\\`], [` ${LAN}`],
      ["http://user@192.168.1.20:10100"], ["http://@192.168.1.20:10100"], [LAN, "http://nas.local"],
      Array.from({ length: 17 }, (_, i) => `http://10.0.0.${i + 1}`),
    ]) expect(parseDashboardRememberHttpOrigins(value)).toBeString();
  });

  test("a malformed hand edit loads as absent, and a live write names the reason", () => {
    const bad = { ...remoteConfig(), dashboardRememberHttpOrigins: ["http://nas.local:10100"] };
    expect(configSchema.parse(bad).dashboardRememberHttpOrigins).toBeUndefined();
    const refused = validateConfigCandidate(bad);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain("schema_invalid: dashboardRememberHttpOrigins: each origin must name a private IPv4 address");
    expect(validateConfigCandidate(listed()).ok).toBe(true);
  });
});

describe("at a listed origin", () => {
  test("Remember issues a device that resumes, authorizes and is forgotten, but gives no consent", async () => {
    const config = listed();
    const { state, response } = remember(config, request());
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toStartWith("ocx_dashboard_");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    // A browser drops a Secure cookie that arrives over plain HTTP.
    expect(cookie).not.toContain("Secure");
    const pair = cookie.split(";")[0]!;
    const { device } = await response.json();
    const resume = (origin = LAN) => issueGuiSession(request("/opencodex-session", { origin, method: "GET",
      headers: { Cookie: pair, "X-OpenCodex-Device-Proof": device.proof } }), config, state);
    const session = resume()!;
    expect(session.issuance).toBe("remembered-admin");
    expect(resume("http://192.168.1.20:10101")).toBeNull();
    const headers = { Cookie: pair, "X-OpenCodex-API-Key": session.token, "X-OpenCodex-GUI-Origin": LAN, "X-OpenCodex-CSRF-Token": session.csrfToken };
    expect(requireManagementAuth(request("/api/config", { method: "GET", headers }), state, config)).toBeNull();
    expect(hasHumanDashboardSession({ principal: "gui-session", guiSessionIssuance: session.issuance } as ManagementContext)).toBe(false);

    const logout = request("/api/session/logout", { headers });
    const forgotten = handleSessionRoutes({ req: logout, url: new URL(logout.url), config, principal: "gui-session",
      sessionControl: createManagementSessionControl(state) } as ManagementContext)!;
    expect(forgotten.status).toBe(200);
    expect(resume()).toBeNull();
  });

  test("removing the origin blocks a remembered device, and deleting the store revokes it", async () => {
    const { response } = remember(listed(), request());
    const headers = { Cookie: response.headers.get("set-cookie")!.split(";")[0]!, "X-OpenCodex-Device-Proof": (await response.json()).device.proof };
    const resume = (config: OcxConfig) => issueGuiSession(request("/opencodex-session", { method: "GET", headers }), config, initializeManagementAuthState(config));
    expect(resume(listed())).not.toBeNull();
    expect(resume(remoteConfig())).toBeNull();
    expect(resume(listed(["http://192.168.1.21:10100"]))).toBeNull();
    // Withdrawal suspends the record; the documented revocation does not need the origin back.
    expect(resume(listed())).not.toBeNull();
    rmSync(join(home.root, "dashboard-sessions.json"));
    expect(resume(listed())).toBeNull();
  });
});

describe("everywhere else", () => {
  test("plain HTTP is refused without the setting and at an unlisted origin", async () => {
    await expectRefused(remoteConfig(), request());
    for (const origin of ["http://192.168.1.21:10100", "http://192.168.1.20:10101", "http://nas.local:10100"]) {
      await expectRefused(listed(), request(undefined, { origin }));
    }
  });

  test("a page from another origin is refused at a listed address", async () => {
    await expectRefused(listed(), request(undefined, { headers: { Origin: "http://192.168.1.99:10100" } }));
    await expectRefused(listed(), request(undefined, { headers: { "Sec-Fetch-Site": "cross-site" } }));
  });

  test("a loopback bind and a Hub ignore the setting", async () => {
    await expectRefused(listed([LAN], { ...remoteConfig(), hostname: "127.0.0.1" }), request());
    await expectRefused(listed([LAN], hubConfig(LAN)), request());
  });
});

describe("the dashboard page", () => {
  test("is told only at a listed origin", () => {
    const told = (origin: string, config: OcxConfig, ingress: ServerIngress = "public") => {
      const [managementAuthRequired, rememberOverHttp] = dashboardPageAccess(request("/", { origin, method: "GET" }), config, config, ingress);
      expect(managementAuthRequired).toBe(true);
      return rememberOverHttp;
    };
    expect(told(LAN, listed())).toBe(true);
    expect(told("http://192.168.1.21:10100", listed())).toBe(false);
    expect(told(LAN, remoteConfig())).toBe(false);
    // HTTPS and loopback never needed the setting, so the tag stays off there.
    expect(told("https://dashboard.example.test", listed())).toBe(false);
    // Only the public listener serves this dashboard.
    expect(told(LAN, listed(), "hub-management")).toBe(false);
  });

  test("tells a page opened from another site's link, which still cannot enroll as one", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const headers = { "Sec-Fetch-Site": site };
      expect(dashboardPageAccess(request("/", { method: "GET", headers }), listed(), listed(), "public")).toEqual([true, true]);
      await expectRefused(listed(), request(undefined, { headers }));
    }
  });

  test("carries the tag in the served document", async () => {
    const dist = mkdtempSync(join(tmpdir(), "ocx-remember-http-dist-"));
    try {
      writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");
      const tag = '<meta name="opencodex-remember-http" content="1">';
      expect(await serveGuiFile("/", dist, undefined, "standalone", true, true)!.text()).toContain(tag);
      expect(await serveGuiFile("/", dist, undefined, "standalone", true)!.text()).not.toContain("opencodex-remember-http");
    } finally { rmSync(dist, { recursive: true, force: true }); }
  });

  test("a live listener enrolls at the listed origin and refuses another", async () => {
    saveConfig(listed());
    const server = startServer(0);
    try {
      const enroll = (origin: string) => fetch(new URL("/api/session/remember", server.url), { method: "POST", headers: {
        Host: new URL(origin).host, Origin: origin, "User-Agent": "lan-fixture", "X-OpenCodex-API-Key": "ocx_admin_fixture",
      } });
      const accepted = await enroll(LAN);
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get("set-cookie")).toStartWith("ocx_dashboard_");
      expect((await enroll("http://192.168.1.21:10100")).status).toBe(403);
    } finally { await server.stop(true); }
  });
});
