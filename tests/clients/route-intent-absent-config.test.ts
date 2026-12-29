import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configModule from "../../src/config";
import * as mutationLock from "../../src/config/mutation-lock";
import { getDefaultConfig, loadConfig } from "../../src/config";
import { persistNativeRouteIntent } from "../../src/client/route-intent-apply";
import { commitClientConnection } from "../../src/client/state";
import { setPersistedConfigMutationBeforeCommitForTests } from "../../src/config/persisted-mutation";
import {
  nativeIntentOriginalsPath, readNativeIntentOriginals, restoreNativeIntentOriginals,
} from "../../src/client/route-intent-native-originals";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

// A fresh install runs `ocx start`, which creates the OpenCodex home without a config.json.
let root: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OPENCODEX_HOME;
  root = mkdtempSync(join(tmpdir(), "ocx-absent-config-"));
  process.env.OPENCODEX_HOME = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous;
  removeTreeWithRetry(root);
});

const configFile = () => join(root, "config.json");
const raw = () => JSON.parse(readFileSync(configFile(), "utf8"));

test("a link write the defaults already satisfy leaves an absent config absent", () => {
  const snapshot = loadConfig();
  let guarded = 0;
  const value = persistNativeRouteIntent("codex", true, () => { guarded += 1; }, snapshot, true, true);
  expect(value).toEqual(getDefaultConfig());
  expect(snapshot.clientIntegrations).toBeUndefined();
  expect(guarded).toBeGreaterThan(0);
  expect(existsSync(configFile())).toBe(false);
  expect(existsSync(nativeIntentOriginalsPath())).toBe(false);
  expect(restoreNativeIntentOriginals(() => {})).toBe(false);
});

test("an absent config is never created by a link write, and only an enrollment may read it as the defaults", () => {
  for (const client of ["codex", "claude", "grok", "claude-desktop"] as const) {
    // Turning a client off needs a saved config; the connection commit creates it before any such write.
    expect(() => persistNativeRouteIntent(client, false, () => {}, loadConfig(), true, true)).toThrow("config_unavailable");
    // A connected Child whose config is gone lost it.
    for (const enabled of [true, false]) {
      expect(() => persistNativeRouteIntent(client, enabled, () => {}, loadConfig(), true)).toThrow("config_unavailable");
    }
  }
  expect(existsSync(configFile())).toBe(false);
  expect(existsSync(nativeIntentOriginalsPath())).toBe(false);
});

for (const enabled of [true, false]) {
  test(`a config another writer creates during a link write to ${enabled} is kept and changed as usual`, () => {
    const defaults = getDefaultConfig();
    // The writer lands after the write saw no config and before it acts on that.
    const seam = spyOn(configModule, "getDefaultConfig").mockImplementationOnce(() => {
      writeFileSync(configFile(), JSON.stringify({ ...defaults, port: 18274, clientIntegrations: { codex: !enabled } }));
      return structuredClone(defaults);
    });
    try { persistNativeRouteIntent("codex", enabled, () => {}, structuredClone(defaults), true, true); } finally { seam.mockRestore(); }
    expect(raw()).toMatchObject({ port: 18274, clientIntegrations: { codex: enabled } });
    expect(readNativeIntentOriginals()?.fields.codex).toEqual({ original: !enabled, published: enabled });
    expect(restoreNativeIntentOriginals(() => {})).toBe(true);
    expect(raw()).toMatchObject({ port: 18274, clientIntegrations: { codex: !enabled } });
  });
}

test("a refused guard creates neither the config nor the originals record", () => {
  const refuse = () => { throw new Error("client_connection_changed"); };
  for (const enabled of [true, false]) {
    expect(() => persistNativeRouteIntent("codex", enabled, refuse, loadConfig(), true, true)).toThrow("client_connection_changed");
  }
  expect(existsSync(configFile())).toBe(false);
  expect(existsSync(nativeIntentOriginalsPath())).toBe(false);
});

test("a Home write still refuses to recreate a missing config", () => {
  for (const enabled of [true, false]) {
    expect(() => persistNativeRouteIntent("codex", enabled, () => {}, getDefaultConfig(), false)).toThrow("could not be persisted (missing)");
  }
  expect(existsSync(configFile())).toBe(false);
});

test.each([
  ["malformed", "{not json"],
  ["empty", ""],
  ["schema-invalid", JSON.stringify({ ...getDefaultConfig(), defaultProvider: "absent-provider" })],
  ["newer-version", JSON.stringify({ ...getDefaultConfig(), openaiProviderTierVersion: 999 })],
])("a %s config is refused and its bytes are kept", (_name, bytes) => {
  writeFileSync(configFile(), bytes);
  for (const enabled of [true, false]) {
    expect(() => persistNativeRouteIntent("codex", enabled, () => {}, getDefaultConfig(), true, true)).toThrow("config_unavailable");
  }
  expect(readFileSync(configFile(), "utf8")).toBe(bytes);
  expect(existsSync(nativeIntentOriginalsPath())).toBe(false);
});

test("an occupied config path that is not a readable file is refused", () => {
  mkdirSync(configFile());
  expect(() => persistNativeRouteIntent("codex", true, () => {}, getDefaultConfig(), true, true)).toThrow("config_unavailable");
  expect(existsSync(nativeIntentOriginalsPath())).toBe(false);
});

test.skipIf(process.platform === "win32")("a dangling config symlink is refused instead of read as absent", () => {
  symlinkSync(join(root, "missing-target.json"), configFile());
  for (const enabled of [true, false]) {
    expect(() => persistNativeRouteIntent("codex", enabled, () => {}, getDefaultConfig(), true, true)).toThrow("config_unavailable");
  }
  expect(existsSync(join(root, "missing-target.json"))).toBe(false);
  expect(existsSync(nativeIntentOriginalsPath())).toBe(false);
});

test.skipIf(process.platform === "win32")("a config link to a valid file is followed and kept, as by every other config write", () => {
  const target = join(root, "dotfiles-config.json");
  writeFileSync(target, JSON.stringify({ ...getDefaultConfig(), port: 18274 }));
  symlinkSync(target, configFile());
  persistNativeRouteIntent("codex", false, () => {}, loadConfig(), true);
  expect(lstatSync(configFile()).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(target, "utf8"))).toMatchObject({ port: 18274, clientIntegrations: { codex: false } });
  expect(restoreNativeIntentOriginals(() => {})).toBe(true);
  expect(JSON.parse(readFileSync(target, "utf8")).clientIntegrations).toBeUndefined();
});

const connection = {
  serverUrl: "http://127.0.0.1:22001", managementUrl: "http://127.0.0.1:22001", managementTransport: "direct" as const,
  selectedClients: ["codex" as const], tokenEnv: "OPENCODEX_API_AUTH_TOKEN" as const, apiKeyId: "fixture-key",
  tokenFingerprint: "a".repeat(64), protocolVersion: 1 as const, connectedAt: "2026-12-28T00:00:00.000Z",
  catalogFingerprint: "fixture", priorCatalog: "", catalogSyncedAt: "2026-12-28T00:00:00.000Z",
};

test("the connection commit seeds an absent config but not one it read and then lost", () => {
  configModule.saveConfig({ ...getDefaultConfig(), port: 18274 });
  setPersistedConfigMutationBeforeCommitForTests(() => { unlinkSync(configFile()); });
  try { expect(() => commitClientConnection(connection)).toThrow("client state commit unavailable: missing"); }
  finally { setPersistedConfigMutationBeforeCommitForTests(null); }
  expect(existsSync(configFile())).toBe(false);
  // The same when it goes between the mutation's first read and its read under the lock.
  configModule.saveConfig({ ...getDefaultConfig(), port: 18274 });
  const lock = spyOn(mutationLock, "withConfigMutationLockSync").mockImplementationOnce(work => { unlinkSync(configFile()); return work(); });
  try { expect(() => commitClientConnection(connection)).toThrow("client state commit unavailable: missing"); } finally { lock.mockRestore(); }
  expect(existsSync(configFile())).toBe(false);
  // Nothing is there now, so the next commit is the bootstrap case.
  expect(commitClientConnection(connection)).toBe("committed");
  expect(raw()).toMatchObject({ port: 10100, runtimeRole: "client", client: { apiKeyId: "fixture-key" } });
});

/** Real enrollment and injector over a home whose OpenCodex directory has no config.json. */
function enroll(body: string) {
  const home = mkdtempSync(join(tmpdir(), "ocx-absent-config-connect-"));
  mkdirSync(join(home, ".codex"));
  mkdirSync(join(home, ".opencodex"), { mode: 0o700 });
  try {
    const child = spawnSync(process.execPath, ["--eval", `
      import './tests/helpers/windows-acl-process-stubs';
      import { writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
      import { join } from 'node:path';
      import { connectClient, disconnectClient, syncConnectedClient } from './src/client/connect';
      import { readClientConnectionState } from './src/client/state';
      import { readServiceApiTokenState } from './src/lib/service-secrets';
      import { ROUTE_CLIENT_IDS } from './src/link/route-intent';
      const configPath = join(process.env.CODEX_HOME, 'config.toml');
      const configJson = join(process.env.OPENCODEX_HOME, 'config.json');
      const recordPath = join(process.env.OPENCODEX_HOME, 'link', 'native-intent-originals.json');
      const original = 'model = "user-model"\\n';
      writeFileSync(configPath, original);
      let codexEnabled = true;
      const fetchImpl = async input => {
        const url = String(input);
        if(url.endsWith('/readyz')) return Response.json({service:'opencodex',version:'1',uptime:1,pid:1,port:22001,
          status:'ready',protocol:1,minimumClientProtocol:1,managementUrl:'http://127.0.0.1:22001'});
        if(url.endsWith('/v1/catalog')) return Response.json({models:[]});
        if(url.endsWith('/route-intent')) return Response.json({version:1,home:{name:'fixture-home',version:'1'},
          clients:Object.fromEntries(ROUTE_CLIENT_IDS.map(id=>[id,{enabled:id==='codex'&&codexEnabled}])),
          sources:Object.fromEntries(ROUTE_CLIENT_IDS.map(id=>[id,'default']))});
        if(url.endsWith('/v1/models')) return Response.json({data:[]});
        return new Response(null,{status:404});
      };
      const deps = {fetchImpl,linkHome:{fetchImpl},catalogCompatibility:{supportedEfforts:()=>new Set()},
        lifecycleLockDeps:{lockPath:join(process.env.OPENCODEX_HOME,'lifecycle.sqlite')}};
      const options = {serverUrl:'http://127.0.0.1:22001',managementTransport:'direct',transport:'link',
        link:{tunnelPort:22001,linkId:'lnk_0123456789abcdef'},
        credential:{kind:'link',apiKeyId:'fixture-key',key:'ocx_data_'+'a'.repeat(40)},selectedClients:['codex']};
      const attempt = async work => { try { await work(); return null; } catch (error) { return error.message; } };
      const observe = () => ({
        config: existsSync(configJson) ? readFileSync(configJson,'utf8') : null, toml: readFileSync(configPath,'utf8'), original,
        record: existsSync(recordPath), token: readServiceApiTokenState().kind, state: readClientConnectionState().kind,
        pending: existsSync(join(process.env.OPENCODEX_HOME,'client-connect-pending')),
        journal: existsSync(join(process.env.CODEX_HOME,'opencodex-journal.json')),
      });
      ${body}
    `], {
      cwd: repoRoot(), encoding: "utf8", timeout: SPAWN_BUDGET_MS - 5_000,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
        CODEX_SQLITE_HOME: join(home, ".codex"), OPENCODEX_HOME: join(home, ".opencodex"),
        CLAUDE_CONFIG_DIR: join(home, ".claude"), GROK_HOME: join(home, ".grok"),
        XDG_CONFIG_HOME: join(home, ".config"), OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR: join(home, "desktop"),
        OCX_TEST_HOME_GUARD: "1" },
    });
    expect({ status: child.status, stderr: child.stderr, error: child.error?.message }).toMatchObject({ status: 0 });
    expect(child.stderr).not.toContain("local route intent needs reconciliation");
    return JSON.parse(child.stdout.trim().split("\n").at(-1)!);
  } finally { removeTreeWithRetry(home); }
}

test("a fresh Child without config.json enrolls, follows the Home off and on, and disconnects to defaults", () => {
  const result = enroll(`
    const connectError = await attempt(() => connectClient(options, deps));
    const connected = observe();
    codexEnabled = false;
    const offError = await attempt(() => syncConnectedClient({}, deps));
    const off = observe();
    const disconnectError = await attempt(() => disconnectClient({}, deps));
    console.log(JSON.stringify({ connectError, connected, offError, off, disconnectError, after: observe() }));
  `);
  expect(result.connectError).toBeNull();
  expect(result.connected).toMatchObject({ state: "connected", token: "present", pending: false });
  expect(result.connected.toml).toContain('openai_base_url = "http://127.0.0.1:10100/v1"');
  // The Home turns the other native clients off: written after the commit created the config, and recorded.
  const linked = JSON.parse(result.connected.config);
  expect(linked.clientIntegrations).toEqual({ grok: false, "claude-desktop": false });
  expect(linked.claudeCode.enabled).toBe(false);
  expect(result.connected.record).toBe(true);
  expect(result.offError).toBeNull();
  expect(JSON.parse(result.off.config).clientIntegrations.codex).toBe(false);
  expect(result.off.record).toBe(true);
  expect(result.disconnectError).toBeNull();
  expect(result.after).toMatchObject({ state: "disconnected", token: "absent", record: false, journal: false });
  expect(result.after.toml).toBe(result.after.original);
  // Disconnect's own bookkeeping of the removed client keys is the only thing beside the defaults.
  const { configRebaseProvenance: _removedKeys, ...after } = JSON.parse(result.after.config);
  expect(after).toEqual(JSON.parse(JSON.stringify(getDefaultConfig())));
}, SPAWN_BUDGET_MS);

test("a failed enrollment on a fresh Child rolls back without leaving a config.json", () => {
  const result = enroll(`
    deps.now = () => { throw new Error('fixture enrollment commit failed'); };
    const error = await attempt(() => connectClient(options, deps));
    console.log(JSON.stringify({ error, after: observe() }));
  `);
  expect(result.error).toBe("fixture enrollment commit failed");
  expect(result.after).toMatchObject({ config: null, state: "disconnected", token: "absent", record: false, pending: false, journal: false });
  expect(result.after.toml).toBe(result.after.original);
}, SPAWN_BUDGET_MS);

for (const moment of ["before Codex injection", "after Codex injection"] as const) {
  test(`a config.json that disappears ${moment} is not replaced by defaults`, () => {
    const result = enroll(`
      const { getDefaultConfig, saveConfig } = await import('./src/config');
      saveConfig(getDefaultConfig());
      let injected = false;
      const lose = () => { injected = readFileSync(configPath,'utf8').includes('openai_base_url'); unlinkSync(configJson); };
      if (${moment === "after Codex injection"}) deps.now = () => { if (existsSync(configJson)) lose(); return new Date(); };
      else deps.linkHome.fetchImpl = async input => {
        const response = await fetchImpl(input);
        if (String(input).endsWith('/codex-settings')) lose();
        return response;
      };
      const error = await attempt(() => connectClient(options, deps));
      console.log(JSON.stringify({ error, injected, after: observe() }));
    `);
    const late = moment === "after Codex injection";
    expect(result.injected).toBe(late);
    expect(result.error).toBe("config.json disappeared during connect; restore it and retry");
    expect(result.after).toMatchObject({ config: null, state: "disconnected", token: "absent", record: false, pending: false, journal: false });
    expect(result.after.toml).toBe(result.after.original);
  }, SPAWN_BUDGET_MS);
}

test("a config.json that first appears during enrollment and is then lost is not replaced by defaults", () => {
  const result = enroll(`
    const { getDefaultConfig, saveConfig } = await import('./src/config');
    deps.linkHome.fetchImpl = async input => {
      const response = await fetchImpl(input);
      if (String(input).endsWith('/route-intent') && !existsSync(configJson)) saveConfig(getDefaultConfig());
      return response;
    };
    deps.now = () => { if (existsSync(configJson)) unlinkSync(configJson); return new Date(); };
    const error = await attempt(() => connectClient(options, deps));
    console.log(JSON.stringify({ error, after: observe() }));
  `);
  expect(result.error).toBe("config.json disappeared during connect; restore it and retry");
  expect(result.after).toMatchObject({ config: null, state: "disconnected", token: "absent", record: false, pending: false, journal: false });
  expect(result.after.toml).toBe(result.after.original);
}, SPAWN_BUDGET_MS);

test("a lost config with a displaced switch keeps the token and its marker until ocx disconnect can restore it", () => {
  const result = enroll(`
    const { getDefaultConfig, saveConfig } = await import('./src/config');
    saveConfig({ ...getDefaultConfig(), clientIntegrations: { codex: false } });
    let lost;
    deps.now = () => { if (existsSync(configJson)) { lost = readFileSync(configJson,'utf8'); unlinkSync(configJson); } return new Date(); };
    const error = await attempt(() => connectClient(options, deps));
    const refused = observe();
    writeFileSync(configJson, lost, { mode: 0o600 });
    const disconnectError = await attempt(() => disconnectClient({}, deps));
    console.log(JSON.stringify({ error, refused, disconnectError, after: observe() }));
  `);
  expect(result.error).toStartWith("config.json disappeared during connect; restore it and retry");
  expect(result.error).toContain("run ocx disconnect to finish the rollback");
  expect(result.refused).toMatchObject({ config: null, state: "disconnected", token: "present", pending: true, record: true, journal: false });
  expect(result.disconnectError).toBeNull();
  expect(result.after).toMatchObject({ state: "disconnected", token: "absent", pending: false, record: false });
  expect(JSON.parse(result.after.config).clientIntegrations.codex).toBe(false);
}, SPAWN_BUDGET_MS);

test("a config.json seen by an early guard and lost before the catalog arrives is not replaced by defaults", () => {
  const result = enroll(`
    const { getDefaultConfig, saveConfig } = await import('./src/config');
    deps.fetchImpl = async input => {
      const url = String(input), response = await fetchImpl(input);
      if (url.endsWith('/readyz')) saveConfig(getDefaultConfig());
      if (url.endsWith('/v1/catalog')) unlinkSync(configJson);
      return response;
    };
    const error = await attempt(() => connectClient(options, deps));
    console.log(JSON.stringify({ error, after: observe() }));
  `);
  expect(result.error).toBe("config.json disappeared during connect; restore it and retry");
  expect(result.after).toMatchObject({ config: null, state: "disconnected", token: "absent", record: false, pending: false, journal: false });
}, SPAWN_BUDGET_MS);

test("a config lost inside the final commit keeps a marker for the kept token, so ocx disconnect finishes the rollback", () => {
  const result = enroll(`
    const { getDefaultConfig, saveConfig, setPersistedConfigMutationBeforeCommitForTests } = await import('./src/config');
    saveConfig({ ...getDefaultConfig(), clientIntegrations: { codex: false } });
    let lost;
    // The connection commit is the next config mutation after the clock is read, and it runs after the marker is cleared.
    deps.now = () => {
      setPersistedConfigMutationBeforeCommitForTests(() => { lost = readFileSync(configJson,'utf8'); unlinkSync(configJson); });
      return new Date();
    };
    const error = await attempt(() => connectClient(options, deps));
    const refused = observe();
    writeFileSync(configJson, lost, { mode: 0o600 });
    const disconnectError = await attempt(() => disconnectClient({}, deps));
    console.log(JSON.stringify({ error, refused, disconnectError, after: observe() }));
  `);
  expect(result.error).toStartWith("client state commit unavailable: missing");
  expect(result.refused).toMatchObject({ config: null, state: "disconnected", token: "present", pending: true, record: true, journal: false });
  expect(result.disconnectError).toBeNull();
  expect(result.after).toMatchObject({ state: "disconnected", token: "absent", pending: false, record: false });
  expect(JSON.parse(result.after.config).clientIntegrations.codex).toBe(false);
}, SPAWN_BUDGET_MS);

test("a connect refused before admission leaves a config with a removed provider and its directory untouched", () => {
  const result = enroll(`
    const { readdirSync } = await import('node:fs');
    const { getDefaultConfig } = await import('./src/config');
    const bytes = JSON.stringify({ ...getDefaultConfig(), providers: { ...getDefaultConfig().providers,
      'opencode-free': { adapter: 'openai-chat', baseUrl: 'https://opencode.ai/zen/v1', keyOptional: true } } });
    writeFileSync(configJson, bytes, { mode: 0o600 });
    const error = await attempt(() => connectClient({ ...options, selectedClients: [] }, deps));
    console.log(JSON.stringify({ error, same: readFileSync(configJson,'utf8') === bytes,
      backups: readdirSync(process.env.OPENCODEX_HOME).filter(name => name.includes('.bak')) }));
  `);
  expect(result).toEqual({ error: "at least one unique connected client is required", same: true, backups: [] });
}, SPAWN_BUDGET_MS);

test("a config that turns invalid after an enable that displaced nothing leaves no token behind", () => {
  const result = enroll(`
    deps.now = () => { writeFileSync(configJson, '{not json'); return new Date(); };
    const error = await attempt(() => connectClient(options, deps));
    const refused = observe();
    unlinkSync(configJson);
    delete deps.now;
    const retryError = await attempt(() => connectClient(options, deps));
    console.log(JSON.stringify({ error, refused, retryError, after: observe() }));
  `);
  expect(result.error).toBe("client_connection_changed");
  expect(result.refused).toMatchObject({ config: "{not json", token: "absent", pending: false, record: false, journal: false });
  expect(result.refused.toml).toBe(result.refused.original);
  expect(result.retryError).toBeNull();
  expect(result.after).toMatchObject({ state: "connected", token: "present" });
}, SPAWN_BUDGET_MS);

for (const displaced of [true, false]) {
  test(`a config that turns invalid inside the final commit leaves no trapped token (displaced switch: ${displaced})`, () => {
    const result = enroll(`
      const { getDefaultConfig, saveConfig, setPersistedConfigMutationBeforeCommitForTests } = await import('./src/config');
      saveConfig({ ...getDefaultConfig(), clientIntegrations: { codex: ${!displaced} } });
      let valid;
      deps.now = () => {
        setPersistedConfigMutationBeforeCommitForTests(() => { valid = readFileSync(configJson,'utf8'); writeFileSync(configJson, '{not json'); });
        return new Date();
      };
      const error = await attempt(() => connectClient(options, deps));
      const refused = observe();
      writeFileSync(configJson, valid, { mode: 0o600 });
      // Only a displaced switch leaves a rollback to finish; otherwise the next connect must work at once.
      delete deps.now;
      const nextError = await attempt(() => ${displaced} ? disconnectClient({}, deps) : connectClient(options, deps));
      console.log(JSON.stringify({ error, refused, nextError, after: observe() }));
    `);
    expect(result.error).toStartWith("client state commit unavailable: invalid");
    expect(result.error.includes("run ocx disconnect")).toBe(displaced);
    expect(result.refused).toMatchObject({ config: "{not json", state: "invalid", token: displaced ? "present" : "absent", pending: displaced, record: displaced });
    expect(result.nextError).toBeNull();
    expect(result.after).toMatchObject(displaced
      ? { state: "disconnected", token: "absent", pending: false, record: false }
      : { state: "connected", token: "present", pending: false });
    if (displaced) expect(JSON.parse(result.after.config).clientIntegrations.codex).toBe(false);
  }, SPAWN_BUDGET_MS);
}

test("a published connection keeps its token when its commit reports an error and the config is unreadable for a moment", () => {
  const result = enroll(`
    const { spyOn } = await import('bun:test');
    const registries = await import('./src/config/derived-registries');
    const refresh = registries.refreshConfigDerivedRegistries;
    let published;
    const failure = spyOn(registries, 'refreshConfigDerivedRegistries').mockImplementation(config => {
      if (published === undefined && config.client) {
        published = readFileSync(configJson,'utf8');
        writeFileSync(configJson, '{not json');
        throw new Error('fixture post-publication bookkeeping failure');
      }
      return refresh(config);
    });
    const error = await attempt(() => connectClient(options, deps));
    failure.mockRestore();
    const failed = observe();
    writeFileSync(configJson, published, { mode: 0o600 });
    const readable = observe();
    const disconnectError = await attempt(() => disconnectClient({}, deps));
    console.log(JSON.stringify({ error, failed, readable, disconnectError, after: observe() }));
  `);
  expect(result.error).toContain("Config was published");
  expect(result.failed).toMatchObject({ state: "invalid", token: "present", pending: false });
  expect(result.readable).toMatchObject({ state: "connected", token: "present", pending: false });
  expect(result.disconnectError).toBeNull();
  expect(result.after).toMatchObject({ state: "disconnected", token: "absent", pending: false });
}, SPAWN_BUDGET_MS);

test("a corrupt config.json still refuses enrollment and keeps its bytes", () => {
  const result = enroll(`
    writeFileSync(configJson, '{not json');
    const error = await attempt(() => connectClient(options, deps));
    console.log(JSON.stringify({ error, after: observe() }));
  `);
  // The enrollment's ownership guard reads the corrupt file first and refuses before the link write does.
  expect(result.error).toContain("client_connection_changed");
  expect(result.after).toMatchObject({ config: "{not json", token: "absent", record: false, journal: false });
  expect(result.after.toml).toBe(result.after.original);
}, SPAWN_BUDGET_MS);
