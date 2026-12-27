/**
 * A management request that writes config.json is refused on a file from a later build before it changes
 * anything else: credential stores, client files, route policy or a remote host.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armClaudeCodeBaseline, getConfigPath, getDefaultConfig, loadConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import { persistAsidePolicy } from "../../src/integrations/aside-profile-context";
import { keepRunningConfig } from "../../src/config/newer-version";
import { linkStorePath } from "../../src/link/paths";
import { writeLinkStore } from "../../src/link/store";
import { OAUTH_PROVIDERS, runLogin } from "../../src/oauth";
import { setProviderKeychainEntryFactoryForTests, storeProviderKeyInKeychain } from "../../src/providers/key-store";
import { readRouteIntentState, routeIntentStatePath, writeRouteIntentState } from "../../src/routing/route-intent-state";
import { handleManagementAPI } from "../../src/server/management-api";
import { CONFIG_WRITE_ROUTES, writesConfigFile } from "../../src/server/management/config-write-routes";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Json = Record<string, any>;

let root = "";
let codexHome: IsolatedCodexHome;
let spies: { mockRestore(): void }[] = [];
const saved: Record<string, string | undefined> = {};
const FOLDERS = { OPENCODEX_HOME: "ocx", CLAUDE_CONFIG_DIR: "claude", GROK_HOME: "grok", OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR: "desktop" };

beforeEach(() => {
  codexHome = installIsolatedCodexHome("ocx-newer-routes-codex-");
  root = mkdtempSync(join(tmpdir(), "ocx-newer-routes-"));
  for (const [name, folder] of Object.entries(FOLDERS)) {
    saved[name] = process.env[name];
    process.env[name] = join(root, folder);
    mkdirSync(join(root, folder));
  }
  spies = (["log", "warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
});

afterEach(() => {
  setProviderKeychainEntryFactoryForTests(null);
  for (const spy of spies) spy.mockRestore();
  for (const name of Object.keys(FOLDERS)) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  codexHome.restore();
  removeTreeWithRetry(root);
});

const document = (extra: Json = {}): Json => ({
  ...getDefaultConfig(),
  providers: { ...getDefaultConfig().providers, custom: {
    adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", apiKey: "first-key",
    apiKeyPool: [{ id: "k1", key: "first-key" }, { id: "k2", key: "second-key" }],
  } },
  ...extra,
});
const write = (value: Json) => writeFileSync(getConfigPath(), JSON.stringify(value));
const writeNewer = () => write(document({ openaiProviderTierVersion: 3 }));

function running(): OcxConfig {
  write(document());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  keepRunningConfig(live);
  return live;
}

/** Every file under the temporary homes with its content. */
function files(): Json {
  const found: Json = {};
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else found[path] = readFileSync(path, "latin1");
    }
  };
  walk(root);
  walk(process.env.CODEX_HOME!);
  return found;
}

async function send(live: OcxConfig, method: string, path: string, body?: Json | ReadableStream, deps: Json = {}): Promise<[number | undefined, Json]> {
  const url = new URL(`http://localhost${path}`);
  const init = { method, headers: { "content-type": "application/json", host: "localhost" }, duplex: "half",
    ...(body ? { body: body instanceof ReadableStream ? body : JSON.stringify(body) } : {}) };
  const response = await handleManagementAPI(new Request(url, init as RequestInit), url, live, deps as never);
  return [response?.status, await response?.json() as Json];
}

const link = { id: "lnk_0123456789abcdef", alias: "child", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 19200, apiKeyId: "key", createdAt: "2026-11-07T00:00:00.000Z" };

/** A body that arrives only after the file was replaced. */
const lateBody = (body: Json): ReadableStream => new ReadableStream({ async pull(controller) {
  await Promise.resolve();
  writeNewer();
  controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
  controller.close();
} }, { highWaterMark: 0 });

const refused = [409, "CONFIG_NEWER_VERSION"];

test.each(CONFIG_WRITE_ROUTES.map(route => route.split(" ") as [string, string]))("%s %s changes nothing beside a newer file", async (method, path) => {
  const live = running();
  writeNewer();
  const [before, config] = [files(), structuredClone(live)];
  const [status, answer] = await send(live, method, path.replaceAll(/\{[^}]+\}/g, "custom"), method === "DELETE" ? undefined : { name: "custom", enabled: true });
  expect([status, answer.code]).toEqual(refused);
  expect(files()).toEqual(before);
  expect(live).toEqual(config);
});

test("only declared config writes are refused, and reads and process control are not", () => {
  expect(writesConfigFile("PUT", "/api/providers/custom/alias")).toBe(true);
  expect(writesConfigFile("PUT", "/api/providers/custom/alias/more")).toBe(false);
  for (const [method, path] of [["GET", "/api/settings"], ["POST", "/api/stop"], ["POST", "/api/system/restart"], ["POST", "/api/update/run"], ["POST", "/api/oauth/login/cancel"]] as const) {
    expect([path, writesConfigFile(method, path)]).toEqual([path, false]);
  }
  // Every declared route exists and changes something.
  const mutating = new Set(MANAGEMENT_ROUTES.filter(route => route.mutates).map(route => `${route.method} ${route.path}`));
  expect(CONFIG_WRITE_ROUTES.filter(route => !mutating.has(route))).toEqual([]);
});

describe("requests that write the config only sometimes", () => {
  test("what does not touch the config still works", async () => {
    const live = running();
    writeNewer();
    expect((await send(live, "POST", "/api/grok-legacy-oauth/login", { action: "cancel" }))[0]).toBe(200);
    expect((await send(live, "PUT", "/api/settings", { codexMainAccountHardLockResume: "both" }))[0]).toBe(200);
    for (const [method, path, body] of [["POST", "/api/grok-legacy-oauth/login", {}], ["PUT", "/api/settings", { streamMode: "legacy-tee" }]] as const) {
      const [status, answer] = await send(live, method, path, body);
      expect([path, status, answer.code]).toEqual([path, ...refused]);
    }
  });

  test("a decision for a Child is saved once the Home's defaults are, and never freezes defaults from memory", async () => {
    const live = running();
    writeLinkStore(linkStorePath(), { version: 1, listenerPort: 19100, links: [link] });
    const decide = () => send(live, "PUT", "/api/route-to", { client: "opencode", action: "off", device: "child" });
    write(document({ openaiProviderTierVersion: 3, clientIntegrations: { codex: false } }));
    expect((await decide()).map((value, index) => index === 0 ? value : (value as Json).code)).toEqual(refused);
    for (const [method, path] of [["POST", "/api/route-to/sync"], ["PUT", "/api/client-integrations/opencode"]] as const) {
      const [status, answer] = await send(live, method, path, method === "PUT" ? { enabled: false } : {});
      expect([path, status, answer.code]).toEqual([path, ...refused]);
    }
    expect(existsSync(routeIntentStatePath())).toBe(false);
    write(document());
    expect((await decide())[0]).toBe(200);
    writeNewer();
    expect((await send(live, "PUT", "/api/route-to", { client: "opencode", action: "on", device: "child" }))[0]).toBe(200);
    expect(readRouteIntentState().devices[link.id]?.opencode?.enabled).toBe(true);
  });

  test("PUT /api/v2 leaves Codex alone when it would also save a mode", async () => {
    const live = running();
    writeNewer();
    let toggled = 0;
    const deps = { toggleCodexMultiAgentV2: () => { toggled++; return { ok: true }; } };
    writeFileSync(join(process.env.CODEX_HOME!, "config.toml"), "");
    const before = files();
    for (const body of [{ multiAgentMode: "v2" }, { multiAgentMode: "v1", maxConcurrentThreadsPerSession: 3 }, { keepNativeChatGptOnV1: true }]) {
      const [status, answer] = await send(live, "PUT", "/api/v2", body, deps);
      expect([status, answer.code]).toEqual(refused);
    }
    expect(toggled).toBe(0);
    expect(readFileSync(join(process.env.CODEX_HOME!, "config.toml"), "utf8")).toBe("");
    expect(Object.keys(files()).filter(path => path.startsWith(root))).toEqual(Object.keys(before).filter(path => path.startsWith(root)));
  });

  test("a picker change is refused only when it is saved", async () => {
    const live = running();
    writeNewer();
    const [status, answer] = await send(live, "PUT", "/api/claude-desktop/picker", { enabled: false, persist: true });
    expect([status, answer.code]).toEqual(refused);
  });

  test("a capability probe that saves its result sends nothing", async () => {
    const live = running();
    writeNewer();
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => { throw new Error("no request expected"); }) as never);
    try {
      const [status, answer] = await send(live, "POST", "/api/providers/probe-capabilities", { name: "custom", model: "m", checks: ["image"], apply: true, confirmMetered: true });
      expect([status, answer.code]).toEqual(refused);
      expect(fetched).not.toHaveBeenCalled();
    } finally { fetched.mockRestore(); }
  });

  test("a request for the state it already has works, and a real change is refused", async () => {
    const live = running();
    live.codexAccounts = [{ id: "acc-a", email: "a@example.test", isMain: false }];
    writeNewer();
    const [status, answer] = await send(live, "PUT", "/api/native-integrations/claude", { enabled: true });
    expect([status, answer.changed]).toEqual([200, false]);
    expect((await send(live, "PUT", "/api/codex-auth/accounts/pause", { id: "acc-a", paused: false, ifHealthy: true }))[1]).toMatchObject({ ok: true, unchanged: true });
    expect((await send(live, "PUT", "/api/native-integrations/claude", { enabled: false }))[0]).toBe(409);
    const before = structuredClone(live);
    const [paused, refusal] = await send(live, "PUT", "/api/codex-auth/accounts/pause", { id: "acc-a", paused: true });
    expect([paused, refusal.code]).toEqual(refused);
    expect(live).toEqual(before);
  });

  test("the Children's Aside default follows the file, never a policy only this server remembers", async () => {
    const live = running();
    live.asideProfileSync = { allProfiles: true };
    writeLinkStore(linkStorePath(), { version: 1, listenerPort: 19100, links: [link] });
    const state = readRouteIntentState();
    for (const client of ["codex", "grok", "claude", "claude-desktop"] as const) state.defaults[client] = { enabled: true };
    writeRouteIntentState(state);
    writeNewer();
    const bytes = readFileSync(routeIntentStatePath(), "utf8");
    const toggle = () => send(live, "PUT", "/api/client-integrations/opencode", { enabled: false });
    const [status, answer] = await toggle();
    expect([status, answer.code]).toEqual(refused);
    expect(readFileSync(routeIntentStatePath(), "utf8")).toBe(bytes);
    // The same policy in the file and in memory gives the same default, so nothing is guessed.
    write(document({ openaiProviderTierVersion: 3, asideProfileSync: { allProfiles: true } }));
    expect((await toggle())[1].code).not.toBe("CONFIG_NEWER_VERSION");
    expect(readRouteIntentState().defaults.aside).toEqual({ enabled: true, accounts: "all" });
  });
});

describe("a file that turns newer after the request started", () => {
  test("an Aside change gives the reason", async () => {
    const live = running();
    writeNewer();
    const input = { config: live, persistConfig: saveConfigPreservingClaudeCode };
    const context = { input, defaultEnabled: true } as unknown as Parameters<typeof persistAsidePolicy>[0];
    await expect(persistAsidePolicy(context, { enabled: false })).rejects.toMatchObject({ code: "CONFIG_NEWER_VERSION", status: 409, message: expect.stringContaining("written by newer version") });
    expect(live.asideProfileSync).toBeUndefined();
  });


  test.each([
    ["/api/native-integrations/claude", { enabled: false }],
    ["/api/native-integrations/codex", { enabled: false }],
    ["/api/route-to", { client: "opencode", action: "off" }],
  ])("PUT %s on a linked Home saves no route policy", async (path, body) => {
    const live = running();
    writeLinkStore(linkStorePath(), { version: 1, listenerPort: 19100, links: [link] });
    const [status, answer] = await send(live, "PUT", path, lateBody(body));
    expect([status, JSON.stringify(answer)]).toEqual([409, expect.stringContaining("written by newer version")]);
    expect(existsSync(routeIntentStatePath())).toBe(false);
  });

  test("the keychain keeps no copy of a key whose reference could not be saved", () => {
    const live = running();
    const stored = new Map<string, string>();
    setProviderKeychainEntryFactoryForTests((_service, account) => ({
      getPassword: () => stored.get(account) ?? null,
      setPassword: value => { stored.set(account, value); if (account.startsWith("custom/")) writeNewer(); },
      deletePassword: () => stored.delete(account),
    }));
    // Another OpenCodex home already keeps a key under the same name.
    stored.set("custom/k2", "from-another-home");
    const before = structuredClone(live.providers.custom);
    expect(() => storeProviderKeyInKeychain(live, "custom")).toThrow("written by newer version");
    expect([...stored]).toEqual([["custom/k2", "from-another-home"]]);
    expect(live.providers.custom).toEqual(before!);
  });

  test("a sign-in does not start, and one that already ran stores no credential", async () => {
    running();
    const login = spyOn(OAUTH_PROVIDERS.xai!, "login").mockImplementation(async () => {
      writeNewer();
      return { access: "a", refresh: "r", expires: Date.now() + 60_000 } as never;
    });
    try {
      await expect(runLogin("xai", {} as never)).rejects.toThrow("written by newer version");
      expect(login).toHaveBeenCalledTimes(1);
      expect(existsSync(join(process.env.OPENCODEX_HOME!, "auth.json"))).toBe(false);
      await expect(runLogin("xai", {} as never)).rejects.toThrow("written by newer version");
      expect(login).toHaveBeenCalledTimes(1);
    } finally { login.mockRestore(); }
  });
});
