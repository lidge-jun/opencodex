/** client-writers off: no new write into another app's config, while taking an integration out still works. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mountAdvisorMcpForClient, unmountAdvisorMcpForClient } from "../../src/advisor/client-mcp";
import { injectClaudeAgentDefs } from "../../src/claude/agents-inject";
import { applyDesktopFirstParty } from "../../src/claude/desktop-first-party";
import { applyDesktopPickerProfile } from "../../src/claude/desktop-picker-profile";
import { writeDesktop3pConfig } from "../../src/claude/desktop-3p";
import { writeGatewayModelCache } from "../../src/claude/gateway-cache";
import { applyClaudeModelDefaults, previewClaudeModelDefaults } from "../../src/claude/model-default-settings";
import { ensureGrokFenceMatchesDesired } from "../../src/cli/ensure-desired-integrations";
import type { ExportModel } from "../../src/clients/config-export";
import { codexSyncConfigured, localClientSkipReason, shouldSyncCodexOnStart } from "../../src/codex/desired-state";
import { setAgentsEnabled, transitionMultiAgentV2 } from "../../src/codex/features";
import { acquireConfigWriteLock, releaseConfigWriteLock } from "../../src/codex/config-write-lock";
import { installCodexShim } from "../../src/codex/shim";
import { injectGrokConfig, stripGrokConfig } from "../../src/grok/inject";
import { refreshOwnedCatalogIntegrations } from "../../src/integrations/catalog-refresh";
import { connectGatewayClient, disconnectGatewayClient, type GatewayClientContext } from "../../src/integrations/gateway-clients";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { createIntegrationStateStore } from "../../src/integrations/store";
import { applyIntegration, disableIntegrationCoordinated } from "../../src/integrations/writer";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";
import { repoRoot } from "../helpers/repo-root";
import { spawnTestChild } from "../helpers/spawn-test-child";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
let root = "";
const config = {
  port: 10_100, hostname: "127.0.0.1", defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1", models: ["a"] } },
} as unknown as OcxConfig;
const models: ExportModel[] = [{ namespaced: "mock/a", provider: "mock", id: "a", contextWindow: 128_000 }];
const off = () => disableInFile("client-writers");
const read = (path: string) => readFileSync(path, "utf8");

beforeEach(() => { root = openFeatureSafetyHome(); });
afterEach(() => { closeFeatureSafetyHome(); });

function dir(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

describe("a new write is refused and taking it out still works", () => {
  test("gateway clients", () => {
    const ctx: GatewayClientContext = {
      home: dir("home"), platform: "linux", env: { SHELL: "/bin/zsh" }, stateDir: join(root, "state"),
      lifecycleLockPath: join(root, "runtime", "lifecycle.sqlite"), adminSettingsPath: join(root, "admin_settings.json"),
    };
    off();
    expect(connectGatewayClient("antigravity", ctx, config, 10_100)).toMatchObject({ ok: false, message: expect.stringContaining("client-writers") });
    expect(readdirSync(ctx.home)).toEqual([]);
    disableInFile();
    expect(connectGatewayClient("antigravity", ctx, config, 10_100)).toMatchObject({ ok: true, changed: true });
    off();
    expect(disconnectGatewayClient("antigravity", ctx)).toMatchObject({ ok: true, restore: "exact" });
    expect(existsSync(join(ctx.home, ".antigravity"))).toBe(false);
  });

  test("integration clients, including the automatic refresh", async () => {
    const env: NodeJS.ProcessEnv = {};
    const home = dir("home");
    const store = createIntegrationStateStore(join(root, "state", "integrations"));
    const pi = INTEGRATION_CLIENTS.pi;
    const path = pi.configPath(env, home);
    mkdirSync(pi.detectDir(env, home), { recursive: true });
    mkdirSync(dirname(path), { recursive: true });
    const original = JSON.stringify({ providers: {} });
    writeFileSync(path, original);
    const input = { clientId: "pi" as const, models, config, port: 10_100, env, home, store };
    off();
    expect(applyIntegration(input)).toMatchObject({ ok: false, message: expect.stringContaining("client-writers") });
    expect(read(path)).toBe(original);
    disableInFile();
    expect(applyIntegration(input).ok).toBe(true);
    const owned = read(path);
    off();
    expect(await refreshOwnedCatalogIntegrations({ models, config, port: 10_199, env, home, store }, ["pi"])).toEqual([]);
    expect(read(path)).toBe(owned);
    expect((await disableIntegrationCoordinated(input)).ok).toBe(true);
    expect(read(path)).not.toContain("127.0.0.1:10100");
  });

  test("Claude agent definitions", () => {
    const claude = dir("claude");
    const agents = { ...config, subagentModels: ["mock/a"] } as OcxConfig;
    off();
    expect(injectClaudeAgentDefs(agents, {}, claude)).toBeNull();
    expect(readdirSync(claude)).toEqual([]);
    disableInFile();
    expect(injectClaudeAgentDefs(agents, {}, claude)?.length).toBeGreaterThan(0);
    off();
    expect(injectClaudeAgentDefs({ ...agents, claudeCode: { enabled: false } } as OcxConfig, {}, claude)).toEqual([]);
    expect(readdirSync(join(claude, "agents"))).toEqual([]);
  });

  test("Grok, whose managed block is also left alone by ensure", async () => {
    const grokHome = dir("grok");
    const path = join(grokHome, "config.toml");
    const original = "[ui]\ntheme = \"dark\"\n";
    writeFileSync(path, original);
    const inject = () => injectGrokConfig(10_100, [{ id: "mock/a" }], { grokHome, hostname: "127.0.0.1" });
    off();
    expect(inject()).toMatchObject({ ok: false, changed: false, skippedReason: "client-writers" });
    expect(read(path)).toBe(original);
    disableInFile();
    expect(inject()).toMatchObject({ ok: true, changed: true });
    off();
    const actions: string[] = [];
    await ensureGrokFenceMatchesDesired(10_100, {}, {
      loadConfig: () => config, log: () => {}, error: () => {},
      stripGrokConfig: () => { actions.push("strip"); return { ok: true, changed: true, message: "" }; },
      syncGrokConfig: async () => { actions.push("sync"); return { ok: true, changed: true, message: "" }; },
      removeDesktop3pStandardPivot: () => ({ ok: true, changed: false, kind: "noop" as const, libraryPath: "" }),
    });
    expect(actions).toEqual([]);
    expect(stripGrokConfig({ grokHome })).toMatchObject({ ok: true, changed: true });
    expect(read(path)).toBe(original);
  });

  test("the Advisor registration", () => {
    const home = dir("home");
    const path = join(dir("home", ".codex"), "config.toml");
    const original = "model = \"fixture\"\n";
    writeFileSync(path, original);
    const options = { homeDir: home, execPath: "fixture", isStandaloneExecutable: true };
    off();
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: false, changed: false, error: expect.stringContaining("client-writers") });
    expect(read(path)).toBe(original);
    disableInFile();
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
    off();
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(read(path)).toBe(original);
  });

  test("Codex agent settings: a value is refused, removing one is not", () => {
    const path = join(dir("codex"), "config.toml");
    const original = "[agents]\nenabled = true\n";
    writeFileSync(path, original);
    off();
    expect(setAgentsEnabled(false, path)).toMatchObject({ ok: false, error: expect.stringContaining("client-writers") });
    let ran = false;
    expect(transitionMultiAgentV2(true, () => { ran = true; }, { configPath: path })).toMatchObject({ ok: false, retryable: false });
    expect(ran).toBe(false);
    expect(read(path)).toBe(original);
    expect(setAgentsEnabled(null, path)).toEqual({ ok: true, changed: true });
    expect(read(path)).not.toContain("enabled");
  });
});

test("the remaining writers refuse before they touch a file", () => {
  const claude = dir("claude");
  const preview = previewClaudeModelDefaults({ opus: "mock/a" }, claude);
  off();
  expect(() => applyClaudeModelDefaults({ opus: "mock/a" }, preview.fingerprint, claude, dir("backups"))).toThrow("client-writers");
  expect(writeGatewayModelCache("http://127.0.0.1:10100", [{ id: "claude-a" }], claude)).toBeNull();
  expect(readdirSync(claude)).toEqual([]);
  expect(writeDesktop3pConfig(10_100, [], [])).toMatchObject({ written: false, reason: "client_writers_disabled" });
  expect(applyDesktopFirstParty(config)).toMatchObject({ ok: false, reason: "client_writers_disabled" });
  const desktop = join(root, "desktop");
  expect(applyDesktopPickerProfile({ proxyPort: 1, env: {}, platform: "darwin", homeDir: desktop })).toEqual({ ok: false, reason: "client_writers_disabled" });
  expect(existsSync(desktop)).toBe(false);
  expect(installCodexShim()).toMatchObject({ installed: false, refused: true });
});

test.each(["gateway", "first-party"])("the Desktop apply route refuses %s before it saves the setting", async mode => {
  const mock = { ...config.providers.mock!, allowPrivateNetwork: true };
  saveConfig({ ...config, providers: { mock }, clientIntegrations: { "claude-desktop": false } });
  const before = read(getConfigPath());
  off();
  const url = new URL("http://127.0.0.1:10100/api/claude-desktop/apply");
  const live = loadConfig();
  const response = await handleManagementAPI(new Request(url, { method: "POST", headers: { host: url.host, origin: url.origin, "content-type": "application/json" }, body: JSON.stringify({ mode }) }), url, live);
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({ code: "client_writers_disabled", error: expect.stringContaining("ocx safety enable client-writers") });
  expect(read(getConfigPath())).toBe(before);
  expect(live.clientIntegrations?.["claude-desktop"]).toBe(false);
});

describe("the switch is turned on while a write is under way", () => {
  test("Claude model defaults: the captured file goes back", () => {
    const claude = dir("claude");
    const path = join(claude, "settings.json");
    const original = "{\"theme\":\"dark\"}\n";
    writeFileSync(path, original);
    const preview = previewClaudeModelDefaults({ opus: "mock/a" }, claude);
    expect(() => applyClaudeModelDefaults({ opus: "mock/a" }, preview.fingerprint, claude, dir("backups"), { beforePublish: off })).toThrow("client-writers");
    expect(read(path)).toBe(original);
  });

  test("Grok: a refresh that already holds the lock writes nothing", () => {
    const grokHome = dir("grok");
    const path = join(grokHome, "config.toml");
    writeFileSync(path, "");
    injectGrokConfig(10_100, [{ id: "mock/a" }], { grokHome, hostname: "127.0.0.1" });
    const before = read(path);
    const refreshOnly = { admit: () => { off(); return true; } };
    expect(injectGrokConfig(10_199, [{ id: "mock/a" }], { grokHome, hostname: "127.0.0.1", refreshOnly })).toMatchObject({ changed: false, skippedReason: "client-writers" });
    expect(read(path)).toBe(before);
  });

  test("Codex settings: an edit that waited for the lock writes nothing", async () => {
    const path = join(dir("codex"), "config.toml");
    writeFileSync(path, "[agents]\nenabled = true\n");
    const held = await acquireConfigWriteLock(path);
    if (!held.ok) throw new Error("setup");
    off();
    try { expect(setAgentsEnabled(false, path, held.handle)).toMatchObject({ ok: false, retryable: false }); } finally { releaseConfigWriteLock(held.handle); }
    expect(read(path)).toContain("enabled = true");
  });
});

test("the switch is its own skip reason and does not take the ownership fence away", () => {
  off();
  expect(shouldSyncCodexOnStart(config)).toBe(false);
  expect(codexSyncConfigured(config)).toBe(true);
  expect(localClientSkipReason(config)).toBe("client-writers");
  expect(localClientSkipReason({ ...config, clientIntegrations: { codex: false } } as OcxConfig)).toBe("desired_disabled");
});

test("Codex: attach is skipped, and a config that was attached before goes back byte for byte", async () => {
  const codexHome = dir("codex");
  const path = join(codexHome, "config.toml");
  const original = "model = \"gpt-5.4\"\n";
  writeFileSync(path, original);
  // Codex paths are bound when the module loads, so each step gets a process with these homes.
  const step = async (script: string) => {
    const result = await spawnTestChild([process.execPath, "--eval", `
      const { injectCodexConfig, restoreNativeCodexAsync } = require("./src/codex/inject");
      const { describeCodexDesktopSwitches, observedCodexDesktopSwitchApply } = require("./src/codex/desktop-switches");
      const config = ${JSON.stringify(config)};
      const desired = { ...config, codexDesktopAuthless: true };
      console.log(JSON.stringify(await ${script}));`], {
      cwd: repoRoot(), env: { ...process.env, HOME: dir("home"), USERPROFILE: dir("home"), CODEX_HOME: codexHome, OPENCODEX_HOME: root }, deadlineMs: SPAWN_BUDGET_MS - 10_000,
    });
    expect({ exitCode: result.exitCode, stderr: result.exitCode === 0 ? "" : result.stderr }).toEqual({ exitCode: 0, stderr: "" });
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  };
  off();
  expect(await step("injectCodexConfig(10100, config)")).toMatchObject({ status: "skipped", skippedReason: "client-writers" });
  expect(await step("describeCodexDesktopSwitches(desired, await observedCodexDesktopSwitchApply(desired))")).toMatchObject({
    apply: { applied: false, reason: "native_config_pending", retryable: true },
    codexDesktopAuthless: { stored: true, effective: null },
    authSource: { presentsCodexAccount: null },
  });
  expect(read(path)).toBe(original);
  disableInFile();
  expect((await step("injectCodexConfig(10100, config)")).success).toBe(true);
  expect(read(path)).toContain("10100");
  off();
  expect((await step("restoreNativeCodexAsync()")).success).toBe(true);
  expect(read(path)).toBe(original);
});
