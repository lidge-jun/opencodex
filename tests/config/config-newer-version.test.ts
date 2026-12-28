/** A config.json from a later build is refused, never replaced by defaults and never written. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armClaudeCodeBaseline, ConfigNewerVersionError, getConfigPath, getDefaultConfig, initializePersistedConfigIfMissing,
  loadConfig, mutatePersistedConfig, readConfigDiagnostics, saveConfig, saveConfigPreservingClaudeCode,
} from "../../src/config";
import { registerUpdateJournalStateReader, type UpdateJournalState } from "../../src/config/migration-gate";
import { setActiveCodexAccount } from "../../src/codex/routing/active-account";
import { readClientConnectionState } from "../../src/client/state";
import { rotateKeyOn429 } from "../../src/providers/key-failover";
import { runConfigPreflight } from "../../src/update/config-preflight";
import { allowReadOnlyViewOfNewerConfig, CONFIG_VERSION_LIMITS } from "../../src/config/newer-version";
import { projectPersistedConfigMigrations } from "../../src/config/persisted-projections";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { startServer } from "../../src/server";
import { directLocalHttpFetch } from "../../src/server/direct-local-http";
import type { OcxConfig } from "../../src/types";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

// Joined at run time so the privacy scan sees no token in the source.
const SECRET = ["sk", "proj", "newerversionsecretvalue0123456789abcdef"].join("-");
let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-newer-config-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function writeNewer(version: unknown = 3): string {
  // Compact, with a BOM: any rewrite would change these bytes.
  writeFileSync(getConfigPath(), "\uFEFF" + JSON.stringify({
    ...getDefaultConfig(), openaiProviderTierVersion: version,
    providers: { mine: { adapter: "openai-chat", baseUrl: "https://mine.example.test/v1", apiKey: SECRET } }, defaultProvider: "mine",
  }));
  return digest();
}
const digest = (): string => createHash("sha256").update(readFileSync(getConfigPath())).digest("hex");

test("the limit matches the registered config format", () => {
  expect(CONFIG_VERSION_LIMITS.openaiProviderTierVersion).toBe(STATE_STORE_FORMATS.find(({ id }) => id === "config")!.format);
});

test.each([3, 4, 99, 2.5])("version %p is refused by every reader and writer, byte for byte", version => {
  const live = getDefaultConfig();
  saveConfig(live);
  armClaudeCodeBaseline(live);
  const before = writeNewer(version);
  const mtime = statSync(getConfigPath()).mtimeMs;
  const files = readdirSync(home).sort();
  const logged: string[] = [];
  const spies = (["warn", "error"] as const).map(method =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => { logged.push(values.join(" ")); }));
  try {
    let refusal: unknown;
    try { loadConfig(); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(ConfigNewerVersionError);
    const message = (refusal as Error).message;
    expect(message).toContain("written by newer version");
    expect(message).toContain(getConfigPath());
    expect(message).not.toContain(SECRET);

    // Diagnostics stay readable for status surfaces, and are marked so nobody takes them for a config.
    expect(readConfigDiagnostics()).toMatchObject({ source: "fallback", newerVersion: { field: "openaiProviderTierVersion", found: version, supported: 2 } });
    expect(() => saveConfig(getDefaultConfig())).toThrow(ConfigNewerVersionError);
    live.connectTimeoutMs = 1234;
    expect(() => saveConfigPreservingClaudeCode(live)).toThrow(ConfigNewerVersionError);
    expect(mutatePersistedConfig(config => { config.port = 1; return { changed: true, value: null }; }))
      .toEqual({ status: "unavailable", reason: "invalid" });
    expect(initializePersistedConfigIfMissing(getDefaultConfig())).toBe("invalid");
    expect(() => startServer(0)).toThrow(ConfigNewerVersionError);
    expect(logged.join("\n")).not.toContain(SECRET);
    expect(logged.join("\n")).not.toContain("default config");
  } finally { for (const spy of spies) spy.mockRestore(); }
  expect(digest()).toBe(before);
  expect(statSync(getConfigPath()).mtimeMs).toBe(mtime);
  // No backup, recovery copy or temporary file of the refused document either.
  expect(readdirSync(home).filter(name => name.startsWith("config.json")).sort()).toEqual(files.filter(name => name.startsWith("config.json")));
});

test("a value that is not a later version is still ordinary invalid config", () => {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const value of [0, -1, "3", null]) {
      writeNewer(value);
      expect(readConfigDiagnostics().newerVersion).toBeUndefined();
      expect(() => loadConfig()).not.toThrow();
    }
  } finally { spy.mockRestore(); }
});

test("commands report the refusal once, without a stack trace, and leave the file alone", async () => {
  const before = writeNewer();
  for (const args of [["start", "--port", "0"], ["status"], ["config", "show"], ["config", "get", "port"], ["config", "export", "-"],
    ["config", "set", "port", "12345"]]) {
    const child = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), ...args], {
      cwd: home, stdout: "pipe", stderr: "pipe",
      env: { HOME: home, USERPROFILE: home, OPENCODEX_HOME: home, CODEX_HOME: join(home, "codex"), PATH: process.env.PATH ?? "" },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const output = stdout + stderr;
    expect([args[0], args[1], code === 0]).toEqual([args[0], args[1], args[0] === "status" && code === 0]);
    expect(output).not.toContain(SECRET);
    expect(output).not.toMatch(/\n\s+at .*\.ts:\d+/);
    expect(output).toContain("written by newer version");
    expect(digest()).toBe(before);
  }
}, 60_000);

test("a server that already runs keeps its config, and only its writes are refused", async () => {
  writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), port: 0, codexAutoStart: false, connectTimeoutMs: 4321,
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false } }));
  const server = startServer(0);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const before = writeNewer();
    const config = loadConfig();
    expect(config.connectTimeoutMs).toBe(4321);
    expect(config.providers).not.toHaveProperty("mine");
    // A request that moves to another account goes on, with the selection in memory.
    setActiveCodexAccount(config, "another-account");
    expect(config.activeCodexAccountId).toBe("another-account");
    expect(() => saveConfig(config)).toThrow(ConfigNewerVersionError);
    expect(digest()).toBe(before);
    // A copy taken now stays unsavable once the file is this build's again.
    writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), connectTimeoutMs: 9999 }));
    expect(() => saveConfig(config)).toThrow(ConfigNewerVersionError);
    expect(() => saveConfigPreservingClaudeCode(config)).toThrow(ConfigNewerVersionError);
    expect(loadConfig().connectTimeoutMs).toBe(9999);
  } finally { warn.mockRestore(); await server.stop(true); }
  // A second server in this process reads the file for itself.
  const before = writeNewer();
  expect(() => startServer(0)).toThrow(ConfigNewerVersionError);
  expect(digest()).toBe(before);
});

test("a rate-limited key still fails over, with the choice in memory only", () => {
  const document = { ...getDefaultConfig(), defaultProvider: "pooled", providers: { pooled: { adapter: "openai-chat", baseUrl: "https://pooled.example.test/v1",
    apiKey: "key-a", apiKeyPool: [{ id: "a", key: "key-a" }, { id: "b", key: "key-b" }] } } };
  writeFileSync(getConfigPath(), JSON.stringify(document));
  const live = loadConfig();
  const before = writeNewer();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(rotateKeyOn429(live, "pooled", null, Date.now(), "key-a")?.apiKey).toBe("key-b");
    expect(live.providers.pooled!.apiKey).toBe("key-b");
    expect(rotateKeyOn429(live, "pooled", null, Date.now(), "key-b")).toBeNull();
  } finally { warn.mockRestore(); }
  expect(digest()).toBe(before);
});

test("a teardown command reads what it can and still cannot write", () => {
  const before = writeNewer();
  const end = allowReadOnlyViewOfNewerConfig();
  try {
    expect(loadConfig().providers.mine?.apiKey).toBe(SECRET);
    expect(() => saveConfig(loadConfig())).toThrow(ConfigNewerVersionError);
    expect(digest()).toBe(before);
    // What a teardown needs is read beside settings whose format changed.
    writeFileSync(getConfigPath(), JSON.stringify({ openaiProviderTierVersion: 3, port: 23999, hostname: "127.0.0.1", runtimeRole: "hub",
      clientIntegrations: { codex: false }, defaultProvider: "later", combos: "moved elsewhere",
      providers: { later: { kind: "v3", endpoints: [] }, mine: { adapter: "openai-chat", baseUrl: "https://mine.example.test/v1" } } }));
    const view = loadConfig();
    expect(view).toMatchObject({ port: 23999, hostname: "127.0.0.1", runtimeRole: "hub", clientIntegrations: { codex: false } });
    expect(Object.keys(view.providers)).toContain("mine");
    expect(view.providers).not.toHaveProperty("later");
    writeFileSync(getConfigPath(), JSON.stringify({ openaiProviderTierVersion: 3, port: 23999, providers: "moved elsewhere" }));
    expect(loadConfig().port).toBe(23999);
    expect(() => saveConfig(loadConfig())).toThrow(ConfigNewerVersionError);
    // A client link this build cannot verify is reported as such, and stop refuses it.
    writeFileSync(getConfigPath(), JSON.stringify({ openaiProviderTierVersion: 3, port: 23999, runtimeRole: "client", client: { link: "v3" } }));
    expect(readClientConnectionState().kind).toBe("invalid");
  } finally { end(); }
  expect(() => loadConfig()).toThrow(ConfigNewerVersionError);
});

test("the update preflight accepts a file only a later build can read", () => {
  writeNewer();
  expect(runConfigPreflight(getConfigPath())).toEqual({ ok: true });
});

test.each([
  ["only its version", {}],
  ["the format of a provider too", { providers: { later: { kind: "v3", endpoints: [] } }, defaultProvider: "later" }],
] as const)("a proxy that is already running can still be found and stopped when the file changed %s", async (_, changes) => {
  const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reserved.port!;
  await reserved.stop(true);
  const document = { port, hostname: "127.0.0.1", providers: {}, defaultProvider: "openai", codexAutoStart: false, syncResumeHistory: false,
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false } };
  writeFileSync(getConfigPath(), JSON.stringify(document));
  const ocx = (...args: string[]) => Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), ...args], {
    cwd: home, stdout: "pipe", stderr: "pipe",
    env: { HOME: home, USERPROFILE: home, OPENCODEX_HOME: home, CODEX_HOME: join(home, "codex"), PATH: process.env.PATH ?? "", NO_PROXY: "127.0.0.1,localhost" },
  });
  // Codex files make the stop restore them, which reads the config several times more.
  mkdirSync(join(home, "codex"));
  writeFileSync(join(home, "codex", "config.toml"), 'model = "gpt-5"\n');
  const proxy = ocx("start");
  try {
    const until = Date.now() + watchdogMs(30_000);
    while (proxy.exitCode === null && Date.now() < until
      && !await directLocalHttpFetch(`http://127.0.0.1:${port}/readyz`).then(response => response.ok, () => false)) await Bun.sleep(50);
    expect(proxy.exitCode).toBeNull();
    writeFileSync(getConfigPath(), JSON.stringify({ ...document, ...changes, openaiProviderTierVersion: 3 }));
    const before = digest();
    const restore = ocx("restore");
    const refused = (await Promise.all([new Response(restore.stdout).text(), new Response(restore.stderr).text()])).join("");
    expect([await restore.exited, refused.includes("written by newer version"), refused.includes("run: ocx stop")]).toEqual([1, true, true]);
    const stop = ocx("stop");
    const output = (await Promise.all([new Response(stop.stdout).text(), new Response(stop.stderr).text()])).join("");
    expect([await stop.exited, output.includes("written by newer version")]).toEqual([0, false]);
    await proxy.exited;
    expect(readdirSync(home).filter(name => name.startsWith("pending-teardown"))).toEqual([]);
    expect(await ocx("stop").exited).toBe(0);
    expect(digest()).toBe(before);
  } finally {
    if (proxy.exitCode === null) proxy.kill();
    await proxy.exited;
  }
}, watchdogMs(60_000));

test("one-time migrations wait for a pending update, and recorded ones are still carried", () => {
  const legacy = { ...getDefaultConfig(), codexDesktopAuthless: true, customModels: [{ id: "c", provider: "openai", modelId: "m" }] } as unknown as OcxConfig;
  delete (legacy as { codexReserveMigration?: unknown }).codexReserveMigration;
  const candidate = { ...legacy, codexDesktopAuthless: false } as OcxConfig;
  const project = (persisted: unknown, state?: () => UpdateJournalState): Record<string, unknown> => {
    const restore = state ? registerUpdateJournalStateReader(state) : () => {};
    try { return projectPersistedConfigMigrations(persisted, candidate) as unknown as Record<string, unknown>; }
    finally { restore(); }
  };
  const migrated = project(legacy);
  expect(migrated).toMatchObject({ codexReserveMigration: 1, codexReserveEnabled: true, customModelCatalogMigration: { version: 1 } });
  expect(project(legacy, () => "committed")).toEqual(migrated);
  for (const held of [() => "pending" as const, () => { throw new Error("unreadable journal"); }]) {
    const waiting = project(legacy, held);
    expect(waiting).not.toHaveProperty("codexReserveMigration");
    expect(waiting).not.toHaveProperty("customModelCatalogMigration");
    expect(project(migrated, held)).toMatchObject({ codexReserveMigration: 1, codexReserveEnabled: true, customModelCatalogMigration: { version: 1 } });
  }
});

test("startup persists no migration while an update is pending", async () => {
  const document = { ...getDefaultConfig(), port: 0, codexAutoStart: false, clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
    claudeCode: { systemEnv: false }, codexDesktopAuthless: true, googleAntigravityStaticCatalogVersion: 1 } as unknown as Record<string, unknown>;
  for (const key of ["openaiProviderTierVersion", "codexReserveMigration", "codexReserveEnabled", "helperModelDefaultsVersion", "subagentModelsVersion"]) delete document[key];
  writeFileSync(getConfigPath(), JSON.stringify(document));
  const markers = (): Record<string, unknown> => {
    const saved = JSON.parse(readFileSync(getConfigPath(), "utf8")) as Record<string, unknown>;
    return { tier: saved.openaiProviderTierVersion, reserve: saved.codexReserveMigration, helper: saved.helperModelDefaultsVersion, antigravity: saved.googleAntigravityStaticCatalogVersion };
  };
  const restore = registerUpdateJournalStateReader(() => "pending");
  try { await startServer(0).stop(true); } finally { restore(); }
  expect(markers()).toEqual({ tier: undefined, reserve: undefined, helper: undefined, antigravity: 1 });
  await startServer(0).stop(true);
  expect(markers()).toMatchObject({ tier: 2, reserve: 1, helper: expect.any(Number), antigravity: 2 });
});
