import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, readConfigDiagnostics, saveConfig } from "../../src/config";
import * as derivedRegistries from "../../src/config/derived-registries";
import { startServer } from "../../src/server";
import { findAvailablePort } from "../../src/server/ports";
import { createManagementSessionControl, initializeManagementAuthState, issueGuiSession } from "../../src/server/management-auth";
import { createGuiPairingGrant } from "../../src/server/gui-session";
import { handleOauthAccountRoutes } from "../../src/server/management/oauth-account-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { isDataPlaneAdmissionSecret } from "../../src/server/auth-cors";
import { ownAdmissionTokens } from "../../src/claude/auth-detect";
import { commitClientKeyRotation, startClientKeyRotation } from "../../src/client/hub-client";
import type { OcxConfig } from "../../src/types";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";

// The /api/keys handlers had no direct test before this file: GET masking, POST
// persistence and DELETE semantics were only ever exercised through a CLI fixture
// that stubbed the runtime.

const ADMIN_TOKEN = "admin-secret-for-key-routes";
const previousHome = process.env.OPENCODEX_HOME;
const previousDataToken = process.env.OPENCODEX_API_AUTH_TOKEN;
const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
let testHome = "";

function baseConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "test",
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "https://example.test/v1",
        apiKey: "provider-credential-placeholder",
        disabled: true,
        models: ["gpt-test"],
      },
    },
  };
}

function configPath(): string {
  return join(testHome, "config.json");
}

function readRawConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath(), "utf-8")) as Record<string, unknown>;
}

function writeRawConfig(value: Record<string, unknown>): void {
  writeFileSync(configPath(), JSON.stringify(value, null, 2));
}

/**
 * `/api/*` always requires the management token — a loopback bind relaxes the
 * DATA plane, not this one (src/server/management-auth.ts requireManagementAuth).
 */
async function keysRequest(
  server: { url: URL },
  method: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return managementRequest(server, "/api/keys", method, body);
}

async function managementRequest(
  server: { url: URL },
  path: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(new URL(path, server.url), {
    method,
    headers: { "Content-Type": "application/json", "x-opencodex-api-key": ADMIN_TOKEN },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  let json: Record<string, unknown> = {};
  try { json = await res.json() as Record<string, unknown>; } catch { /* empty body */ }
  return { status: res.status, json };
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-api-keys-routes-"));
  process.env.OPENCODEX_HOME = testHome;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
});

afterEach(() => {
  mock.restore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousDataToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousDataToken;
  if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
  if (testHome) removeTreeWithRetry(testHome);
  testHome = "";
});

describe("API key rotation", () => {
  test("BUG-R3303 completes the server-to-client rotation round trip with the persisted creation time", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "client" });
      const oldKey = created.json.key as string;
      const id = created.json.id as string;
      const fetchImpl: typeof fetch = async (input, init) => {
        const requested = new URL(String(input));
        return fetch(new URL(`${requested.pathname}${requested.search}`, server.url), init);
      };
      const credential = { kind: "admin" as const, value: new TextEncoder().encode(ADMIN_TOKEN) };

      const started = await startClientKeyRotation(
        "https://hub.example.test",
        credential,
        id,
        { fetchImpl },
      );
      const pending = (loadConfig().apiKeys ?? [])[0]?.pendingRotation;
      expect(started.createdAt).toBe(pending?.createdAt);
      expect(started.expiresAt).toBe(pending?.expiresAt);
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(true);
      expect(isDataPlaneAdmissionSecret(started.key, loadConfig())).toBe(true);

      await commitClientKeyRotation(
        "https://hub.example.test",
        credential,
        id,
        started.rotationId,
        { fetchImpl },
      );
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(false);
      expect(isDataPlaneAdmissionSecret(started.key, loadConfig())).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("overlaps under one id, masks the pending secret, and commits atomically", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "client" });
      const oldKey = created.json.key as string;
      const id = created.json.id as string;
      const started = await managementRequest(server, "/api/keys/rotate", "POST", { id });
      expect(started.status).toBe(201);
      const newKey = started.json.key as string;
      const rotationId = started.json.rotationId as string;
      expect(newKey).toMatch(/^ocx_data_[0-9a-f]{40}$/);
      expect(newKey).not.toBe(oldKey);
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(true);
      expect(isDataPlaneAdmissionSecret(newKey, loadConfig())).toBe(true);

      const listed = await keysRequest(server, "GET");
      expect(JSON.stringify(listed.json)).not.toContain(newKey);
      expect((listed.json.keys as Array<Record<string, unknown>>)[0]?.pendingRotation).toMatchObject({ id: rotationId });
      expect((await managementRequest(server, "/api/keys/rotate", "POST", { id })).status).toBe(409);

      const committed = await managementRequest(server, "/api/keys/rotate/commit", "POST", { id, rotationId });
      expect(committed.status).toBe(200);
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(false);
      expect(isDataPlaneAdmissionSecret(newKey, loadConfig())).toBe(true);
      expect((loadConfig().apiKeys ?? [])[0]?.id).toBe(id);
    } finally {
      await server.stop(true);
    }
  });

  function rotationCtx(config: OcxConfig, path: string, method: string, body: unknown): ManagementContext {
    const url = new URL(`http://127.0.0.1${path}`);
    return {
      req: new Request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      url, config, deps: {}, version: "test", principal: "admin-token",
      trustedLoopbackIngress: true, guiSessionIssuance: null,
      convergeCodexCatalog: async () => ({ status: "committed", changed: false, degraded: false, notices: [] }),
      syncClaudeAgentDefsBestEffort: async () => {},
    };
  }

  test("a failed commit save restores the previous key and pending rotation", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    const configModule = await import("../../src/config");
    try {
      const created = await keysRequest(server, "POST", { name: "client" });
      const oldKey = created.json.key as string;
      const id = created.json.id as string;
      const started = await managementRequest(server, "/api/keys/rotate", "POST", { id });
      expect(started.status).toBe(201);
      const newKey = started.json.key as string;
      const rotationId = started.json.rotationId as string;
      const spy = spyOn(configModule, "saveConfigPreservingClaudeCode").mockImplementation(() => {
        throw new Error("disk full");
      });
      let committed: { status: number; json: Record<string, unknown> };
      try {
        committed = await managementRequest(server, "/api/keys/rotate/commit", "POST", { id, rotationId });
      } finally {
        spy.mockRestore();
      }
      expect(committed.status).toBe(500);
      expect(committed.json).toEqual({ error: "Could not save settings" });
      // Both disk and live server state keep the old key and retryable pending rotation.
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(true);
      const listed = await keysRequest(server, "GET");
      const row = (listed.json.keys as Array<Record<string, unknown>>)[0];
      expect(row?.prefix).toBe(oldKey.slice(0, 17) + "...");
      expect(row?.pendingRotation).toMatchObject({ id: rotationId });
      expect((await managementRequest(server, "/api/keys/rotate/commit", "POST", { id, rotationId })).status).toBe(200);
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(false);
      expect(isDataPlaneAdmissionSecret(newKey, loadConfig())).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("a failed start save removes the unpublished pending rotation so retry succeeds", async () => {
    const config: OcxConfig = {
      ...baseConfig(),
      apiKeys: [{ id: "k1", name: "client", key: "ocx_data_original_key_value", createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    saveConfig(config);
    const configModule = await import("../../src/config");
    const spy = spyOn(configModule, "saveConfigPreservingClaudeCode").mockImplementation(() => {
      throw new Error("disk full");
    });
    let res: Response | null;
    try {
      res = await handleOauthAccountRoutes(rotationCtx(config, "/api/keys/rotate", "POST", { id: "k1" }));
    } finally {
      spy.mockRestore();
    }
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({ error: "Could not save settings" });
    expect(config.apiKeys![0]!.pendingRotation).toBeUndefined();
    // Because the unpublished pending rotation was rolled back, starting again succeeds instead of 409.
    const retry = await handleOauthAccountRoutes(rotationCtx(config, "/api/keys/rotate", "POST", { id: "k1" }));
    expect(retry?.status).toBe(201);
    expect(config.apiKeys![0]!.pendingRotation).toBeDefined();
  });

  test("a failed abort save restores the pending rotation in memory", async () => {
    const pending = {
      id: "rot-1",
      key: "ocx_data_pending_key_value",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const config: OcxConfig = {
      ...baseConfig(),
      apiKeys: [{ id: "k1", name: "client", key: "ocx_data_original_key_value", createdAt: "2026-01-01T00:00:00.000Z", pendingRotation: { ...pending } }],
    };
    saveConfig(config);
    const configModule = await import("../../src/config");
    const spy = spyOn(configModule, "saveConfigPreservingClaudeCode").mockImplementation(() => {
      throw new Error("disk full");
    });
    let res: Response | null;
    try {
      res = await handleOauthAccountRoutes(rotationCtx(config, "/api/keys/rotate", "DELETE", { id: "k1", rotationId: "rot-1" }));
    } finally {
      spy.mockRestore();
    }
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({ error: "Could not save settings" });
    expect(config.apiKeys![0]!.pendingRotation).toEqual(pending);
    expect(isDataPlaneAdmissionSecret(pending.key, config)).toBe(true);
    const retry = await handleOauthAccountRoutes(rotationCtx(config, "/api/keys/rotate", "DELETE", { id: "k1", rotationId: "rot-1" }));
    expect(retry?.status).toBe(200);
    expect(config.apiKeys![0]!.pendingRotation).toBeUndefined();
  });

  test("a failed expired-rotation cleanup save restores the pending rotation entry", async () => {
    const expiredPending = {
      id: "rot-expired",
      key: "ocx_data_expired_key_value",
      createdAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-01T00:10:00.000Z",
    };
    const config: OcxConfig = {
      ...baseConfig(),
      apiKeys: [{ id: "k1", name: "client", key: "ocx_data_original_key_value", createdAt: "2020-01-01T00:00:00.000Z", pendingRotation: { ...expiredPending } }],
    };
    saveConfig(config);
    const configModule = await import("../../src/config");
    const spy = spyOn(configModule, "saveConfigPreservingClaudeCode").mockImplementation(() => {
      throw new Error("disk full");
    });
    let res: Response | null;
    try {
      res = await handleOauthAccountRoutes(rotationCtx(config, "/api/keys/rotate/commit", "POST", { id: "k1", rotationId: "rot-expired" }));
    } finally {
      spy.mockRestore();
    }
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({ error: "Could not save settings" });
    expect(config.apiKeys![0]!.pendingRotation).toEqual(expiredPending);
  });

  test("a published commit whose post-write bookkeeping throws keeps the new key live", async () => {
    const pending = {
      id: "rot-pub",
      key: "ocx_data_published_new_key",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const config: OcxConfig = {
      ...baseConfig(),
      apiKeys: [{ id: "k1", name: "client", key: "ocx_data_retired_old_key", createdAt: "2026-01-01T00:00:00.000Z", pendingRotation: { ...pending } }],
    };
    saveConfig(config);
    const spy = spyOn(derivedRegistries, "refreshConfigDerivedRegistries").mockImplementation(() => {
      throw new Error("post-publish bookkeeping failure");
    });
    let res: Response | null;
    try {
      res = await handleOauthAccountRoutes(rotationCtx(config, "/api/keys/rotate/commit", "POST", { id: "k1", rotationId: "rot-pub" }));
    } finally {
      spy.mockRestore();
    }
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({ error: "Could not save settings" });
    const disk = loadConfig();
    expect(disk.apiKeys![0]!.key).toBe("ocx_data_published_new_key");
    expect(disk.apiKeys![0]!.pendingRotation).toBeUndefined();
    expect(config.apiKeys![0]!.key).toBe("ocx_data_published_new_key");
    expect(config.apiKeys![0]!.pendingRotation).toBeUndefined();
    expect(isDataPlaneAdmissionSecret("ocx_data_retired_old_key", config)).toBe(false);
    expect(isDataPlaneAdmissionSecret("ocx_data_published_new_key", config)).toBe(true);
  });

  test("abort preserves the old key and malformed bodies cannot alter pending state", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "client" });
      const id = created.json.id as string;
      const oldKey = created.json.key as string;
      expect((await managementRequest(server, "/api/keys/rotate", "POST", { id, extra: true })).status).toBe(400);
      const started = await managementRequest(server, "/api/keys/rotate", "POST", { id });
      const newKey = started.json.key as string;
      const rotationId = started.json.rotationId as string;
      expect((await managementRequest(server, "/api/keys/rotate/commit", "POST", { id, rotationId, extra: true })).status).toBe(400);
      expect((await managementRequest(server, "/api/keys/rotate", "DELETE", { id, rotationId })).status).toBe(200);
      expect(isDataPlaneAdmissionSecret(oldKey, loadConfig())).toBe(true);
      expect(isDataPlaneAdmissionSecret(newKey, loadConfig())).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
});

describe("POST /api/keys", () => {
  test("a raw pairing grant cannot authorize the key route", async () => {
    saveConfig({
      ...baseConfig(),
      runtimeRole: "hub",
      hub: { managementPublicOrigin: "https://hub.example.test" },
    });
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/keys", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-opencodex-api-key": `ocx_pair_${"a".repeat(43)}`,
        },
        body: JSON.stringify({ name: "forbidden" }),
      });
      expect(response.status).toBe(401);
      expect(loadConfig().apiKeys ?? []).toHaveLength(0);
    } finally {
      await server.stop(true);
    }
  });

  test("persists a key and returns the full secret exactly once", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "deploy" });
      expect(created.status).toBe(201);
      expect(created.json.name).toBe("deploy");
      expect(created.json.key).toMatch(/^ocx_data_[0-9a-f]{40}$/);

      const stored = loadConfig().apiKeys ?? [];
      expect(stored).toHaveLength(1);
      expect(stored[0]!.key).toBe(created.json.key as string);
    } finally {
      await server.stop(true);
    }
  });

  test("two keys differ in the eight random hex the list actually shows", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const first = await keysRequest(server, "POST", { name: "one" });
      const second = await keysRequest(server, "POST", { name: "two" });
      const a = first.json.key as string;
      const b = second.json.key as string;
      expect(a).not.toBe(b);
      // The displayed prefix must discriminate; masking 8 characters showed the
      // fixed `ocx_data` literal for every key ever generated.
      expect(a.slice(0, 17)).not.toBe(b.slice(0, 17));
    } finally {
      await server.stop(true);
    }
  });

  test("generation does not depend on provider credentials", async () => {
    const config = baseConfig();
    delete config.providers.test!.apiKey;
    saveConfig(config);
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "no-providers" });
      expect(created.status).toBe(201);
      expect(created.json.key).toMatch(/^ocx_data_[0-9a-f]{40}$/);
    } finally {
      await server.stop(true);
    }
  });

  test("the POST handler no longer reads provider API keys", async () => {
    const source = readFileSync(new URL("../../src/server/management/oauth-account-routes.ts", import.meta.url), "utf-8");
    const start = source.indexOf('url.pathname === "/api/keys" && req.method === "POST"');
    const end = source.indexOf('url.pathname === "/api/keys" && req.method === "PATCH"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const handler = source.slice(start, end);
    expect(handler).not.toContain("p.apiKey");
    expect(handler).not.toContain("CryptoHasher");
    expect(handler).toContain("randomBytes(20)");
  });

  test.each([
    ["a 65-character name", { name: "x".repeat(65) }],
    ["an embedded control character", { name: "a\u0000b" }],
    ["a trailing newline", { name: "deploy\n" }],
    ["a tab-only name", { name: "\t" }],
    ["a numeric name", { name: 42 }],
    ["an array name", { name: [] }],
    ["an object name", { name: {} }],
  ])("rejects %s with 400 and persists nothing", async (_label, body) => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", body);
      expect(created.status).toBe(400);
      expect(loadConfig().apiKeys ?? []).toHaveLength(0);
    } finally {
      await server.stop(true);
    }
  });

  test("a malformed JSON body is a 400, not a 500", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", "{not json");
      expect(created.status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });
});

describe("GET /api/keys", () => {
  test("serves a discriminating prefix and never the secret", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const first = await keysRequest(server, "POST", { name: "one" });
      await keysRequest(server, "POST", { name: "two" });

      const listed = await keysRequest(server, "GET");
      expect(listed.status).toBe(200);
      const rows = listed.json.keys as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.key).toBeUndefined();
        expect(String(row.prefix)).toHaveLength(20); // 17 + "..."
      }
      expect(rows[0]!.prefix).not.toBe(rows[1]!.prefix);
      expect(JSON.stringify(listed.json)).not.toContain(first.json.key as string);
    } finally {
      await server.stop(true);
    }
  });
});

describe("POST /api/keys/reveal", () => {
  async function operatorServer() {
    const config = { ...baseConfig(), hostname: "127.0.0.1", port: await findAvailablePort(0, "127.0.0.1") };
    saveConfig(config);
    const state = initializeManagementAuthState(config);
    if (!state.available) throw new Error("expected fixture management state");
    return { config, state, server: startServer(config.port, { managementAuthState: state }) };
  }
  async function dashboardHeaders(server: { url: URL }, operator?: Awaited<ReturnType<typeof operatorServer>>): Promise<Record<string, string>> {
    // Only positive fixtures receive an independently issued grant. Anonymous controls use GET.
    const grant = operator && createGuiPairingGrant(server.url.origin, operator.config, operator.state);
    const bootstrap = await fetch(new URL("/opencodex-session", server.url), grant ? {
      method: "POST", headers: { Origin: server.url.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ grant: grant.grant }),
    } : {});
    expect(bootstrap.status).toBe(200);
    const html = await bootstrap.text();
    const token = html.match(/name="opencodex-session-token" content="([^"]+)"/)?.[1];
    const csrf = html.match(/name="opencodex-session-csrf" content="([^"]+)"/)?.[1];
    expect(token).toBeDefined();
    expect(csrf).toBeDefined();
    return {
      "Content-Type": "application/json",
      Origin: server.url.origin,
      "x-opencodex-api-key": token!,
      "x-opencodex-gui-origin": server.url.origin,
      "x-opencodex-csrf-token": csrf!,
    };
  }

  test("an operator-paired dashboard session receives the full current key with no-store", async () => {
    const operator = await operatorServer();
    const { server } = operator;
    try {
      const created = await keysRequest(server, "POST", { name: "reveal" });
      const id = created.json.id as string;
      await managementRequest(server, "/api/keys/rotate", "POST", { id });
      const response = await fetch(new URL("/api/keys/reveal", server.url), {
        method: "POST", headers: await dashboardHeaders(server, operator), body: JSON.stringify({ id }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ key: created.json.key });
    } finally {
      await server.stop(true);
    }
  });

  test("anonymous loopback sessions cannot export existing keys with valid origin and CSRF", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "retained" });
      const headers = await dashboardHeaders(server);
      const listed = await fetch(new URL("/api/keys", server.url), { headers });
      expect(listed.status).toBe(200);
      const listing = await listed.text();
      expect(listing).toContain(created.json.id as string);
      expect(listing).not.toContain(created.json.key as string);
      for (const body of [JSON.stringify({ id: created.json.id }), JSON.stringify({ id: "missing" }), "{bad"]) {
        const response = await fetch(new URL("/api/keys/reveal", server.url), { method: "POST", headers, body });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "operator-authorized dashboard session required" });
      }
      expect(loadConfig().apiKeys?.[0]?.key).toBe(created.json.key as string);
    } finally { await server.stop(true); }
  });

  test("paired key reads still reject wrong CSRF and revoked sessions", async () => {
    const operator = await operatorServer();
    const { server, state } = operator;
    try {
      const created = await keysRequest(server, "POST", { name: "retained" });
      const headers = await dashboardHeaders(server, operator);
      const request = (overrides: Record<string, string> = {}) => fetch(new URL("/api/keys/reveal", server.url), {
        method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify({ id: created.json.id }),
      });
      const wrongCsrf = await request({ "x-opencodex-csrf-token": "wrong" });
      expect(wrongCsrf.status).toBe(401); await wrongCsrf.body?.cancel();
      state.sessions.delete(headers["x-opencodex-api-key"]!);
      const revoked = await request();
      expect(revoked.status).toBe(401); await revoked.body?.cancel();
      expect(loadConfig().apiKeys?.[0]?.key).toBe(created.json.key as string);
    } finally { await server.stop(true); }
  });

  test.each(["revoked", "expired"] as const)("stored-key authority is rechecked after body reception: %s", async reason => {
    const operator = await operatorServer();
    const { config, state, server } = operator;
    try {
      config.apiKeys = [{ id: "held", name: "Fixture", key: "ocx_data_body_read_fixture", createdAt: "2026-10-06T00:00:00.000Z" }];
      const headers = await dashboardHeaders(server, operator);
      const control = createManagementSessionControl(state);
      let checks = 0;
      let input!: ReadableStreamDefaultController<Uint8Array>;
      const url = new URL("/api/keys/reveal", server.url);
      const req = new Request(url, { method: "POST", headers: { ...headers, Host: server.url.host },
        body: new ReadableStream<Uint8Array>({ start(controller) { input = controller; } }),
      });
      const ctx: ManagementContext = { req, url, config, deps: {}, version: "fixture",
        principal: "gui-session", trustedLoopbackIngress: true, guiSessionIssuance: "pairing",
        sessionControl: { ...control, canRevealDataKeys: (request, current) => {
          checks += 1; return control.canRevealDataKeys!(request, current);
        } },
        convergeCodexCatalog: async () => { throw new Error("must not converge for a read"); },
        syncClaudeAgentDefsBestEffort: async () => { throw new Error("must not sync for a read"); },
      };
      const pending = handleOauthAccountRoutes(ctx);
      expect(checks).toBe(1); // The real authority check ran before waiting for the body.
      const token = headers["x-opencodex-api-key"]!;
      if (reason === "revoked") state.sessions.delete(token);
      else state.sessions.get(token)!.expiresAt = Date.now() - 1;
      input.enqueue(new TextEncoder().encode(JSON.stringify({ id: "held" }))); input.close();
      const response = await pending;
      expect(response?.status).toBe(403);
      expect(await response!.json()).toEqual({ error: "operator-authorized dashboard session required" });
      expect(checks).toBe(2);
      expect(config.apiKeys[0]!.key).toBe("ocx_data_body_read_fixture");
    } finally { await server.stop(true); }
  });

  test("a dispatcher without the independent authority predicate fails closed", async () => {
    const operator = await operatorServer();
    const { config, state, server } = operator;
    try {
      const headers = await dashboardHeaders(server, operator);
      const url = new URL("/api/keys/reveal", server.url);
      const ctx: ManagementContext = {
        req: new Request(url, { method: "POST", headers: { ...headers, Host: server.url.host }, body: "{bad" }),
        url, config, deps: {}, version: "fixture", principal: "gui-session",
        trustedLoopbackIngress: true, guiSessionIssuance: "pairing",
        sessionControl: { ...createManagementSessionControl(state), canRevealDataKeys: undefined },
        convergeCodexCatalog: async () => { throw new Error("must not converge for a read"); },
        syncClaudeAgentDefsBestEffort: async () => { throw new Error("must not sync for a read"); },
      };
      const response = await handleOauthAccountRoutes(ctx);
      expect(response?.status).toBe(403);
      expect(await response!.json()).toEqual({ error: "operator-authorized dashboard session required" });
    } finally { await server.stop(true); }
  });

  test("data-key read authority requires independently issued current sessions", () => {
    const config: OcxConfig = { ...baseConfig(), hostname: "0.0.0.0", runtimeRole: "hub",
      hub: { managementPublicOrigin: "https://hub.example.test" },
      remoteGui: { allowedTailscaleUsers: ["alice@example.test"] },
      corsAllowOrigins: ["https://dashboard.example.test"],
    };
    const state = initializeManagementAuthState(config);
    if (!state.available) throw new Error("expected management state");
    const control = createManagementSessionControl(state);
    const tailscaleRequest = new Request("https://hub.example.test/opencodex-session", {
      headers: { Host: "hub.example.test", Origin: "https://dashboard.example.test",
        "Tailscale-User-Login": "alice@example.test" },
    });
    expect(issueGuiSession(tailscaleRequest, config, state, { trustedTailscaleIngress: false })).toBeNull();
    const session = issueGuiSession(tailscaleRequest, config, state, { trustedTailscaleIngress: true })!;
    expect(session).not.toBeNull();
    const request = (overrides: Record<string, string> = {}) => new Request("https://hub.example.test/api/keys/reveal", {
      method: "POST", headers: { Host: "hub.example.test", Origin: session.browserOrigin,
        "x-opencodex-gui-origin": session.browserOrigin, "x-opencodex-api-key": session.token,
        "x-opencodex-csrf-token": session.csrfToken, ...overrides },
    });
    const before = session.expiresAt;
    expect(control.canRevealDataKeys?.(request(), config)).toBe(true);
    expect(session.expiresAt).toBe(before); // This check cannot extend authority.
    expect(control.canRevealDataKeys?.(request({ "x-opencodex-csrf-token": "wrong" }), config)).toBe(false);
    expect(control.canRevealDataKeys?.(request({ Origin: "https://foreign.example.test" }), config)).toBe(false);
    expect(control.canRevealDataKeys?.(request({ "x-opencodex-api-key": state.token }), config)).toBe(false);
    session.expiresAt = Date.now() - 1;
    expect(control.canRevealDataKeys?.(request(), config)).toBe(false);
    state.sessions.delete(session.token);
    expect(control.canRevealDataKeys?.(request(), config)).toBe(false);
    const unavailable = createManagementSessionControl({ available: false, reason: "fixture" });
    expect(unavailable.canRevealDataKeys?.(request(), config)).toBe(false);
  });

  test("an admin token cannot reveal a key even with forged dashboard headers", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "private" });
      const response = await fetch(new URL("/api/keys/reveal", server.url), {
        method: "POST",
        headers: { ...await dashboardHeaders(server), "x-opencodex-api-key": ADMIN_TOKEN },
        body: JSON.stringify({ id: created.json.id }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "dashboard session required" });
    } finally {
      await server.stop(true);
    }
  });

  test("an unknown id returns 404 when apiKeys is absent", async () => {
    const operator = await operatorServer();
    const { server } = operator;
    try {
      const response = await fetch(new URL("/api/keys/reveal", server.url), {
        method: "POST", headers: await dashboardHeaders(server, operator), body: JSON.stringify({ id: "missing" }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "key not found" });
    } finally {
      await server.stop(true);
    }
  });

  test("rejects invalid bodies with 400", async () => {
    const operator = await operatorServer();
    const { server } = operator;
    try {
      const created = await keysRequest(server, "POST", { name: "keep" });
      const headers = await dashboardHeaders(server, operator);
      const bodies: unknown[] = [{ id: created.json.id, extra: true }, { id: 42 }, { id: "" },
        {}, null, [], "plain string", true];
      for (const body of [...bodies.map(value => JSON.stringify(value)), "{not json", ""]) {
        const response = await fetch(new URL("/api/keys/reveal", server.url), { method: "POST", headers, body });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "invalid body" });
      }
      expect(loadConfig().apiKeys?.[0]?.key).toBe(created.json.key as string);
    } finally {
      await server.stop(true);
    }
  });
});

describe("PATCH /api/keys", () => {
  test("renames a key without echoing key material", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "before" });
      const renamed = await keysRequest(server, "PATCH", { id: created.json.id, name: "after" });
      expect(renamed.status).toBe(200);
      expect(renamed.json.name).toBe("after");
      expect(renamed.json.key).toBeUndefined();

      const listed = await keysRequest(server, "GET");
      const rows = listed.json.keys as Array<Record<string, unknown>>;
      expect(rows[0]!.name).toBe("after");
    } finally {
      await server.stop(true);
    }
  });

  test.each([
    { name: "must-not-stick", allowedProviders: "invalid" },
    { name: "must-not-stick", allowedProviders: ["replacement"], allowedModels: [42] },
    { allowedProviders: null, allowedModels: "invalid" },
  ])("rejects the whole patch without live or later persisted mutation: %j", async patch => {
    const config = baseConfig();
    config.apiKeys = [{ id: "kept", name: "original", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z", allowedProviders: ["test"], allowedModels: ["gpt-test"] }];
    saveConfig(config);
    const before = readRawConfig().apiKeys;
    const server = startServer(0);
    try {
      expect((await keysRequest(server, "PATCH", { id: "kept", ...patch })).status).toBe(400);
      const listed = await keysRequest(server, "GET");
      expect((listed.json.keys as Array<Record<string, unknown>>)[0]).toMatchObject({ name: "original", allowedProviders: ["test"], allowedModels: ["gpt-test"] });
      expect(readRawConfig().apiKeys).toEqual(before);
      // A subsequent unrelated write must not persist a rejected partial edit.
      expect((await keysRequest(server, "POST", { name: "another" })).status).toBe(201);
      expect((readRawConfig().apiKeys as Array<unknown>)[0]).toEqual((before as Array<unknown>)[0]);
    } finally {
      await server.stop(true);
    }
  });

  test("an unknown id is 404 and changes nothing", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      await keysRequest(server, "POST", { name: "keep" });
      const renamed = await keysRequest(server, "PATCH", { id: "nope", name: "other" });
      expect(renamed.status).toBe(404);
      expect((loadConfig().apiKeys ?? [])[0]!.name).toBe("keep");
    } finally {
      await server.stop(true);
    }
  });

  test("a save refused before publication leaves the live key as disk records it, and a retry applies", async () => {
    const config = baseConfig();
    config.apiKeys = [{ id: "held", name: "held", key: "ocx_data_heldkeyfixture", createdAt: "2026-01-01T00:00:00Z", disabled: true }];
    saveConfig(config);
    const readyPath = join(testHome, "lock-holder-ready");
    const releasePath = join(testHome, "lock-holder-release");
    const holder = Bun.spawn([process.execPath, "-e", `
      import { existsSync, writeFileSync } from "node:fs";
      import { withConfigMutationLockSync } from ${JSON.stringify(pathToFileURL(repoPath("src/config.ts")).href)};
      withConfigMutationLockSync(() => {
        writeFileSync(${JSON.stringify(readyPath)}, "ready");
        while (!existsSync(${JSON.stringify(releasePath)})) Bun.sleepSync(10);
      });
    `], { cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: testHome }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const live = loadConfig();
    const patch = () => {
      const url = new URL("http://127.0.0.1/api/keys");
      const ctx: ManagementContext = {
        req: new Request(url, { method: "PATCH", body: JSON.stringify({ id: "held", disabled: false }) }),
        url, config: live, deps: {}, version: "fixture", principal: "admin-token",
        trustedLoopbackIngress: false, guiSessionIssuance: null,
        convergeCodexCatalog: async () => { throw new Error("a key edit must not converge the catalog"); },
        syncClaudeAgentDefsBestEffort: async () => { throw new Error("a key edit must not sync agent definitions"); },
      };
      return handleOauthAccountRoutes(ctx);
    };
    try {
      const deadline = performance.now() + watchdogMs(5_000);
      while (!existsSync(readyPath) && holder.exitCode === null && performance.now() < deadline) await Bun.sleep(10);
      expect(existsSync(readyPath)).toBe(true);
      const refused = (await patch())!;
      expect(refused.status).toBe(500);
      expect(await refused.json()).toEqual({ error: "Could not save settings" });
      // The refused enable did not stay live.
      expect(live.apiKeys![0]!.disabled).toBe(true);
      writeFileSync(releasePath, "release");
      expect(await holder.exited).toBe(0);
      expect(await (await patch())!.json()).toMatchObject({ status: "active" });
      expect(live.apiKeys![0]!.disabled).toBeUndefined();
      expect((readRawConfig().apiKeys as Array<Record<string, unknown>>)[0]!.disabled).toBeUndefined();
    } finally {
      writeFileSync(releasePath, "release");
      holder.kill();
      await holder.exited;
    }
  });

  test.each([
    ["an empty name", (id: string) => ({ id, name: "  " })],
    ["a non-string id", () => ({ id: 42, name: "x" })],
  ])("rejects %s with 400", async (_label, build) => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "keep" });
      const renamed = await keysRequest(server, "PATCH", build(created.json.id as string));
      expect(renamed.status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });
});

describe("DELETE /api/keys", () => {
  test("removes a known key", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      const created = await keysRequest(server, "POST", { name: "temp" });
      const removed = await keysRequest(server, "DELETE", { id: created.json.id });
      expect(removed.status).toBe(200);
      expect(loadConfig().apiKeys ?? []).toHaveLength(0);
    } finally {
      await server.stop(true);
    }
  });

  test("an unknown id is 404, not a fake successful revocation", async () => {
    saveConfig(baseConfig());
    const server = startServer(0);
    try {
      await keysRequest(server, "POST", { name: "keep" });
      const removed = await keysRequest(server, "DELETE", { id: "never-existed" });
      expect(removed.status).toBe(404);
      expect(loadConfig().apiKeys ?? []).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
  });
});

describe("apiKeys config compatibility", () => {
  test("a malformed pending rotation degrades independently and keeps the current key", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [{
      id: "stable-id",
      name: "client",
      key: "ocx_data_current",
      createdAt: "2026-08-28T00:00:00.000Z",
      pendingRotation: { id: 7, key: "leaked-junk", expiresAt: "never" },
    }];
    writeRawConfig(raw);
    const loaded = loadConfig();
    expect(loaded.apiKeys?.[0]).toMatchObject({ id: "stable-id", key: "ocx_data_current" });
    expect(loaded.apiKeys?.[0]?.pendingRotation).toBeUndefined();
    expect(isDataPlaneAdmissionSecret("ocx_data_current", loaded)).toBe(true);
  });

  test("a non-array apiKeys value does not reset the config", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = "oops";
    writeRawConfig(raw);

    const loaded = loadConfig();
    // The whole point: providers survive a hand-edited apiKeys value. A strict
    // array schema would have reached the backup-and-defaults repair path.
    expect(Object.keys(loaded.providers)).toContain("test");
    expect(loaded.apiKeys ?? []).toHaveLength(0);
  });

  test("one malformed entry costs only itself", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: "good", name: "usable", key: "ocx_data_usable", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "", name: 7 },
    ];
    writeRawConfig(raw);

    const loaded = loadConfig();
    expect(Object.keys(loaded.providers)).toContain("test");
    const kept = loaded.apiKeys ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]!.id).toBe("good");
  });

  test("malformed metadata never revokes a usable credential", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    // Only `key` is load-bearing — admission compares that string and nothing
    // else. A hand-edited numeric `name` used to take the whole entry down with
    // it, which is a silent revocation of a key the user still has deployed.
    raw.apiKeys = [
      { id: "still-live", name: 7, key: "ocx_data_stilllive", createdAt: 1234 },
    ];
    writeRawConfig(raw);

    const loaded = loadConfig();
    const kept = loaded.apiKeys ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]!.key).toBe("ocx_data_stilllive");
    expect(isDataPlaneAdmissionSecret("ocx_data_stilllive", loaded)).toBe(true);
  });

  test("a salvaged credential stays manageable: it gets a real id", async () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    // A non-string id degrades to "" — and the management routes reject an empty
    // id before matching, so without a repair the user would hold a live key
    // they cannot rename or revoke.
    raw.apiKeys = [
      { id: 7, name: "unmanageable", key: "ocx_data_needsid", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const server = startServer(0);
    try {
      const listed = await keysRequest(server, "GET");
      const rows = listed.json.keys as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      const id = rows[0]!.id as string;
      expect(id).toBeTruthy();

      const renamed = await keysRequest(server, "PATCH", { id, name: "now-manageable" });
      expect(renamed.status).toBe(200);

      const removed = await keysRequest(server, "DELETE", { id });
      expect(removed.status).toBe(200);
      expect(isDataPlaneAdmissionSecret("ocx_data_needsid", loadConfig())).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("a whitespace-only key is dropped, not floated to the front", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    // system-env.ts and cli/claude.ts hand apiKeys[0].key to launched clients.
    // A key that can never admit (admission trims the candidate) must not occupy
    // that slot and mask the valid one behind it.
    raw.apiKeys = [
      { id: "junk", name: "whitespace", key: "   ", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "real", name: "usable", key: "ocx_data_realkey", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const loaded = loadConfig();
    const kept = loaded.apiKeys ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]!.key).toBe("ocx_data_realkey");
    expect(ownAdmissionTokens(loaded)).toEqual(["ocx_data_realkey"]);
  });

  test("a dropped key is never described as still working", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      saveConfig(baseConfig());
      const raw = readRawConfig();
      // Unusable key AND bad metadata. The row is dropped, so the
      // "repaired metadata — the key still works" line would be a lie.
      raw.apiKeys = [
        { id: 7, name: 7, key: " bad-secret ", createdAt: 7 },
      ];
      writeRawConfig(raw);
      loadConfig();
      expect(warnings.some(w => w.includes("skipped 1"))).toBe(true);
      expect(warnings.some(w => w.includes("repaired metadata"))).toBe(false);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("a duplicate id is reported too", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      saveConfig(baseConfig());
      const raw = readRawConfig();
      raw.apiKeys = [
        { id: "same", name: "one", key: "ocx_data_dupwarnone", createdAt: "2026-07-31T00:00:00.000Z" },
        { id: "same", name: "two", key: "ocx_data_dupwarntwo", createdAt: "2026-07-31T00:00:00.000Z" },
      ];
      writeRawConfig(raw);
      loadConfig();
      // Neither the skipped counter nor the metadata counter can see this.
      expect(warnings.some(w => w.includes("shared an id"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("metadata repair is reported, not silent", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      saveConfig(baseConfig());
      const raw = readRawConfig();
      raw.apiKeys = [
        { id: "keeps-working", name: 7, key: "ocx_data_repaired", createdAt: "2026-07-31T00:00:00.000Z" },
      ];
      writeRawConfig(raw);
      loadConfig();
      // Same length in and out, so the skipped-entry counter says nothing here.
      expect(warnings.some(w => w.includes("apiKeys") && w.includes("repaired metadata on 1"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("a credential salvaged from bad metadata survives a later save", async () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: "still-live", name: 7, key: "ocx_data_stilllive", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const server = startServer(0);
    try {
      await keysRequest(server, "POST", { name: "added-later" });
      const persisted = loadConfig().apiKeys ?? [];
      expect(persisted.map(k => k.key)).toContain("ocx_data_stilllive");
    } finally {
      await server.stop(true);
    }
  });

  test("degraded apiKeys are reported, not dropped silently", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      saveConfig(baseConfig());
      const raw = readRawConfig();
      raw.apiKeys = [
        { id: "good", name: "usable", key: "ocx_data_usable", createdAt: "2026-07-31T00:00:00.000Z" },
        { id: "", name: 7 },
      ];
      writeRawConfig(raw);
      loadConfig();
      expect(warnings.some(w => w.includes("apiKeys") && w.includes("skipped 1"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("a non-array apiKeys value is reported too", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      saveConfig(baseConfig());
      const raw = readRawConfig();
      raw.apiKeys = "oops";
      writeRawConfig(raw);
      loadConfig();
      expect(warnings.some(w => w.includes("apiKeys is not an array"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("the repaired-retry load path also reports degraded apiKeys", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    console.error = () => { /* warnConfigRepaired is noise here */ };
    try {
      saveConfig(baseConfig());
      const raw = readRawConfig();
      // The retry path repairs MISSING fields — the merge is
      // `{...defaults, ...parsed}`, so a present-but-invalid value would just win
      // again and fall through to backup-and-defaults. Deleting a required field
      // is what actually routes this load through the retry branch.
      delete raw.defaultProvider;
      raw.apiKeys = [
        { id: "good", name: "usable", key: "ocx_data_usable", createdAt: "2026-07-31T00:00:00.000Z" },
        { id: "", name: 7 },
      ];
      writeRawConfig(raw);
      const loaded = loadConfig();
      expect(loaded.apiKeys ?? []).toHaveLength(1);
      expect(warnings.some(w => w.includes("apiKeys") && w.includes("skipped 1"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
  });

  test("the survivor persists through a later mutation", async () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: "good", name: "usable", key: "ocx_data_usable", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "", name: 7 },
    ];
    writeRawConfig(raw);

    const server = startServer(0);
    try {
      await keysRequest(server, "POST", { name: "added-later" });
      const stored = loadConfig().apiKeys ?? [];
      expect(stored.map(k => k.id)).toContain("good");
      expect(stored).toHaveLength(2);
    } finally {
      await server.stop(true);
    }
  });

  test("a legacy over-long name still loads", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: "legacy", name: "n".repeat(200), key: "ocx_data_legacy", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const kept = loadConfig().apiKeys ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]!.name).toHaveLength(200);
  });

  test("unknown per-key properties survive a load, mutate and save round trip", async () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      {
        id: "extra",
        name: "carries-extra",
        key: "ocx_data_extra",
        createdAt: "2026-07-31T00:00:00.000Z",
        futureField: "keep me",
      },
    ];
    writeRawConfig(raw);

    const server = startServer(0);
    try {
      await keysRequest(server, "POST", { name: "trigger-a-save" });
      const persisted = readRawConfig().apiKeys as Array<Record<string, unknown>>;
      const extra = persisted.find(k => k.id === "extra");
      expect(extra?.futureField).toBe("keep me");
    } finally {
      await server.stop(true);
    }
  });
  test("a repaired id is stable across loads, not reminted every parse", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: 7, name: "needs-an-id", key: "ocx_data_stableid", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const first = (loadConfig().apiKeys ?? [])[0]!.id;
    const second = (loadConfig().apiKeys ?? [])[0]!.id;
    expect(first).toBeTruthy();
    // Minting inside the schema transform handed out a new id on every parse, so
    // the GUI and the management routes disagreed after any restart. The repair is
    // derived from row position instead: same file in, same ids out, no I/O.
    expect(second).toBe(first);
    // And it must NOT write during a load — that put a stale snapshot on a
    // collision course with any concurrent legitimate save.
    expect((readRawConfig().apiKeys as Array<Record<string, unknown>>)[0]!.id).toBe(7);
  });

  test("diagnostics see the same repaired ids as loadConfig", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: 7, name: "needs-an-id", key: "ocx_data_diagnostics", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    // CLI show/get/export read diagnostics, not loadConfig. A repaired id that
    // only exists on one of those paths is not a stable id.
    const viaLoad = (loadConfig().apiKeys ?? [])[0]!.id;
    const viaDiagnostics = (readConfigDiagnostics().config.apiKeys ?? [])[0]!.id;
    expect(viaDiagnostics).toBeTruthy();
    expect(viaDiagnostics).toBe(viaLoad);
  });

  test("a synthesized id never steals an id another key already owns", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    // Row 1 needs an id and would naively take "salvaged-1" — which row 2
    // legitimately owns from an earlier normalization. Taking an id the user
    // already has is exactly what this repair must not do.
    raw.apiKeys = [
      { id: 7, name: "needs-an-id", key: "ocx_data_needsid", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "salvaged-1", name: "already-owns-it", key: "ocx_data_ownsit", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const kept = loadConfig().apiKeys ?? [];
    const ownsIt = kept.find(k => k.key === "ocx_data_ownsit")!;
    const needsId = kept.find(k => k.key === "ocx_data_needsid")!;
    expect(ownsIt.id).toBe("salvaged-1");
    expect(needsId.id).not.toBe("salvaged-1");
    expect(needsId.id).toBeTruthy();
  });

  test("the first holder of a duplicate id keeps it", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: "shared", name: "first", key: "ocx_data_firstdup", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "shared", name: "second", key: "ocx_data_seconddup", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const kept = loadConfig().apiKeys ?? [];
    expect(kept.find(k => k.key === "ocx_data_firstdup")!.id).toBe("shared");
    expect(kept.find(k => k.key === "ocx_data_seconddup")!.id).not.toBe("shared");
  });

  test("duplicate ids are separated so each key stays individually revocable", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    raw.apiKeys = [
      { id: "same", name: "one", key: "ocx_data_dupone", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "same", name: "two", key: "ocx_data_duptwo", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const kept = loadConfig().apiKeys ?? [];
    expect(kept).toHaveLength(2);
    expect(kept[0]!.id).not.toBe(kept[1]!.id);
  });

  test("a key with surrounding whitespace is dropped: it can never admit", () => {
    saveConfig(baseConfig());
    const raw = readRawConfig();
    // Admission trims the PRESENTED token but compares against the stored value
    // verbatim, so " ocx_data_spaced " matches neither form of itself.
    raw.apiKeys = [
      { id: "spaced", name: "unusable", key: " ocx_data_spaced ", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "real", name: "usable", key: "ocx_data_realkey", createdAt: "2026-07-31T00:00:00.000Z" },
    ];
    writeRawConfig(raw);

    const loaded = loadConfig();
    expect((loaded.apiKeys ?? []).map(k => k.key)).toEqual(["ocx_data_realkey"]);
    expect(ownAdmissionTokens(loaded)).toEqual(["ocx_data_realkey"]);
  });
});
