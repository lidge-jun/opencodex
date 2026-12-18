// INV-LINK-CODEX-ROUTING-01: an override changes only links.json; the routing read answers only the admitting key's own link.
/**
 * Per-link Codex routing against a real Home (structure/remote-link.md, "Per-link Codex routing"). Two ocx-child
 * leases are issued through the management API; GET /v1/link-management/codex-routing on the real link listener answers
 * each key its own link's routing and nothing a caller names; the Home keeps its own Codex routing byte for byte.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as desktopSwitches from "../../src/codex/desktop-switches";
import { HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED } from "../../src/codex/history-provider";
import type { OcxConfig } from "../../src/types";
import { linkStorePath } from "../../src/link/paths";
import { readLinkStore, writeLinkStore } from "../../src/link/store";
import { homeLinkChildParity } from "../../src/link/child-parity";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS } from "../helpers/remove-tree";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const ENV_KEY = "link-routing-env-admission";
const ADMIN_KEY = "link-routing-admin-admission";
const AUTHLESS_DIGEST = "f218c3aa8219b089cd37ecdf2f9bea9c8cc67244bdc561dbfc1e4a1526c738d6";
const DEFAULT_DIGEST = "a2e1df2b0b9d56a93451ced069b94febaf10d07bd038b1b5ebacda849cea8378";
const SETTINGS_DIGEST = "c".repeat(64);
const HOME_CODEX_CONFIG = 'openai_base_url = "http://127.0.0.1:10100/v1"\n';
const previous = { apiToken: process.env.OPENCODEX_API_AUTH_TOKEN, adminToken: process.env.OPENCODEX_ADMIN_AUTH_TOKEN };
let home: TempHome;
let server: { stop(closeActiveConnections?: boolean): Promise<void>; url: URL } | null = null;
let injection: ReturnType<typeof spyOn>;

beforeEach(async () => {
  home = createTempHome("ocx-link-routing-home-");
  process.env.OPENCODEX_API_AUTH_TOKEN = ENV_KEY;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_KEY;
  homeLinkChildParity.clear();
  injection = spyOn(desktopSwitches, "applyCodexConfigInjection").mockImplementation(async () => ({
    applied: false, reason: "external_provider", retryable: false, detail: HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
  }) as never);
  mkdirSync(home.codexHome, { recursive: true });
  writeFileSync(join(home.codexHome, "config.toml"), HOME_CODEX_CONFIG);
  const { saveConfig } = await import("../../src/config");
  saveConfig({
    port: 0, hostname: "127.0.0.1", runtimeRole: "hub", defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true, apiKey: "fixture-provider", liveModels: false, models: ["test-model"] } },
    apiKeys: [], clientIntegrations: { codex: false }, webSearchSidecar: { enabled: false },
    codexDesktopAuthless: false, syncResumeHistory: true,
  } as unknown as OcxConfig);
  const { startServer } = await import("../../src/server");
  server = startServer(0);
});

afterEach(async () => {
  try { await server?.stop(true); } finally {
    server = null;
    injection.mockRestore();
    homeLinkChildParity.clear();
    try { await home.removeAfterBackgroundWork(); } finally {
      if (previous.apiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN; else process.env.OPENCODEX_API_AUTH_TOKEN = previous.apiToken;
      if (previous.adminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN; else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previous.adminToken;
    }
  }
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

type Issued = { linkId: string; apiKeyId: string; key: string; listenerPort: number };

async function management(path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(new URL(path, server!.url), {
    method, headers: { authorization: "Bearer " + ADMIN_KEY, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function issue(instanceId: string, authless: boolean): Promise<Issued> {
  const response = await management("/api/link/ephemeral", "POST", {
    instanceId, generation: 1, leaseTtlSeconds: 600, tunnelPort: 19200, ...(authless ? { overrides: { codexDesktopAuthless: true } } : {}),
  });
  if (response.status !== 200) throw new Error("issue failed " + response.status + " " + await response.text());
  return await response.json() as Issued;
}

function routing(port: number, key: string | null, init: { path?: string; method?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return fetch("http://127.0.0.1:" + port + (init.path ?? "/v1/link-management/codex-routing"), {
    method: init.method ?? "GET",
    headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...init.headers },
  });
}

function homeFiles(): { config: string; codex: string } {
  return { config: readFileSync(home.path("config.json"), "utf8"), codex: readFileSync(join(home.codexHome, "config.toml"), "utf8") };
}

test("each link key reads its own link's routing; nothing a caller names can select another link", async () => {
  const a = await issue("cc-01", true);
  const b = await issue("cc-02", false);
  const before = homeFiles();
  const settingsBefore = await (await routing(a.listenerPort, a.key, { path: "/v1/link-management/codex-settings" })).text();

  const readA = await routing(a.listenerPort, a.key);
  expect(readA.status).toBe(200);
  expect(readA.headers.get("cache-control")).toBe("no-store");
  expect(await readA.json()).toEqual({ version: 1, mode: "authless", provider: "opencodex" });
  expect(await (await routing(b.listenerPort, b.key)).json()).toEqual({ version: 1, mode: "default", provider: "opencodex" });

  // B naming A by header is still B; by query, or with another method or an upgrade, the route does not exist.
  const spoofed = await routing(b.listenerPort, b.key, { headers: { "x-opencodex-link-id": a.linkId, "x-opencodex-api-key-id": a.apiKeyId } });
  expect(await spoofed.json()).toEqual({ version: 1, mode: "default", provider: "opencodex" });
  for (const path of ["/v1/link-management/codex-routing?linkId=" + a.linkId, "/v1/link-management/codex-routing?apiKeyId=" + a.apiKeyId]) {
    expect((await routing(b.listenerPort, b.key, { path })).status).toBe(404);
  }
  expect((await routing(b.listenerPort, b.key, { method: "HEAD" })).status).toBe(404);
  expect((await routing(b.listenerPort, b.key, { method: "POST" })).status).toBe(404);
  expect((await routing(b.listenerPort, b.key, { headers: { upgrade: "websocket", connection: "upgrade" } })).status).not.toBe(200);
  // No key, a wrong key, and the Home's own admin or env key are refused at link admission.
  expect((await routing(a.listenerPort, null)).status).toBe(401);
  expect((await routing(a.listenerPort, "ocx_data_" + "0".repeat(40))).status).toBe(401);
  expect((await routing(a.listenerPort, ENV_KEY)).status).toBe(401);
  // The route exists only on the link listener.
  expect((await fetch(new URL("/v1/link-management/codex-routing", server!.url), { headers: { authorization: "Bearer " + ENV_KEY } })).status).toBe(404);

  // Flipping both links through the management API swaps what each key reads, and only that.
  expect((await management("/api/link/" + a.linkId + "/overrides", "PUT", { codexDesktopAuthless: false })).status).toBe(200);
  expect((await management("/api/link/" + b.linkId + "/overrides", "PUT", { codexDesktopAuthless: true })).status).toBe(200);
  expect((await (await routing(a.listenerPort, a.key)).json() as { mode: string }).mode).toBe("default");
  expect((await (await routing(b.listenerPort, b.key)).json() as { mode: string }).mode).toBe("authless");

  // The Home: no injection, the same config.json and Codex config.toml bytes, the same settings document.
  expect(injection).toHaveBeenCalledTimes(0);
  expect(homeFiles()).toEqual(before);
  expect(await (await routing(a.listenerPort, a.key, { path: "/v1/link-management/codex-settings" })).text()).toBe(settingsBefore);
  const saved = JSON.parse(before.config) as Record<string, unknown>;
  expect(saved.codexDesktopAuthless).toBe(false);
  expect(saved.syncResumeHistory).toBe(true);
});

test("an expired lease's key and a key two records share are refused", async () => {
  const a = await issue("cc-01", true);
  const store = readLinkStore(linkStorePath());
  const record = store.links.find(link => link.id === a.linkId)!;
  // A second record holding the same key id: the key no longer names exactly one link.
  writeLinkStore(linkStorePath(), { ...store, links: [...store.links, { ...record, id: "lnk_00000000000000d1", alias: "cc-shadow", lease: undefined, overrides: undefined }] });
  const shared = await routing(a.listenerPort, a.key);
  expect(shared.status).toBe(403);
  expect(await shared.json()).toEqual({ error: "link_mismatch" });
  // The same lease, expired: refused at admission from that instant.
  writeLinkStore(linkStorePath(), { ...store, links: [{ ...record, lease: { ...record.lease!, expiresAt: new Date(Date.now() - 1_000).toISOString() } }] });
  expect((await routing(a.listenerPort, a.key)).status).toBe(401);
  expect(injection).toHaveBeenCalledTimes(0);
});

test("the applied routing digest reaches status only on ?routing=1; an older five-key report still lands", async () => {
  const a = await issue("cc-01", true);
  const b = await issue("cc-02", false);
  const report = (link: Issued, extra: Record<string, unknown>) => fetch("http://127.0.0.1:" + link.listenerPort + "/v1/link-management/child-parity", {
    method: "POST", headers: { authorization: "Bearer " + link.key, "content-type": "application/json" },
    body: JSON.stringify({ linkId: link.linkId, lastApplyAt: Date.now() - 1_000, runtimeStartedAt: Date.now() - 500, appliedCodexSettingsDigest: SETTINGS_DIGEST, sequence: 1, ...extra }),
  });
  expect((await report(a, { appliedCodexRoutingDigest: AUTHLESS_DIGEST })).status).toBe(204);
  expect((await report(b, {})).status).toBe(204);
  // A's key cannot report for B, with or without a routing digest.
  const crossed = await fetch("http://127.0.0.1:" + a.listenerPort + "/v1/link-management/child-parity", {
    method: "POST", headers: { authorization: "Bearer " + a.key, "content-type": "application/json" },
    body: JSON.stringify({ linkId: b.linkId, lastApplyAt: null, runtimeStartedAt: Date.now(), appliedCodexSettingsDigest: null, sequence: 9, appliedCodexRoutingDigest: AUTHLESS_DIGEST }),
  });
  expect(crossed.status).toBe(403);

  const plain = await (await management("/api/link/status?lease=1", "GET")).json() as { links: Array<Record<string, unknown>> };
  for (const row of plain.links) {
    expect(row).not.toHaveProperty("codexRouting");
    expect(row).not.toHaveProperty("appliedCodexRoutingDigest");
  }
  const rows = (await (await management("/api/link/status?routing=1", "GET")).json() as { links: Array<{ id: string; codexRouting?: unknown }> }).links;
  expect(rows.find(row => row.id === a.linkId)!.codexRouting).toEqual({ mode: "authless", digest: AUTHLESS_DIGEST, appliedCodexRoutingDigest: AUTHLESS_DIGEST });
  expect(rows.find(row => row.id === b.linkId)!.codexRouting).toEqual({ mode: "default", digest: DEFAULT_DIGEST, appliedCodexRoutingDigest: null });
  expect(existsSync(home.path("config.json"))).toBe(true);
  expect(injection).toHaveBeenCalledTimes(0);
});

