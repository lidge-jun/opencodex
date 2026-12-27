import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, clearMainAccountInfoCache } from "../../src/codex/auth-api";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import * as coupons from "../../src/grok/reset-coupons";
import { classifyRequestPeer, runWithRequestPeer } from "../../src/lib/request-peer-scope";
import * as oauth from "../../src/oauth";
import { consumeGuiPairingGrant, createGuiPairingGrant } from "../../src/server/gui-session";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  createManagementSessionControl, initializeManagementAuthState, issueGuiSession, managementPrincipal,
  managementSessionIssuance, requireManagementAuth,
} from "../../src/server/management-auth";
import { handleAnthropicResetGrantRoutes } from "../../src/server/management/anthropic-reset-grant-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { resetSessionCapability } from "../../src/server/management/reset-session";
import type { OcxConfig } from "../../src/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// #10205: a standalone proxy bound to every interface may pair a browser, but only for a literal
// loopback origin on its own port and only while the kernel reports a loopback peer. Every upstream
// answer here is a fixture, so nothing real is spent.

const PORT = 10100;
const ORIGIN = "http://127.0.0.1:" + PORT;
const OP = "11111111-1111-4111-8111-111111111111";
const USER_AGENT = "wildcard-pairing-fixture";
const COUPON = { tokenId: "fixture-coupon", validityStart: "2026-01-01T00:00:00Z", validityEnd: "2999-01-01T00:00:00Z" };
const GRANT = "fixture-grant";

type State = ReturnType<typeof initializeManagementAuthState>;
type Available = Extract<State, { available: true }>;
type Session = NonNullable<ReturnType<typeof issueGuiSession>>;
/** What the listener observed: the kernel peer, plus whatever headers the client chose to send. */
type Wire = { peer: string | null; headers?: Record<string, string> };

const LOCAL: Wire = { peer: "127.0.0.1" };
const REMOTE_WIRES: ReadonlyArray<readonly [string, Wire]> = [
  ["a LAN peer", { peer: "192.0.2.3" }],
  ["a container bridge peer", { peer: "172.17.0.1" }],
  ["a LAN peer forging X-Forwarded-For", { peer: "192.0.2.3", headers: { "X-Forwarded-For": "127.0.0.1" } }],
  ["a LAN peer forging Forwarded", { peer: "::ffff:192.0.2.3", headers: { Forwarded: "for=127.0.0.1" } }],
  ["an unknown peer", { peer: null }],
  ["a client relayed by a reverse proxy on this machine", { peer: "127.0.0.1", headers: { "X-Forwarded-For": "192.0.2.3" } }],
];

const previousHome = process.env.OPENCODEX_HOME;
const previousCodexHome = process.env.CODEX_HOME;
const previousFetch = globalThis.fetch;
const spies: Array<{ mockRestore(): void }> = [];
let home = "";
let spends: string[] = [];

const wildcard = (over: Partial<OcxConfig> = {}): OcxConfig => ({
  port: PORT, hostname: "0.0.0.0", runtimeRole: "standalone", defaultProvider: "openai", providers: {},
  codexAccounts: [{ id: "pool-a", email: "pool-a@example.test", isMain: false }], ...over,
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-wildcard-pairing-"));
  mkdirSync(join(home, "codex"), { recursive: true });
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
  bindStoredCodexPoolRoutingForTests();
  clearAccountQuota();
  clearMainAccountInfoCache();
  saveCodexAccountCredential("pool-a", { accessToken: "access-pool-a", refreshToken: "refresh-pool-a",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-pool-a" });
  spends = [];
  spies.push(
    spyOn(oauth, "getValidAccessSnapshotForAccount").mockResolvedValue({ accessToken: "fixture-access" } as never),
    spyOn(coupons, "getGrokRemainingResets").mockResolvedValue({ tokens: [COUPON] }),
    spyOn(coupons, "redeemGrokResetCoupon").mockImplementation(async () => { spends.push("grok"); return { success: true, status: 0 }; }),
  );
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/wham/rate-limit-reset-credits/consume")) { spends.push("codex"); return Response.json({ code: "reset" }); }
    if (url.endsWith("/wham/rate-limit-reset-credits")) return Response.json({ available_count: 1, credits: [] });
    if (url.includes("/wham/usage")) return Response.json({ rate_limit: { primary_window: { used_percent: 1, reset_at: 1782000000 } },
      rate_limit_reset_credits: { available_count: 0 } });
    throw new Error("unexpected upstream fetch");
  }) as typeof fetch;
});

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  globalThis.fetch = previousFetch;
  clearAccountQuota();
  clearMainAccountInfoCache();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  await flushConfigDirHardeningForTests();
  removeTreeWithRetry(home);
});

function over<T>(wire: Wire, config: OcxConfig, run: () => T): T {
  return runWithRequestPeer(classifyRequestPeer("public", wire.peer, config.dashboardTrustedProxy, new Headers(wire.headers)), run);
}

function available(config: OcxConfig): Available {
  const state = initializeManagementAuthState(config);
  if (!state.available) throw new Error("management auth unavailable");
  return state;
}

function exchange(config: OcxConfig, state: Available, grant: string, wire: Wire = LOCAL, origin = ORIGIN, host = new URL(origin).host) {
  const req = new Request(origin + "/opencodex-session", { method: "POST", headers: { Host: host, Origin: origin, ...wire.headers } });
  return over(wire, config, () => consumeGuiPairingGrant(req, { grant }, config, state, Date.now(),
    { ingress: "public", peerAddress: wire.peer, tailscaleUser: null, browserOrigin: origin }));
}

function pair(config: OcxConfig, state: Available, origin = ORIGIN): Session {
  const { grant } = over(LOCAL, config, () => createGuiPairingGrant(origin, config, state));
  const session = exchange(config, state, grant, LOCAL, origin);
  if (!session || "allowed" in session) throw new Error("expected a paired session");
  return session;
}

const sessionHeaders = (session: Session): Record<string, string> => ({ "X-OpenCodex-API-Key": session.token,
  "X-OpenCodex-GUI-Origin": session.browserOrigin, "X-OpenCodex-CSRF-Token": session.csrfToken });

/** The gate and the dispatcher exactly as the listener runs them, with the Claude upstream injected. */
async function call(config: OcxConfig, state: Available, wire: Wire, method: string, path: string,
  credentials: Record<string, string>, body?: unknown, origin = ORIGIN, deps: ManagementContext["deps"] = {}): Promise<{ status: number; json: any }> {
  const url = new URL(path, origin);
  const req = new ManagementRequest(url, { method, headers: { Host: url.host, Origin: origin, "content-type": "application/json",
    ...credentials, ...wire.headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const response = await over(wire, config, async () => {
    const refused = requireManagementAuth(req, state, config);
    if (refused) return refused;
    const principal = managementPrincipal(req, state, config)!;
    const guiSessionIssuance = managementSessionIssuance(req, state);
    if (url.pathname.startsWith("/api/anthropic/reset-grants")) {
      return (await handleAnthropicResetGrantRoutes({ req, url, config, deps, version: "test", principal, guiSessionIssuance } as unknown as ManagementContext, {
        listAccountIds: () => ["acct-1"], activeAccountId: () => "acct-1", accessTokenFor: async () => "fixture-access",
        journalPath: join(home, "anthropic-ledger.json"), fetchFn: anthropicUpstream,
      }))!;
    }
    return (await handleManagementAPI(req, url, config, deps, principal, createManagementSessionControl(state),
      { trustedLoopback: false, guiSessionIssuance }))!;
  });
  return { status: response.status, json: await response.json() };
}

const anthropicUpstream = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith("/api/oauth/profile")) return Response.json({ account: { email: "owner@example.test" }, organization: { uuid: "cbbef438-0000-4000-8000-00000000abcd", name: "Org" } });
  if (url.includes("/api/oauth/usage")) return Response.json({ cedar_ember: { eligible: true, at_limit: false, next_grant_id: GRANT, grants: [{
    id: GRANT, label: "Launch reset", resets_total: 1, resets_left: 1, starts_at: "2026-01-01T00:00:00Z", ends_at: "2999-01-01T00:00:00Z",
    clears: ["five_hour"], paused: false, usable_now: true, use_requires_limit: false, percent_used: { five_hour: 3 } }] } });
  if (url.includes("/reset_rate_limits")) { spends.push("claude"); return Response.json({ result: "reset", resets_left: 0, cleared: ["five_hour"] }); }
  throw new Error("unexpected Claude upstream");
}) as typeof fetch;

const REDEEMS = [
  ["claude", "/api/anthropic/reset-grants/consume", { accountId: "acct-1", grantId: GRANT, operationId: OP }, "reset"],
  ["codex", "/api/codex-auth/reset-credits/consume", { accountId: "pool-a" }, "reset"],
  ["grok", "/api/grok/reset-coupons/consume", { accountId: "xai-a", tokenId: COUPON.tokenId, operationId: OP }, "redeemed"],
] as const;

const READS = [
  ["claude", "/api/anthropic/reset-grants?accountId=acct-1"],
  ["codex", "/api/codex-auth/reset-credits?accountId=pool-a"],
  ["grok", "/api/grok/reset-coupons?accountId=xai-a"],
] as const;

describe("wildcard standalone pairing issues a human session on loopback", () => {
  for (const hostname of ["0.0.0.0", "::"]) {
    for (const origin of [ORIGIN, "http://localhost:" + PORT, "http://[::1]:" + PORT]) {
      test(hostname + " pairs " + origin, () => {
        const config = wildcard({ hostname });
        const session = pair(config, available(config), origin);
        expect(session).toMatchObject({ issuance: "pairing", serverOrigin: origin, browserOrigin: origin });
      });
    }
  }

  test.each(REDEEMS)("a paired browser redeems a %s reset through %s", async (kind, path, body, code) => {
    const config = wildcard(), state = available(config);
    const headers = sessionHeaders(pair(config, state));
    const redeemed = await call(config, state, LOCAL, "POST", path, headers, body);
    expect(redeemed.status, JSON.stringify(redeemed.json)).toBe(200);
    expect(redeemed.json.code).toBe(code);
    expect(spends).toEqual([kind]);
  });

  test("a code works once and only for the loopback name it was issued for", () => {
    const config = wildcard(), state = available(config);
    const { grant } = over(LOCAL, config, () => createGuiPairingGrant(ORIGIN, config, state));
    expect(exchange(config, state, grant, LOCAL, "http://localhost:" + PORT)).toBeNull();
    expect(exchange(config, state, grant)).toMatchObject({ issuance: "pairing" });
    expect(exchange(config, state, grant)).toBeNull();
  });

  test("a long-lived request keeps its session after its handler returns; another request does not inherit that", () => {
    const config = wildcard(), state = available(config), control = createManagementSessionControl(state);
    const headers = { Host: new URL(ORIGIN).host, ...sessionHeaders(pair(config, state)) };
    const stream = new Request(ORIGIN + "/api/oauth/accounts/events", { headers });
    expect(over(LOCAL, config, () => requireManagementAuth(stream, state, config))).toBeNull();
    expect(control.isCurrent(stream, config), "rechecked from a timer").toBe(true);
    expect(control.isCurrent(new Request(stream.url, { headers }), config)).toBe(false);
    expect(over({ peer: "192.0.2.3" }, config, () => control.isCurrent(new Request(stream.url, { headers }), config))).toBe(false);
  });
});

describe("wildcard standalone pairing stays on loopback", () => {
  test.each(REMOTE_WIRES)("%s cannot mint, exchange or use a pairing", async (_name, wire) => {
    const config = wildcard(), state = available(config);
    expect(() => over(wire, config, () => createGuiPairingGrant(ORIGIN, config, state))).toThrow();
    expect(state.pairingGrants.size).toBe(0);

    const { grant } = over(LOCAL, config, () => createGuiPairingGrant(ORIGIN, config, state));
    expect(exchange(config, state, grant, wire)).toBeNull();
    expect(state.pairingGrants.size, "a refused peer does not burn the operator's code").toBe(1);

    const headers = sessionHeaders(pair(config, state));
    for (const [, path, body] of REDEEMS) {
      expect((await call(config, state, wire, "POST", path, headers, body)).status, path).toBe(401);
    }
    expect(spends).toEqual([]);
    // Refusing the replay leaves the operator's own session working.
    expect((await call(config, state, LOCAL, "GET", READS[2][1], headers)).json.sessionCanSpend).toBe(true);
  });

  test("a loopback address declared as the reverse proxy is not a local peer", () => {
    const config = wildcard({ dashboardTrustedProxy: { origin: "https://ocx.example.test", proxyAddresses: ["127.0.0.1"] } });
    expect(() => over(LOCAL, config, () => createGuiPairingGrant(ORIGIN, config, available(config)))).toThrow();
  });

  test("a caller outside a recorded request is refused", () => {
    const config = wildcard();
    expect(() => createGuiPairingGrant(ORIGIN, config, available(config))).toThrow();
  });

  test("remote, TLS, other-port and look-alike origins are refused", () => {
    for (const origin of ["http://192.0.2.10:" + PORT, "http://server.example.test:" + PORT, "https://127.0.0.1:" + PORT,
      "http://127.0.0.1:10101", "http://127.0.0.1", "http://127.0.0.2:" + PORT, "http://0.0.0.0:" + PORT,
      "http://localhost.:" + PORT, "http://localhost.example.test:" + PORT, ORIGIN + "/"]) {
      const config = wildcard({ corsAllowOrigins: [origin], hub: { managementPublicOrigin: origin } }), state = available(config);
      expect(() => over(LOCAL, config, () => createGuiPairingGrant(origin, config, state)), origin).toThrow();
    }
  });

  test("a specific address, a localhost bind and other roles gain nothing", () => {
    for (const over_ of [{ hostname: "192.0.2.10" }, { hostname: "localhost" }, { runtimeRole: "client" as const }]) {
      const config = wildcard(over_);
      expect(() => over(LOCAL, config, () => createGuiPairingGrant(ORIGIN, config, available(config))), JSON.stringify(over_)).toThrow();
    }
  });

  test("the browser still gets no automatic session on a wildcard bind", () => {
    const config = wildcard();
    const req = new Request(ORIGIN + "/opencodex-session", { headers: { Host: new URL(ORIGIN).host, Origin: ORIGIN } });
    expect(over(LOCAL, config, () => issueGuiSession(req, config, available(config)))).toBeNull();
  });
});

describe("other sign-ins on a wildcard bind", () => {
  async function remembered(config: OcxConfig, state: Available): Promise<Record<string, string>> {
    const enroll = new ManagementRequest(ORIGIN + "/api/session/remember", { method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": USER_AGENT, "X-OpenCodex-API-Key": state.token } });
    const response = await over(LOCAL, config, async () => (await handleManagementAPI(enroll, new URL(enroll.url), config, {},
      managementPrincipal(enroll, state, config)!, createManagementSessionControl(state), { trustedLoopback: false,
        guiSessionIssuance: managementSessionIssuance(enroll, state) }))!);
    expect(response.status).toBe(200);
    const { session } = await response.json() as { session: Session };
    expect(session.issuance).toBe("remembered-admin");
    return { ...sessionHeaders(session), "User-Agent": USER_AGENT, Cookie: response.headers.get("Set-Cookie")!.split(";")[0]! };
  }

  test.each(REDEEMS)("the admin token and a remembered device cannot redeem a %s reset", async (_kind, path, body) => {
    const config = wildcard(), state = available(config);
    for (const credentials of [{ "X-OpenCodex-API-Key": state.token }, await remembered(config, state)]) {
      const refused = await call(config, state, LOCAL, "POST", path, credentials, body);
      expect(refused.status).toBe(403);
      expect(refused.json.error.code).toBe("session_required");
    }
    expect(spends).toEqual([]);
  });

  test.each(READS)("the %s read says how this browser can get a session that redeems", async (_kind, path) => {
    const config = wildcard(), state = available(config), admin = { "X-OpenCodex-API-Key": state.token };
    const read = async (wire: Wire, origin = ORIGIN, cfg = config, credentials: Record<string, string> = admin) =>
      (await call(cfg, state, wire, "GET", path, credentials, undefined, origin)).json;
    expect(await read(LOCAL)).toMatchObject({ sessionCanSpend: false, sessionPairing: { state: "here", origin: ORIGIN } });
    expect(await read(LOCAL, "http://localhost:" + PORT)).toMatchObject({ sessionPairing: { state: "here", origin: "http://localhost:" + PORT } });
    expect(await read({ peer: "192.0.2.3" }, "http://192.0.2.10:" + PORT)).toMatchObject({ sessionPairing: { state: "open", origin: ORIGIN } });
    expect(await read({ peer: "172.17.0.1" })).toMatchObject({ sessionCanSpend: false, sessionPairing: { state: "not-local", origin: ORIGIN } });
    expect(await read(LOCAL, "http://192.0.2.10:" + PORT, wildcard({ hostname: "192.0.2.10" })))
      .toMatchObject({ sessionCanSpend: false, sessionPairing: { state: "unavailable", origin: null } });
    const moved = await call(config, state, LOCAL, "GET", path, admin, undefined, ORIGIN, { liveListenPort: () => 10200 });
    expect(moved.json, "ocx gui pair refuses a proxy off its configured port").toMatchObject({ sessionPairing: { state: "unavailable" } });
    const paired = await read(LOCAL, ORIGIN, config, sessionHeaders(pair(config, state)));
    expect(paired.sessionCanSpend).toBe(true);
    expect(paired).not.toHaveProperty("sessionPairing");
  });
});

describe("the reset reads advise only what the server accepts", () => {
  const PUBLIC = "https://hub.example.test";
  const hub = (over_: Partial<OcxConfig> = {}): OcxConfig => wildcard({ runtimeRole: "hub", hub: { managementPublicOrigin: PUBLIC }, ...over_ });
  const advice = (config: OcxConfig, server: string, page?: string, livePort?: number) => over(LOCAL, config, () => resetSessionCapability({
    req: new Request(server + "/api/grok/reset-coupons", { headers: { Host: new URL(server).host, ...(page ? { "X-OpenCodex-GUI-Origin": page } : {}) } }),
    config, principal: "admin-token", guiSessionIssuance: null, deps: livePort === undefined ? {} : { liveListenPort: () => livePort },
  }));
  /** Mint for the advised page and redeem it against the server the page talks to, as the browser would. */
  const redeems = (config: OcxConfig, server: string, page: string) => {
    const state = available(config), { grant } = createGuiPairingGrant(page, config, state);
    const req = new Request(server + "/opencodex-session", { method: "POST", headers: { Host: new URL(server).host, Origin: page } });
    const session = consumeGuiPairingGrant(req, { grant }, config, state);
    return session !== null && !("allowed" in session);
  };

  test("a hub page on the public origin pairs in place", () => {
    expect(advice(hub(), PUBLIC)).toEqual({ sessionCanSpend: false, sessionPairing: { state: "here", origin: PUBLIC } });
    expect(redeems(hub(), PUBLIC, PUBLIC)).toBe(true);
  });

  test("an allowed dashboard served elsewhere pairs in place when it talks to the public origin", () => {
    const config = hub({ corsAllowOrigins: [ORIGIN] });
    expect(advice(config, PUBLIC, ORIGIN)).toMatchObject({ sessionPairing: { state: "here", origin: ORIGIN } });
    expect(redeems(config, PUBLIC, ORIGIN)).toBe(true);
  });

  test("a hub opened on an allowed localhost alias is sent to the public origin, because redemption refuses the alias", () => {
    const alias = "http://localhost:" + PORT, config = hub({ corsAllowOrigins: [alias] });
    expect(redeems(config, alias, alias)).toBe(false);
    expect(advice(config, alias)).toMatchObject({ sessionPairing: { state: "open", origin: PUBLIC } });
  });

  test("a hub whose public origin is remote plaintext, or missing, advises nothing", () => {
    const plain = "http://hub.example.test:" + PORT;
    const config = hub({ hub: { managementPublicOrigin: plain } });
    expect(redeems(config, plain, plain)).toBe(false);
    for (const cfg of [config, hub({ hub: {} })]) {
      expect(advice(cfg, plain)).toMatchObject({ sessionPairing: { state: "unavailable", origin: null } });
    }
  });

  test("a standalone proxy off its configured port, and a connected client, advise nothing", () => {
    expect(advice(wildcard(), ORIGIN, undefined, PORT)).toMatchObject({ sessionPairing: { state: "here" } });
    expect(advice(wildcard(), ORIGIN, undefined, 10200)).toMatchObject({ sessionPairing: { state: "unavailable" } });
    expect(advice(wildcard({ hostname: "127.0.0.1" }), ORIGIN, undefined, 10200)).toMatchObject({ sessionPairing: { state: "unavailable" } });
    expect(advice(wildcard({ runtimeRole: "client" }), ORIGIN)).toMatchObject({ sessionPairing: { state: "unavailable" } });
  });

  test("a dashboard served elsewhere is sent to the standalone proxy's own page, because redemption refuses the other page", () => {
    const page = "http://localhost:5173";
    for (const config of [wildcard({ corsAllowOrigins: [page] }), wildcard({ hostname: "127.0.0.1", corsAllowOrigins: [page] })]) {
      expect(() => over(LOCAL, config, () => redeems(config, ORIGIN, page))).toThrow();
      expect(advice(config, ORIGIN, page)).toMatchObject({ sessionPairing: { state: "open", origin: ORIGIN } });
      expect(advice(config, ORIGIN, ORIGIN)).toMatchObject({ sessionPairing: { state: "here", origin: ORIGIN } });
    }
  });

  test("an IPv6 browser gets no pairing advice when the address the CLI uses is declared as a proxy", () => {
    const config = wildcard({ hostname: "::", dashboardTrustedProxy: { origin: "https://ocx.example.test", proxyAddresses: ["127.0.0.1"] } });
    const server = "http://[::1]:" + PORT;
    expect(over({ peer: "::1" }, config, () => resetSessionCapability({
      req: new Request(server + "/api/grok/reset-coupons", { headers: { Host: new URL(server).host } }),
      config, principal: "admin-token", guiSessionIssuance: null, deps: {},
    }))).toMatchObject({ sessionPairing: { state: "unavailable", origin: null } });
  });
});
