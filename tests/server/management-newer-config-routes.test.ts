/**
 * A management request that writes config.json is refused on a file from a later build before it changes
 * anything else: credential stores, client files, route policy or a remote host.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armClaudeCodeBaseline, getConfigPath, getDefaultConfig, loadConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import { bindThreadAffinity, clearThreadAccountMap, getThreadAffinity } from "../../src/codex/routing/thread-affinity";
import { commitAccountPause } from "../../src/codex/auth-api/account-list";
import { setCodexAccountPaused } from "../../src/codex/account-pause";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { POOL_KEY_CODEX } from "../../src/codex/pool-rotation";
import { getEffectiveActiveCodexAccountId, resetCodexRoutingForClearedSelection, resetCodexRoutingForManualSelection, unspentManualPreference } from "../../src/codex/routing/active-account";
import { getValidMainAccountToken, MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import { resetNativeMainRetentionForTests } from "../../src/codex/native-main-credentials";
import { setNativeMainRefreshResolutionForTests } from "../../src/codex/native-main-refresh-mode";
import * as signedInIdentity from "../../src/codex/signed-in-identity";
import { persistAsidePolicy } from "../../src/integrations/aside-profile-context";
import { keepRunningConfig } from "../../src/config/newer-version";
import { accountSwitchBodyDigest, createLocalAccountSwitchCapability, LOCAL_ACCOUNT_SWITCH_BODY_HEADER } from "../../src/lib/local-account-switch-capability";
import { createLocalAttestationSecret } from "../../src/lib/local-management-attestation";
import { LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER, LOCAL_MANAGEMENT_CAPABILITY_HEADER, LOCAL_MANAGEMENT_EXPECTED_PID_HEADER, LOCAL_MANAGEMENT_NONCE_HEADER } from "../../src/lib/local-management-capability";
import { linkStorePath } from "../../src/link/paths";
import { writeLinkStore } from "../../src/link/store";
import { OAUTH_PROVIDERS, runLogin } from "../../src/oauth";
import { mutateStore, saveAccountCredential, saveCredential, saveCredentialWithReceipt } from "../../src/oauth/store";
import { setProviderKeychainEntryFactoryForTests, storeProviderKeyInKeychain } from "../../src/providers/key-store";
import { readRouteIntentState, routeIntentStatePath, writeRouteIntentState } from "../../src/routing/route-intent-state";
import { hasLocalAccountSwitchCapability } from "../../src/server/local-account-switch-auth";
import { handleManagementAPI } from "../../src/server/management-api";
import { CONFIG_WRITE_ROUTES, writesConfigFile } from "../../src/server/management/config-write-routes";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/agent-task-recovery";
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

function running(extra: Json = {}): OcxConfig {
  write(document(extra));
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

async function send(live: OcxConfig, method: string, path: string, body?: Json | ReadableStream, deps: Json = {}, trustedLoopback = false): Promise<[number | undefined, Json]> {
  const url = new URL(`http://localhost${path}`);
  const init = { method, headers: { "content-type": "application/json", host: "localhost" }, duplex: "half",
    ...(body ? { body: body instanceof ReadableStream ? body : JSON.stringify(body) } : {}) };
  const response = await handleManagementAPI(new Request(url, init as RequestInit), url, live, deps as never, ...(trustedLoopback ? ["admin-token" as const, undefined, { trustedLoopback }] as const : []));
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
    // Only true is saved, so a client that always sends the field can still change Codex's own settings.
    expect((await send(live, "PUT", "/api/v2", { multiAgentSurfaceAdvisoryAcknowledged: false }, deps))[0]).toBe(200);
    const [status, answer] = await send(live, "PUT", "/api/v2", { multiAgentSurfaceAdvisoryAcknowledged: true }, deps);
    expect([status, answer.code]).toEqual(refused);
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

  test.each([["nothing", undefined], ["an earlier key", "original"]])("a refused keychain move of two rows with one id puts back %s", (_name, earlier) => {
    const live = running({ providers: { ...getDefaultConfig().providers, custom: {
      adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", apiKey: "first", apiKeyPool: [{ id: "a", key: "first" }, { id: "a", key: "second" }],
    } } });
    const stored = new Map<string, string>(earlier ? [["custom/a", earlier]] : []);
    const writes: string[] = [];
    setProviderKeychainEntryFactoryForTests((_service, account) => ({
      getPassword: () => stored.get(account) ?? null,
      setPassword: value => { stored.set(account, value); if (account === "custom/a") writes.push(value); if (value === "second") writeNewer(); },
      deletePassword: () => stored.delete(account),
    }));
    expect(() => storeProviderKeyInKeychain(live, "custom")).toThrow("written by newer version");
    expect(writes.slice(0, 2)).toEqual(["first", "second"]);
    expect([...stored]).toEqual(earlier ? [["custom/a", earlier]] : []);
    expect(live.providers.custom!.apiKeyPool!.map(entry => entry.key)).toEqual(["first", "second"]);
  });

  describe("undoing a keychain move of two rows with one id", () => {
    /** Two rows share `custom/a`, between rows with entries of their own. `onWrite` runs after each write, and the file turns newer with the last. */
    const move = (onWrite: (stored: Map<string, string>, value: string) => void, broken: (stored: Map<string, string>, account: string, value?: string) => boolean = () => false) => {
      const live = running({ providers: { ...getDefaultConfig().providers, custom: {
        adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", apiKey: "other",
        apiKeyPool: [{ id: "b", key: "other" }, { id: "a", key: "first" }, { id: "a", key: "second" }, { id: "c", key: "last" }],
      } } });
      const stored = new Map([["custom/a", "original"], ["custom/b", "original-b"]]);
      setProviderKeychainEntryFactoryForTests((_service, account) => ({
        getPassword: () => stored.get(account) ?? null,
        setPassword: value => {
          if (broken(stored, account, value)) throw new Error("keychain locked");
          stored.set(account, value);
          onWrite(stored, value);
          if (value === "last") writeNewer();
        },
        deletePassword: () => stored.delete(account),
      }));
      let result: unknown;
      try { result = storeProviderKeyInKeychain(live, "custom"); } catch (error) { result = (error as { code?: string }).code; }
      return { result, stored: Object.fromEntries(stored) };
    };

    test("keeps what another home stored later, also when it equals the first row's key", () => {
      for (const later of ["first", "from-another-home"]) {
        expect(move((stored, value) => { if (value === "last") stored.set("custom/a", later); })).toEqual({ result: "CONFIG_NEWER_VERSION", stored: { "custom/a": later, "custom/b": "original-b" } });
        // Stored before this move could read its own key back.
        const early = move((stored, value) => { if (value === "second") stored.set("custom/a", later); });
        expect([early.result, early.stored]).toEqual([expect.objectContaining({ ok: false, status: 503 }), { "custom/a": later, "custom/b": "original-b" }]);
      }
    });

    test("stops at an entry it cannot restore, and still restores the others", () => {
      // Putting back "first" fails, and by the next step another home has stored that same key.
      let failed = false;
      const { result, stored } = move(() => {}, (entries, account, value) => {
        if (failed || account !== "custom/a" || value !== "first" || entries.get(account) !== "second") return false;
        failed = true;
        entries.set(account, "first");
        return true;
      });
      expect([failed, result, stored]).toEqual([true, "CONFIG_NEWER_VERSION", { "custom/a": "first", "custom/b": "original-b" }]);
    });

    test("restores the original when the second write itself failed", () => {
      const { result, stored } = move(() => {}, (_entries, _account, value) => value === "second");
      expect(result).toMatchObject({ ok: false, status: 503 });
      expect(stored).toEqual({ "custom/a": "original", "custom/b": "original-b" });
    });
  });

  describe("provider keys", () => {
    test("the account-switch caller, which skips the early check, gets the reason", async () => {
      const live = running();
      const choose = async (id: string, path = "/api/providers/keys/active"): Promise<[number | undefined, Json]> => {
        const url = new URL("http://localhost" + path), body = JSON.stringify(path.includes("codex-auth") ? { accountId: MAIN_CODEX_ACCOUNT_ID } : { name: "custom", id });
        const local = { pid: process.pid, port: 10100, attestationSecret: createLocalAttestationSecret() };
        const nonce = randomBytes(32).toString("base64url"), expiresAt = Date.now() + 5_000, digest = accountSwitchBodyDigest(new TextEncoder().encode(body));
        const request = new Request(url, { method: "PUT", body, headers: {
          "content-type": "application/json", host: "localhost", [LOCAL_ACCOUNT_SWITCH_BODY_HEADER]: digest,
          [LOCAL_MANAGEMENT_EXPECTED_PID_HEADER]: String(local.pid), [LOCAL_MANAGEMENT_NONCE_HEADER]: nonce, [LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER]: String(expiresAt),
          [LOCAL_MANAGEMENT_CAPABILITY_HEADER]: createLocalAccountSwitchCapability(local.attestationSecret, nonce, "PUT", url.pathname, local.pid, local.port, expiresAt, digest)!,
        } });
        expect(hasLocalAccountSwitchCapability(request, local)).toBe(true);
        const response = await handleManagementAPI(request, url, live, {}, "local-account-switch-capability");
        return [response?.status, await response?.json() as Json];
      };
      expect((await choose("k2"))[0]).toBe(200);
      expect(await choose("missing")).toEqual([404, { error: "key not found" }]);
      writeNewer();
      const before = files();
      const [status, answer] = await choose("k1");
      expect([status, answer.code, answer.error]).toEqual([...refused, expect.stringContaining("written by newer version")]);
      // This caller may only switch accounts, so it is not told where the config is. The operator is.
      for (const path of ["/api/providers/keys/active", "/api/codex-auth/active"]) {
        const text = JSON.stringify(await choose("k1", path));
        expect([path, text.includes("CONFIG_NEWER_VERSION"), text.includes(getConfigPath()), text.includes(root)]).toEqual([path, true, false, false]);
      }
      expect((await send(live, "PUT", "/api/providers/keys/active", { name: "custom", id: "k1" }))[1].error).toContain(getConfigPath());
      expect(live.providers.custom!.apiKey).toBe("second-key");
      expect(files()).toEqual(before);
    });

    test.each([
      ["PUT", "/api/providers/keys/active", { name: "custom", id: "k2" }],
      ["PUT", "/api/providers/keys/pause", { name: "custom", id: "k2", paused: true }],
      ["POST", "/api/providers/keys", { name: "custom", key: "third-key" }],
      ["DELETE", "/api/providers/keys?name=custom&id=k2", undefined],
    ])("%s %s gives the reason when the file changes after the early check", async (method, path, body) => {
      const live = running(), before = structuredClone(live.providers.custom);
      const pending = send(live, method, path, body && lateBody(body));
      if (!body) writeNewer();
      const [status, answer] = await pending;
      expect([status, answer.code]).toEqual(refused);
      expect(live.providers.custom).toEqual(before!);
    });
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

  test.each([
    ["a sign-in", "xai", {}],
    ["a sign-in that can be rolled back", "kiro", { forceLogin: true }],
    ["a renewed sign-in", "xai", { reauthAccountId: "saved" }],
  ])("%s that waited for the credential store saves no credential", async (_name, provider, options) => {
    running();
    const credential = (access: string) => ({ access, refresh: "r", expires: Date.now() + 60_000, accountId: "person" }) as never;
    let opts: Json = options;
    if (opts.reauthAccountId) opts = { reauthAccountId: (await saveCredentialWithReceipt("xai", credential("old")))!.accountId };
    const authFile = join(process.env.OPENCODEX_HOME!, "auth.json");
    const credentials = () => existsSync(authFile) ? JSON.parse(readFileSync(authFile, "utf8")) : {};
    const before = credentials();
    const login = spyOn(OAUTH_PROVIDERS[provider]!, "login").mockImplementation(async () => credential("new"));
    // Another store mutation holds the queue, and the file turns newer while the sign-in waits.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const other = mutateStore(async () => { await held; });
    const waits = <T extends (...args: never[]) => unknown>(save: T) => ((...args: Parameters<T>) => { const done = save(...args); writeNewer(); release(); return done; }) as T;
    try {
      await expect(runLogin(provider, {} as never, opts as never, {
        ...(provider === "kiro" ? { saveCredentialWithReceipt: waits(saveCredentialWithReceipt), settleKiroLoginTransaction: () => {} } : { saveCredential: waits(saveCredential) }),
        saveAccountCredential: waits(saveAccountCredential),
      })).rejects.toMatchObject({ code: "CONFIG_NEWER_VERSION" });
      expect(credentials()).toEqual(before);
    } finally { release(); await other; login.mockRestore(); }
  });

  test.each([["none", undefined], ["an earlier key", "earlier-key"]])("a refused keychain move keeps what another home stored meanwhile, over %s", (_name, earlier) => {
    const live = running();
    const stored = new Map<string, string>();
    if (earlier) stored.set("custom/k1", earlier);
    setProviderKeychainEntryFactoryForTests((_service, account) => ({
      getPassword: () => stored.get(account) ?? null,
      setPassword: value => {
        stored.set(account, value);
        if (account === "custom/k2") { stored.set("custom/k1", "from-another-home"); writeNewer(); }
      },
      deletePassword: () => stored.delete(account),
    }));
    expect(() => storeProviderKeyInKeychain(live, "custom")).toThrow("written by newer version");
    expect([...stored]).toEqual([["custom/k1", "from-another-home"]]);
  });

  describe.each(["quota", "round-robin"] as const)("a pause under the %s strategy", strategy => {
    const MAIN = MAIN_CODEX_ACCOUNT_ID;
    const routing = (live: OcxConfig) => ({ bound: getThreadAffinity("thread-1")?.accountId, active: getEffectiveActiveCodexAccountId(live), manual: unspentManualPreference(POOL_KEY_CODEX) });
    /** The main login is selected by hand and serves a thread, and one pool account can take over. */
    const pausable = (): OcxConfig => {
      saveCodexAccountCredential("pool", { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-pool" });
      const live = running({ accountPoolStrategy: strategy, activeCodexAccountId: MAIN, codexAccounts: [{ id: "pool", email: "pool@example.test", isMain: false }] });
      resetCodexRoutingForManualSelection(MAIN);
      bindThreadAffinity("thread-1", MAIN, Date.now());
      expect(routing(live)).toEqual({ bound: MAIN, active: MAIN, manual: MAIN });
      return live;
    };
    const pause = (live: OcxConfig) => send(live, "PUT", "/api/codex-auth/accounts/pause", { id: MAIN, paused: true });
    const reset = () => { resetCodexRoutingForClearedSelection(); clearThreadAccountMap(); };
    beforeEach(reset);
    afterEach(reset);

    test("changes no routing when it is refused after the wait for the login claim", async () => {
      const live = pausable();
      const claim = spyOn(signedInIdentity, "observeSignedInCodexIdentity").mockImplementation(() => writeNewer());
      try {
        const [status, answer] = await pause(live);
        expect([status, answer.code]).toEqual(refused);
        expect(claim).toHaveBeenCalledTimes(1);
        expect(live.pausedCodexAccountIds ?? []).toEqual([]);
        expect(routing(live)).toEqual({ bound: MAIN, active: MAIN, manual: MAIN });
      } finally { claim.mockRestore(); }
    });

    test("moves routing once it is saved", async () => {
      const live = pausable();
      expect((await pause(live))[0]).toBe(200);
      expect(routing(live)).toEqual({ bound: undefined, active: "pool", manual: undefined });
      expect(loadConfig()).toMatchObject({ pausedCodexAccountIds: [MAIN] });
      expect(loadConfig().activeCodexAccountId).toBe(strategy === "quota" ? "pool" : undefined);
    });

    // The route checks the file first, so this calls the save itself: the file can still turn newer in between.
    test("changes no routing when the save itself is refused", () => {
      const live = pausable();
      live.activeCodexAccountPinned = MAIN;
      setCodexAccountPaused(live, MAIN, true);
      expect(() => commitAccountPause(live, [MAIN], () => { writeNewer(); saveConfigPreservingClaudeCode(live); })).toThrow("written by newer version");
      expect(routing(live)).toEqual({ bound: MAIN, active: MAIN, manual: MAIN });
      expect([live.activeCodexAccountId, live.activeCodexAccountPinned]).toEqual([MAIN, MAIN]);
    });

    test("still counts when the file turns newer right after it was saved", () => {
      const live = pausable();
      setCodexAccountPaused(live, MAIN, true);
      commitAccountPause(live, [MAIN], () => { saveConfigPreservingClaudeCode(live); writeNewer(); });
      expect(routing(live)).toEqual({ bound: undefined, active: "pool", manual: undefined });
    });

    test("releases the threads when the write failed and may have happened", () => {
      const live = pausable();
      setCodexAccountPaused(live, MAIN, true);
      expect(() => commitAccountPause(live, [MAIN], () => { throw new Error("disk"); })).toThrow("disk");
      expect(routing(live)).toEqual({ bound: undefined, active: "pool", manual: undefined });
    });
  });

  test.each(["pause", "pause-exhausted"])("a refused %s of the main login keeps the login Codex is rewriting", async route => {
    resetNativeMainRetentionForTests();
    setNativeMainRefreshResolutionForTests({ mode: "opencodex", configured: "opencodex", reason: "configured-opencodex" });
    const authPath = join(process.env.CODEX_HOME!, "auth.json"), access = fakeChatGptJwt("acct-main");
    writeFileSync(authPath, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: access, account_id: "acct-main" } }));
    const live = running();
    const served = async () => (await getValidMainAccountToken())?.accessToken;
    expect(await served()).toBe(access);
    const claim = route === "pause" ? spyOn(signedInIdentity, "observeSignedInCodexIdentity").mockImplementation(() => writeNewer()) : undefined;
    const upstream = spyOn(globalThis, "fetch").mockImplementation((async () => {
      writeNewer();
      return Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 100 } } });
    }) as unknown as typeof fetch);
    try {
      const [status, answer] = await send(live, "PUT", "/api/codex-auth/accounts/" + route, { id: MAIN_CODEX_ACCOUNT_ID, paused: true });
      expect([status, answer.code]).toEqual(refused);
      expect(live.pausedCodexAccountIds ?? []).toEqual([]);
      // Codex empties the file before it writes the new content.
      writeFileSync(authPath, "");
      expect(await served()).toBe(access);
    } finally {
      claim?.mockRestore();
      upstream.mockRestore();
      setNativeMainRefreshResolutionForTests(null);
      resetNativeMainRetentionForTests();
    }
  });

  describe("issuing a link", () => {
    const linkDeps = (over: Json = {}): Json => ({
      linkSupervisor: () => ({ ensureStarted: async () => {}, stopLink: async () => {} }),
      linkListener: () => ({ ensureStarted: async () => {}, status: () => ({ state: "listening", port: 19100, reason: null }), close: async () => {} }),
      ...over,
    });
    const issue = (live: OcxConfig, body: Json | ReadableStream, deps: Json) => send(live, "POST", "/api/link/issue", body, deps, true);

    test("gives the reason when its key is refused, and leaves no key", async () => {
      const live = running();
      const [status, answer] = await issue(live, lateBody({ alias: "child", tunnelPort: 19200 }), linkDeps());
      expect([status, answer.code, answer.error]).toEqual([...refused, expect.stringContaining("written by newer version")]);
      expect(live.apiKeys ?? []).toEqual([]);
      expect(existsSync(linkStorePath())).toBe(false);
    });

    test("gives the reason when a later step is refused and its key was taken back", async () => {
      const live = running();
      const deps = linkDeps({ writeLinkStore: () => { throw Object.assign(new Error("refused"), { code: "CONFIG_UNREADABLE_BLOCK" }); }, readLinkStore: () => ({ version: 1, listenerPort: 19100, links: [] }) });
      expect(await issue(live, { alias: "child", tunnelPort: 19200 }, deps)).toEqual([409, { error: "refused", code: "CONFIG_UNREADABLE_BLOCK" }]);
      expect(loadConfig().apiKeys ?? []).toEqual([]);
    });

    test("keeps the answer for an ordinary storage failure", async () => {
      const [status, answer] = await issue(running(), { alias: "child", tunnelPort: 19200 }, linkDeps({ issueApiKey: () => { throw new Error("disk"); } }));
      expect([status, answer.error.code]).toEqual([503, "key_issue_failed"]);
    });
  });
});
