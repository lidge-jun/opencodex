import { USAGE_APP_ACCEPT } from "../../src/usage/app-breakdown";
/**
 * #6957: the Home end of the Remote Link management relay, through the real hub-link listener.
 *
 * The link key admits only allowlisted GET reads under /v1/link-management; every other method,
 * path or refresh query is a 404 before a handler runs, and the prefix does not exist on the
 * public listener at all. The Codex settings document is what a Child applies when it syncs.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import { isPassiveRead, runPassiveReadSync } from "../../src/lib/passive-read";
import { safeConfigDTO } from "../../src/server/auth-cors";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { linkStorePath } from "../../src/link/paths";
import { writeLinkStore } from "../../src/link/store";
import { parseHomeCodexSettingsDocument } from "../../src/link/codex-settings";
import { LINK_MANAGEMENT_READ_PATHS, linkChildManagementRefusal } from "../../src/link/management-routes";
import { hubRelayDigest, hubRelayEnrollmentProof } from "../../src/remote/hub-management-relay";
import { admitHubRelayRead, HUB_RELAY_IDLE_TTL_MS, issueHubRelayCredential } from "../../src/server/hub-relay-auth";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS } from "../helpers/remove-tree";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const ENV_KEY = "link-mgmt-env-admission";
const OTHER_KEY = "link-mgmt-other-admission";
const LINKED_KEY = "link-mgmt-linked-admission";
const LINKED_ID = "linked-key";
const ADMIN_KEY = "link-mgmt-admin-admission";
// Starting a real Home or exercising every management route can span several Windows ACL writes.
const windowsManagementTimeout = process.platform === "win32" ? 20_000 : undefined;
const PROVIDER_SECRET = "fixture-provider-credential-not-relayed";
/** A provider still waiting for its first model choice: discovery would decide it and save. */
const PENDING_MODELS = Array.from({ length: 20 }, (_, index) => `pending-model-${index + 1}`);
/** The query each allowlisted read needs to reach its handler's work, as the CLI sends it. */
const READ_QUERY: Record<string, string> = { "/api/providers/keys": "?name=mock", "/api/oauth/accounts": "?provider=anthropic" };

const previous = {
  apiToken: process.env.OPENCODEX_API_AUTH_TOKEN,
  adminToken: process.env.OPENCODEX_ADMIN_AUTH_TOKEN,
};
let home: TempHome;
let server: { stop(closeActiveConnections?: boolean): Promise<void>; url: URL } | null = null;
/** Every request a Home handler sends to a provider upstream lands here. */
let upstream: ReturnType<typeof Bun.serve> | null = null;
let upstreamHits = 0;
/** Requests that left the machine (answered locally here), and everything a passive read did. */
let externalCalls: string[] = [];
let passiveEffects: string[] = [];
let restoreWatchers: Array<() => void> = [];
const pendingManagementRequests = new Map<symbol, string>();

/**
 * Answer every non-loopback request locally, so no test here reaches a real provider, and record
 * any fetch, child process or file mutation made inside a passive read, whatever started it.
 */
function watchHomeEffects(): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (isPassiveRead()) passiveEffects.push(`fetch ${url}`);
    if (/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])[:/]/.test(url)) return originalFetch(input, init);
    externalCalls.push(url);
    return Promise.resolve(Response.json({ error: "fixture upstream" }, { status: 503 }));
  }) as typeof fetch;
  restoreWatchers.push(() => { globalThis.fetch = originalFetch; });
  const wrap = (target: object, names: string[], label: string, mutates: (args: unknown[]) => boolean = () => true) => {
    for (const name of names) {
      const original = (target as Record<string, (...args: unknown[]) => unknown>)[name]!;
      const spy = spyOn(target as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
        if (isPassiveRead() && mutates(args)) passiveEffects.push(`${label}.${name} ${String(args[0])}`);
        return original.apply(this, args);
      });
      restoreWatchers.push(() => spy.mockRestore());
    }
  };
  wrap(childProcess, ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync"], "child_process");
  wrap(Bun, ["spawn", "spawnSync", "write"], "Bun");
  wrap(fs, ["writeFileSync", "appendFileSync", "copyFileSync", "renameSync", "chmodSync", "mkdirSync", "rmSync", "unlinkSync",
    "writeSync", "ftruncateSync", "truncateSync", "linkSync", "symlinkSync", "utimesSync"], "fs");
  wrap(fsPromises, ["writeFile", "appendFile", "copyFile", "rename", "chmod", "mkdir", "rm", "unlink", "truncate"], "fs/promises");
  wrap(fs, ["openSync"], "fs", opensForWrite);
  wrap(fsPromises, ["open"], "fs/promises", opensForWrite);
}

/**
 * Opening for reading is a read; a flag that can create, truncate or change a file is a write.
 * Numeric flags are judged by their write bits, so a read-only open with modifiers such as
 * O_NONBLOCK (the bounded macOS Info.plist identity read, #6973) stays a read.
 */
function opensForWrite(args: unknown[]): boolean {
  const flags = args[1];
  if (flags === undefined) return false;
  if (typeof flags === "number") {
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
    return (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0;
  }
  return !["r", "rs", "sr"].includes(String(flags));
}

test("a Windows Child's update refusal gives local-update guidance; other refusals and platforms are unchanged (#9172)", () => {
  const win = linkChildManagementRefusal("Home home-mac", "lnk_0123456789abcdef", "GET /api/update/check", "win32");
  expect(win).toContain("Remote Link Child managed by Home home-mac (link lnk_0123456789abcdef)");
  expect(win).toContain("Remote updates aren't supported for this Windows device. Update OpenCodex directly on the Windows computer.");
  expect(win).toContain("No request was sent.");
  expect(win).not.toContain("runs on the Home");
  expect(linkChildManagementRefusal("Home home-mac", "lnk_0123456789abcdef", "GET /api/update/check", "linux")).toContain("runs on the Home, not on this Child");
  expect(linkChildManagementRefusal("Home home-mac", "lnk_0123456789abcdef", "PUT /api/settings", "win32")).toContain("runs on the Home, not on this Child");
});
test("the passive effect watcher classifies opens by their write capability", () => {
  const { O_RDONLY, O_NONBLOCK, O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  for (const flags of [undefined, "r", "rs", "sr", O_RDONLY, O_RDONLY | O_NONBLOCK]) {
    expect(opensForWrite(["/fixture", flags])).toBe(false);
  }
  for (const flags of ["w", "wx", "w+", "a", "ax", "a+", "as", "r+", "rs+", O_WRONLY, O_RDWR, O_RDONLY | O_CREAT, O_RDONLY | O_TRUNC, O_WRONLY | O_APPEND]) {
    expect(opensForWrite(["/fixture", flags])).toBe(true);
  }
});

/** Every file under the Home's config and Codex homes, with what a write would change. */
function durableState(): Record<string, string> {
  const state: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      try {
        const stat = fs.statSync(path);
        state[path] = `${stat.size}:${stat.mtimeMs}:${stat.mode}`;
      } catch { state[path] = "vanished"; }
    }
  };
  walk(home.root);
  return state;
}

function key(id: string, value: string) {
  return { id, name: id, key: value, createdAt: "2026-09-25T00:00:00.000Z" };
}

function config(): OcxConfig {
  return {
    port: 0,
    hostname: "0.0.0.0",
    runtimeRole: "hub",
    defaultProvider: "mock",
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true, apiKey: PROVIDER_SECRET, models: ["test-model"], selectedModels: ["test-model"] },
      pending: {
        adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true, liveModels: false, models: PENDING_MODELS,
        initialModelSelection: { version: 1, registrationId: "69596959-6959-4959-8959-695969596959", status: "pending" },
      },
      live: { adapter: "openai-chat", baseUrl: `${upstream!.url.origin}/v1`, allowPrivateNetwork: true, apiKey: "fixture-live-upstream-key" },
      // A provider whose quota the Home probes upstream on a cold cache.
      openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-openrouter-key", liveModels: false, models: ["openrouter/auto"] },
      // Canonical OpenAI: the sidecar reads then ask whether native main may be used.
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
      "openai-apikey": {
        adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key", apiKey: "fixture-openai-api-key",
        liveModels: false, models: ["gpt-6-sol"], headers: { "OpenAI-Organization": "org-fixture-home" },
      },
    },
    // A Codex pool account whose token has expired: reading its quota would refresh the token first.
    codexAccounts: [{ id: "pool-expired", email: "pool-expired@example.test", plan: "plus", isMain: false }],
    apiKeys: [key("other-key", OTHER_KEY), key(LINKED_ID, LINKED_KEY)],
    clientIntegrations: { codex: false },
    fastMode: true,
    multiAgentMode: "v1",
    injectionModel: "mock/test-model",
    injectionEffort: "high",
    syncCodexSubagentDefaults: true,
    webSearchSidecar: { enabled: false },
  } as OcxConfig;
}

async function linkBase(): Promise<string> {
  const linkPort = JSON.parse(await Bun.file(linkStorePath()).text()).listenerPort as number;
  return `http://127.0.0.1:${linkPort}`;
}

function get(base: string, path: string, credential?: string, init: RequestInit = {}): Promise<Response> {
  const label = `${init.method ?? "GET"} ${path}`;
  const id = Symbol(label);
  pendingManagementRequests.set(id, label);
  return fetch(`${base}${path}`, {
    ...init,
    headers: { ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...(init.headers as Record<string, string> | undefined) },
  }).finally(() => pendingManagementRequests.delete(id));
}

async function startRelayFixture(): Promise<void> {
  home = createTempHome("ocx-link-mgmt-");
  process.env.OPENCODEX_API_AUTH_TOKEN = ENV_KEY;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_KEY;
  upstreamHits = 0;
  externalCalls = [];
  passiveEffects = [];
  watchHomeEffects();
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      upstreamHits += 1;
      return Response.json({ object: "list", data: [{ id: "live-a", object: "model" }, { id: "live-b", object: "model" }] });
    },
  });
  mkdirSync(home.codexHome, { recursive: true });
  writeFileSync(join(home.codexHome, "opencodex-catalog.json"), JSON.stringify({ models: [{ slug: "mock/test-model" }] }));
  writeFileSync(join(home.codexHome, "config.toml"), "");
  saveCodexAccountCredential("pool-expired", {
    accessToken: "access-pool-expired", refreshToken: "refresh-pool-expired",
    expiresAt: Date.now() - 60_000, chatgptAccountId: "acct-pool-expired",
  });
  // A malformed, loosely permitted OAuth store: a Home load tightens permissions without making a backup.
  writeFileSync(home.path("auth.json"), "{ not json", { mode: 0o644 });
  const { saveConfig } = await import("../../src/config");
  writeLinkStore(linkStorePath(), {
    version: 1,
    listenerPort: null,
    links: [{
      id: "lnk_0123456789abcdef",
      alias: "mgmt-test",
      direction: "client-initiated",
      hostKeyFingerprint: "SHA256:abcdefghijklmnop",
      tunnelPort: 2222,
      apiKeyId: LINKED_ID,
      createdAt: "2026-09-25T00:00:00.000Z",
    }],
  });
  saveConfig(config());
  const { startServer } = await import("../../src/server");
  server = startServer(0);
}

async function stopRelayFixture(drainTimeoutMs = 4_000): Promise<void> {
  try {
    try {
      if (server) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), drainTimeoutMs); });
        let result: "stopped" | "timeout";
        try { result = await Promise.race([server.stop(false).then(() => "stopped" as const), expired]); }
        finally { clearTimeout(timer); }
        if (result === "timeout") {
          const requests = [...pendingManagementRequests.values()].join(", ") || "unknown active management request";
          try { await server.stop(true); }
          catch (cause) { throw new Error(`Management fixture shutdown timed out waiting for ${requests}; forced stop failed`, { cause }); }
          throw new Error(`Management fixture shutdown timed out waiting for ${requests}`);
        }
      }
    } finally {
      await upstream?.stop(true);
    }
  } finally {
    server = null;
    upstream = null;
    try {
      // Keep both homes and the fetch guard active until startup work releases its handles.
      await home?.removeAfterBackgroundWork();
    } finally {
      for (const restore of restoreWatchers.splice(0).reverse()) restore();
      if (previous.apiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
      else process.env.OPENCODEX_API_AUTH_TOKEN = previous.apiToken;
      if (previous.adminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previous.adminToken;
    }
  }
}

function useRelayFixture(): void {
  let startup: Promise<void>;
  beforeEach(() => {
    // Publish the handle before setup can yield inside a native Windows call.
    startup = Promise.resolve().then(startRelayFixture);
    return startup;
  }, windowsManagementTimeout);
  afterEach(async () => {
    // A timed-out beforeEach can still finish and publish its listener during teardown.
    try { await startup; } finally { await stopRelayFixture(); }
  }, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);
}

test("fixture teardown waits for a delayed management handler before removing its home", async () => {
  home = createTempHome("ocx-link-mgmt-drain-");
  const root = home.root;
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let observed: { exists: boolean; configHome: string | undefined } | undefined;
  const listener = Bun.serve({ port: 0, async fetch() {
    started();
    await gate;
    observed = { exists: existsSync(root), configHome: process.env.OPENCODEX_HOME };
    return new Response("done");
  } });
  server = listener;
  const request = get(listener.url.origin, "/delayed-management").catch(() => undefined);
  await entered;
  let stopped = false;
  const stopping = stopRelayFixture().then(() => { stopped = true; });
  await Bun.sleep(50);
  const stoppedBeforeHandler = stopped;
  release();
  await stopping;
  await request;
  expect(stoppedBeforeHandler).toBe(false);
  expect(observed).toEqual({ exists: true, configHome: root });
  expect(existsSync(root)).toBe(false);
});

test("fixture teardown forces a stuck listener and reports the request", async () => {
  home = createTempHome("ocx-link-mgmt-timeout-");
  const id = Symbol("stuck request");
  pendingManagementRequests.set(id, "GET /stuck-management");
  const calls: boolean[] = [];
  server = { url: new URL("http://127.0.0.1"), stop: async force => {
    calls.push(!!force);
    if (!force) await new Promise<void>(() => {});
  } };
  try {
    await expect(stopRelayFixture(10)).rejects.toThrow("timed out waiting for GET /stuck-management");
    expect(calls).toEqual([false, true]);
  } finally {
    pendingManagementRequests.delete(id);
  }
});

describe("Remote Link management relay on the Home", () => {
  useRelayFixture();
  test("legacy Link usage retains its original totals without changing direct or key-scoped reports", async () => {
    const entry = (apiKeyId: string) => ({ requestId: apiKeyId, apiKeyId, timestamp: Date.now(), client: "claude_code",
      provider: "mock", model: "test-model", status: 200, durationMs: 42, usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 4 }, cacheProvenance: "observed" });
    writeFileSync(home.path("usage.jsonl"), [LINKED_ID, "other-key"].map(id => JSON.stringify(entry(id))).join("\n") + "\n");
    const base = await linkBase();
    const path = "/api/usage?range=all";
    const linkPath = `/v1/link-management${path}`;
    const direct = async () => (await get(server!.url.origin, path, undefined, { headers: { "x-opencodex-api-key": ADMIN_KEY } })).json();
    const before = await direct();
    const metrics = { nonReadInputTokens: 12, nonReadInputRequests: 2, breakdownRequests: 2, durationMs: 84, durationSamples: 2 };
    expect(before.summary).toMatchObject(metrics);
    for (const suffix of ["", "&provider=mock"]) {
      const response = await get(base, linkPath + suffix, LINKED_KEY);
      expect(response.status).toBe(200);
      const report = await response.json();
      expect(report.summary).toMatchObject({ requests: 2, totalTokens: 24 });
      for (const key of Object.keys(metrics)) expect(report.summary).not.toHaveProperty(key);
    }
    expect((await direct()).summary).toEqual(before.summary);
    const scoped = await get(base, `${linkPath}&client=all&device=key&apiKeyId=${LINKED_ID}`, LINKED_KEY);
    expect((await scoped.json()).summary).toMatchObject({ requests: 1, durationMs: 42, nonReadInputTokens: 6 });
  });

  test("keeps linked usage readable by dashboard versions with the original app roster", async () => {
    writeFileSync(join(home.root, "usage.jsonl"), JSON.stringify({
      requestId: "new-app", apiKeyId: LINKED_ID, timestamp: Date.now(), client: "hermes",
      provider: "mock", model: "test-model", status: 200, durationMs: 1, usageStatus: "reported",
      usage: { inputTokens: 2, outputTokens: 1 },
    }) + "\n");
    const usagePath = "/v1/link-management/api/usage?range=all&client=all&device=key&apiKeyId=linked-key";
    const base = await linkBase();
    const legacy = await get(base, usagePath, LINKED_KEY);
    expect(legacy.status).toBe(200);
    const legacyReport = await legacy.json();
    expect(legacyReport.summary).toMatchObject({ requests: 1, totalTokens: 3 });
    expect(legacyReport).not.toHaveProperty("apps");

    const current = await get(base, usagePath, LINKED_KEY, { headers: { accept: USAGE_APP_ACCEPT } });
    expect(current.status).toBe(200);
    const currentReport = await current.json();
    expect(currentReport.summary).toEqual(legacyReport.summary);
    expect(currentReport.sourceFilter).toEqual(legacyReport.sourceFilter);
    expect(currentReport.apps).toMatchObject([{ client: "hermes", requests: 1 }]);
  });

  test("Hub relay credentials are enrollment-bound, read-only, and revocable", async () => {
    const base = `http://127.0.0.1:${server!.url.port}`;
    const issuePath = "/api/hub-relay/credential";
    const enrollment = (key: string, operation: "issue" | "read" | "revoke", credential = "") => ({
      "x-opencodex-hub-enrollment-id": "other-key",
      "x-opencodex-hub-enrollment-proof": hubRelayEnrollmentProof(key, "other-key", operation, credential),
    });
    const issue = (key: string) => get(base, issuePath, ADMIN_KEY, { method: "POST", headers: enrollment(key, "issue") });
    expect((await get(base, issuePath, ADMIN_KEY, {
      method: "POST", headers: enrollment(LINKED_KEY, "issue"),
    })).status).toBe(401);
    expect((await get(base, issuePath, undefined, {
      method: "POST", headers: enrollment(OTHER_KEY, "issue"),
    })).status).toBe(401);
    const first = await issue(OTHER_KEY);
    expect(first.status).toBe(201);
    const { token } = await first.json() as { token: string };
    const read = (path: string, credential = token, key = OTHER_KEY, method = "GET") => {
      const at = String(Date.now());
      return get(base, path, credential, { method, headers: {
        "x-opencodex-hub-enrollment-id": "other-key",
        "x-opencodex-hub-proof-time": at,
        "x-opencodex-hub-enrollment-proof": hubRelayEnrollmentProof(key, "other-key", "read", credential, { at, method, target: path }),
      } });
    };
    const quotas = "/api/hub-relay/read/api/provider-quotas";
    externalCalls.length = 0;
    expect((await read(quotas)).status).toBe(200);
    expect(await (await read(quotas, token, OTHER_KEY, "HEAD")).text()).toBe("");
    expect(externalCalls).toEqual([]);
    expect((await read(quotas, token, LINKED_KEY)).status).toBe(401);
    expect((await get(base, quotas, token)).status).toBe(401);
    expect((await read("/api/settings")).status).toBe(401);
    expect((await read("/api/provider-quotas")).status).toBe(401);
    expect((await read("/api/keys/reveal", token, OTHER_KEY, "POST")).status).toBe(401);
    expect((await read("/api/session/logout", token, OTHER_KEY, "POST")).status).toBe(401);
    expect((await read("/api/hub-relay/read/api/session/logout", token, OTHER_KEY, "POST")).status).toBe(401);
    expect((await read(`${quotas}?refresh=1`)).status).toBe(401);

    const keys = "/api/hub-relay/read/api/providers/keys?name=mock";
    const safeKeys = { activeId: "relay-key-1", keys: [{ id: "relay-key-1", active: true }] };
    expect(await (await read(keys)).json()).toEqual(safeKeys);
    expect(await (await get(base, keys, ADMIN_KEY)).json()).toEqual(safeKeys);
    const head = await read(keys, token, OTHER_KEY, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await read(`${keys}&quota=1`)).status).toBe(401);

    const now = Date.now();
    const usage = (requestId: string, apiKeyId: string, timestamp: number) => ({
      requestId, apiKeyId, timestamp, provider: "mock", model: "test-model",
      status: 200, durationMs: 1, usageStatus: "unreported",
    });
    writeFileSync(home.path("usage.jsonl"), [
      usage("another-client", LINKED_ID, now - 1_000), usage("this-client", "other-key", now),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const usagePath = "/api/hub-relay/read/api/usage?range=all";
    const aggregates = await import("../../src/server/management/usage-aggregate-cache");
    const filtered = spyOn(aggregates, "getFilteredUsageAggregate");
    let scopedUsage: unknown;
    try {
      scopedUsage = await (await read(usagePath)).json();
      expect(filtered.mock.calls.at(-1)?.[2]).toBeInstanceOf(AbortSignal);
    } finally {
      filtered.mockRestore();
    }
    expect(scopedUsage).toMatchObject({ source: "hub", scope: "client", summary: { requests: 1 } });
    for (const field of ["snapshotWindowStart", "snapshotWindowEnd", "accounts"]) expect(scopedUsage).not.toHaveProperty(field);
    expect((await read(`${usagePath}&apiKeyId=${LINKED_ID}`)).status).toBe(401);

    const reissue = await issue(OTHER_KEY);
    expect(reissue.status).toBe(201);
    const { token: preRotation } = await reissue.json() as { token: string };
    expect((await read(quotas)).status).toBe(401);
    expect((await read(quotas, preRotation)).status).toBe(200);
    const start = await get(base, "/api/keys/rotate", ADMIN_KEY, {
      method: "POST", body: JSON.stringify({ id: "other-key" }),
    });
    expect(start.status).toBe(201);
    const { rotationId, key } = await start.json() as { rotationId: string; key: string };
    expect((await get(base, "/api/keys/rotate/commit", ADMIN_KEY, {
      method: "POST", body: JSON.stringify({ id: "other-key", rotationId }),
    })).status).toBe(200);
    expect((await read(quotas, preRotation)).status).toBe(401);
    expect((await read(quotas, preRotation, key)).status).toBe(401);
    const replacement = await issue(key);
    expect(replacement.status).toBe(201);
    const { token: rotated } = await replacement.json() as { token: string };
    expect(rotated).not.toBe(token);
    expect((await read(quotas)).status).toBe(401);
    expect((await read(quotas, rotated, key)).status).toBe(200);
    const staleDigest = hubRelayDigest(preRotation);
    expect((await get(base, issuePath, undefined, {
      method: "DELETE",
      headers: { ...enrollment(key, "revoke", staleDigest), "x-opencodex-hub-relay-revoke": staleDigest },
    })).status).toBe(204);
    expect((await read(quotas, rotated, key)).status).toBe(200);
    const digest = hubRelayDigest(rotated);
    expect((await get(base, issuePath, undefined, {
      method: "DELETE", headers: { ...enrollment(key, "revoke", digest), "x-opencodex-hub-relay-revoke": digest },
    })).status).toBe(204);
    expect((await read(quotas, rotated, key)).status).toBe(401);
  });

  test("an authenticated relay read renews the idle lease and expiry fences an offline disconnect", async () => {
    const owner = {};
    const live = config();
    const enrollment = (operation: "issue" | "read", credential = "") => ({
      "x-opencodex-hub-enrollment-id": "other-key",
      "x-opencodex-hub-enrollment-proof": hubRelayEnrollmentProof(OTHER_KEY, "other-key", operation, credential),
    });
    const response = issueHubRelayCredential(owner, new Request("http://hub.test/api/hub-relay/credential", {
      method: "POST", headers: enrollment("issue"),
    }), live, 0);
    expect(response.status).toBe(201);
    const { token } = await response.json() as { token: string };
    const target = "/api/hub-relay/read/api/usage";
    const signedRead = (wallTime: number) => {
      const at = String(wallTime);
      return new Request("http://hub.test" + target, { headers: {
        "x-opencodex-hub-enrollment-id": "other-key",
        "x-opencodex-hub-proof-time": at,
        "x-opencodex-hub-enrollment-proof": hubRelayEnrollmentProof(OTHER_KEY, "other-key", "read", token, { at, method: "GET", target }),
      } });
    };
    const wallTime = 1_780_000_000_000;
    const captured = signedRead(wallTime);
    const otherTarget = new Request("http://hub.test/api/hub-relay/read/api/provider-quotas", { headers: captured.headers });
    expect(admitHubRelayRead(owner, otherTarget, live, token, 1, wallTime)).toBeNull();
    expect(admitHubRelayRead(owner, new Request(captured, { method: "HEAD" }), live, token, 1, wallTime)).toBeNull();
    const renewedAt = HUB_RELAY_IDLE_TTL_MS - 1;
    expect(admitHubRelayRead(owner, captured, live, token, renewedAt, wallTime + renewedAt)).toBeNull();
    const renewed = signedRead(wallTime + renewedAt);
    expect(admitHubRelayRead(owner, renewed, live, token, renewedAt, wallTime + renewedAt)).toBe("other-key");
    expect(admitHubRelayRead({}, renewed, live, token, renewedAt, wallTime + renewedAt)).toBeNull();
    const expiredAt = renewedAt + HUB_RELAY_IDLE_TTL_MS;
    expect(admitHubRelayRead(owner, signedRead(wallTime + expiredAt), live, token, expiredAt, wallTime + expiredAt)).toBeNull();
  });

  test("a disabled or expired key is issued no relay lease and its live lease stops at the next read", async () => {
    const owner = {};
    const live = config();
    const entry = live.apiKeys![0]!;
    const issue = () => issueHubRelayCredential(owner, new Request("http://hub.test/api/hub-relay/credential", {
      method: "POST",
      headers: {
        "x-opencodex-hub-enrollment-id": "other-key",
        "x-opencodex-hub-enrollment-proof": hubRelayEnrollmentProof(OTHER_KEY, "other-key", "issue", ""),
      },
    }), live, 0);
    const response = issue();
    expect(response.status).toBe(201);
    const { token } = await response.json() as { token: string };
    const target = "/api/hub-relay/read/api/usage";
    const wallTime = 1_780_000_000_000;
    const read = () => {
      const at = String(wallTime);
      return admitHubRelayRead(owner, new Request("http://hub.test" + target, { headers: {
        "x-opencodex-hub-enrollment-id": "other-key",
        "x-opencodex-hub-proof-time": at,
        "x-opencodex-hub-enrollment-proof": hubRelayEnrollmentProof(OTHER_KEY, "other-key", "read", token, { at, method: "GET", target }),
      } }), live, token, 1, wallTime);
    };
    expect(read()).toBe("other-key");
    entry.disabled = true;
    expect(read()).toBeNull();
    expect(issue().status).toBe(401);
    delete entry.disabled;
    entry.expiresAt = new Date(Date.now() - 1).toISOString();
    expect(read()).toBeNull();
    expect(issue().status).toBe(401);
    delete entry.expiresAt;
    expect(read()).toBe("other-key");
  });

  test("Hub dashboard relay reads a cold quota cache without starting a provider probe", async () => {
    const base = `http://127.0.0.1:${server!.url.port}`;
    externalCalls.length = 0;
    const response = await get(base, "/api/hub-relay/read/api/provider-quotas", ADMIN_KEY);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("reports");
    expect(externalCalls).toEqual([]);
    expect(passiveEffects).toEqual([]);
  });

  test("linked and Hub quota reads omit the OpenAI organization the Home itself can see", async () => {
    const homeBase = `http://127.0.0.1:${server!.url.port}`;
    const link = await linkBase();
    for (const path of ["/api/provider-quotas", "/api/unified-quotas"]) {
      const own = await get(homeBase, path, ADMIN_KEY);
      expect(own.status).toBe(200);
      expect(await own.text()).toContain("org-fixture-home");
      const linked = await get(link, `/v1/link-management${path}`, LINKED_KEY);
      expect(linked.status).toBe(200);
      const text = await linked.text();
      expect(text).toContain("openaiPrepaidBalance");
      expect(text).not.toContain("org-fixture-home");
    }
    const hub = await get(homeBase, "/api/hub-relay/read/api/provider-quotas", ADMIN_KEY);
    expect(hub.status).toBe(200);
    const text = await hub.text();
    expect(text).toContain("openaiPrepaidBalance");
    expect(text).not.toContain("org-fixture-home");
  });

  test("the linked account list omits the Anthropic organization name", async () => {
    writeFileSync(home.path("auth.json"), JSON.stringify({ anthropic: {
      activeAccountId: "fixture-row",
      accounts: [{ id: "fixture-row", credential: {
        access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3600_000,
        organizationName: "Synthetic Workspace",
      } }],
    } }), { mode: 0o600 });
    const response = await get(await linkBase(), "/v1/link-management/api/oauth/accounts?provider=anthropic", LINKED_KEY,
      { headers: { "X-OpenCodex-Pool-Circuits": "1" } });
    expect(response.status).toBe(200);
    const body = await response.json() as { accounts: Array<{ id: string }> };
    expect(body.accounts.map(account => account.id)).toEqual(["fixture-row"]);
    expect(body.accounts[0]).not.toHaveProperty("organizationName");
    expect(body).not.toHaveProperty("pool");
  });

  test("new source filters stay bound to the admitted link key for GET and HEAD", async () => {
    const base = await linkBase();
    const now = Date.now();
    const usage = (requestId: string, apiKeyId: string, timestamp: number) => ({ requestId, apiKeyId, timestamp,
      provider: "mock", model: "test-model", status: 200, durationMs: 1, usageStatus: "unreported", client: "codex_cli" });
    writeFileSync(home.path("usage.jsonl"), [usage("other-old", "other-key", now - 5000),
      usage("own", LINKED_ID, now), usage("other-new", "other-key", now + 5000)]
      .map(row => JSON.stringify(row)).join("\n") + "\n");
    const own = "/v1/link-management/api/usage?client=codex&device=key&apiKeyId=linked-key";
    const forbidden = [
      "?classifierStage=all", "?range=7d&classifierStage=stage1", "?classifierStage=",
      "?classifierStage=stage1&classifierStage=stage2",
      "?client=codex&device=key&apiKeyId=linked-key&classifierStage=stage2",
      "?client=codex&device=all", "?client=codex&device=no-key",
      "?client=codex&device=key&apiKeyId=other-key", "?client=codex&device=key",
      "?client=codex&device=key&apiKeyId=linked-key&apiKeyId=other-key",
    ];
    for (const method of ["GET", "HEAD"]) {
      const allowed = await get(base, own, LINKED_KEY, { method });
      expect(allowed.status).toBe(200);
      if (method === "GET") {
        const body = await allowed.json() as { snapshotWindowStart: number; snapshotWindowEnd: number };
        expect([body.snapshotWindowStart, body.snapshotWindowEnd]).toEqual([now, now]);
      }
      for (const query of forbidden) {
        expect((await get(base, `/v1/link-management/api/usage${query}`, LINKED_KEY, { method })).status).toBe(403);
      }
      expect((await get(base, "/v1/link-management/api/usage", LINKED_KEY, { method })).status).toBe(200);
    }
    const { handleLinkManagementRequest } = await import("../../src/server/index/link-management");
    const url = new URL(`http://127.0.0.1${own}`);
    expect((await handleLinkManagementRequest(new Request(url), url, config(), {}, undefined, undefined)).status).toBe(403);
  });

  test("an enrolled Hub read keeps its own cancellation signal through projection", async () => {
    const { dispatchPassiveManagementRead } = await import("../../src/server/index/passive-management-read");
    const aggregates = await import("../../src/server/management/usage-aggregate-cache");
    const filtered = spyOn(aggregates, "getFilteredUsageAggregate");
    try {
      const enrollment = { keyId: "other-key", stillAdmitted: () => true };
      const first = new AbortController();
      const second = new AbortController();
      const read = (signal: AbortSignal) => dispatchPassiveManagementRead(
        "GET", "/api/usage?range=all", config(), {}, undefined, { enrollment }, null, signal,
      );
      const replies = await Promise.all([read(first.signal), read(second.signal)]);
      expect(replies.map(reply => reply.status)).toEqual([200, 200]);
      const signals = filtered.mock.calls.map(args => args[2]);
      expect(signals.map(signal => signal?.aborted)).toEqual([false, false]);
      first.abort();
      expect(signals.map(signal => signal?.aborted)).toEqual([true, false]);
    } finally {
      filtered.mockRestore();
    }
  });

  test("the filtered usage read follows the link request's cancellation signal", async () => {
    const { handleLinkManagementRequest } = await import("../../src/server/index/link-management");
    const aggregates = await import("../../src/server/management/usage-aggregate-cache");
    const filtered = spyOn(aggregates, "getFilteredUsageAggregate");
    try {
      const controller = new AbortController();
      const url = new URL("http://127.0.0.1/v1/link-management/api/usage?client=codex&device=key&apiKeyId=linked-key");
      const request = new Request(url, { signal: controller.signal });
      const response = await handleLinkManagementRequest(request, url, config(), {}, undefined, LINKED_ID);
      expect(response.status).toBe(200);
      const signal = filtered.mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      controller.abort();
      expect(signal?.aborted).toBe(true);
    } finally {
      filtered.mockRestore();
    }
  });

  test("admits allowlisted reads only with the link key", async () => {
    const base = await linkBase();
    for (const credential of [undefined, ENV_KEY, OTHER_KEY]) {
      const refused = await get(base, "/v1/link-management/api/effort-caps", credential);
      expect({ credential, status: refused.status }).toEqual({ credential, status: 401 });
    }
    const caps = await get(base, "/v1/link-management/api/effort-caps", LINKED_KEY);
    expect(caps.status).toBe(200);
    expect(caps.headers.get("cache-control")).toBe("no-store");
    expect(Array.isArray((await caps.json() as { efforts?: unknown }).efforts)).toBe(true);
    const head = await get(base, "/v1/link-management/api/settings", LINKED_KEY, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("relays a masked projection and never a provider credential", async () => {
    const providers = await get(await linkBase(), "/v1/link-management/api/providers", LINKED_KEY, {
      headers: { cookie: "session=browser", "x-opencodex-gui-origin": "http://127.0.0.1:1" },
    });
    expect(providers.status).toBe(200);
    const text = await providers.text();
    expect(text).not.toContain(PROVIDER_SECRET);
    expect(text).not.toContain(LINKED_KEY);
    const rows = JSON.parse(text) as Array<{ name: string; hasApiKey: boolean }>;
    expect(rows.find(row => row.name === "mock")?.hasApiKey).toBe(true);
    const keys = await get(await linkBase(), "/v1/link-management/api/providers/keys?name=mock", LINKED_KEY);
    expect(keys.status).toBe(200);
    expect(await keys.text()).not.toContain(PROVIDER_SECRET);
  });

  test("serves the Providers and Models page reads without a credential or discovery (#9865)", async () => {
    const base = await linkBase();
    upstreamHits = 0;
    const config = await get(base, "/v1/link-management/api/config", LINKED_KEY);
    expect(config.status).toBe(200);
    const configText = await config.text();
    expect(configText).not.toContain(PROVIDER_SECRET);
    expect(configText).not.toContain(LINKED_KEY);
    const body = JSON.parse(configText) as { defaultProvider: string; providers: Record<string, Record<string, unknown>> };
    expect(body.defaultProvider).toBe("mock");
    expect(body.providers.mock).toMatchObject({ hasApiKey: true, models: ["test-model"] });
    expect(body.providers.mock).not.toHaveProperty("apiKey");
    const selected = await get(base, "/v1/link-management/api/selected-models", LINKED_KEY);
    expect(selected.status).toBe(200);
    expect((await selected.json() as { selected: Record<string, string[]> }).selected).toEqual({ mock: ["test-model"] });
    const models = await get(base, "/v1/link-management/api/models", LINKED_KEY);
    expect(models.status).toBe(200);
    const modelsText = await models.text();
    expect(modelsText).not.toContain(PROVIDER_SECRET);
    // The configured roster without discovery: the static `models` id, not ids only discovery finds.
    const rows = JSON.parse(modelsText) as Array<{ provider: string; id: string; namespaced?: string }>;
    expect(rows.some(row => row.provider === "mock" && row.id === "test-model")).toBe(true);
    expect(rows.filter(row => row.provider === "live")).toEqual([]);
    expect(upstreamHits).toBe(0);
  });

  test("a passive config read strips the web-search bridge URL like a provider URL (#9865)", () => {
    const home = {
      port: 0,
      defaultProvider: "gateway",
      providers: {
        gateway: {
          adapter: "openai-responses", baseUrl: "https://gateway.example/v1", apiKey: PROVIDER_SECRET,
          webSearchBridge: { enabled: true, backend: "ollama", endpoint: "https://search.example/api/search?token=fixture-query-token#frag" },
        },
      },
    } as unknown as OcxConfig;
    const bridge = (dto: unknown) => (dto as { providers: Record<string, { webSearchBridge?: { endpoint?: string; backend?: string } }> })
      .providers.gateway!.webSearchBridge;
    expect(bridge(safeConfigDTO(home))?.endpoint).toContain("fixture-query-token");
    const passive = bridge(runPassiveReadSync(() => safeConfigDTO(home)));
    expect(passive).toEqual({ enabled: true, backend: "ollama", endpoint: "https://search.example/api/search" });
  });

  test("refuses writes, unlisted reads and refresh queries before a handler runs", async () => {
    const base = await linkBase();
    const refused: Array<[string, string]> = [
      ["PUT", "/v1/link-management/api/settings"],
      ["PUT", "/v1/link-management/api/pool/settings"],
      ["GET", "/v1/link-management/api/pool/settings?provider=openai"],
      ["PUT", "/v1/link-management/api/codex-auth/active"],
      ["POST", "/v1/link-management/api/providers"],
      ["DELETE", "/v1/link-management/api/providers"],
      ["GET", "/v1/link-management/api/logs"],
      ["GET", "/v1/link-management/api/provider-quotas?refresh=1"],
      ["GET", "/v1/link-management/api/codex-auth/accounts?refresh=1"],
      // Reads that make the Home do upstream work or persist discovery are not reads here.
      ["GET", "/v1/link-management/api/oauth/accounts?provider=anthropic&quota=1"],
      ["GET", "/v1/link-management/api/providers/keys?name=mock&quota=1"],
      ["GET", "/v1/link-management/api/model-presets"],
      ["GET", "/v1/link-management/api/subagent-models"],
      ["GET", "/v1/link-management/api/subagent-model-fallback"],
      ["GET", "/v1/link-management/api/diagnostics/project-config"],
      ["GET", "/v1/link-management/codex-settings?x=1"],
      ["GET", "/v1/link-management"],
    ];
    for (const [method, path] of refused) {
      const response = await get(base, path, LINKED_KEY, { method, ...(method === "GET" ? {} : { body: "{}" }) });
      expect({ method, path, status: response.status }).toEqual({ method, path, status: 404 });
    }
  });

  test("the prefix exists only on the link listener", async () => {
    const response = await get(server!.url.origin, "/v1/link-management/api/effort-caps", LINKED_KEY);
    expect(response.status).not.toBe(200);
    expect(await response.text()).not.toContain("efforts");
  });

  test("every allowlisted read names a real Home management route", async () => {
    const base = await linkBase();
    for (const path of LINK_MANAGEMENT_READ_PATHS) {
      // The key-pool read names its provider, as `ocx account` sends it.
      const query = path === "/api/providers/keys" ? "?name=mock" : "";
      const response = await get(base, `/v1/link-management${path}${query}`, LINKED_KEY);
      await response.body?.cancel();
      expect({ path, routed: response.status !== 404 && response.status !== 401 }).toEqual({ path, routed: true });
    }
  });

  test("no allowlisted read changes the Home config, reaches an upstream or starts a process (#6959)", async () => {
    const base = await linkBase();
    const { getConfigPath } = await import("../../src/config");
    const before = readFileSync(getConfigPath(), "utf8");
    expect(JSON.parse(before).providers.pending.initialModelSelection.status).toBe("pending");
    const admin = { headers: { "x-opencodex-api-key": ADMIN_KEY } };
    // The Home's live, in-memory configuration as its own dashboard reads it.
    const liveConfig = async () => {
      const response = await get(server!.url.origin, "/api/config", undefined, admin);
      expect(response.status).toBe(200);
      return await response.json() as { providers: Record<string, { initialModelSelection?: { status?: string } }> };
    };
    const liveBefore = await liveConfig();
    expect(liveBefore.providers.pending?.initialModelSelection?.status).toBe("pending");
    // Native main fenced because service ownership was unknown at boot: re-inspecting it from a
    // read would activate the native-main lifecycle and its recovery.
    const nativeStartup = await import("../../src/codex/native-profile-startup");
    let ownershipProbes = 0;
    const fence = nativeStartup.blockNativeMainStartupForUnownedServiceHome("ownership-unknown", {
      reprobe: () => { ownershipProbes += 1; return "unknown"; },
      expectedHomeId: "link-6959-home",
      startOwnedLifecycle: () => { throw new Error("fixture: not activated"); },
    });
    nativeStartup.__resetNativeMainOwnershipRetries();
    const durableBefore = durableState();
    upstreamHits = 0;
    passiveEffects = [];
    // Each read is judged against the state the previous read left, so one finding cannot hide another.
    const findings: Array<{ method: string; path: string; status: number; configChanged: boolean; effects: string[] }> = [];
    let current = before;
    for (const method of ["GET", "HEAD"]) {
      for (const path of LINK_MANAGEMENT_READ_PATHS) {
        const response = await get(base, `/v1/link-management${path}${READ_QUERY[path] ?? ""}`, LINKED_KEY, { method });
        await response.body?.cancel();
        const after = readFileSync(getConfigPath(), "utf8");
        const row = { method, path, status: response.status, configChanged: after !== current, effects: passiveEffects.splice(0) };
        if (row.status !== 200 || row.configChanged || row.effects.length > 0) findings.push(row);
        current = after;
      }
    }
    expect(findings).toEqual([]);
    expect(ownershipProbes).toBe(0);
    expect(durableState()).toEqual(durableBefore);
    // Work a read leaves scheduled stays in its passive scope. The longest ordinary delay among the
    // known producers is the responses snapshot debounce (SNAPSHOT_DEBOUNCE_MS, 2 s).
    await Bun.sleep(2_500);
    expect(passiveEffects).toEqual([]);
    expect(durableState()).toEqual(durableBefore);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
    expect(await liveConfig()).toEqual(liveBefore);
    expect(upstreamHits).toBe(0);

    // The fixture is live: the same reads made by the Home itself do each kind of work.
    const homeRead = async (path: string) => { await (await get(server!.url.origin, path, undefined, admin)).body?.cancel(); };
    const backups = () => readdirSync(home.root).filter(name => name.startsWith("auth.json.invalid-")).length;
    const backupsBefore = backups();
    await homeRead("/api/oauth/accounts?provider=anthropic");
    expect(backups()).toBe(backupsBefore);
    expect(readFileSync(home.path("auth.json"), "utf8")).toBe("{ not json");
    if (process.platform !== "win32") expect(fs.statSync(home.path("auth.json")).mode & 0o777).toBe(0o600);
    externalCalls = [];
    await homeRead("/api/provider-quotas");
    expect(externalCalls.some(url => url.includes("openrouter.ai"))).toBe(true);
    // The reads above may have used up the stored refresh token against the failing upstream.
    saveCodexAccountCredential("pool-expired", {
      accessToken: "access-pool-expired", refreshToken: "refresh-pool-expired-2",
      expiresAt: Date.now() - 60_000, chatgptAccountId: "acct-pool-expired",
    });
    // The damaged auth.json could hold the same ChatGPT token, and no token is sent before every such file can be read.
    writeFileSync(home.path("auth.json"), "{}", { mode: 0o600 });
    externalCalls = [];
    await homeRead("/api/codex-auth/accounts");
    expect(externalCalls.length).toBeGreaterThan(0);
    await homeRead("/api/sidecar-settings");
    expect(ownershipProbes).toBeGreaterThan(0);
    void fence.release();
    await homeRead("/api/models");
    expect(upstreamHits).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(getConfigPath(), "utf8")).providers.pending.initialModelSelection.status).not.toBe("pending");
    expect((await liveConfig()).providers.pending?.initialModelSelection?.status).not.toBe("pending");
    // Work a link read left scheduled would have run by now, still inside its passive scope.
    expect(passiveEffects).toEqual([]);
  }, windowsManagementTimeout);

  test("answers the injection model read from Home config without discovery", async () => {
    const response = await get(await linkBase(), "/v1/link-management/api/injection-model", LINKED_KEY);
    expect(response.status).toBe(200);
    const body = await response.json() as { model: string | null; effort: string | null; efforts: string[]; available: Array<{ namespaced: string }> };
    expect({ model: body.model, effort: body.effort }).toEqual({ model: "mock/test-model", effort: "high" });
    expect(body.efforts).toContain("high");
    const offered = body.available.map(row => row.namespaced);
    expect(offered).toContain("mock/test-model");
    expect(offered.some(slug => slug.startsWith("live/") || slug.startsWith("pending/"))).toBe(false);
    expect(upstreamHits).toBe(0);
  });

  test("publishes the Home's OpenCodex-owned Codex settings", async () => {
    const response = await get(await linkBase(), "/v1/link-management/codex-settings", LINKED_KEY);
    expect(response.status).toBe(200);
    const document = parseHomeCodexSettingsDocument(await response.json());
    expect(document?.settings).toEqual({
      fastMode: true,
      multiAgentMode: "v1",
      webSearchSidecarEnabled: false,
      subagentDefaults: { model: "mock/test-model", reasoningEffort: "high" },
    });
    expect(document?.home.name.length).toBeGreaterThan(0);
  });
});

describe("passive management reads (#6959)", () => {
  useRelayFixture();
  test("demote only memory-only stores when a usage read meets a full memory budget", async () => {
    const memory = await import("../../src/lib/app-owned-memory");
    const { runPassiveRead } = await import("../../src/lib/passive-read");
    const replay = await import("../../src/adapters/google-antigravity-replay");
    // A persisted replay session: evicting it rewrites antigravity-replay.json after a debounce.
    replay.__resetAntigravityReplayCache();
    replay.observeAntigravityReplay("gemini-3-pro", "-6959", [{ functionCall: { name: "get_x", args: { a: 1 } }, thoughtSignature: "sig-6959-0123456789abcdef" }]);
    expect(replay.antigravityReplaySessionKeysForTests().length).toBe(1);
    // A cache whose eviction is not declared memory-only.
    let undeclaredDemotions = 0;
    const unregisterCache = memory.registerRetainedStore({
      id: "fixture_undeclared_cache",
      category: "caches",
      snapshot: () => ({ count: 1, bytes: 1024, evictableBytes: 1024, pinnedBytes: 0, oldestAt: 0 }),
      evictOldest: () => { undeclaredDemotions += 1; return 0; },
    });
    // A resident continuation far over any budget: demoting it would spill it to disk.
    let continuationDemotions = 0;
    const unregister = memory.registerRetainedStore({
      id: "fixture_continuation",
      category: "continuation",
      snapshot: () => ({ count: 1, bytes: 8 * 1024 ** 3, evictableBytes: 8 * 1024 ** 3, pinnedBytes: 0, oldestAt: 1 }),
      evictOldest: () => { continuationDemotions += 1; return 0; },
    });
    try {
      // One ledger row, so a cold usage read builds and publishes its caches.
      writeFileSync(home.path("usage.jsonl"), `${JSON.stringify({
        requestId: "usage-6959", timestamp: Date.now() - 1_000, provider: "mock", model: "test-model",
        status: 200, durationMs: 1, usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, totalTokens: 2,
      })}\n`);
      const runs = () => memory.appOwnedBytesSnapshot().enforcement.runs;
      const before = runs();
      for (const method of ["GET", "HEAD"]) {
        for (const query of ["", "?range=7d", "?range=30d"]) {
          const response = await get(await linkBase(), `/v1/link-management/api/usage${query}`, LINKED_KEY, { method });
          expect(response.status).toBe(200);
          await response.body?.cancel();
        }
      }
      expect(runs()).toBeGreaterThan(before);
      expect(await runPassiveRead(async () => memory.enforceAppOwnedMemoryBudget())).toBeDefined();
      // Past the replay snapshot debounce: a demotion would have scheduled its write by now.
      await Bun.sleep(2_500);
      expect({ continuationDemotions, undeclaredDemotions, replaySessions: replay.antigravityReplaySessionKeysForTests().length, passiveEffects })
        .toEqual({ continuationDemotions: 0, undeclaredDemotions: 0, replaySessions: 1, passiveEffects: [] });
      // The Home's own enforcement demotes all three.
      memory.enforceAppOwnedMemoryBudget();
      expect(continuationDemotions).toBeGreaterThan(0);
      expect(undeclaredDemotions).toBeGreaterThan(0);
      expect(replay.antigravityReplaySessionKeysForTests().length).toBe(0);
    } finally {
      unregister();
      unregisterCache();
      replay.__resetAntigravityReplayCache();
    }
  });

  test("discover no models, so a pending provider stays pending", async () => {
    const { fetchAllModels } = await import("../../src/server/management/shared");
    const { getConfigPath, loadConfig } = await import("../../src/config");
    const { runPassiveRead } = await import("../../src/lib/passive-read");
    const before = readFileSync(getConfigPath(), "utf8");
    expect(await runPassiveRead(() => fetchAllModels(loadConfig()))).toEqual([]);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
    expect(upstreamHits).toBe(0);
  });

  test("serve the last startup-health reading without starting a diagnostic", async () => {
    const { getCachedStartupHealth, getStartupHealthSnapshot, resetStartupHealthCacheForTests } = await import("../../src/server/startup-health-cache");
    const { runPassiveRead } = await import("../../src/lib/passive-read");
    resetStartupHealthCacheForTests();
    let probes = 0;
    let reading: Awaited<ReturnType<typeof getCachedStartupHealth>> | null = null;
    const deps = {
      probe: async () => { probes += 1; return reading!; },
      waitForProbe: <T>(probe: Promise<T>) => probe,
    };
    try {
      reading = await runPassiveRead(async () => {
        getStartupHealthSnapshot(config(), deps);
        return await getCachedStartupHealth(config(), deps);
      });
      expect(reading.diagnosticStale).toBe(true);
      expect(probes).toBe(0);
      // The Home's own read of the same cold cache starts the diagnostic.
      await getCachedStartupHealth(config(), deps);
      expect(probes).toBe(1);
    } finally {
      resetStartupHealthCacheForTests();
    }
  });
});
