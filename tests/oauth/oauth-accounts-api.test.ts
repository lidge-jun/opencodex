import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { managementFetch as fetch } from "../helpers/management-auth";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { gatherRoutedModels as gatherRoutedModelsDirect } from "../../src/codex/catalog";
import { clearModelCache, getStaleCached, setCached } from "../../src/codex/model-cache";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";
import { getAccountSet } from "../../src/oauth/store";
import { getValidAccessSnapshotForAccount } from "../../src/oauth";
import { ACCOUNT_IMPORT_DEADLINE_MS, ACCOUNT_IMPORT_MAX_BYTES, ACCOUNT_IMPORT_MAX_REQUEST_BYTES } from "../../src/oauth/account-import/types";
import { handleOauthAccountRoutes } from "../../src/server/management/oauth-account-routes";
import { createManagementSessionControl, managementPrincipal, requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import { handleSessionRoutes } from "../../src/server/management/session-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { publishAccountSelection } from "../../src/lib/account-selection-events";
import {
  createLocalManagementReadCapability, LOCAL_MANAGEMENT_CAPABILITY_TTL_MS,
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER, LOCAL_MANAGEMENT_CAPABILITY_HEADER,
  LOCAL_MANAGEMENT_EXPECTED_PID_HEADER, LOCAL_MANAGEMENT_NONCE_HEADER,
} from "../../src/lib/local-management-capability";

function selectionSessionFixture() {
  const origin = "http://127.0.0.1:10100";
  const token = "ocx_session_selection_liveness_test";
  const state: Extract<ManagementAuthState, { available: true }> = {
    available: true, token: "ocx_admin_selection_test", source: "environment",
    sessions: new Map([[token, {
      serverOrigin: origin, browserOrigin: origin, csrfToken: "selection-csrf",
      expiresAt: Date.now() + 60_000, issuance: "loopback",
    }]]), pairingGrants: new Map(),
  };
  const req = new Request(`${origin}/api/accounts/events`, { headers: {
    Host: "127.0.0.1:10100", Origin: origin, "x-opencodex-gui-origin": origin,
    "x-opencodex-api-key": token, "x-opencodex-csrf-token": "selection-csrf",
  } });
  const ctx: ManagementContext = {
    req, url: new URL(req.url), config: baseConfig(), deps: {}, version: "test",
    principal: "gui-session", sessionControl: createManagementSessionControl(state),
    convergeCodexCatalog: async () => ({ status: "failed", reason: "disk" }),
    syncClaudeAgentDefsBestEffort: async () => {},
  };
  // Cache this Request's original admission: subsequent stream checks must ignore it.
  expect(requireManagementAuth(req, state, ctx.config)).toBeNull();
  return { ctx, state, token };
}

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
const originalFetch = globalThis.fetch;

const gatherRoutedModels: typeof gatherRoutedModelsDirect = config =>
  gatherRoutedModelsDirect(withStubbedProviderFetch(config));

function baseConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "anthropic",
    providers: {
      anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
    },
  } as OcxConfig;
}

function writeAccounts(): void {
  writeFileSync(join(testDir, "auth.json"), JSON.stringify({
    anthropic: {
      activeAccountId: "aaaa1111",
      accounts: [
        { id: "aaaa1111", credential: { access: "t1", refresh: "r1", expires: 9999999999999, email: "first@example.com", accountId: "acct-1", source: "oauth" } },
        { id: "bbbb2222", credential: { access: "t2", refresh: "r2", expires: 9999999999999, email: "second@example.com", accountId: "acct-2", source: "oauth" } },
      ],
    },
  }), { mode: 0o600 });
}

function enableGoogleAntigravityAccounts(configureProvider = true): void {
  const config = baseConfig();
  if (configureProvider) {
    config.providers["google-antigravity"] = {
      adapter: "openai-chat",
      baseUrl: "https://cloudcode-pa.googleapis.com",
      authMode: "oauth",
    } as OcxConfig["providers"][string];
  }
  saveConfig(config);

  const authPath = join(testDir, "auth.json");
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
  auth["google-antigravity"] = {
    activeAccountId: "ga111111",
    accounts: [
      { id: "ga111111", credential: { access: "antigravity-1", refresh: "refresh-1", expires: 9999999999999, email: "first@example.test", accountId: "ga-account-1", projectId: "project-1" } },
      { id: "ga222222", credential: { access: "antigravity-2", refresh: "refresh-2", expires: 9999999999999, email: "second@example.test", accountId: "ga-account-2", projectId: "project-2" } },
    ],
  };
  writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-oauth-accounts-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-oauth-accounts-"));
  process.env.OPENCODEX_HOME = testDir;
  saveConfig(baseConfig());
  writeAccounts();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("google-antigravity");
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

describe("multiauth accounts API", () => {
  test("selection events require management authentication", async () => {
    const server = startServer(0);
    try {
      const response = await originalFetch(new URL("/api/accounts/events", server.url));
      expect(response.status).toBe(401);
      await response.body?.cancel();
    } finally { await server.stop(true); }
  });

  test("selection event streams bound subscribers and release cancelled connections", async () => {
    const { accountSelectionStream } = await import("../../src/server/management/account-selection-stream");
    const streams: Response[] = [];
    try {
      for (let i = 0; i < 64; i++) {
        const response = accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => true);
        expect(response.status).toBe(200);
        streams.push(response);
      }
      expect(accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => true).status).toBe(429);
    } finally {
      await Promise.all(streams.map(response => response.body!.cancel()));
    }
    const response = accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => true);
    expect(response.status).toBe(200);
    await response.body!.cancel();
  });

  test("selection event route denies admission without a current session validator", async () => {
    const { ctx } = selectionSessionFixture();
    const response = await handleOauthAccountRoutes({ ...ctx, sessionControl: undefined });
    try { expect(response?.status).toBe(401); }
    finally { await response?.body?.cancel(); }
  });

  test.each(["false", "throw"] as const)("selection stream denies an initial validator result of %s", async result => {
    const { accountSelectionStream } = await import("../../src/server/management/account-selection-stream");
    const response = accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => {
      if (result === "throw") throw new Error("validator unavailable");
      return false;
    });
    try { expect(response.status).toBe(401); }
    finally { await response.body?.cancel(); }
  });

  test.each(["logout", "expiry"] as const)("selection stream stops publishing after GUI %s despite cached request admission", async change => {
    const { ctx, state, token } = selectionSessionFixture();
    const response = await handleOauthAccountRoutes(ctx);
    expect(response?.status).toBe(200);
    const reader = response!.body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
      if (change === "logout") {
        const req = new Request(new URL("/api/session/logout", ctx.req.url), { method: "POST", headers: ctx.req.headers });
        expect(requireManagementAuth(req, state, ctx.config)).toBeNull();
        expect(handleSessionRoutes({ ...ctx, req, url: new URL(req.url) })?.status).toBe(200);
      } else {
        state.sessions.get(token)!.expiresAt = Date.now() - 1;
      }
      expect(requireManagementAuth(ctx.req, state, ctx.config)).toBeNull(); // Deliberately memoized.
      const pending = reader.read();
      publishAccountSelection("private-provider", "oauth");
      // Nothing was queued before revocation, so the stream closes quietly instead of
      // erroring; the pending read resolves done and the post-revocation frame is never sent.
      await expect(pending).resolves.toMatchObject({ done: true });
    } finally { await reader.cancel().catch(() => undefined); }
  });

  test("selection heartbeat revalidates expiry without extending a remote session", async () => {
    const { ctx, state, token } = selectionSessionFixture();
    const session = state.sessions.get(token)!;
    session.issuance = "pairing";
    const expiresAt = session.expiresAt;
    const interval = spyOn(globalThis, "setInterval");
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await handleOauthAccountRoutes(ctx);
      reader = response!.body!.getReader();
      await reader.read();
      const tick = interval.mock.calls.find(call => call[1] === 15_000)?.[0];
      if (typeof tick !== "function") throw new Error("selection heartbeat not registered");
      tick();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(": heartbeat");
      expect(session.expiresAt).toBe(expiresAt);
      session.expiresAt = Date.now() - 1;
      const pending = reader.read();
      tick();
      await expect(pending).resolves.toMatchObject({ done: true });
    } finally {
      await reader?.cancel().catch(() => undefined);
      interval.mockRestore();
    }
  });

  test("selection stream discards frames queued before revocation instead of draining them", async () => {
    const { ctx, state, token } = selectionSessionFixture();
    const interval = spyOn(globalThis, "setInterval");
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await handleOauthAccountRoutes(ctx);
      expect(response?.status).toBe(200);
      reader = response!.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
      // No pending read: this event stays queued in the controller when the session expires.
      publishAccountSelection("queued-provider", "oauth");
      state.sessions.get(token)!.expiresAt = Date.now() - 1;
      const tick = interval.mock.calls.find(call => call[1] === 15_000)?.[0];
      if (typeof tick !== "function") throw new Error("selection heartbeat not registered");
      tick();
      // A non-empty queue still takes the error path: the queued frame is discarded and the
      // revoked consumer rejects instead of ever draining it.
      await expect(reader.read()).rejects.toMatchObject({ name: "NotAllowedError" });
    } finally {
      await reader?.cancel().catch(() => undefined);
      interval.mockRestore();
    }
  });

  test("management session liveness rereads revoked sessions and the current admin token", () => {
    const { ctx, state, token } = selectionSessionFixture();
    const control = ctx.sessionControl!;
    expect(control.isCurrent(ctx.req, ctx.config)).toBe(true);
    expect(control.revokeCurrent(ctx.req)).toBe(true);
    expect(control.isCurrent(ctx.req, ctx.config)).toBe(false);
    expect(state.sessions.has(token)).toBe(false);
    const adminReq = new Request(ctx.req.url, { headers: { "x-opencodex-api-key": state.token } });
    expect(requireManagementAuth(adminReq, state, ctx.config)).toBeNull();
    expect(control.isCurrent(adminReq, ctx.config)).toBe(true);
    state.token = "ocx_admin_rotated_selection_test";
    expect(control.isCurrent(adminReq, ctx.config)).toBe(false);
    expect(createManagementSessionControl({ available: false, reason: "test" }).isCurrent(adminReq, ctx.config)).toBe(false);
  });

  test("selection events notify only after the new active account is committed", async () => {
    const server = startServer(0);
    const abort = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(new URL("/api/accounts/events", server.url), { signal: abort.signal });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      reader = response.body!.getReader();
      const ready = new TextDecoder().decode((await reader.read()).value);
      expect(ready).toContain("event: ready");
      const eventRead = reader.read();
      const selected = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "bbbb2222" }),
      });
      expect(selected.status).toBe(200);
      const notification = new TextDecoder().decode((await eventRead).value);
      expect(notification).toContain("event: account-selection");
      expect(notification).toContain('"provider":"anthropic"');
      expect(notification).not.toContain("bbbb2222");
      expect(notification).not.toContain("t2");
      expect(getAccountSet("anthropic")?.activeAccountId).toBe("bbbb2222");
    } finally {
      await reader?.cancel();
      abort.abort();
      await server.stop(true);
    }
  });

  test("GET lists masked accounts with active flag", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { activeAccountId: string; accounts: Array<{ id: string; email?: string; active: boolean }> };
      expect(body.activeAccountId).toBe("aaaa1111");
      expect(body.accounts.length).toBe(2);
      const emails = body.accounts.map(a => a.email ?? "");
      expect(emails.some(e => e.includes("first@example.com"))).toBe(false); // masked
      expect(body.accounts.find(a => a.id === "aaaa1111")?.active).toBe(true);
      const raw = JSON.stringify(body);
      expect(raw.includes("t1")).toBe(false); // no tokens
    } finally {
      await server.stop(true);
    }
  });

  test.each(["local-read-capability", "gui-session", "admin-token"] as const)(
    "GET projects the Anthropic organization name according to the %s principal", async principal => {
      const path = "/api/oauth/accounts?provider=anthropic";
      const { ctx, state } = selectionSessionFixture();
      const url = new URL(path, ctx.req.url);
      const headers = new Headers(ctx.req.headers);
      if (principal === "admin-token") headers.set("x-opencodex-api-key", state.token);
      const local = { attestationSecret: "D".repeat(43), pid: process.pid, port: Number(url.port) };
      if (principal === "local-read-capability") {
        headers.delete("x-opencodex-api-key");
        const nonce = randomBytes(32).toString("base64url");
        const expiresAt = Date.now() + LOCAL_MANAGEMENT_CAPABILITY_TTL_MS;
        const capability = createLocalManagementReadCapability(local.attestationSecret, nonce, "GET", path, local.pid, local.port, expiresAt);
        expect(capability).not.toBeNull();
        headers.set(LOCAL_MANAGEMENT_CAPABILITY_HEADER, capability!);
        headers.set(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER, String(expiresAt));
        headers.set(LOCAL_MANAGEMENT_EXPECTED_PID_HEADER, String(local.pid));
        headers.set(LOCAL_MANAGEMENT_NONCE_HEADER, nonce);
      }
      const req = new Request(url, { headers });
      const admitted = managementPrincipal(req, state, ctx.config, local);
      expect(admitted).toBe(principal);
      const authPath = join(testDir, "auth.json");
      const auth = JSON.parse(readFileSync(authPath, "utf8"));
      auth.anthropic.accounts[0].credential.organizationName = "Synthetic Workspace";
      writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
      const response = await handleOauthAccountRoutes({ ...ctx, req, url, principal: admitted ?? undefined });
      expect(response?.status).toBe(200);
      const body = await response!.json() as { accounts: Array<{ id: string; organizationName?: string }> };
      const row = body.accounts.find(account => account.id === "aaaa1111");
      expect(row).toBeDefined();
      if (principal === "local-read-capability") expect(row).not.toHaveProperty("organizationName");
      else expect(row?.organizationName).toBe("Synthetic Workspace");
    },
  );

  test("GET keeps the account label masked by default and keeps maskedLabel masked", async () => {
    saveConfig({ ...baseConfig(), privacy: { maskEmails: "false" } } as unknown as OcxConfig);
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { accounts: Array<{ id: string; accountLabel?: string; maskedLabel?: string }> };
      const first = body.accounts.find(account => account.id === "aaaa1111");
      expect(first?.accountLabel).toBe("f***t@example.com");
      expect(first?.maskedLabel).toBe("f***t@example.com");
      expect(JSON.stringify(body).includes("first@example.com")).toBe(false);
    } finally { await server.stop(true); }
  });

  test("GET shows the raw account label when email masking is disabled (#8286)", async () => {
    saveConfig({ ...baseConfig(), privacy: { maskEmails: false } });
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { accounts: Array<{ id: string; email?: string; accountLabel?: string; maskedLabel?: string }> };
      const first = body.accounts.find(account => account.id === "aaaa1111");
      expect(first?.email).toBe("first@example.com");
      expect(first?.accountLabel).toBe("first@example.com");
      // The tray-facing masked label keeps its contract regardless of the flag.
      expect(first?.maskedLabel).toBe("f***t@example.com");
      expect(first?.maskedLabel).not.toBe(first?.email);
    } finally { await server.stop(true); }
  });

  test("GET omits identity labels for malformed and absent stored emails", async () => {
    const authPath = join(testDir, "auth.json");
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    auth.anthropic.accounts[0].credential.email = "not-an-email";
    delete auth.anthropic.accounts[1].credential.email;
    writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      const body = await res.json() as { accounts: Array<{ accountLabel?: string; maskedLabel?: string }> };
      expect(body.accounts.map(account => account.maskedLabel)).toEqual([undefined, undefined]);
      expect(body.accounts.map(account => account.accountLabel)).toEqual([undefined, undefined]);
    } finally { await server.stop(true); }
  });

  test("GET includes projected health with redacted healthSummary", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        accounts: Array<{
          id: string;
          health?: { status: string };
          healthLabel?: string;
          healthSummary?: string;
          healthAction?: string;
        }>;
      };
      expect(body.accounts.length).toBe(2);
      for (const account of body.accounts) {
        expect(account.health).toBeDefined();
        expect(account.health?.status).toBeTruthy();
        expect(typeof account.healthLabel).toBe("string");
        expect(account.healthLabel!.length).toBeGreaterThan(0);
        expect(typeof account.healthSummary).toBe("string");
        expect(account.healthSummary!.includes(account.id)).toBe(false);
        expect(account.healthSummary!).toMatch(/account-…/);
      }
      const healthy = body.accounts.find(a => a.id === "aaaa1111");
      expect(healthy?.health?.status).toBe("healthy");
      expect(healthy?.healthLabel).toBe("Healthy");
    } finally {
      await server.stop(true);
    }
  });

  test("GET projects needsReauth health with action and redacted summary", async () => {
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({
      anthropic: {
        activeAccountId: "aaaa1111",
        accounts: [
          {
            id: "aaaa1111",
            needsReauth: true,
            credential: {
              access: "t1",
              refresh: "r1",
              expires: 9999999999999,
              email: "first@example.com",
              accountId: "acct-1",
            },
          },
        ],
      },
    }), { mode: 0o600 });

    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        accounts: Array<{
          id: string;
          health?: { status: string; reason?: string };
          healthLabel?: string;
          healthSummary?: string;
          healthAction?: string;
        }>;
      };
      const account = body.accounts[0]!;
      expect(account.health?.status).toBe("reauth_required");
      expect(account.healthLabel).toMatch(/Reauthentication|Refresh/);
      expect(account.healthSummary).toMatch(/account-…/);
      expect(account.healthSummary).not.toContain("aaaa1111");
      expect(account.healthSummary).not.toContain("first@example.com");
      expect(account.healthAction).toContain("ocx login anthropic");
    } finally {
      await server.stop(true);
    }
  });

  test("GET reports an explicit null plan for an Anthropic account", async () => {
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({
      anthropic: {
        activeAccountId: "aaaa1111",
        accounts: [
          {
            id: "aaaa1111",
            credential: {
              access: "t1",
              refresh: "r1",
              expires: 9999999999999,
              email: "first@example.com",
              accountId: "acct-1",
            },
          },
        ],
      },
    }), { mode: 0o600 });

    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { accounts: Array<{ id: string; plan?: string | null }> };
      const account = body.accounts[0]!;

      // The key must be PRESENT and null, not omitted. A consumer weighting a pool by seat size
      // has to tell "this version looked and upstream did not say" apart from "this proxy is too
      // old to report a tier"; omitting the key collapses those and invites assuming a tier
      // (#3777). Anthropic's usage endpoint carries no subscription field, so null is the only
      // truthful answer available today.
      expect("plan" in account).toBe(true);
      expect(account.plan).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("PUT active switches; unknown account 404; unknown provider 400", async () => {
    const server = startServer(0);
    try {
      const ok = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "bbbb2222" }),
      });
      expect(ok.status).toBe(200);
      const after = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url)).then(r => r.json()) as { activeAccountId: string };
      expect(after.activeAccountId).toBe("bbbb2222");

      const missing = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "nope" }),
      });
      expect(missing.status).toBe(404);

      const badProvider = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "not-a-provider", accountId: "x" }),
      });
      expect(badProvider.status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });

  test("generic OAuth pause persists, moves active selection when possible, and permits pausing every account", async () => {
    enableGoogleAntigravityAccounts();
    const server = startServer(0);
    try {
      const pause = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga111111", paused: true }),
      });
      expect(pause.status).toBe(200);
      expect(await pause.json()).toMatchObject({ ok: true, paused: true, activeAccountId: "ga222222" });
      expect(getAccountSet("google-antigravity")?.accounts.find(account => account.id === "ga111111")?.paused).toBe(true);

      const listed = await fetch(new URL("/api/oauth/accounts?provider=google-antigravity", server.url));
      const rows = await listed.json() as { accounts: Array<{ id: string; paused?: boolean }> };
      expect(rows.accounts.find(account => account.id === "ga111111")?.paused).toBe(true);
      expect(rows.accounts.find(account => account.id === "ga222222")?.paused).toBe(false);

      const selectingPaused = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga111111" }),
      });
      expect(selectingPaused.status).toBe(409);

      const pauseLast = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga222222", paused: true }),
      });
      expect(pauseLast.status).toBe(200);
      expect(getAccountSet("google-antigravity")?.activeAccountId).toBe("ga222222");
      expect(getAccountSet("google-antigravity")?.accounts.find(account => account.id === "ga222222")?.paused).toBe(true);
      await expect(getValidAccessSnapshotForAccount("google-antigravity", "ga222222")).rejects.toThrow();

      const resume = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga111111", paused: false }),
      });
      expect(resume.status).toBe(200);
      expect(getAccountSet("google-antigravity")?.accounts.find(account => account.id === "ga111111")?.paused).toBeUndefined();

      const resumeLast = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga222222", paused: false }),
      });
      expect(resumeLast.status).toBe(200);
      expect(getAccountSet("google-antigravity")?.accounts.find(account => account.id === "ga222222")?.paused).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("generic OAuth account thresholds persist, expose effective/default values and validate identity", async () => {
    enableGoogleAntigravityAccounts(true);
    const server = startServer(0);
    try {
      const put = (body: unknown) => fetch(new URL("/api/oauth/accounts/auto-switch", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const saved = await put({ provider: "google-antigravity", accountId: "ga111111", threshold: 65 });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        ok: true, provider: "google-antigravity", accountId: "ga111111",
        autoSwitchThresholdOverride: 65, effectiveAutoSwitchThreshold: 65, autoSwitchThreshold: 80,
      });
      const listed = await (await fetch(new URL("/api/oauth/accounts?provider=google-antigravity", server.url))).json() as {
        accounts: Array<Record<string, unknown>>;
      };
      expect(listed.accounts.find(row => row.id === "ga111111")).toMatchObject({
        autoSwitchThresholdOverride: 65, effectiveAutoSwitchThreshold: 65, autoSwitchThreshold: 80,
      });
      expect(listed.accounts.find(row => row.id === "ga222222")).toMatchObject({
        autoSwitchThresholdOverride: null, effectiveAutoSwitchThreshold: 80, autoSwitchThreshold: 80,
      });
      const pool = await fetch(new URL("/api/oauth/accounts/pool", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", autoSwitchThreshold: 90 }),
      });
      expect(pool.status).toBe(200);
      const inherited = await (await fetch(new URL("/api/oauth/accounts?provider=google-antigravity", server.url))).json() as {
        accounts: Array<Record<string, unknown>>;
      };
      expect(inherited.accounts.find(row => row.id === "ga222222")).toMatchObject({
        autoSwitchThresholdOverride: null, effectiveAutoSwitchThreshold: 90, autoSwitchThreshold: 90,
      });
      const cleared = await put({ provider: "google-antigravity", accountId: "ga111111", threshold: null });
      expect(await cleared.json()).toMatchObject({
        autoSwitchThresholdOverride: null, effectiveAutoSwitchThreshold: 90, autoSwitchThreshold: 90,
      });
      const auth = JSON.parse(readFileSync(join(testDir, "auth.json"), "utf8")) as {
        "google-antigravity": { accounts: Array<{ id: string; autoSwitchThresholdOverride?: unknown }> };
      };
      expect(auth["google-antigravity"].accounts.find(row => row.id === "ga111111"))
        .not.toHaveProperty("autoSwitchThresholdOverride");
      for (const threshold of [undefined, "50", -1, 101, 0.5, true, {}, []]) {
        expect((await put({ provider: "google-antigravity", accountId: "ga111111", threshold })).status).toBe(400);
      }
      expect((await put({ provider: "google-antigravity", accountId: "missing", threshold: 30 })).status).toBe(404);
      expect((await put({ provider: "deepseek", accountId: "ga111111", threshold: 30 })).status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });

  test("built-in generic OAuth pause works when the provider config row is absent", async () => {
    enableGoogleAntigravityAccounts(false);
    const server = startServer(0);
    try {
      const listed = await fetch(new URL("/api/oauth/accounts?provider=google-antigravity", server.url));
      expect(listed.status).toBe(200);
      const rows = await listed.json() as { accounts: Array<{ id: string; paused?: boolean }> };
      expect(rows.accounts.find(account => account.id === "ga111111")?.paused).toBe(false);

      const paused = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga111111", paused: true }),
      });
      expect(paused.status).toBe(200);
      expect(await paused.json()).toMatchObject({ ok: true, paused: true });
      expect(getAccountSet("google-antigravity")?.accounts.find(account => account.id === "ga111111")?.paused).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("Anthropic pause validates input, persists resume and never alters credentials", async () => {
    const before = getAccountSet("anthropic")!;
    const server = startServer(0);
    const pause = (accountId: string, paused: unknown) => fetch(new URL("/api/oauth/accounts/pause", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "anthropic", accountId, paused }),
    });
    try {
      expect((await pause("aaaa1111", "true")).status).toBe(400);
      expect((await pause("missing", true)).status).toBe(404);
      expect(getAccountSet("anthropic")).toEqual(before);
      expect((await pause("aaaa1111", true)).status).toBe(200);
      expect((await pause("bbbb2222", true)).status).toBe(200);
      const disk = JSON.parse(readFileSync(join(testDir, "auth.json"), "utf8"));
      expect(disk.anthropic.accounts.every((row: { paused: boolean }) => row.paused)).toBe(true);
      const resumed = await pause("aaaa1111", false);
      expect(await resumed.json()).toMatchObject({ paused: false, activeAccountId: "aaaa1111", activeAccountChanged: true });
      const after = getAccountSet("anthropic")!;
      expect(after.accounts.map(row => row.credential)).toEqual(before.accounts.map(row => row.credential));
      expect(after.accounts.find(row => row.id === "aaaa1111")?.paused).toBeUndefined();
      const serialized = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url)).then(response => response.text());
      expect(serialized).not.toContain('"access"');
      expect(serialized).not.toContain('"refresh"');
    } finally { await server.stop(true); }
  });

  test("pause API supports Anthropic but rejects a generic OAuth account behind an API-key route", async () => {
    enableGoogleAntigravityAccounts();
    const keyRouteConfig = baseConfig();
    keyRouteConfig.providers["google-antigravity"] = {
      adapter: "openai-chat", baseUrl: "https://cloudcode-pa.googleapis.com", authMode: "key",
    } as OcxConfig["providers"][string];
    saveConfig(keyRouteConfig);
    const server = startServer(0);
    try {
      const anthropicPause = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "aaaa1111", paused: true }),
      });
      expect(anthropicPause.status).toBe(200);
      expect(await anthropicPause.json()).toMatchObject({ paused: true, activeAccountId: "bbbb2222" });
      const listed = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      const rows = await listed.json() as { accounts: Array<{ id: string; paused: boolean }> };
      expect(rows.accounts.find(row => row.id === "aaaa1111")?.paused).toBe(true);
      expect(rows.accounts.find(row => row.id === "bbbb2222")?.paused).toBe(false);

      const keyRoutePause = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "ga111111", paused: true }),
      });
      expect(keyRoutePause.status).toBe(400);
      expect(getAccountSet("google-antigravity")?.accounts.find(account => account.id === "ga111111")?.paused).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("POST Cockpit import admits only the exact provider, format, and array document", async () => {
    const server = startServer(0);
    try {
      for (const [body, code] of [
        [{ provider: "openai", format: "cockpit-tools", document: [] }, "unsupported_provider"],
        [{ provider: "unknown", format: "cockpit-tools", document: [] }, "unsupported_provider"],
        [{ provider: "google-antigravity", acknowledgeAntigravityRisk: true, format: "unknown", document: [] }, "unsupported_format"],
        [{ provider: "google-antigravity", acknowledgeAntigravityRisk: true, format: "cockpit-tools", document: { accounts: [] } }, "invalid_document"],
        [{ provider: "google-antigravity", acknowledgeAntigravityRisk: true, format: "cockpit-tools", document: "not-an-array" }, "invalid_document"],
        [{ provider: "Google-Antigravity", format: "cockpit-tools", document: [] }, "unsupported_provider"],
        [{ provider: " google-antigravity ", format: "cockpit-tools", document: [] }, "unsupported_provider"],
        [{ provider: "google-antigravity", acknowledgeAntigravityRisk: true, format: "Cockpit-Tools", document: [] }, "unsupported_format"],
      ] as const) {
        const response = await fetch(new URL("/api/oauth/accounts/import", server.url), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ code });
      }
      const malformed = await fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({ code: "invalid_document" });
      expect(getAccountSet("google-antigravity")).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("POST Cockpit import deadline bounds a still-streaming body and returns import_cancelled", async () => {
    let bodyCancelled = false;
    const request = new Request("http://localhost/api/oauth/accounts/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"provider":"google-antigravity","acknowledgeAntigravityRisk":true,'));
        },
        cancel() { bodyCancelled = true; },
      }),
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
      originalSetTimeout(handler, timeout === ACCOUNT_IMPORT_DEADLINE_MS ? 0 : timeout, ...args)) as typeof setTimeout;
    try {
      const response = await handleOauthAccountRoutes({
        req: request,
        url: new URL(request.url),
        config: baseConfig(),
        deps: {},
        convergeCodexCatalog: async () => ({ status: "failed", reason: "disk" }),
        syncClaudeAgentDefsBestEffort: async () => {},
      });
      expect(response?.status).toBe(408);
      expect(await response?.json()).toEqual({ code: "import_cancelled" });
      expect(request.signal.aborted).toBe(false);
      expect(bodyCancelled).toBe(true);
      expect(getAccountSet("google-antigravity")).toBeNull();
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test("POST Cockpit import deadline returns 408 and reconciles caches after a partial commit", async () => {
    let secondValidationStarted!: () => void;
    const secondValidation = new Promise<void>(resolve => { secondValidationStarted = resolve; });
    let fireDeadline!: () => void;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? input.url : String(input);
      if (raw.includes("/api/")) return originalFetch(input, init);
      if (raw.includes("oauth2.googleapis.com/token")) {
        const refresh = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
        if (refresh === "second-refresh") {
          secondValidationStarted();
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            const rejectAbort = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
            if (signal?.aborted) rejectAbort();
            else signal?.addEventListener("abort", rejectAbort, { once: true });
          });
        }
        return Response.json({ access_token: `access-${refresh}`, expires_in: 3600 });
      }
      if (raw.includes("/oauth2/v2/userinfo")) return Response.json({ id: "google-subject-first", email: "first@example.com" });
      if (raw.includes(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "project-import" });
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = startServer(0);
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === ACCOUNT_IMPORT_DEADLINE_MS) {
        if (typeof handler !== "function") throw new TypeError("deadline handler must be callable");
        fireDeadline = () => handler(...args);
        return originalSetTimeout(() => {}, 60_000);
      }
      return originalSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout;
    try {
      setCached("google-antigravity", [{ provider: "google-antigravity", id: "stale-before-import" }]);
      const importing = fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google-antigravity",
          format: "cockpit-tools",
          acknowledgeAntigravityRisk: true,
          document: [
            { email: "first@example.com", refresh_token: "first-refresh" },
            { email: "second@example.com", refresh_token: "second-refresh" },
          ],
        }),
      });
      await secondValidation;
      fireDeadline();
      const response = await importing;
      expect(response.status).toBe(408);
      const responseText = await response.text();
      expect(responseText).not.toContain("first-refresh");
      expect(responseText).not.toContain("second-refresh");
      expect(JSON.parse(responseText)).toEqual({ code: "import_cancelled" });
      expect(getAccountSet("google-antigravity")?.accounts).toHaveLength(1);
      expect(getAccountSet("google-antigravity")?.accounts[0]?.credential.refresh).toBe("first-refresh");
      expect(getStaleCached("google-antigravity")).toBeNull();
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      await server.stop(true);
    }
  });

  test("POST Cockpit import validates live identity/project, atomically updates duplicates, and returns a secret-free DTO", async () => {
    const canary = "cockpit-api-canary-refresh-DO-NOT-LEAK";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? input.url : String(input);
      if (raw.includes("oauth2.googleapis.com/token")) {
        const refresh = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
        return Response.json({ access_token: `access-${refresh}`, expires_in: 3600 });
      }
      if (raw.includes("/oauth2/v2/userinfo")) return Response.json({ id: "google-subject-imported", email: "imported@example.com" });
      if (raw.includes(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "project-import" });
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = startServer(0);
    try {
      const send = (refreshToken: string) => fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google-antigravity",
          format: "cockpit-tools",
          acknowledgeAntigravityRisk: true,
          document: [{ email: "IMPORTED@example.com", refresh_token: refreshToken, tags: ["tag"], notes: "ignored" }],
        }),
      });

      const first = await send(canary);
      expect(first.status).toBe(200);
      const firstText = await first.text();
      expect(firstText).not.toContain(canary);
      expect(JSON.parse(firstText)).toEqual({
        totalCount: 1,
        importedCount: 1,
        updatedCount: 0,
        failedCount: 0,
        unsupportedCount: 0,
        results: [{ index: 0, status: "imported", code: "imported" }],
      });

      const second = await send("rotated-refresh-safe");
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({
        totalCount: 1,
        importedCount: 0,
        updatedCount: 1,
        failedCount: 0,
        unsupportedCount: 0,
        results: [{ index: 0, status: "updated", code: "updated" }],
      });

      const boundaryDocument = [{
        email: "imported@example.com",
        refresh_token: "boundary-refresh-safe",
        notes: "",
      }];
      const encoder = new TextEncoder();
      const emptyDocumentBytes = encoder.encode(JSON.stringify(boundaryDocument)).byteLength;
      boundaryDocument[0]!.notes = "x".repeat(ACCOUNT_IMPORT_MAX_BYTES - emptyDocumentBytes);
      const boundaryBody = JSON.stringify({
        provider: "google-antigravity",
        format: "cockpit-tools",
        acknowledgeAntigravityRisk: true,
        document: boundaryDocument,
      });
      expect(encoder.encode(JSON.stringify(boundaryDocument)).byteLength).toBe(ACCOUNT_IMPORT_MAX_BYTES);
      expect(encoder.encode(boundaryBody).byteLength).toBeGreaterThan(ACCOUNT_IMPORT_MAX_BYTES);
      expect(encoder.encode(boundaryBody).byteLength).toBeLessThanOrEqual(ACCOUNT_IMPORT_MAX_REQUEST_BYTES);
      const boundary = await fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: boundaryBody,
      });
      expect(boundary.status).toBe(200);
      expect(await boundary.json()).toMatchObject({ updatedCount: 1, failedCount: 0 });

      const set = getAccountSet("google-antigravity");
      expect(set?.accounts).toHaveLength(1);
      expect(set?.accounts[0]?.credential.refresh).toBe("boundary-refresh-safe");
      expect(set?.accounts[0]?.credential.projectId).toBe("project-import");
    } finally {
      await server.stop(true);
    }
  });

  test("POST Cockpit import never persists mismatched, rejected, missing-project, invalid, or oversized records", async () => {
    const canary = "cockpit-negative-canary-DO-NOT-LEAK";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? input.url : String(input);
      if (raw.includes("oauth2.googleapis.com/token")) {
        const refresh = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
        if (refresh === "rejected-token") return new Response("raw upstream secret detail", { status: 400 });
        return Response.json({ access_token: `access-${refresh}`, expires_in: 3600 });
      }
      if (raw.includes("/oauth2/v2/userinfo")) {
        const authorization = new Headers(init?.headers).get("Authorization") ?? "";
        if (authorization.includes("missing-project")) {
          return Response.json({ id: "google-subject-missing", email: "missing@example.com" });
        }
        return Response.json({ id: "google-subject-provider", email: "provider@example.com" });
      }
      if (raw.includes(":loadCodeAssist")) {
        const authorization = new Headers(init?.headers).get("Authorization") ?? "";
        return authorization.includes("missing-project")
          ? Response.json({})
          : Response.json({ cloudaicompanionProject: "project-safe" });
      }
      if (raw.includes(":onboardUser")) return new Response("forbidden", { status: 403 });
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google-antigravity",
          format: "cockpit-tools",
          acknowledgeAntigravityRisk: true,
          document: [
            { email: "claimed@example.com", refresh_token: canary },
            { email: "provider@example.com", refresh_token: "rejected-token" },
            { email: "missing@example.com", refresh_token: "missing-project" },
            { email: "bad@example.com", refresh_token: "control\nvalue" },
          ],
        }),
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(canary);
      expect(text).not.toContain("raw upstream secret detail");
      expect(JSON.parse(text)).toEqual({
        totalCount: 4,
        importedCount: 0,
        updatedCount: 0,
        failedCount: 4,
        unsupportedCount: 0,
        results: [
          { index: 0, status: "failed", code: "identity_mismatch" },
          { index: 1, status: "failed", code: "credential_rejected" },
          { index: 2, status: "failed", code: "missing_project" },
          { index: 3, status: "failed", code: "invalid_record" },
        ],
      });
      expect(getAccountSet("google-antigravity")).toBeNull();

      const oversized = await fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google-antigravity",
          format: "cockpit-tools",
          acknowledgeAntigravityRisk: true,
          document: [{ email: "provider@example.com", refresh_token: "safe", notes: "x".repeat(ACCOUNT_IMPORT_MAX_BYTES) }],
        }),
      });
      expect(oversized.status).toBe(400);
      expect(await oversized.json()).toEqual({ code: "invalid_document" });
      expect(getAccountSet("google-antigravity")).toBeNull();

      const oversizedRaw = await fetch(new URL("/api/oauth/accounts/import", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `${" ".repeat(ACCOUNT_IMPORT_MAX_REQUEST_BYTES)}{}`,
      });
      expect(oversizedRaw.status).toBe(400);
      expect(await oversizedRaw.json()).toEqual({ code: "invalid_document" });
      expect(getAccountSet("google-antigravity")).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("switching an Antigravity account clears its account-scoped live-model cache", async () => {
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({
      "google-antigravity": {
        activeAccountId: "antigravity-a",
        accounts: [
          { id: "antigravity-a", credential: { access: "a", refresh: "ra", expires: 9999999999999, projectId: "project-a" } },
          { id: "antigravity-b", credential: { access: "b", refresh: "rb", expires: 9999999999999, projectId: "project-b" } },
        ],
      },
    }), { mode: 0o600 });
    const server = startServer(0);
    try {
      setCached("google-antigravity", [{ provider: "google-antigravity", id: "account-a-only-model" }]);
      const response = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "antigravity-b" }),
      });

      expect(response.status).toBe(200);
      expect(getStaleCached("google-antigravity")).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("switching an Antigravity account discards an in-flight prior-account discovery", async () => {
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({
      "google-antigravity": {
        activeAccountId: "antigravity-a",
        accounts: [
          { id: "antigravity-a", credential: { access: "account-a-token", refresh: "ra", expires: 9999999999999, projectId: "project-a" } },
          { id: "antigravity-b", credential: { access: "account-b-token", refresh: "rb", expires: 9999999999999, projectId: "project-b" } },
        ],
      },
    }), { mode: 0o600 });
    const config = {
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
          liveModels: true,
        },
      },
    } as unknown as OcxConfig;
    let releaseAccountA!: () => void;
    const accountAStarted = new Promise<void>(resolve => {
      releaseAccountA = resolve;
    });
    let accountAFetchStarted!: () => void;
    const accountAFetchObserved = new Promise<void>(resolve => {
      accountAFetchStarted = resolve;
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/")) return originalFetch(input, init);
      const authorization = new Headers(init?.headers).get("Authorization");
      expect(authorization).toBe("Bearer account-a-token");
      accountAFetchStarted();
      await accountAStarted;
      return Response.json({
        models: { "account-a-model": { maxTokens: 16_384 } },
        agentModelSorts: [{ groups: [{ modelIds: ["account-a-model"] }] }],
      });
    }) as typeof fetch;

    const server = startServer(0);
    try {
      const first = gatherRoutedModels(config);
      await accountAFetchObserved;
      const switched = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: "antigravity-b" }),
      });
      expect(switched.status).toBe(200);
      releaseAccountA();
      await first;
      expect(getStaleCached("google-antigravity")).toBeNull();

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/")) return originalFetch(input, init);
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer account-b-token");
        expect(JSON.parse(String(init?.body))).toEqual({ project: "project-b" });
        return Response.json({
          models: { "account-b-model": { maxTokens: 32_768 } },
          agentModelSorts: [{ groups: [{ modelIds: ["account-b-model"] }] }],
        });
      }) as typeof fetch;
      const second = await gatherRoutedModels(config);
      expect(second.map(model => model.id)).toEqual(["account-b-model"]);
      expect(getStaleCached("google-antigravity")?.map(model => model.id)).toEqual(["account-b-model"]);
    } finally {
      await server.stop(true);
    }
  });

  test("DELETE removes one account; active removal promotes the other", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic&id=aaaa1111", server.url), { method: "DELETE" });
      expect(res.status).toBe(200);
      const after = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url)).then(r => r.json()) as { activeAccountId: string; accounts: unknown[] };
      expect(after.accounts.length).toBe(1);
      expect(after.activeAccountId).toBe("bbbb2222");
    } finally {
      await server.stop(true);
    }
  });
});


describe("Antigravity quota diagnosis projection", () => {
  let savedProxyEnv: Record<string, string | undefined>;
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
  beforeEach(() => {
    savedProxyEnv = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
    for (const key of proxyKeys) delete process.env[key];
  });
  afterEach(() => {
    for (const key of proxyKeys) {
      if (savedProxyEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedProxyEnv[key];
    }
  });
  test("authenticated account reads expose only the current safe failure category", async () => {
    const { saveCredential } = await import("../../src/oauth/store");
    const { clearAccountQuotaCache, setAntigravityAccountQuotaTransportForTests } = await import("../../src/providers/quota");
    const cfg = baseConfig();
    cfg.providers["google-antigravity"] = { adapter: "google", baseUrl: "https://daily-cloudcode-pa.googleapis.com", authMode: "oauth" };
    saveConfig(cfg);
    await saveCredential("google-antigravity", { access: "private-diagnostic-access", refresh: "private-diagnostic-refresh", expires: Date.now() + 3600_000, projectId: "private-diagnostic-project", accountId: "diag-account" });
    clearAccountQuotaCache();
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async () => ({ hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false }),
      pinnedPost: async () => new Response(null, { status: 403 }),
    });
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/oauth/accounts?provider=google-antigravity&quota=1&refresh=1", server.url));
      expect(response.status).toBe(200);
      const body = await response.json() as { accounts: Array<{ quotaFailure?: string; quotaUnavailable?: boolean }> };
      expect(body.accounts[0]).toMatchObject({ quotaFailure: "access_denied", quotaUnavailable: true });
      const text = JSON.stringify(body);
      for (const secret of ["private-diagnostic-access", "private-diagnostic-refresh", "private-diagnostic-project", "quotaFailureIsCurrent"]) expect(text).not.toContain(secret);
    } finally {
      await server.stop(true);
      clearAccountQuotaCache();
      setAntigravityAccountQuotaTransportForTests(null);
    }
  });
});
