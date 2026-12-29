import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { managementFetch as fetch } from "../helpers/management-auth";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { releaseWriterLockSync, tryHoldWriterLockSync } from "../../src/integrations/writer-lock";
import { loadConfig, saveConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import * as configModule from "../../src/config";
import { startServer as startServerImpl } from "../../src/server";
import { handleManagementAPI } from "../../src/server/management-api";
import { writeDesktop3pConfig, removeDesktop3pStandardPivot } from "../../src/claude/desktop-3p";
import * as desktopProfiles from "../../src/claude/desktop-profile";
import { buildClaudeDesktopState } from "../../src/server/management/shared";
import * as systemEnv from "../../src/server/system-env";
import { claudeLaunchPlan, fetchClaudeCodeState } from "../../src/cli/claude";
import * as claudeVersion from "../../src/claude/subagent-force-status";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { MANAGEMENT_JSON_BODY_MAX_BYTES } from "../../src/server/management/body";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { desktopFirstPartyTarget } from "../../src/claude/desktop-first-party";
import { isolateClientLifecycleLock } from "../helpers/client-lifecycle-lock";
import { CLAUDE_KEYCHAIN_PROBE_TIMEOUT_MS, claudeKeychainReader } from "../../src/oauth/claude-keychain-read";
import { WindowsSecretAclSettleTimeoutError } from "../../src/lib/windows-secret-acl";
import { resolveCurrentWindowsPrincipal } from "../../src/lib/windows-user-principal";
import { setLocalCaWindowsAclRunnerForTests } from "../../src/claude/intercept/local-ca-windows";

let keychainProbe: ReturnType<typeof spyOn>;

// Full-suite Windows load: startServer + multi-PUT management flows often exceed bun's
// default 5s per-test budget (same flake class as 810fa115 / kiro-oauth).
setDefaultTimeout(30_000);

let testDir = "";
let lifecycleLock: ReturnType<typeof isolateClientLifecycleLock>;
let previousHome: string | undefined;
let previousClaudeConfigDir: string | undefined;
let previousDesktopConfigDir: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

// Keep the production SQLite kernel while each fixture owns its lock namespace.
function startServer(port?: number, deps: NonNullable<Parameters<typeof startServerImpl>[1]> = {}) {
  return startServerImpl(port, {
    ...deps,
    managementApi: {
      writeDesktop3pConfig: (port, slugs, models, key, mode, profile, cap) =>
        writeDesktop3pConfig(port, slugs, models, key, mode, profile, cap, { lockPath: join(testDir, "lifecycle.sqlite") }),
      removeDesktop3pStandardPivot: options => removeDesktop3pStandardPivot({ ...options, lifecycleLockDeps: { lockPath: join(testDir, "lifecycle.sqlite") } }),
      ...deps.managementApi,
    },
  });
}

// Elevated Windows runners can assign new files to Administrators. These three
// settings flows require a user-owned CA. The Windows CA suite tests owner rejection.
function usePrivateTestCa(): void {
  if (process.platform !== "win32") return;
  const dir = join(testDir, "claude-intercept");
  setLocalCaWindowsAclRunnerForTests((path, timeoutMs) => {
    if (path !== dir && dirname(path) !== dir) throw new Error("Unexpected CA fixture path");
    const sid = resolveCurrentWindowsPrincipal(timeoutMs).replace(/^\*/, "");
    return { success: true, exitCode: 0, timedOut: false, stdout: JSON.stringify({
      owner: sid, protected: true, rules: [{ sid, type: 0, rights: 2032127 }],
    }) };
  });
}

beforeEach(() => {
  // GET /api/claude-code probes the Keychain; never reach the developer's real login keychain
  // (a locked one would raise an unlock prompt). "absent" is what a Linux or Windows runner reports.
  keychainProbe = spyOn(claudeKeychainReader, "probe").mockResolvedValue("absent");
  previousHome = process.env.OPENCODEX_HOME;
  previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  previousDesktopConfigDir = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  isolatedCodexHome = installIsolatedCodexHome("ocx-claude-mgmt-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-claude-mgmt-"));
  lifecycleLock = isolateClientLifecycleLock(testDir);
  process.env.OPENCODEX_HOME = testDir;
  // These API tests intentionally toggle agent injection off. Never let that
  // prune the developer's real ~/.claude/agents directory.
  process.env.CLAUDE_CONFIG_DIR = join(testDir, "claude");
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = join(testDir, "claude-desktop");
  saveConfig({
    port: 0,
    defaultProvider: "mock",
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, liveModels: false, models: ["test-model"] },
    },
  } as OcxConfig);
});

afterEach(() => {
  if (process.platform === "win32") setLocalCaWindowsAclRunnerForTests(null);
  keychainProbe.mockRestore();
  lifecycleLock.restore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
  if (previousDesktopConfigDir === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previousDesktopConfigDir;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

test("GET /api/claude-code returns defaults + available + aliases", async () => {
  const server = startServer(0);
  try {
    const r = await fetch(new URL("/api/claude-code", server.url));
    expect(r.status).toBe(200);
    const d = await r.json() as Record<string, any>;
    expect(d.enabled).toBe(true);
    expect(d).toMatchObject({ cliFirstParty: false, cliFirstPartyApplied: false,
      desktopFirstParty: false, interceptEligible: true, sharedProxy: "none" });
    expect(typeof d.interceptRunning).toBe("boolean");
    expect(d.model).toBe("");
    expect(d.smallFastModel).toBe("");
    expect(d.modelMap).toEqual({});
    expect(d.available).toContain("mock/test-model");
    // Aliases preview uses the readable CLI-surface family (devlog 050 / audit 051 #2).
    expect(d.aliases.some((a: { id: string }) => a.id === "ocx-claude-mock--test-model")).toBe(true);
    expect(typeof d.port).toBe("number");
  } finally {
    await server.stop(true);
  }
});

test("Claude launch and picker keep raw and encoded exclusions while retaining context metadata", async () => {
  const config = loadConfig();
  config.providers.mock!.models = ["org/raw-hidden", "org/encoded-hidden", "org/visible"];
  config.providers.mock!.modelContextWindows = { "org/raw-hidden": 500_000, "org/encoded-hidden": 500_000, "org/visible": 1_000_000 };
  config.disabledModels = ["mock/org/raw-hidden", "mock/org-encoded-hidden"];
  saveConfig(config);
  const server = startServer(0);
  try {
    const state = await fetchClaudeCodeState(config, server.port!);
    expect(state.enabled).toBe(true);
    expect(state.contextWindows).toMatchObject({ "mock/org/raw-hidden": 500_000, "mock/org/visible": 1_000_000 });
    expect(state.forceAvailable?.filter(slug => slug.startsWith("mock/"))).toEqual(["mock/org-visible"]);
    const settings = await (await fetch(new URL("/api/claude-code", server.url))).json() as {
      available: string[]; aliases: { display_name: string }[];
    };
    expect(settings.available.filter(slug => slug.startsWith("mock/"))).toEqual(["mock/org/visible"]);
    expect(settings.aliases.map(row => row.display_name).filter(name => name.endsWith("(mock)"))).toEqual(["org/visible (mock)"]);
    const response = await fetch(new URL("/v1/models?limit=1000&ids=cli", server.url), {
      headers: { "anthropic-version": "2023-06-01" },
    });
    expect(response.status).toBe(200);
    const picker = await response.json() as { data: { display_name: string; id: string }[] };
    const routed = picker.data.filter(row => row.display_name.includes("(mock)"));
    expect(routed.length).toBeGreaterThan(0);
    expect(routed.every(row => row.display_name.includes("org/visible"))).toBe(true);
    expect(routed.some(row => row.id.endsWith("[1m]"))).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("the launcher view skips the dashboard alias previews (#8945)", async () => {
  const aliasModule = await import("../../src/claude/alias");
  const config = loadConfig();
  config.providers.mock!.models = ["org/one", "org/two"];
  saveConfig(config);
  const server = startServer(0);
  const routedAlias = spyOn(aliasModule, "claudeCodeAlias");
  const nativeAlias = spyOn(aliasModule, "claudeCodeNativeAlias");
  try {
    const state = await fetchClaudeCodeState(config, server.port!);
    expect(state.enabled).toBe(true);
    expect(routedAlias).not.toHaveBeenCalled();
    expect(nativeAlias).not.toHaveBeenCalled();
  } finally {
    routedAlias.mockRestore();
    nativeAlias.mockRestore();
    await server.stop(true);
  }
});

test.each([
  ["2.1.280", "claude-fable-5-1[1m]"],
  ["2.1.290", "claude-fable-5-2[1m]"],
  ["unknown", "claude-fable-5-1[1m]"],
])("the Claude Code snapshot fills Fable for CLI version %s", async (version, expected) => {
  const config = loadConfig();
  config.claudeCode = { authMode: "subscription" };
  saveConfig(config);
  const bin = join(testDir, "bin");
  mkdirSync(bin);
  const windows = process.platform === "win32";
  writeFileSync(join(bin, windows ? "claude.cmd" : "claude"), windows
    ? `@echo off\r\necho ${version}\r\n`
    : `#!/bin/sh\nprintf '%s (Claude Code)\\n' '${version}'\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  const server = startServer(0);
  try {
    process.env.PATH = [bin, previousPath].filter(Boolean).join(delimiter);
    const response = await fetch(new URL("/api/claude-code", server.url));
    expect(response.status).toBe(200);
    const body = await response.json() as { effectiveModelEnv: Record<string, string> };
    expect(body.effectiveModelEnv.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe(expected);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await server.stop(true);
  }
});

test.skipIf(process.platform === "win32")("GET /api/claude-code stays within budget when the Fable version probe times out", async () => {
  const config = loadConfig();
  config.claudeCode = { authMode: "subscription" };
  saveConfig(config);
  writeFileSync(join(testDir, "claude"), '#!/bin/sh\ntrap "" TERM\nprintf "probe\\n" >> "$0.calls"\nexec /bin/sleep 4\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  const server = startServer(0);
  try {
    process.env.PATH = [testDir, previousPath].filter(Boolean).join(delimiter);
    const url = new URL("/api/claude-code", server.url);
    const started = performance.now();
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const body = await response.json() as { effectiveModelEnv: Record<string, string> };
      expect(body.effectiveModelEnv.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("claude-fable-5-1[1m]");
      expect(Math.round(performance.now() - started)).toBeLessThan(2100);
    }
    expect(readFileSync(join(testDir, "claude.calls"), "utf8")).toBe("probe\n");
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await server.stop(true);
  }
});

test.skipIf(process.platform === "win32")("Claude launcher reads the daemon routing state when both probes are slow", async () => {
  const config = loadConfig();
  config.claudeCode = { enabled: false, authModeMigratedAt: "2026-07-26T00:00:00.000Z" };
  saveConfig(config);
  keychainProbe.mockImplementation(async () => {
    await Bun.sleep(CLAUDE_KEYCHAIN_PROBE_TIMEOUT_MS);
    return "unknown";
  });
  const claude = join(testDir, "claude");
  writeFileSync(claude, '#!/bin/sh\nprintf "probe\\n" >> "$0.calls"\nexec /bin/sleep 4\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  const server = startServer(0);
  try {
    process.env.PATH = [testDir, previousPath].filter(Boolean).join(delimiter);
    const state = await fetchClaudeCodeState(config, server.port!);
    expect(keychainProbe).toHaveBeenCalledTimes(1);
    expect(state.enabled).toBe(false);
    expect(state.contextWindows["claude-fable-5-2"]).toBe(1_000_000);
    expect(claudeLaunchPlan(true, state.enabled).kind).toBe("native");
    expect(existsSync(`${claude}.calls`)).toBe(false);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await server.stop(true);
  }
});

test("CLI first-party rejects mixed bodies before saving", async () => {
  const server = startServer(0);
  try {
    const before = loadConfig().claudeCode;
    for (const body of [{ enabled: false, cliFirstParty: true },
      { cliFirstParty: true, autoCompactWindow: -1 }]) {
      const response = await fetch(new URL("/api/claude-code", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "cli_first_party_not_alone" });
      expect(loadConfig().claudeCode).toEqual(before);
    }
  } finally { await server.stop(true); }
});

test("GET classifies settings against the injected bound listener", async () => {
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, cliFirstParty: true, desktopMode: "gateway" };
  saveConfig(current);
  const env = desktopFirstPartyTarget(current).env;
  const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  let bound: { proxyPort: number; caCertPath: string; pickerProxyPort: null } | null = null;
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () => bound } });
  try {
    const get = async () => (await (await fetch(new URL("/api/claude-code", server.url))).json()) as Record<string, unknown>;
    expect(await get()).toMatchObject({ sharedProxy: "none", cliFirstPartyApplied: false,
      desktopFirstParty: false, interceptEligible: true, interceptRunning: false });
    // A fully applied block carries the loopback bypass (#6936); without it the block is stale.
    writeFileSync(settingsPath, JSON.stringify({ env: { ...env, NO_PROXY: "127.0.0.1,localhost,::1,0.0.0.0" } }));
    expect(await get()).toMatchObject({ sharedProxy: "stopped", cliFirstPartyApplied: false });
    bound = { proxyPort: 10200, caCertPath: env.NODE_EXTRA_CA_CERTS, pickerProxyPort: null };
    expect(await get()).toMatchObject({ sharedProxy: "live", cliFirstPartyApplied: true, interceptRunning: true });
    bound = { ...bound, proxyPort: 10201 };
    expect(await get()).toMatchObject({ sharedProxy: "broken", cliFirstPartyApplied: false });
    writeFileSync(settingsPath, JSON.stringify({ env: { ...env, NODE_EXTRA_CA_CERTS: "/tmp/foreign-ca.pem" } }));
    expect(await get()).toMatchObject({ sharedProxy: "foreign" });
    writeFileSync(settingsPath, JSON.stringify({ env: {
      HTTPS_PROXY: env.HTTPS_PROXY.replace(/^http:\/\/opencodex:[^@/]+@/, "http://"),
      NODE_EXTRA_CA_CERTS: "/tmp/foreign-ca.pem",
    } }));
    expect(await get()).toMatchObject({ sharedProxy: "local" });
    writeFileSync(settingsPath, JSON.stringify({ env: {
      HTTPS_PROXY: "https://foreign.example.test:443", NODE_EXTRA_CA_CERTS: "/tmp/foreign-ca.pem",
    } }));
    expect(await get()).toMatchObject({ sharedProxy: "none" });
    writeFileSync(settingsPath, JSON.stringify({ env: { NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS } }));
    expect(await get()).toMatchObject({ sharedProxy: "none" });
    writeFileSync(settingsPath, "{");
    expect(await get()).toMatchObject({ sharedProxy: "unknown", cliFirstPartyApplied: false });
  } finally { await server.stop(true); }
});

test("GET keeps ineligible bound, stale and stopped states distinct", async () => {
  const current = loadConfig();
  current.port = 10100;
  const env = desktopFirstPartyTarget(current).env;
  current.claudeCode = { ...current.claudeCode, enabled: false, cliFirstParty: true, desktopMode: "gateway" };
  saveConfig(current);
  const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ env: { ...env, NO_PROXY: "127.0.0.1,localhost,::1,0.0.0.0" } }));
  let bound: { proxyPort: number; caCertPath: string; pickerProxyPort: null } | null =
    { proxyPort: 10200, caCertPath: env.NODE_EXTRA_CA_CERTS, pickerProxyPort: null };
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () => bound } });
  try {
    const get = async () => (await (await fetch(new URL("/api/claude-code", server.url))).json()) as Record<string, unknown>;
    expect(await get()).toMatchObject({ sharedProxy: "disabled", cliFirstPartyApplied: false,
      interceptEligible: false, interceptRunning: false });
    writeFileSync(settingsPath, JSON.stringify({ env: {
      ...env, HTTPS_PROXY: env.HTTPS_PROXY.replace(":10200", ":10199") } }));
    expect(await get()).toMatchObject({ sharedProxy: "broken", interceptEligible: false, interceptRunning: false });
    bound = null;
    expect(await get()).toMatchObject({ sharedProxy: "stopped", interceptEligible: false, interceptRunning: false });
  } finally { await server.stop(true); }
});

test("CLI-on refuses a disabled intercept without mutation", async () => {
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, intercept: { enabled: false } };
  saveConfig(current);
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () =>
    ({ proxyPort: 10200, caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }) } });
  try {
    const put = async () => fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    });
    const first = await put();
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ code: "disabled" });
    expect(loadConfig().claudeCode?.cliFirstParty).toBeUndefined();
    const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
    expect(existsSync(settingsPath)).toBe(false);
  } finally { await server.stop(true); }
});

test("CLI-on refuses foreign settings before writing config", async () => {
  const current = loadConfig();
  current.port = 10100;
  saveConfig(current);
  const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  const foreign = JSON.stringify({ env: { HTTPS_PROXY: "http://corp:3128",
    NODE_EXTRA_CA_CERTS: "/tmp/corp-ca.pem" } });
  writeFileSync(settingsPath, foreign);
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () =>
    ({ proxyPort: 10200, caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }) } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "foreign_env" });
    expect(loadConfig().claudeCode?.cliFirstParty).toBeUndefined();
    expect(readFileSync(settingsPath, "utf8")).toBe(foreign);
  } finally { await server.stop(true); }
});

test("CLI-on rechecks a drifted persisted port under the config lock", async () => {
  const current = loadConfig();
  current.port = 10100;
  saveConfig(current);
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () =>
    ({ proxyPort: 10200, caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }) } });
  try {
    const configPath = join(testDir, "config.json");
    const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
    onDisk.claudeCode = { ...onDisk.claudeCode,
      intercept: { ...onDisk.claudeCode?.intercept, port: 10201 } };
    writeFileSync(configPath, JSON.stringify(onDisk));
    const configBytes = readFileSync(configPath, "utf8");
    const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
    const settingsBefore = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : null;
    const tokenPath = join(testDir, "claude-intercept", "proxy-token");
    const tokenBefore = existsSync(tokenPath) ? readFileSync(tokenPath, "utf8") : null;
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "port_mismatch" });
    expect(readFileSync(configPath, "utf8")).toBe(configBytes);
    expect(existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : null).toBe(settingsBefore);
    expect(existsSync(tokenPath) ? readFileSync(tokenPath, "utf8") : null).toBe(tokenBefore);
  } finally { await server.stop(true); }
});

test("CLI-on saves standalone intent and applies settings for a matching bound listener", async () => {
  usePrivateTestCa();
  const current = loadConfig();
  current.port = 10100;
  saveConfig(current);
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () =>
    ({ proxyPort: 10200, caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }) } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, cliFirstParty: true, warnings: [] });
    expect(loadConfig().claudeCode).toMatchObject({ cliFirstParty: true, desktopMode: "gateway" });
    const settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8"));
    expect(settings.env.HTTPS_PROXY).toMatch(/^http:\/\/opencodex:[^@/]+@127\.0\.0\.1:10200$/);
    expect(settings.env.NODE_EXTRA_CA_CERTS).toBe(join(testDir, "claude-intercept", "ca.pem"));
  } finally { await server.stop(true); }
});

test("CLI-on failure rolls back only its own persisted leaves", async () => {
  const current = loadConfig();
  current.port = 10100;
  current.fastMode = false;
  saveConfig(current);
  const server = startServer(0, { managementApi: {
    getClaudeInterceptState: () => ({ proxyPort: 10200,
      caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }),
    reconcileClaudeFirstPartySettings: () => {
      const concurrent = loadConfig();
      concurrent.fastMode = true;
      concurrent.claudeCode = { ...concurrent.claudeCode, model: "concurrent-model" };
      saveConfig(concurrent);
      return { ok: false, reason: "unreadable", path: join(testDir, "claude", "settings.json") };
    },
  } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "unreadable" });
    const after = loadConfig();
    expect(after.claudeCode?.cliFirstParty).toBeUndefined();
    expect(after.claudeCode?.desktopMode).toBeUndefined();
    expect(after.claudeCode?.model).toBe("concurrent-model");
    expect(after.fastMode).toBe(true);
  } finally { await server.stop(true); }
});

test("CLI-on reports write_failed when rollback cannot persist", async () => {
  const current = loadConfig();
  current.port = 10100;
  saveConfig(current);
  const server = startServer(0, { managementApi: {
    getClaudeInterceptState: () => ({ proxyPort: 10200,
      caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }),
    reconcileClaudeFirstPartySettings: () => {
      writeFileSync(join(testDir, "config.json"), "{");
      return { ok: false, reason: "unreadable", path: join(testDir, "claude", "settings.json") };
    },
  } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "write_failed", warnings: ["settings_rollback_incomplete"] });
  } finally { await server.stop(true); }
});

for (const cause of ["Claude disabled", "intercept disabled", "hub client"] as const) {
  test(`GET reports stale settings as broken with ${cause}`, async () => {
    const current = loadConfig();
    current.port = 10100;
    const env = desktopFirstPartyTarget(current).env;
    current.claudeCode = { ...current.claudeCode, cliFirstParty: true,
      ...(cause === "Claude disabled" ? { enabled: false } : {}),
      ...(cause === "intercept disabled" ? { intercept: { enabled: false } } : {}) };
    if (cause === "hub client") {
      current.runtimeRole = "client";
      current.client = { serverUrl: "https://hub.example.test", managementUrl: "https://manage.example.test",
        managementTransport: "direct", selectedClients: ["claude"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
        apiKeyId: "test", tokenFingerprint: "a".repeat(64), protocolVersion: 1,
        connectedAt: "2026-08-28T00:00:00.000Z" };
    }
    saveConfig(current);
    const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
    mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ env: {
      ...env, HTTPS_PROXY: env.HTTPS_PROXY.replace(":10200", ":10199") } }));
    const bound = { proxyPort: 10200, caCertPath: env.NODE_EXTRA_CA_CERTS, pickerProxyPort: null };
    const server = startServer(0, { managementApi: { getClaudeInterceptState: () => bound } });
    try {
      const response = await fetch(new URL("/api/claude-code", server.url));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ sharedProxy: "broken", cliFirstPartyApplied: false,
        interceptEligible: false, interceptRunning: false });
    } finally { await server.stop(true); }
  });
}

test("CLI-off reports a tokenless local proxy with foreign CA as residue", async () => {
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, cliFirstParty: true, desktopMode: "gateway" };
  saveConfig(current);
  const env = desktopFirstPartyTarget(current).env;
  const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  const bytes = JSON.stringify({ env: {
    HTTPS_PROXY: env.HTTPS_PROXY.replace(/^http:\/\/opencodex:[^@/]+@/, "http://"),
    NODE_EXTRA_CA_CERTS: "/tmp/foreign-ca.pem",
  } });
  writeFileSync(settingsPath, bytes);
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () => null } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: false }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ warnings: ["settings_residual"] });
    expect(loadConfig().claudeCode?.cliFirstParty).toBeUndefined();
    expect(readFileSync(settingsPath, "utf8")).toBe(bytes);
  } finally { await server.stop(true); }
});

test("CLI-off keeps a shared env Desktop could own, pinning first-party instead of removing it", async () => {
  usePrivateTestCa();
  // A legacy install can carry an owned shared proxy and cliFirstParty without a desktopMode
  // marker. The env is ambiguous while the flag is set, so opt-out must not pin gateway and
  // remove a connection Desktop may still be using.
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, cliFirstParty: true };
  saveConfig(current);
  const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ env: desktopFirstPartyTarget(current).env }));
  const server = startServer(0);
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: false }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cliFirstParty: false, warnings: ["shared_proxy_retained"] });
    const claudeCode = loadConfig().claudeCode;
    expect(claudeCode?.cliFirstParty).toBeUndefined();
    expect(claudeCode?.desktopMode).toBe("first-party");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).env).toBeDefined();
    expect(await (await fetch(new URL("/api/claude-code", server.url))).json())
      .toMatchObject({ cliFirstParty: false, desktopFirstParty: true });
  } finally { await server.stop(true); }
});

test("CLI-off pins gateway and clears the env when nothing on disk is ours", async () => {
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, cliFirstParty: true };
  saveConfig(current);
  const server = startServer(0);
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: false }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cliFirstParty: false, warnings: [] });
    expect(loadConfig().claudeCode).toMatchObject({ desktopMode: "gateway" });
    expect(await (await fetch(new URL("/api/claude-code", server.url))).json())
      .toMatchObject({ cliFirstParty: false, desktopFirstParty: false, sharedProxy: "none" });
  } finally { await server.stop(true); }
});

test("a CLI first-party request that fails does not take back a later one that went through", async () => {
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, desktopMode: "gateway" };
  saveConfig(current);
  const settings = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  let free = false;
  const server = startServer(0, { managementApi: {
    getClaudeInterceptState: () => ({ proxyPort: 10200, caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }),
    reconcileClaudeFirstPartySettings: () => free ? { ok: true, action: "applied", changed: true, path: settings }
      : { ok: false, reason: "busy", path: settings },
  } });
  const other = tryHoldWriterLockSync(settings, "claude-settings");
  if (other.kind !== "held") throw new Error(other.kind);
  try {
    const enable = async () => (await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: true }),
    })).status;
    const first = enable();
    while (loadConfig().claudeCode?.cliFirstParty !== true) await Bun.sleep(5);
    // The first one has saved its choice and waits for the other writer. The second one comes in the middle of that wait.
    await Bun.sleep(200);
    const second = enable();
    expect(await first).toBe(409);
    free = true;
    releaseWriterLockSync(other.lock);
    expect(await second).toBe(200);
    expect(loadConfig().claudeCode?.cliFirstParty).toBe(true);
  } finally { releaseWriterLockSync(other.lock); await server.stop(true); }
});

test.each([false, true])("CLI first-party %s says what is left when another process is writing Claude's settings", async cliFirstParty => {
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, desktopMode: "gateway" };
  if (!cliFirstParty) current.claudeCode.cliFirstParty = true;
  saveConfig(current);
  const server = startServer(0, { managementApi: {
    getClaudeInterceptState: () => ({ proxyPort: 10200,
      caCertPath: join(testDir, "claude-intercept", "ca.pem"), pickerProxyPort: null }),
    reconcileClaudeFirstPartySettings: () => ({ ok: false, reason: "busy", path: join(testDir, "claude", "settings.json") }),
  } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty }),
    });
    expect(response.status).toBe(409);
    const body = await response.json() as Record<string, unknown>;
    // Off is saved, and the settings still have the proxy. On wrote nothing, so there is nothing left to warn about.
    if (cliFirstParty) expect(body).toEqual({ error: expect.any(String), code: "busy" });
    else expect(body).toMatchObject({ code: "busy", cliFirstParty: false, warnings: ["settings_residual"] });
    expect(loadConfig().claudeCode?.cliFirstParty).toBeUndefined();
  } finally { await server.stop(true); }
});

test("CLI-off persists intent despite unreadable settings cleanup", async () => {
  const current = loadConfig();
  current.claudeCode = { ...current.claudeCode, cliFirstParty: true, desktopMode: "gateway" };
  saveConfig(current);
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "{");
  const server = startServer(0);
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: false }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "unreadable", cliFirstParty: false,
      warnings: ["settings_residual"] });
    expect(loadConfig().claudeCode?.cliFirstParty).toBeUndefined();
  } finally { await server.stop(true); }
});

test("CLI-off retains a shared env while Desktop first-party remains desired", async () => {
  usePrivateTestCa();
  const current = loadConfig();
  current.port = 10100;
  current.claudeCode = { ...current.claudeCode, cliFirstParty: true, desktopMode: "first-party" };
  saveConfig(current);
  const env = desktopFirstPartyTarget(current).env;
  const settingsPath = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ env }));
  const server = startServer(0, { managementApi: { getClaudeInterceptState: () => null } });
  try {
    const response = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cliFirstParty: false }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cliFirstParty: false, warnings: [] });
    expect(loadConfig().claudeCode?.cliFirstParty).toBeUndefined();
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).env.HTTPS_PROXY).toBe(env.HTTPS_PROXY);
  } finally { await server.stop(true); }
});


test("PUT round-trips classifier routing settings and clears them with null (#1697)", async () => {
  const server = startServer(0);
  try {
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        classifierModel: " mock/test-model ",
        classifierFallbacks: [" mock/test-model ", "mock/other"],
      }),
    });
    expect(put.status).toBe(200);

    const get = await fetch(new URL("/api/claude-code", server.url));
    const d = await get.json() as Record<string, any>;
    expect(d.classifierModel).toBe("mock/test-model");
    expect(d.classifierFallbacks).toEqual(["mock/test-model", "mock/other"]);

    // null clears both, which is how the operator turns classifier routing back off.
    const cleared = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ classifierModel: "", classifierFallbacks: null }),
    });
    expect(cleared.status).toBe(200);
    const after = await (await fetch(new URL("/api/claude-code", server.url))).json() as Record<string, any>;
    expect(after.classifierModel).toBe("");
    expect(after.classifierFallbacks).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

test("PUT rejects a malformed classifierFallbacks instead of persisting it (#1697)", async () => {
  const server = startServer(0);
  try {
    for (const body of [{ classifierFallbacks: "mock/test-model" }, { classifierFallbacks: [1] }, { classifierFallbacks: [""] }]) {
      const res = await fetch(new URL("/api/claude-code", server.url), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      const err = await res.json() as Record<string, unknown>;
      expect(String(err.error)).toContain("classifierFallbacks");
    }
  } finally {
    await server.stop(true);
  }
});
test("PUT round-trips settings and persists to config", async () => {
  const server = startServer(0);
  try {
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: false,
        model: "mock/test-model",
        smallFastModel: " mock/test-model ",
        modelMap: { "claude-sonnet-4-5": "mock/test-model" },
      }),
    });
    expect(put.status).toBe(200);
    const putBody = await put.json() as Record<string, unknown>;
    expect(putBody.ok).toBe(true);
    expect(putBody.enabled).toBe(false);

    const persisted = loadConfig();
    // The migration sentinel is stamped on every persist so a post-upgrade block is
    // never mistaken for a pre-upgrade subscriber; its value is a timestamp.
    expect(typeof persisted.claudeCode?.authModeMigratedAt).toBe("string");
    const { authModeMigratedAt, ...settings } = persisted.claudeCode!;
    expect(settings).toEqual({
      enabled: false,
      model: "mock/test-model",
      smallFastModel: "mock/test-model",
      modelMap: { "claude-sonnet-4-5": "mock/test-model" },
    });

    // Clearing a slot with "" deletes it; partial PUT leaves other fields alone.
    const clear = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "" }),
    });
    expect(clear.status).toBe(200);
    const after = loadConfig();
    expect(after.claudeCode?.model).toBeUndefined();
    expect(after.claudeCode?.smallFastModel).toBe("mock/test-model");
    expect(after.claudeCode?.enabled).toBe(false);
  } finally {
    await server.stop(true);
  }
});

test("a rejected PUT does not apply fastMode in memory", async () => {
  const config = loadConfig();
  config.fastMode = false;
  saveConfig(config);
  const server = startServer(0);
  try {
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fastMode: true, modelMap: { invalid: "" } }),
    });
    expect(put.status).toBe(400);

    const get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.fastMode).toBe(false);
    expect(loadConfig().fastMode).toBe(false);
  } finally {
    await server.stop(true);
  }
});

test("PUT round-trips three-state authMode (devlog 260720 + 260726_claude_auth_auto)", async () => {
  // The automatic tier follows the installed CLI, so pin its version.
  const versionProbe = spyOn(claudeVersion, "probeInstalledClaudeCodeVersion").mockResolvedValue("2.1.354");
  const server = startServer(0);
  try {
    // An absent config key is AUTO, not subscription: the old coercion turned every
    // save into a sticky manual subscription (devlog 260726_claude_auth_auto/002 §3).
    let get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.authMode).toBe("auto");

    // proxy persists to config and reads back.
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "proxy" }),
    });
    expect(put.status).toBe(200);
    get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.authMode).toBe("proxy");
    expect(loadConfig().claudeCode?.authMode).toBe("proxy");
    // With no anthropic provider, a bare Claude id has nowhere to go under proxy auth (#5755).
    const sonnetTier = (body: Record<string, unknown>) =>
      (body.effectiveModelEnv as Record<string, string>).ANTHROPIC_DEFAULT_SONNET_MODEL;
    expect(sonnetTier(get)).toBeUndefined();

    // subscription now stores the literal so an explicit choice survives auth changes.
    const back = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "subscription" }),
    });
    expect(back.status).toBe(200);
    expect(loadConfig().claudeCode?.authMode).toBe("subscription");
    get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.authMode).toBe("subscription");
    // Under Claude Code's own login it passes through natively and keeps its 1M window.
    expect(sonnetTier(get)).toBe("claude-sonnet-5-6[1m]");

    // "auto" is the return path: it deletes the key so detection drives the mode again.
    const auto = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "auto" }),
    });
    expect(auto.status).toBe(200);
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
    get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.authMode).toBe("auto");
  } finally {
    versionProbe.mockRestore();
    await server.stop(true);
  }
});

test("GET exposes the resolved marker mode and its provenance", async () => {
  const server = startServer(0);
  try {
    const get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(["proxy", "subscription"]).toContain(get.markerMode);
    expect(["manual", "auto-present", "auto-absent", "auto-unknown"]).toContain(get.authModeOrigin);
    expect(typeof get.admissionKeyActive).toBe("boolean");
    // The badge must say it is daemon-side: a terminal-exported key is invisible here.
    expect(get.detectionScope).toBe("daemon");
  } finally {
    await server.stop(true);
  }
});

// The auto-kill regression: saving an unrelated field must not convert auto into a
// sticky manual mode (devlog 260726_claude_auth_auto/002 §3).
test("an unrelated PUT leaves an auto config on auto", async () => {
  const server = startServer(0);
  try {
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(put.status).toBe(200);
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
    const get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.authMode).toBe("auto");
  } finally {
    await server.stop(true);
  }
});

// THE regression the auto mode nearly shipped with: the migration reads "a claudeCode
// block with no authMode" as a pre-upgrade subscriber. Post-upgrade, choosing Auto
// DELETES authMode and merely toggling Claude on creates the block, so without a
// sentinel written on every persist the next start converts Auto into a sticky manual
// subscription — auto would survive exactly one proxy lifetime, with no way back.
test("auto survives a restart instead of being migrated back to subscription", async () => {
  const first = startServer(0);
  try {
    const put = await fetch(new URL("/api/claude-code", first.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "auto", enabled: true }),
    });
    expect(put.status).toBe(200);
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
  } finally {
    await first.stop(true);
  }

  // A restart runs the startup migration against what the PUT persisted.
  const second = startServer(0);
  try {
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
    const get = await fetch(new URL("/api/claude-code", second.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.authMode).toBe("auto");
  } finally {
    await second.stop(true);
  }
});

// The same trap by a different door: the GUI's ON toggle PUTs `{enabled}` alone, which
// creates the block for a user who never opened the auth-mode control at all.
test("toggling Claude on does not pin a fresh install to subscription", async () => {
  const first = startServer(0);
  try {
    await fetch(new URL("/api/claude-code", first.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
  } finally {
    await first.stop(true);
  }
  const second = startServer(0);
  try {
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
  } finally {
    await second.stop(true);
  }
});

test("PUT rejects an unknown authMode value", async () => {
  const server = startServer(0);
  try {
    const bad = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "passthrough" }),
    });
    expect(bad.status).toBe(400);
  } finally {
    await server.stop(true);
  }
});

test("PUT rejects invalid authMode values (invalid string + non-string)", async () => {
  const server = startServer(0);
  try {
    for (const bad of ["x", 42]) {
      const r = await fetch(new URL("/api/claude-code", server.url), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authMode: bad }),
      });
      expect(r.status).toBe(400);
    }
    expect(loadConfig().claudeCode?.authMode).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test("authMode-only PUT triggers system-env reconciliation (audit R2 #1)", async () => {
  const applySpy = spyOn(systemEnv, "applySystemEnvToggle").mockResolvedValue({ reverted: false, reason: "test" });
  const server = startServer(0);
  try {
    const r = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "proxy" }), // no systemEnv field in the body
    });
    expect(r.status).toBe(200);
    expect(applySpy).toHaveBeenCalled();
  } finally {
    applySpy.mockRestore();
    await server.stop(true);
  }
});

// Model-slot and lever fields feed injectSystemEnv, so changing one must reconcile launchd too;
// before, only systemEnv/authMode did, and a cleared smallFastModel stayed injected until restart.
test.each([
  ["smallFastModel", ""],
  ["model", ""],
  ["tierModels", { opus: "mock/test-model" }],
  ["tierModelEdits", { opus: "mock/test-model" }],
  ["maxContextTokens", 1_000_000],
  ["alwaysEnableEffort", true],
  ["autoContext", false],
  ["autoCompactWindow", 400_000],
  ["contextAccounting", "200k"],
] as const)("%s-only PUT triggers system-env reconciliation", async (field, value) => {
  const applySpy = spyOn(systemEnv, "applySystemEnvToggle").mockResolvedValue({ reverted: false, reason: "test" });
  const server = startServer(0);
  try {
    const r = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: value }),
    });
    expect(r.status).toBe(200);
    expect(applySpy).toHaveBeenCalled();
  } finally {
    applySpy.mockRestore();
    await server.stop(true);
  }
});

test("a PUT that touches no system-env input does not reconcile launchd", async () => {
  const applySpy = spyOn(systemEnv, "applySystemEnvToggle").mockResolvedValue({ reverted: false, reason: "test" });
  const server = startServer(0);
  try {
    const r = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blockedSkills: null }),
    });
    expect(r.status).toBe(200);
    expect(applySpy).not.toHaveBeenCalled();
  } finally {
    applySpy.mockRestore();
    await server.stop(true);
  }
});

test("Claude sidecar overrides round-trip, partially update, clear, and reject unknown backends", async () => {
  const server = startServer(0);
  const put = (body: unknown) => fetch(new URL("/api/claude-code", server.url), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    let response = await put({
      // The web-search override now passes the #2188 membership gate; the
      // Haiku auth slot is always a legal setting regardless of login state.
      webSearchSidecar: { backend: "anthropic", model: "claude-haiku-4-5" },
      visionSidecar: { backend: "openai", model: "gpt-vision" },
    });
    expect(response.status).toBe(200);
    expect(loadConfig().claudeCode).toMatchObject({
      webSearchSidecar: { backend: "anthropic", model: "claude-haiku-4-5" },
      visionSidecar: { backend: "openai", model: "gpt-vision" },
    });

    let get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.webSearchSidecar).toEqual({ backend: "anthropic", model: "claude-haiku-4-5" });
    expect(get.visionSidecar).toEqual({ backend: "openai", model: "gpt-vision" });

    // A model outside (runnable candidates ∪ auth slots) is refused with the
    // filter named — this route shares the gate with /api/sidecar-settings.
    response = await put({ webSearchSidecar: { model: "claude-search" } });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain("web-search sidecar candidate");

    // A partial model update is validated against the effective preserved backend.
    response = await put({ webSearchSidecar: { model: "gpt-5.6-luna" } });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain("backend/model pair");
    expect(loadConfig().claudeCode?.webSearchSidecar).toEqual({ backend: "anthropic", model: "claude-haiku-4-5" });
    expect(loadConfig().claudeCode?.visionSidecar).toEqual({ backend: "openai", model: "gpt-vision" });

    // Updating both fields to a runnable pair succeeds and preserves omitted sections.
    response = await put({ webSearchSidecar: { backend: "openai", model: "gpt-5.6-luna" } });
    expect(response.status).toBe(200);
    expect(loadConfig().claudeCode?.webSearchSidecar).toEqual({ backend: "openai", model: "gpt-5.6-luna" });
    expect(loadConfig().claudeCode?.visionSidecar).toEqual({ backend: "openai", model: "gpt-vision" });

    // null backend is the explicit Auto/inherit transition; empty model deletes only model.
    response = await put({
      webSearchSidecar: { backend: null },
      visionSidecar: { backend: null, model: "" },
    });
    expect(response.status).toBe(200);
    expect(loadConfig().claudeCode?.webSearchSidecar).toEqual({ model: "gpt-5.6-luna" });
    expect(loadConfig().claudeCode?.visionSidecar).toBeUndefined();
    get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.webSearchSidecar).toEqual({ model: "gpt-5.6-luna" });
    expect(get.visionSidecar).toBeUndefined();

    // null and empty sections both clear the whole override.
    response = await put({ webSearchSidecar: null, visionSidecar: {} });
    expect(response.status).toBe(200);
    expect(loadConfig().claudeCode?.webSearchSidecar).toBeUndefined();
    expect(loadConfig().claudeCode?.visionSidecar).toBeUndefined();

    // Auth-slot id: passes the membership gate regardless of login state, so the
    // known-good snapshot below is real (a non-slot id would silently 400 here).
    const snapshotPut = await put({ webSearchSidecar: { backend: "openai", model: "gpt-5.6-luna" } });
    expect(snapshotPut.status).toBe(200);
    const beforeInvalid = loadConfig().claudeCode;
    for (const body of [
      { webSearchSidecar: { backend: "other" } },
      { visionSidecar: { backend: "other" } },
      { webSearchSidecar: [] },
    ]) {
      response = await put(body);
      expect(response.status).toBe(400);
      expect(loadConfig().claudeCode).toEqual(beforeInvalid);
    }
  } finally {
    await server.stop(true);
  }
});

test("PUT immediately restores generated agents after re-enable and roster changes", async () => {
  const server = startServer(0);
  const agentsDir = join(process.env.CLAUDE_CONFIG_DIR!, "agents");
  const defaultAgents = ["ocx-gpt-6-2-sol.md", "ocx-gpt-6-3-astra.md", "ocx-gpt-6-luna.md"];
  try {
    const enable = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ injectAgents: true }),
    });
    expect(enable.status).toBe(200);
    expect(readdirSync(agentsDir).sort()).toEqual(defaultAgents);

    const disable = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ injectAgents: false }),
    });
    expect(disable.status).toBe(200);
    expect(readdirSync(agentsDir)).toEqual([]);

    const reenable = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ injectAgents: true }),
    });
    expect(reenable.status).toBe(200);
    expect(readdirSync(agentsDir).sort()).toEqual(defaultAgents);

    const roster = await fetch(new URL("/api/subagent-models", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: ["gpt-5.6-terra"] }),
    });
    expect(roster.status).toBe(200);
    expect(readdirSync(agentsDir)).toEqual(["ocx-gpt-5-6-terra.md"]);
  } finally {
    await server.stop(true);
  }
});

test("PUT/GET round-trips the context/effort levers (devlog 136 B6)", async () => {
  const server = startServer(0);
  try {
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxContextTokens: 1_000_000, alwaysEnableEffort: true }),
    });
    expect(put.status).toBe(200);
    let persisted = loadConfig();
    expect(persisted.claudeCode?.maxContextTokens).toBe(1_000_000);
    expect(persisted.claudeCode?.alwaysEnableEffort).toBe(true);

    const get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.maxContextTokens).toBe(1_000_000);
    expect(get.alwaysEnableEffort).toBe(true);

    // null clears the context override; alwaysEnableEffort:false deletes the flag.
    const clear = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxContextTokens: null, alwaysEnableEffort: false }),
    });
    expect(clear.status).toBe(200);
    persisted = loadConfig();
    expect(persisted.claudeCode?.maxContextTokens).toBeUndefined();
    expect(persisted.claudeCode?.alwaysEnableEffort).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test("PUT/GET round-trips contextAccounting; 1m drops the key, anything else is a 400", async () => {
  const applySpy = spyOn(systemEnv, "applySystemEnvToggle").mockResolvedValue({ reverted: false, reason: "test" });
  const server = startServer(0);
  const put = (contextAccounting: unknown) => fetch(new URL("/api/claude-code", server.url), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contextAccounting }),
  });
  const get = async () => (await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>).contextAccounting;
  try {
    expect(await get()).toBe("1m");
    expect((await put("200k")).status).toBe(200);
    expect(loadConfig().claudeCode?.contextAccounting).toBe("200k");
    expect(await get()).toBe("200k");
    expect((await put("1m")).status).toBe(200);
    expect(loadConfig().claudeCode?.contextAccounting).toBeUndefined();
    expect(await get()).toBe("1m");
    expect((await put("500k")).status).toBe(400);
  } finally {
    applySpy.mockRestore();
    await server.stop(true);
  }
});

test("PUT/GET round-trips nativePassthrough; true drops the key, a non-boolean is a 400", async () => {
  const applySpy = spyOn(systemEnv, "applySystemEnvToggle").mockResolvedValue({ reverted: false, reason: "test" });
  const server = startServer(0);
  const put = (nativePassthrough: unknown) => fetch(new URL("/api/claude-code", server.url), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ nativePassthrough }),
  });
  const get = async () => (await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>).nativePassthrough;
  try {
    expect(await get()).toBe(true);
    const off = await put(false);
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ nativePassthrough: false });
    expect(loadConfig().claudeCode?.nativePassthrough).toBe(false);
    expect(await get()).toBe(false);
    const on = await put(true);
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ nativePassthrough: true });
    expect(loadConfig().claudeCode?.nativePassthrough).toBeUndefined();
    expect(await get()).toBe(true);
    const bad = await put("off");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("nativePassthrough must be a boolean");
    expect(loadConfig().claudeCode?.nativePassthrough).toBeUndefined();
    // Routing reads the live config per request; the launchd env carries nothing that depends on it.
    expect(applySpy).not.toHaveBeenCalled();
  } finally {
    applySpy.mockRestore();
    await server.stop(true);
  }
});

test("PUT leaves live native passthrough and fast mode unchanged when the save fails before publication", async () => {
  const initial = loadConfig();
  initial.fastMode = false;
  initial.claudeCode = { nativePassthrough: false, authModeMigratedAt: "2026-11-18T00:00:00.000Z" };
  saveConfig(initial);
  const server = startServer(0);
  const save = spyOn(configModule, "saveConfigPreservingClaudeCode").mockImplementation(() => {
    throw new WindowsSecretAclSettleTimeoutError();
  });
  const url = new URL("/api/claude-code", server.url);
  try {
    const response = await fetch(url, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nativePassthrough: true, fastMode: true }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "write_failed" });
    expect(save).toHaveBeenCalledTimes(1);
    expect(loadConfig()).toMatchObject({ claudeCode: { nativePassthrough: false }, fastMode: false });
    const live = await fetch(url);
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({ nativePassthrough: false, fastMode: false });
  } finally {
    save.mockRestore();
    await server.stop(true);
  }
});

test("PUT/GET round-trips auto-context (devlog 260712 020)", async () => {
  const server = startServer(0);
  try {
    // Defaults: on, window null — the GUI renders the runtime default as the empty choice.
    let get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.autoContext).toBe(true);
    expect(get.autoCompactWindow).toBeNull();
    expect(get.blockedSkills).toBeNull(); // null = built-in default (claude-api)

    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoContext: false, autoCompactWindow: 400_000, blockedSkills: ["claude-api", "my-skill"] }),
    });
    expect(put.status).toBe(200);
    let persisted = loadConfig();
    expect(persisted.claudeCode?.autoContext).toBe(false);
    expect(persisted.claudeCode?.autoCompactWindow).toBe(400_000);
    expect(persisted.claudeCode?.blockedSkills).toEqual(["claude-api", "my-skill"]);
    get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, unknown>;
    expect(get.autoContext).toBe(false);
    expect(get.autoCompactWindow).toBe(400_000);
    expect(get.blockedSkills).toEqual(["claude-api", "my-skill"]);

    // true drops the key (default-on); null resets the window to default.
    const clear = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoContext: true, autoCompactWindow: null, blockedSkills: null }),
    });
    expect(clear.status).toBe(200);
    persisted = loadConfig();
    expect(persisted.claudeCode?.autoContext).toBeUndefined();
    expect(persisted.claudeCode?.autoCompactWindow).toBeUndefined();
    expect(persisted.claudeCode?.blockedSkills).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test("PUT/GET round-trips tierModels and GET exposes contextWindows + effectiveModelEnv (devlog 260712 B2)", async () => {
  const server = startServer(0);
  try {
    const put = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tierModels: { opus: "mock/test-model", haiku: " mock/other-model " } }),
    });
    expect(put.status).toBe(200);
    const persisted = loadConfig();
    expect(persisted.claudeCode?.tierModels).toEqual({ opus: "mock/test-model", haiku: "mock/other-model" });

    const get = await fetch(new URL("/api/claude-code", server.url)).then(r => r.json()) as Record<string, any>;
    expect(get.tierModels).toEqual({ opus: "mock/test-model", haiku: "mock/other-model" });
    expect(typeof get.contextWindows).toBe("object");
    expect(get.effectiveModelEnv.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("mock/test-model");
    expect(get.effectiveModelEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("mock/other-model");
    expect(get.effectiveModelEnv.ANTHROPIC_SMALL_FAST_MODEL).toBe("mock/other-model");

    // Clearing with empty strings deletes the block; bad shapes 400.
    const clear = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tierModels: { opus: "", haiku: "" } }),
    });
    expect(clear.status).toBe(200);
    expect(loadConfig().claudeCode?.tierModels).toBeUndefined();
    const bad = await fetch(new URL("/api/claude-code", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tierModels: { opus: 5 } }),
    });
    expect(bad.status).toBe(400);
  } finally {
    await server.stop(true);
  }
});

test("PUT validation rejects bad shapes", async () => {
  const server = startServer(0);
  try {
    const cases: [Record<string, unknown>, string][] = [
      [{ enabled: "yes" }, "enabled must be a boolean"],
      [{ model: 5 }, "model must be a string"],
      [{ maxContextTokens: 0 }, "maxContextTokens must be a positive integer or null"],
      [{ maxContextTokens: -1 }, "maxContextTokens must be a positive integer or null"],
      [{ maxContextTokens: 1.5 }, "maxContextTokens must be a positive integer or null"],
      [{ maxContextTokens: "1000000" }, "maxContextTokens must be a positive integer or null"],
      [{ alwaysEnableEffort: "on" }, "alwaysEnableEffort must be a boolean"],
      [{ autoContext: "on" }, "autoContext must be a boolean"],
      [{ injectAgents: "on" }, "injectAgents must be a boolean"],
      [{ nativePassthrough: "on" }, "nativePassthrough must be a boolean"],
      [{ blockedSkills: "claude-api" }, "blockedSkills must be an array of non-empty strings, or null"],
      [{ blockedSkills: [""] }, "blockedSkills must be an array of non-empty strings, or null"],
      [{ blockedSkills: [1] }, "blockedSkills must be an array of non-empty strings, or null"],
      [{ autoCompactWindow: 50_000 }, "autoCompactWindow must be an integer between 100000 and 1000000, or null"],
      [{ autoCompactWindow: 2_000_000 }, "autoCompactWindow must be an integer between 100000 and 1000000, or null"],
      [{ autoCompactWindow: 350_000.5 }, "autoCompactWindow must be an integer between 100000 and 1000000, or null"],
      [{ autoCompactWindow: "350000" }, "autoCompactWindow must be an integer between 100000 and 1000000, or null"],
      [{ modelMap: ["a"] }, "modelMap must be an object of string->string, or null"],
      [{ modelMap: { "": "x" } }, "modelMap entries must be non-empty strings"],
      [{ modelMap: { a: "" } }, "modelMap entries must be non-empty strings"],
      [{ modelMap: { a: 3 } }, "modelMap entries must be non-empty strings"],
    ];
    for (const [body, error] of cases) {
      const r = await fetch(new URL("/api/claude-code", server.url), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe(error);
    }
    expect(loadConfig().claudeCode).toBeUndefined(); // nothing persisted on rejects
  } finally {
    await server.stop(true);
  }
});

test("GET /api/claude-code reports Auto-connect support on Darwin", async () => {
  const server = startServer(0, { managementApi: { platform: "darwin" } });
  try {
    const r = await fetch(new URL("/api/claude-code", server.url));
    expect(r.status).toBe(200);
    const d = await r.json() as Record<string, any>;
    expect(d.autoConnectSupported).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("GET /api/claude-code reports Auto-connect unsupported outside Darwin", async () => {
  saveConfig({
    ...loadConfig(),
    claudeCode: { systemEnv: true },
  } as OcxConfig);
  const server = startServer(0, { managementApi: { platform: "linux" } });
  try {
    const r = await fetch(new URL("/api/claude-code", server.url));
    expect(r.status).toBe(200);
    const d = await r.json() as Record<string, any>;
    expect(d.systemEnv).toBe(true);              // raw stored preference
    expect(d.autoConnectSupported).toBe(false);  // effective capability
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop profile GET, PUT and apply round-trip four-family assignments", async () => {
  const server = startServer(0);
  try {
    const initial = await fetch(new URL("/api/claude-desktop", server.url)).then(r => r.json()) as Record<string, any>;
    expect(initial.profile.version).toBe(1);
    expect(initial.models.some((model: { route: string }) => model.route === "mock/test-model")).toBe(true);
    expect(initial.profile.assignments["mock/test-model"].family).toBe("opus");

    const edited = structuredClone(initial.profile);
    edited.assignments["mock/test-model"].family = "sonnet";
    edited.defaults.opus = Object.keys(edited.assignments)
      .filter(route => edited.assignments[route].family === "opus")
      .sort()[0] ?? null;
    edited.defaults.sonnet = "mock/test-model";
    const put = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: edited }),
    });
    expect(put.status).toBe(200);
    expect(loadConfig().claudeCode?.desktopProfile?.defaults.sonnet).toBe("mock/test-model");

    const savedProfile = loadConfig().claudeCode!.desktopProfile!;
    const wireAlias = desktopProfiles.renderDesktopProfile(savedProfile, [{
      route: "mock/test-model",
      label: "test-model (mock)",
    }])[0]!.name;
    expect(wireAlias).not.toBe(savedProfile.assignments["mock/test-model"]!.alias);
    const discovery = await fetch(new URL("/v1/models?flavor=anthropic", server.url)).then(r => r.json()) as { data: Array<{ id: string }> };
    expect(discovery.data.some(model => model.id === wireAlias)).toBe(true);

    const apply = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "gateway" }),
    });
    expect(apply.status).toBe(200);
    const result = await apply.json() as { path: string; applied: boolean };
    expect(result.applied).toBe(true);
    expect(result.path.startsWith(process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR!)).toBe(true);
    const appliedConfig = JSON.parse(readFileSync(result.path, "utf8")) as { inferenceGatewayBaseUrl: string };
    expect(appliedConfig.inferenceGatewayBaseUrl).toBe(new URL(server.url).origin);
  } finally {
    await server.stop(true);
  }
});

/*
 * Mechanism guard for #859: the apply route must keep building the alias
 * registry in the serving process. (The CLI→daemon delegation half is pinned
 * in tests/claude-integration/claude-desktop-cli.test.ts; this module-global registry is shared
 * in-process, so this test guards the route, not the delegation.)
 */
test("Claude Desktop apply installs the alias registry in the serving process (#859)", async () => {
  const { resolveDesktop3pAlias, activeDesktop3pAlias } = await import("../../src/claude/desktop-3p");
  // A provider unique to this test: no prior test can have populated its
  // alias, so resolution proves THIS apply built the registry in-process.
  const seeded = loadConfig();
  seeded.providers = {
    ...seeded.providers,
    unique859: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["test-model-x"] },
  };
  saveConfig(seeded);
  const server = startServer(0);
  try {
    const apply = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "static" }),
    });
    expect(apply.status).toBe(200);
    // Without another /v1/models discovery call, the serving process must now
    // decode the alias the CLI would have generated.
    const alias = activeDesktop3pAlias("unique859", "test-model-x");
    expect(resolveDesktop3pAlias(alias)).toBe("unique859/test-model-x");
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop apply honors the profile in the request body over daemon-stale config (#859)", async () => {
  const server = startServer(0);
  try {
    const current = await fetch(new URL("/api/claude-desktop", server.url)).then(r => r.json()) as Record<string, any>;
    const edited = structuredClone(current.profile);
    edited.assignments["mock/test-model"].family = "sonnet";
    edited.defaults.sonnet = "mock/test-model";
    edited.defaults.opus = Object.keys(edited.assignments)
      .filter(route => edited.assignments[route].family === "opus")
      .sort()[0] ?? null;

    const apply = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "static", profile: edited }),
    });
    expect(apply.status).toBe(200);
    // The delegated profile wins: persisted state shows sonnet, not the stale opus.
    expect(loadConfig().claudeCode?.desktopProfile?.assignments["mock/test-model"]?.family).toBe("sonnet");
    expect(loadConfig().claudeCode?.desktopProfile?.defaults.sonnet).toBe("mock/test-model");

    const badProfile = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "static", profile: { version: 2 } }),
    });
    expect(badProfile.status).toBe(400);
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop apply validates the mode body", async () => {
  const server = startServer(0);
  try {
    const beforeMalformed = structuredClone(loadConfig());
    const malformed = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid JSON body" });
    expect(loadConfig()).toEqual(beforeMalformed);

    const beforeBadMode = structuredClone(loadConfig());
    const bad = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "nonsense" }),
    });
    expect(bad.status).toBe(400);
    expect(loadConfig()).toEqual(beforeBadMode);

    const beforeBadProfile = structuredClone(loadConfig());
    const badProfile = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: { version: 2 } }),
    });
    expect(badProfile.status).toBe(400);
    expect(loadConfig()).toEqual(beforeBadProfile);

    const badGatewayProfile = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "gateway", profile: { version: 2 } }),
    });
    expect(badGatewayProfile.status).toBe(400);
    expect(loadConfig()).toEqual(beforeBadProfile);

    const hybrid = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "hybrid" }),
    });
    expect(hybrid.status).toBe(200);
    const result = await hybrid.json() as { path: string };
    const written = JSON.parse(readFileSync(result.path, "utf8")) as { modelDiscoveryEnabled: boolean };
    expect(written.modelDiscoveryEnabled).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop apply rejects an oversized decompressed body without mutating config", async () => {
  const server = startServer(0);
  try {
    const before = structuredClone(loadConfig());
    const oversized = JSON.stringify({ pad: "x".repeat(MANAGEMENT_JSON_BODY_MAX_BYTES) });
    const response = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: Bun.gzipSync(new TextEncoder().encode(oversized)),
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "request body too large" });
    expect(loadConfig()).toEqual(before);
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop PUT rejects invalid JSON profile without mutating saved config", async () => {
  const server = startServer(0);
  try {
    const before = structuredClone(loadConfig());
    const put = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: { version: 1, assignments: {}, defaults: { opus: "missing", fable: null, sonnet: null, haiku: null } } }),
    });
    expect(put.status).toBe(400);
    expect(loadConfig()).toEqual(before);
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop PUT clears applied markers when routing changes", async () => {
  const server = startServer(0);
  try {
    const apply = await fetch(new URL("/api/claude-desktop/apply", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "static" }),
    });
    expect(apply.status).toBe(200);
    expect(loadConfig().claudeCode?.desktopProfile?.appliedFingerprint).toBeString();

    const state = await fetch(new URL("/api/claude-desktop", server.url)).then(r => r.json()) as Record<string, any>;
    const edited = structuredClone(state.profile);
    edited.assignments["mock/test-model"].family = "sonnet";
    edited.defaults.opus = Object.keys(edited.assignments)
      .filter(route => edited.assignments[route].family === "opus")
      .sort()[0] ?? null;
    edited.defaults.sonnet = "mock/test-model";

    const put = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: edited }),
    });
    expect(put.status).toBe(200);
    expect(loadConfig().claudeCode?.desktopProfile).not.toHaveProperty("appliedFingerprint");
    expect(loadConfig().claudeCode?.desktopProfile).not.toHaveProperty("appliedAt");
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop PUT preserves a newer applied marker committed during profile rebuilding", async () => {
  const seeded = loadConfig();
  const initialState = await buildClaudeDesktopState(seeded);
  seeded.claudeCode = {
    ...(seeded.claudeCode ?? {}),
    desktopProfile: {
      ...initialState.profile,
      appliedFingerprint: "older-fingerprint",
      appliedAt: "2026-09-23T00:00:00.000Z",
    },
  };
  saveConfig(seeded);
  // This standalone management snapshot has no live-config baseline. The old
  // whole-snapshot save would therefore overwrite the newer disk marker.
  const liveConfig = structuredClone(seeded);
  const originalReconcile = desktopProfiles.reconcileDesktopProfile;
  let builds = 0;
  let injected = false;
  const reconcile = spyOn(desktopProfiles, "reconcileDesktopProfile").mockImplementation((stored, models) => {
    const profile = originalReconcile(stored, models);
    builds += 1;
    if (builds === 2) {
      const concurrent = loadConfig();
      concurrent.claudeCode = {
        ...(concurrent.claudeCode ?? {}),
        desktopProfile: {
          ...concurrent.claudeCode!.desktopProfile!,
          appliedFingerprint: "newer-fingerprint",
          appliedAt: "2026-09-23T00:00:01.000Z",
        },
      };
      saveConfig(concurrent);
      injected = true;
    }
    return profile;
  });
  try {
    const url = new URL("http://127.0.0.1:10100/api/claude-desktop");
    const req = new Request(url, {
      method: "PUT",
      headers: { Host: url.host, "Content-Type": "application/json" },
      body: JSON.stringify({ profile: initialState.profile }),
    });
    const put = await handleManagementAPI(req, url, liveConfig);
    expect(put?.status).toBe(200);
    expect(injected).toBe(true);
    expect(loadConfig().claudeCode?.desktopProfile?.appliedFingerprint).toBe("newer-fingerprint");
    expect(loadConfig().claudeCode?.desktopProfile?.appliedAt).toBe("2026-09-23T00:00:01.000Z");
    expect(liveConfig.claudeCode?.desktopProfile?.appliedFingerprint).toBe("newer-fingerprint");
    saveConfigPreservingClaudeCode(liveConfig);
    expect(loadConfig().claudeCode?.desktopProfile?.appliedFingerprint).toBe("newer-fingerprint");
  } finally {
    reconcile.mockRestore();
  }
});

test("Claude Desktop PUT retains but cannot move an unavailable route", async () => {
  const seeded = loadConfig();
  seeded.claudeCode = {
    desktopProfile: {
      version: 1,
      assignments: {
        "missing/old-model": { family: "opus", alias: "claude-opus-4-8-20260101" },
      },
      defaults: { opus: "missing/old-model", fable: null, sonnet: null, haiku: null },
    },
  };
  saveConfig(seeded);
  const server = startServer(0);
  try {
    const state = await fetch(new URL("/api/claude-desktop", server.url)).then(r => r.json()) as Record<string, any>;
    expect(state.models.find((model: { route: string }) => model.route === "missing/old-model")?.available).toBe(false);
    const edited = structuredClone(state.profile);
    edited.assignments["missing/old-model"].family = "haiku";
    edited.defaults.opus = Object.keys(edited.assignments).filter(route => edited.assignments[route].family === "opus").sort()[0] ?? null;
    edited.defaults.haiku = "missing/old-model";
    const put = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: edited }),
    });
    expect(put.status).toBe(400);
    expect((await put.json() as { error: string }).error).toContain("사용할 수 없는 모델");
    expect(loadConfig().claudeCode?.desktopProfile?.assignments["missing/old-model"]?.family).toBe("opus");
  } finally {
    await server.stop(true);
  }
});

test("Claude Desktop PUT allows deleting an unavailable route, but rejects modifying or adding one", async () => {
  const seeded = loadConfig();
  seeded.claudeCode = {
    desktopProfile: {
      version: 1,
      assignments: {
        "missing/old-model": { family: "opus", alias: "claude-opus-4-8-20260101" },
      },
      defaults: { opus: "missing/old-model", fable: null, sonnet: null, haiku: null },
    },
  };
  saveConfig(seeded);
  const server = startServer(0);
  try {
    const state = await fetch(new URL("/api/claude-desktop", server.url)).then(r => r.json()) as Record<string, any>;
    expect(state.models.find((model: { route: string }) => model.route === "missing/old-model")?.available).toBe(false);

    // Modifying an existing unavailable assignment (e.g. changing alias) is rejected with 400.
    const modifyEdit = structuredClone(state.profile);
    modifyEdit.assignments["missing/old-model"].alias = "claude-opus-4-8-20260202";
    const putModify = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: modifyEdit }),
    });
    expect(putModify.status).toBe(400);
    expect((await putModify.json() as { error: string }).error).toContain("현재 사용할 수 없는 모델은 옮길 수 없습니다: missing/old-model");
    expect(loadConfig().claudeCode?.desktopProfile?.assignments["missing/old-model"]?.alias).toBe("claude-opus-4-8-20260101");

    // Deleting an existing unavailable assignment succeeds with 200.
    const deleteEdit = structuredClone(state.profile);
    delete deleteEdit.assignments["missing/old-model"];
    deleteEdit.defaults.opus = Object.keys(deleteEdit.assignments).filter(route => deleteEdit.assignments[route].family === "opus").sort()[0] ?? null;

    const putDelete = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: deleteEdit }),
    });
    expect(putDelete.status).toBe(200);
    const deleteResult = await putDelete.json() as Record<string, any>;
    expect(deleteResult.models.some((model: { route: string }) => model.route === "missing/old-model")).toBe(false);
    expect(deleteResult.profile.assignments["missing/old-model"]).toBeUndefined();
    expect(loadConfig().claudeCode?.desktopProfile?.assignments["missing/old-model"]).toBeUndefined();

    // Adding a newly unavailable assignment is rejected with 400.
    const addEdit = structuredClone(deleteResult.profile);
    addEdit.assignments["missing/new-model"] = { family: "fable", alias: "claude-opus-4-8-20260203" };
    addEdit.defaults.fable = "missing/new-model";
    const putAdd = await fetch(new URL("/api/claude-desktop", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: addEdit }),
    });
    expect(putAdd.status).toBe(400);
    expect((await putAdd.json() as { error: string }).error).toContain("현재 사용할 수 없는 모델은 추가할 수 없습니다: missing/new-model");
  } finally {
    await server.stop(true);
  }
});
