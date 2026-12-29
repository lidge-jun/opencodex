import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as firstParty from "../../src/claude/desktop-first-party";
import { applyDesktop, applyProfile as applyProfileProduction, handleClaudeDesktopCommand as handleClaudeDesktopCommandProduction, type ApplyProfileDeps } from "../../src/cli/claude-desktop";
import * as managementApi from "../../src/server/management-api";
import { buildClaudeDesktopState } from "../../src/server/management-api";
import { getConfigDir, getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { emptyDesktopProfile } from "../../src/claude/desktop-profile";
import { applyRemoteDesktopStore, restoreRemoteDesktopStore, writeDesktopDisconnectReceipt, type DesktopDisconnectReceipt } from "../../src/claude/desktop-remote-store";
import * as lifecycleLock from "../../src/client/lifecycle-lock";
import { readClientConnectionState, clearClientConnection } from "../../src/client/state";
import { HubClientError } from "../../src/client/hub-client";
import { RuntimeApiError } from "../../src/cli/runtime-api";
import type { DesktopPickerStatus } from "../../src/claude/desktop-picker";
import { ensurePickerCa, pickerCaCertPath, pickerCaFingerprints, PICKER_CA_COMMON_NAME } from "../../src/claude/intercept/picker-ca";
import { createCertificateAuthority } from "../../src/claude/intercept/local-ca";
import { claudeDesktopIntegrationEnabledNow, setIntegrationEnabled } from "../../src/codex/desired-state";
import { resetCodexRuntimeResolveCacheForTests, setCodexRuntimeResolveCacheForTests } from "../../src/codex/runtime";
import { resetBundledCatalogCacheForTests, setBundledCatalogCacheForTests } from "../../src/codex/catalog/bundled";
import { serviceApiTokenBackupPath, serviceApiTokenFilePath, writeServiceApiTokenFile } from "../../src/lib/service-secrets";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let dir = "";
let previousHome: string | undefined;
let previousDesktopDir: string | undefined;
let restoreLocalBuild: (() => void) | undefined;

const fixtureLock = () => ({ lockPath: join(dir, "lifecycle.sqlite") });
const applyProfile = (profile: Parameters<typeof applyProfileProduction>[0], mode: Parameters<typeof applyProfileProduction>[1], deps: ApplyProfileDeps = {}) =>
  applyProfileProduction(profile, mode, { lifecycleLockDeps: fixtureLock(), ...deps });
const handleClaudeDesktopCommand = (args: string[], deps: ApplyProfileDeps = {}) =>
  handleClaudeDesktopCommandProduction(args, { lifecycleLockDeps: fixtureLock(), ...deps });

// Fixture-stage config placement only: the verified writers under test still run
// saveConfig, but arranging a fixture through it pays the mutation-lock and ACL
// subprocess cost (~0.5-1s on Windows) for state no assertion inspects.
function writeFixtureConfig(config: OcxConfig): void {
  const path = getConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousDesktopDir = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  dir = mkdtempSync(join(tmpdir(), "ocx-desktop-cli-"));
  process.env.OPENCODEX_HOME = join(dir, "ocx");
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = join(dir, "desktop");
  // Keep host Codex work out of the fixture: a real runtime probe plus the
  // bundled-catalog subprocess cost ~1s per buildClaudeDesktopState call on this
  // path, while the tests only need a deterministic catalog projection.
  setCodexRuntimeResolveCacheForTests(
    { runtime: { command: "codex", version: null, source: "fallback" }, failures: [] },
    { discoverAlternatives: false },
  );
  setBundledCatalogCacheForTests({ command: "codex", version: null }, null);
  writeFixtureConfig({
    port: 10100,
    defaultProvider: "mock",
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["test-model"] },
    },
  } as OcxConfig);
});

afterEach(() => {
  restoreLocalBuild?.();
  restoreLocalBuild = undefined;
  resetBundledCatalogCacheForTests();
  resetCodexRuntimeResolveCacheForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousDesktopDir === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previousDesktopDir;
  removeTreeWithRetry(dir);
});

const remoteModels = [{
  name: "claude-opus-4-8-20260203", labelOverride: "Hub-selected model", anthropicFamilyTier: "sonnet" as const,
  isFamilyDefault: true, supports1m: true as const,
}];

function connectDesktopFixture(blockLocalBuild = true): void {
  const { fingerprint } = writeServiceApiTokenFile("ocx_desktop_fixture_token");
  const config = loadConfig();
  config.runtimeRole = "client";
  config.client = {
    serverUrl: "https://hub.example.test", managementUrl: "https://hub.example.test", managementTransport: "direct",
    selectedClients: ["codex"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "desktop-key",
    tokenFingerprint: fingerprint, protocolVersion: 1, connectedAt: "2026-09-06T00:00:00.000Z",
  };
  writeFixtureConfig(config);
  expect(readClientConnectionState().kind).toBe("connected");
  if (blockLocalBuild) {
    const spy = spyOn(managementApi, "buildClaudeDesktopState").mockImplementation(async () => {
      throw new Error("connected apply must not build local Desktop state");
    });
    restoreLocalBuild = () => spy.mockRestore();
  }
}

function pendingRotation(): NonNullable<NonNullable<OcxConfig["client"]>["pendingOperation"]> {
  return { kind: "rotate", rotationId: "rotation-fixture", newKeyIssuedAt: "2026-09-06T01:00:00.000Z", oldKeyBackupPath: serviceApiTokenBackupPath() };
}

function oldDesktopFile(): string {
  mkdirSync(join(dir, "desktop"), { recursive: true });
  const path = join(dir, "desktop", "existing.json");
  writeFileSync(path, "existing Desktop bytes");
  return path;
}

test.each([
  ["--static", "static"], ["--hybrid", "hybrid"], ["--discovery-only", "discovery"],
] as const)("connected CLI %s applies exact hub IDs without local reconciliation", async (flag, mode) => {
  connectDesktopFixture();
  // Fixture placement of the disabled switch; apply itself must flip it back on.
  writeFixtureConfig({ ...loadConfig(), clientIntegrations: { "claude-desktop": false } });
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  let writtenPath = "";
  let downloads = 0;
  try {
    expect(await handleClaudeDesktopCommand(["apply", flag], {
      downloadDesktop3pModelsImpl: async (url, token) => {
        downloads++;
        expect(url).toBe("https://hub.example.test");
        expect(token).toBe("ocx_desktop_fixture_token");
        expect(claudeDesktopIntegrationEnabledNow()).toBe(true);
        return { version: 1, models: remoteModels };
      },
      applyRemoteDesktopStoreImpl: (held, options) => {
        expect(options).toEqual({ baseUrl: "https://hub.example.test", apiKey: "ocx_desktop_fixture_token", mode, models: remoteModels,
          owner: { serverUrl: "https://hub.example.test", apiKeyId: "desktop-key", connectedAt: "2026-09-06T00:00:00.000Z" },
          expectedTokenFingerprint: loadConfig().client!.tokenFingerprint });
        const result = applyRemoteDesktopStore(held, options);
        writtenPath = result.ok ? result.path ?? "" : "";
        return result;
      },
      findLiveProxyImpl: async () => { throw new Error("must not look for local proxy"); },
      postApplyImpl: async () => { throw new Error("must not call local management"); },
      probeClaudeDesktopPolicy: () => "present",
    })).toBe(0);
    expect(downloads).toBe(1);
    const written = JSON.parse(readFileSync(writtenPath, "utf8"));
    expect(written.inferenceGatewayBaseUrl).toBe("https://hub.example.test");
    expect(written.inferenceGatewayApiKey).toBe("ocx_desktop_fixture_token");
    expect(written.inferenceModels).toEqual(mode === "discovery" ? undefined : remoteModels);
    expect(loadConfig().claudeCode?.desktopProfile).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Windows managed Claude policy is active"));
    expect(error).not.toHaveBeenCalled();
  } finally { log.mockRestore(); warn.mockRestore(); error.mockRestore(); }
});

test.each([
  ["absent", "client_token_absent"],
  ["unsafe", "client_token_unsafe"],
  ["mismatch", "client_token_mismatch"],
  ["pending", "client_rotation_pending"],
  ["invalid", "client_connection_invalid"],
  ["mismatched", "client_connection_invalid"],
] as const)(
  "connected apply rejects %s state before download or writing", async (fault, reason) => {
    connectDesktopFixture();
    setIntegrationEnabled("claude-desktop", false);
    const oldPath = oldDesktopFile();
    writeFileSync(serviceApiTokenBackupPath(), "backup must remain");
    const config = loadConfig();
    if (fault === "absent" || fault === "unsafe") unlinkSync(serviceApiTokenFilePath());
    if (fault === "unsafe") mkdirSync(serviceApiTokenFilePath());
    if (fault === "mismatch") writeFileSync(serviceApiTokenFilePath(), "different-token");
    if (fault === "pending") { config.client!.pendingOperation = pendingRotation(); saveConfig(config); }
    if (fault === "invalid") writeFileSync(getConfigPath(), "{invalid-config");
    if (fault === "mismatched") writeFileSync(getConfigPath(), JSON.stringify({ ...config, runtimeRole: "hub" }));
    const configBefore = readFileSync(getConfigPath(), "utf8");
    let downloads = 0;
    let writes = 0;
    const result = await applyProfile(emptyDesktopProfile(), "static", {
      downloadDesktop3pModelsImpl: async () => { downloads++; return { version: 1, models: remoteModels }; },
      applyRemoteDesktopStoreImpl: () => { writes++; return { ok: true, changed: true, status: "applied", path: oldPath, restartRequired: true }; },
    });
    expect(result).toEqual({ ok: false, path: "", reason });
    expect(downloads).toBe(0);
    expect(writes).toBe(0);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(configBefore);
    if (fault === "absent" || fault === "unsafe" || fault === "mismatch") {
      expect(claudeDesktopIntegrationEnabledNow()).toBe(false);
    }
    expect(readFileSync(oldPath, "utf8")).toBe("existing Desktop bytes");
    expect(readFileSync(serviceApiTokenBackupPath(), "utf8")).toBe("backup must remain");
  },
);

test("connected CLI apply with client-writers off saves no intent and never reaches the hub or the store", async () => {
  connectDesktopFixture();
  setIntegrationEnabled("claude-desktop", false);
  const oldPath = oldDesktopFile();
  const switches = join(getConfigDir(), "feature-safety.json");
  const configBefore = readFileSync(getConfigPath(), "utf8");
  let downloads = 0;
  const deps = { downloadDesktop3pModelsImpl: async () => { downloads++; return { version: 1 as const, models: remoteModels }; } };
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    writeFileSync(switches, JSON.stringify({ version: 1, disabled: ["client-writers"] }));
    expect(await handleClaudeDesktopCommand(["apply", "--static"], deps)).toBe(1);
    expect(error.mock.calls.flat().join(" ")).toContain("ocx safety enable client-writers");
  } finally { error.mockRestore(); }
  expect(downloads).toBe(0);
  expect(readFileSync(getConfigPath(), "utf8")).toBe(configBefore);
  expect(readdirSync(join(dir, "desktop"))).toEqual(["existing.json"]);

  // Turned on while the model list downloads: the store under the lock refuses it.
  rmSync(switches);
  const late = await applyProfile(emptyDesktopProfile(), "static", { downloadDesktop3pModelsImpl: async () => {
    writeFileSync(switches, JSON.stringify({ version: 1, disabled: ["client-writers"] }));
    return { version: 1, models: remoteModels };
  } });
  // The setting was saved before the download and stays saved, and the answer says both.
  expect(late).toMatchObject({ ok: false, applied: false, desiredEnabled: true, reason: expect.stringContaining("on/off setting was left as it is") });
  expect(late.reason).toContain("ocx safety enable client-writers");
  expect(claudeDesktopIntegrationEnabledNow()).toBe(true);
  expect(readdirSync(join(dir, "desktop"))).toEqual(["existing.json"]);
  expect(readFileSync(oldPath, "utf8")).toBe("existing Desktop bytes");
});

test.each(["--gateway", "--first-party"])("local CLI apply %s with client-writers off leaves the saved Desktop settings alone", async flag => {
  setIntegrationEnabled("claude-desktop", false);
  writeFileSync(join(getConfigDir(), "feature-safety.json"), JSON.stringify({ version: 1, disabled: ["client-writers"] }));
  const configBefore = readFileSync(getConfigPath(), "utf8");
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["apply", flag], { findLiveProxyImpl: async () => { throw new Error("must not look for a proxy"); } })).toBe(1);
    expect(error.mock.calls.flat().join(" ")).toContain("ocx safety enable client-writers");
  } finally { error.mockRestore(); }
  expect(readFileSync(getConfigPath(), "utf8")).toBe(configBefore);
  expect(existsSync(join(dir, "desktop"))).toBe(false);
});

test("a late client-writers refusal of a first-party apply reports the setting as it is on disk", async () => {
  const lateSwitch = spyOn(firstParty, "applyDesktopFirstParty").mockImplementation(() => {
    expect(setIntegrationEnabled("claude-desktop", false).ok).toBe(true);
    return { ok: false, reason: "client_writers_disabled", path: "" };
  });
  try {
    const result = await applyDesktop(undefined, { kind: "first-party" }, { lifecycleLockDeps: fixtureLock(), findLiveProxyImpl: async () => null });
    expect(result).toMatchObject({ ok: false, desiredEnabled: false, applied: false, reason: expect.stringContaining("client-writers") });
  } finally { lateSwitch.mockRestore(); }
});

test.each(["--gateway", "--first-party"])("local CLI apply %s stopped by client-writers part way says what was kept", async flag => {
  setIntegrationEnabled("claude-desktop", false);
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["apply", flag], { findLiveProxyImpl: async () => {
      writeFileSync(join(getConfigDir(), "feature-safety.json"), JSON.stringify({ version: 1, disabled: ["client-writers"] }));
      return null;
    } })).toBe(1);
    const output = error.mock.calls.flat().join(" ");
    expect(output).toContain("on/off setting was left as it is");
    expect(output).toContain("ocx safety enable client-writers");
  } finally { error.mockRestore(); }
  expect(claudeDesktopIntegrationEnabledNow()).toBe(true);
  expect(existsSync(join(dir, "desktop"))).toBe(false);
});

test.each(["empty", "failed"])("connected CLI handles %s snapshot without claiming a saved local profile", async outcome => {
  connectDesktopFixture();
  const oldPath = oldDesktopFile();
  const error = spyOn(console, "error").mockImplementation(() => {});
  let writes = 0;
  try {
    expect(await handleClaudeDesktopCommand(["apply"], {
      downloadDesktop3pModelsImpl: async () => {
        if (outcome === "failed") throw new HubClientError("desktop_snapshot_unsupported", "remote-marker");
        return { version: 1, models: [] };
      },
      applyRemoteDesktopStoreImpl: () => { writes++; return { ok: true, changed: true, status: "applied", path: oldPath, restartRequired: true }; },
    })).toBe(1);
    expect(writes).toBe(0);
    expect(readFileSync(oldPath, "utf8")).toBe("existing Desktop bytes");
    expect(loadConfig().claudeCode?.desktopProfile).toBeUndefined();
    const output = error.mock.calls.flat().join(" ");
    expect(output).toContain(outcome === "empty" ? "desktop_unavailable" : "desktop_snapshot_unsupported");
    expect(output).not.toContain("프로필은 저장");
    expect(output).not.toContain("remote-marker");
    expect(output).not.toContain("ocx_desktop_fixture_token");
  } finally { error.mockRestore(); }
});

test.each(["off", "server", "key", "fingerprint", "connectedAt", "disconnect", "pending", "token", "invalid"])(
  "connected apply fences a %s transition during download", async transition => {
    connectDesktopFixture();
    const oldPath = oldDesktopFile();
    writeFileSync(serviceApiTokenBackupPath(), "backup must remain");
    let started!: () => void;
    const downloading = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const downloadGate = new Promise<void>(resolve => { release = resolve; });
    let writes = 0;
    const applying = applyProfile(emptyDesktopProfile(), "static", {
      downloadDesktop3pModelsImpl: async () => { started(); await downloadGate; return { version: 1, models: remoteModels }; },
      applyRemoteDesktopStoreImpl: () => { writes++; return { ok: true, changed: true, status: "applied", path: oldPath, restartRequired: true }; },
    });
    await downloading;
    try {
      const config = loadConfig();
      if (transition === "off") setIntegrationEnabled("claude-desktop", false);
      else if (transition === "token") writeFileSync(serviceApiTokenFilePath(), "different-token");
      else if (transition === "invalid") writeFileSync(getConfigPath(), "{invalid-config");
      else {
        if (transition === "server") config.client!.serverUrl = "https://other.example.test";
        if (transition === "key") config.client!.apiKeyId = "other-key";
        if (transition === "fingerprint") config.client!.tokenFingerprint = "1".repeat(64);
        if (transition === "connectedAt") config.client!.connectedAt = "2026-09-06T02:00:00.000Z";
        if (transition === "pending") config.client!.pendingOperation = pendingRotation();
        if (transition === "disconnect") { config.runtimeRole = "standalone"; delete config.client; }
        saveConfig(config);
      }
    } finally { release(); }
    expect(await applying).toMatchObject({ ok: false, reason: transition === "off" ? "desired_state_changed" : "client_connection_changed" });
    expect(writes).toBe(0);
    expect(readFileSync(oldPath, "utf8")).toBe("existing Desktop bytes");
    expect(readFileSync(serviceApiTokenBackupPath(), "utf8")).toBe("backup must remain");
    if (transition === "off") expect(claudeDesktopIntegrationEnabledNow()).toBe(false);
  },
);

test("a prepared disconnect receipt rejects connected apply after its download", async () => {
  connectDesktopFixture();
  const oldPath = oldDesktopFile();
  let writes = 0;
  const result = await applyProfile(emptyDesktopProfile(), "static", {
    downloadDesktop3pModelsImpl: async () => {
      const connection = loadConfig().client!;
      lifecycleLock.withClientLifecycleSync(held => writeDesktopDisconnectReceipt(held, null, {
        version: 1, owner: { serverUrl: connection.serverUrl, apiKeyId: connection.apiKeyId, connectedAt: connection.connectedAt },
        tokenFingerprint: connection.tokenFingerprint, keepCatalog: false, phase: "prepared",
      }), fixtureLock());
      return { version: 1, models: remoteModels };
    },
    applyRemoteDesktopStoreImpl: () => { writes++; return { ok: true, changed: true, status: "applied", path: oldPath, restartRequired: true }; },
  });
  expect(result).toMatchObject({ ok: false, reason: "client_disconnect_pending" });
  expect(writes).toBe(0);
  expect(readFileSync(oldPath, "utf8")).toBe("existing Desktop bytes");
});

test("remote import --apply refuses before saving or building a local profile", async () => {
  connectDesktopFixture();
  const source = join(dir, "import.json");
  writeFileSync(source, JSON.stringify(emptyDesktopProfile()));
  const before = readFileSync(getConfigPath(), "utf8");
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["import", source, "--apply"])).toBe(2);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
    expect(error.mock.calls.flat().join(" ")).toContain("hub profile");
  } finally { error.mockRestore(); }
});

test("import --apply also refuses a connection established while local reconciliation awaited", async () => {
  const localState = await buildClaudeDesktopState(loadConfig());
  const source = join(dir, "import.json");
  writeFileSync(source, JSON.stringify(emptyDesktopProfile()));
  let builds = 0;
  const build = spyOn(managementApi, "buildClaudeDesktopState").mockImplementation(async () => {
    if (++builds === 2) connectDesktopFixture(false);
    return localState;
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  let downloads = 0;
  try {
    expect(await handleClaudeDesktopCommand(["import", source, "--apply"], {
      downloadDesktop3pModelsImpl: async () => { downloads++; return { version: 1, models: [] }; },
    })).toBe(2);
    expect(builds).toBe(2);
    expect(downloads).toBe(0);
    expect(loadConfig().claudeCode?.desktopProfile).toBeUndefined();
    expect(readClientConnectionState().kind).toBe("connected");
  } finally { build.mockRestore(); error.mockRestore(); }
});

test.each([
  ["move", "rotation"], ["default", "rotation"], ["import", "rotation"],
  ["move", "disconnect"], ["default", "disconnect"], ["import", "disconnect"],
] as const)("delayed %s cannot overwrite a %s transition", async (command, transition) => {
  connectDesktopFixture(false);
  const capturedState = await buildClaudeDesktopState(loadConfig());
  const originalProfile = structuredClone(loadConfig().claudeCode?.desktopProfile);
  const source = join(dir, "profile-race.json");
  writeFileSync(source, JSON.stringify(emptyDesktopProfile()));
  const args = command === "move" ? ["move", "mock/test-model", "sonnet"]
    : command === "default" ? ["default", "opus", "mock/test-model"] : ["import", source];
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const build = spyOn(managementApi, "buildClaudeDesktopState").mockImplementation(async () => {
    entered(); await gate; return capturedState;
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const pending = handleClaudeDesktopCommand(args);
  try {
    await started;
    if (transition === "rotation") {
      const current = loadConfig();
      writeFileSync(serviceApiTokenBackupPath(), readFileSync(serviceApiTokenFilePath()), { mode: 0o600 });
      current.client!.pendingOperation = pendingRotation();
      saveConfig(current);
    } else {
      // Construct an interrupted disconnect after its own token/state cleanup using
      // only this fixture's OCX files. The awaited local edit must not resurrect client.
      const current = loadConfig().client!;
      const owner = { serverUrl: current.serverUrl, apiKeyId: current.apiKeyId, connectedAt: current.connectedAt };
      lifecycleLock.withClientLifecycleSync(held => {
        let receipt: DesktopDisconnectReceipt = { version: 1, owner, tokenFingerprint: current.tokenFingerprint, keepCatalog: false, phase: "prepared" };
        writeDesktopDisconnectReceipt(held, null, receipt);
        const restored = restoreRemoteDesktopStore(held, { owner, knownTokenFingerprints: [current.tokenFingerprint] });
        expect(restored.ok).toBe(true);
        const advance = (phase: DesktopDisconnectReceipt["phase"], fields: Partial<DesktopDisconnectReceipt> = {}) => {
          const next = { ...receipt, ...fields, phase };
          writeDesktopDisconnectReceipt(held, receipt, next); receipt = next;
        };
        advance("desktop_restored");
        advance("catalog_settled", { catalogAfter: { kind: "absent" } });
        advance("removing_token"); unlinkSync(serviceApiTokenFilePath());
        advance("token_removed"); advance("clearing_connection");
        expect(clearClientConnection(owner)).toBe("committed");
      }, fixtureLock());
    }
    const afterTransition = readFileSync(getConfigPath(), "utf8");
    release();
    expect(await pending).toBe(1);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(afterTransition);
    expect(loadConfig().claudeCode?.desktopProfile).toEqual(originalProfile);
    if (transition === "rotation") expect(loadConfig().client?.pendingOperation).toEqual(pendingRotation());
    else {
      expect(readClientConnectionState().kind).toBe("disconnected");
      expect(existsSync(serviceApiTokenFilePath())).toBe(false);
    }
  } finally { release(); await pending; build.mockRestore(); error.mockRestore(); warn.mockRestore(); }
});

test("local profile mutation preserves unrelated current settings after its builder await", async () => {
  connectDesktopFixture(false);
  const capturedState = await buildClaudeDesktopState(loadConfig());
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const build = spyOn(managementApi, "buildClaudeDesktopState").mockImplementation(async () => { entered(); await gate; return capturedState; });
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const pending = handleClaudeDesktopCommand(["move", "mock/test-model", "sonnet"]);
  try {
    await started;
    const latest = loadConfig();
    latest.port = 20202;
    latest.clientIntegrations = { ...latest.clientIntegrations, grok: false };
    saveConfig(latest);
    release();
    expect(await pending).toBe(0);
    expect(loadConfig().port).toBe(20202);
    expect(loadConfig().clientIntegrations?.grok).toBe(false);
    expect(loadConfig().claudeCode?.desktopProfile?.assignments["mock/test-model"]?.family).toBe("sonnet");
  } finally { release(); await pending; build.mockRestore(); log.mockRestore(); warn.mockRestore(); }
});

test("connected show/export and local edits identify the local profile view", async () => {
  connectDesktopFixture(false);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["show", "--json"])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).scope).toBe("local");
    const target = join(dir, "export.json");
    expect(await handleClaudeDesktopCommand(["export", target])).toBe(0);
    expect(JSON.parse(readFileSync(target, "utf8")).version).toBe(1);
    expect(await handleClaudeDesktopCommand(["move", "mock/test-model", "sonnet"])).toBe(0);
    expect(await handleClaudeDesktopCommand(["default", "sonnet", "mock/test-model"])).toBe(0);
    expect(warn.mock.calls).toHaveLength(4);
    expect(warn.mock.calls.every(call => String(call[0]).includes("Local client profile only"))).toBe(true);
  } finally { log.mockRestore(); warn.mockRestore(); }
});

test("a disconnected hub retains local apply instead of downloading a remote snapshot", async () => {
  const config = loadConfig();
  config.runtimeRole = "hub";
  saveConfig(config);
  expect(readClientConnectionState().kind).toBe("disconnected");
  const deps: ApplyProfileDeps = {
    findLiveProxyImpl: async () => ({ pid: 4242, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
    postApplyImpl: async () => ({ ok: true, path: "/local-daemon" }),
    downloadDesktop3pModelsImpl: async () => { throw new Error("must not download for a disconnected hub"); },
  };
  expect(await applyProfile(undefined, "static", deps)).toMatchObject({ ok: true, path: "/local-daemon" });
  expect(loadConfig().claudeCode?.desktopProfile).toBeDefined();
});

test("show --json, move, default and export use the same persisted profile", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["show", "--json"])).toBe(0);
    const state = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(state.profile.assignments["mock/test-model"].family).toBe("opus");

    expect(await handleClaudeDesktopCommand(["move", "mock/test-model", "sonnet", "--default"])).toBe(0);
    expect(loadConfig().claudeCode?.desktopProfile?.defaults.sonnet).toBe("mock/test-model");

    const target = join(dir, "profile.json");
    expect(await handleClaudeDesktopCommand(["export", target])).toBe(0);
    const exported = JSON.parse(readFileSync(target, "utf8"));
    expect(exported.assignments["mock/test-model"].family).toBe("sonnet");
    expect(error).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("import accepts a profile saved with a UTF-8 byte-order mark", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const source = join(dir, "bom.json");
    expect(await handleClaudeDesktopCommand(["move", "mock/test-model", "sonnet", "--default"])).toBe(0);
    expect(await handleClaudeDesktopCommand(["export", source])).toBe(0);
    expect(await handleClaudeDesktopCommand(["move", "mock/test-model", "haiku", "--default"])).toBe(0);
    writeFileSync(source, `\uFEFF${readFileSync(source, "utf8")}`);
    expect(await handleClaudeDesktopCommand(["import", source])).toBe(0);
    expect(loadConfig().claudeCode?.desktopProfile?.assignments["mock/test-model"]?.family).toBe("sonnet");
    expect(error).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("import rejects invalid profiles without replacing saved state", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await handleClaudeDesktopCommand(["move", "mock/test-model", "haiku", "--default"]);
    const before = structuredClone(loadConfig().claudeCode?.desktopProfile);
    const source = join(dir, "bad.json");
    writeFileSync(source, JSON.stringify({ version: 1, assignments: {}, defaults: { opus: "missing", fable: null, sonnet: null, haiku: null } }));
    expect(await handleClaudeDesktopCommand(["import", source])).toBe(1);
    expect(loadConfig().claudeCode?.desktopProfile).toEqual(before);
    expect(error).toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});

test("desktopNativeModels:false omits native/* from show and exported profile", async () => {
  saveConfig({
    port: 10100,
    defaultProvider: "mock",
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["test-model"] },
    },
    claudeCode: { desktopNativeModels: false },
  } as OcxConfig);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["show", "--json"])).toBe(0);
    const state = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(state.models.every((model: { route: string }) => !model.route.startsWith("native/"))).toBe(true);
    expect(Object.keys(state.profile.assignments).every((route: string) => !route.startsWith("native/"))).toBe(true);

    const target = join(dir, "desktop-profile.json");
    expect(await handleClaudeDesktopCommand(["export", target])).toBe(0);
    const exported = JSON.parse(readFileSync(target, "utf8"));
    expect(Object.keys(exported.assignments).every((route: string) => !route.startsWith("native/"))).toBe(true);
  } finally {
    log.mockRestore();
  }
});

/*
 * #859. The Desktop alias reverse-map is process-local to whichever process
 * builds it. When a live proxy exists, apply must run inside THAT process
 * through the management API; a local-only write leaves the serving daemon
 * unable to decode aliases and the provider 400s.
 */
test("apply delegates to the live proxy management API instead of writing locally", async () => {
  const state = await buildClaudeDesktopState(loadConfig());
  const posted: Array<{ mode: string; profile: unknown }> = [];
  const result = await applyProfile(state.profile, "hybrid", {
    findLiveProxyImpl: async () => ({ pid: 4242, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
    postApplyImpl: async (mode, profile) => {
      posted.push({ mode, profile });
      return { ok: true, path: "/daemon-side/path" };
    },
  });
  expect(posted.length).toBe(1);
  expect(posted[0]!.mode).toBe("hybrid");
  // The profile must cross the boundary; dropping it reintroduces #859's
  // stale-daemon variant.
  expect(posted[0]!.profile).toEqual(state.profile);
  expect(result.ok).toBe(true);
  expect(result.path).toBe("/daemon-side/path");
  // No local Desktop config write: the daemon performed it.
  expect(existsSync(join(dir, "desktop"))).toBe(false);
  // The CLI still persisted the profile itself.
  expect(loadConfig().claudeCode?.desktopProfile).toBeDefined();
});

test("apply writes locally only when no proxy is running", async () => {
  const state = await buildClaudeDesktopState(loadConfig());
  const result = await applyProfile(state.profile, "static", {
    findLiveProxyImpl: async () => null,
    postApplyImpl: async () => {
      throw new Error("must not be called without a live proxy");
    },
  });
  expect(result.ok).toBe(true);
  expect(existsSync(join(dir, "desktop"))).toBe(true);
});

test.each([{ args: [] as string[] }, { args: ["--static"] }])("no-arg and legacy mode flags apply Desktop config: $args", async ({ args }) => {
  const config = loadConfig();
  config.claudeCode = { intercept: { enabled: false } };
  writeFixtureConfig(config);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    // Deterministic: no live proxy in the test environment, so apply writes locally.
    const noProxy = { findLiveProxyImpl: async () => null };
    expect(await handleClaudeDesktopCommand(args, noProxy)).toBe(0);
    if (args.length === 0) {
      expect(log.mock.calls.flat().join(" ")).not.toContain("ocx claude desktop apply --first-party");
    }
    expect(readFileSync(join(process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR!, "_meta.json"), "utf8")).toContain("opencodex");
    expect(error).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("usage errors on desktop verbs exit 2, not 1", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["status", "--wat"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["status", "extra"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["show", "--wat"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["move"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["nope"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["apply", "--wat"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["picker"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["picker", "wat"])).toBe(2);
    expect(await handleClaudeDesktopCommand(["picker", "on", "extra"])).toBe(2);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

function pickerStatus(reason: DesktopPickerStatus["reason"] = "restart_required", caSha256: string | null = null): DesktopPickerStatus {
  return {
    desired: true,
    supported: true,
    trust: "trusted",
    profile: "applied",
    listenerReady: true,
    effective: false,
    reason,
    models: 1,
    snapshotAt: 1,
    lastBootstrapAt: null,
    caSha256,
  };
}

test("picker on refuses without a live proxy", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["picker", "on"], { findLiveProxyImpl: async () => null })).toBe(1);
    expect(error.mock.calls.flat().join(" ")).toContain("proxy_unavailable");
  } finally { error.mockRestore(); }
});

test("picker status uses the live management route", async () => {
  const calls: string[] = [];
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["picker", "status"], {
      findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
      runtimeRequestImpl: async path => { calls.push(path); return { ok: true, picker: pickerStatus("active") }; },
    })).toBe(0);
    expect(calls).toEqual(["/api/claude-desktop/picker"]);
    expect(log.mock.calls.flat().join(" ")).toContain('"reason":"active"');
  } finally { log.mockRestore(); }
});

test("picker on answers trust_pending by trusting locally and repeating the PUT", async () => {
  const bodies: Record<string, unknown>[] = [];
  const log = spyOn(console, "log").mockImplementation(() => {});
  const ca = ensurePickerCa(join(process.env.OPENCODEX_HOME!, "picker-pending-test"));
  try {
    expect(await handleClaudeDesktopCommand(["picker", "on"], {
      findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
      ensurePickerCaImpl: () => ca,
      inspectPickerTrustImpl: async () => "untrusted",
      trustPickerCaImpl: async () => ({ ok: true }),
      runtimeRequestImpl: async (_path, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return bodies.length === 1
          ? { ok: true, picker: pickerStatus("trust_pending") }
          : { ok: true, picker: pickerStatus("restart_required") };
      },
    })).toBe(0);
    expect(bodies).toEqual([
      { enabled: true, persist: true },
      { enabled: true, persist: true, trustedLocally: true, callerAddedTrust: true },
    ]);
  } finally { log.mockRestore(); }
});

test("picker trust refuses a CA file the live server does not own", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  // The file exists but the server reports a different authority fingerprint — a swapped ca.pem
  // must never reach the keychain.
  ensurePickerCa(process.env.OPENCODEX_HOME!);
  const trusted: string[] = [];
  try {
    const result = await handleClaudeDesktopCommand(["picker", "trust"], {
      findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
      inspectPickerTrustImpl: async () => "untrusted",
      trustPickerCaImpl: async () => { trusted.push("trust"); return { ok: true }; },
      runtimeRequestImpl: async (_path, init) => {
        if (init.body === undefined) {
          return { ok: true, picker: pickerStatus("restart_required", "0".repeat(64)) };
        }
        return { ok: true, picker: pickerStatus("trust_pending") };
      },
    });
    expect(result).toBe(1);
    expect(trusted).toEqual([]);
    expect(error.mock.calls.flat().join(" ")).toContain("ca_unverified");
  } finally { error.mockRestore(); }
});

test("picker trust installs the file only when it matches the server-reported CA", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  const ca = ensurePickerCa(process.env.OPENCODEX_HOME!);
  const caSha256 = pickerCaFingerprints(ca.certPem).sha256;
  const trusted: string[] = [];
  try {
    const result = await handleClaudeDesktopCommand(["picker", "trust"], {
      findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
      inspectPickerTrustImpl: async () => "untrusted",
      trustPickerCaImpl: async (_caPath, _sec, _plat, opts) => {
        trusted.push(opts?.pem === ca.certPem ? "pem-matched" : "pem-mismatch");
        return { ok: true };
      },
      runtimeRequestImpl: async (_path, init) => {
        if (init.body === undefined) return { ok: true, picker: pickerStatus("restart_required", caSha256) };
        return { ok: true, picker: pickerStatus("active", caSha256) };
      },
    });
    expect(result).toBe(0);
    expect(trusted).toEqual(["pem-matched"]);
  } finally { error.mockRestore(); log.mockRestore(); }
});

test("picker trust rejects an unconstrained CA even when the server reports its fingerprint", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  // The real trust path reads ca.pem from disk; a matching server-reported fingerprint must not
  // rescue a root whose profile this process would never mint.
  const ca = createCertificateAuthority({ commonName: PICKER_CA_COMMON_NAME });
  const caPath = pickerCaCertPath(process.env.OPENCODEX_HOME!);
  mkdirSync(dirname(caPath), { recursive: true });
  writeFileSync(caPath, ca.certPem, { mode: 0o644 });
  const caSha256 = pickerCaFingerprints(ca.certPem).sha256;
  const trusted: string[] = [];
  try {
    const result = await handleClaudeDesktopCommand(["picker", "trust"], {
      findLiveProxyImpl: async () => ({ pid: null, port: 10100, hostname: "127.0.0.1", source: "config" }),
      inspectPickerTrustImpl: async () => "untrusted",
      trustPickerCaImpl: async () => { trusted.push("trust"); return { ok: true }; },
      runtimeRequestImpl: async () => ({ ok: true, picker: pickerStatus("restart_required", caSha256) }),
    });
    expect(result).toBe(1);
    expect(trusted).toEqual([]);
    expect(error.mock.calls.flat().join(" ")).toContain("ca_unverified");
  } finally { error.mockRestore(); }
});

test("picker off offline persists the preference and removes local artifacts", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const removed: string[] = [];
  try {
    const result = await handleClaudeDesktopCommand(["picker", "off"], {
      findLiveProxyImpl: async () => null,
      removeDesktopPickerArtifacts: async () => { removed.push("cleanup"); return { ok: true }; },
    });
    expect(result).toBe(0);
    expect(loadConfig().claudeCode?.intercept?.picker).toBe(false);
    expect(removed).toEqual(["cleanup"]);
    expect(log.mock.calls.flat().join(" ")).toContain("picker:");
  } finally { log.mockRestore(); }
});

test("picker trust forwards whether this run added trust", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const log = spyOn(console, "log").mockImplementation(() => {});
  const ca = ensurePickerCa(join(process.env.OPENCODEX_HOME!, "picker-test"));
  try {
    const result = await handleClaudeDesktopCommand(["picker", "trust"], {
      findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
      ensurePickerCaImpl: () => ca,
      inspectPickerTrustImpl: async () => "untrusted",
      trustPickerCaImpl: async () => ({ ok: true }),
      runtimeRequestImpl: async (path, init) => {
        calls.push({ path, body: init.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, unknown> });
        return { ok: true, picker: pickerStatus("restart_required", "server-ca-sha") };
      },
    });
    expect(result).toBe(0);
    // GET status (which carries the server's caSha256) precedes the enable PUT.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toEqual({});
    expect(calls[1]!.body).toMatchObject({ enabled: true, persist: false, trustedLocally: true, callerAddedTrust: true });
  } finally { log.mockRestore(); }
});

test("picker trust compensates only a connection refusal, while timeout leaves trust unknown", async () => {
  const ca = ensurePickerCa(join(process.env.OPENCODEX_HOME!, "picker-test"));
  const untrusted: string[] = [];
  const baseDeps: ApplyProfileDeps = {
    findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
    ensurePickerCaImpl: () => ca,
    inspectPickerTrustImpl: async () => "untrusted",
    trustPickerCaImpl: async () => ({ ok: true }),
    untrustPickerCaImpl: async () => { untrusted.push("untrust"); return { ok: true }; },
  };
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["picker", "trust"], {
      ...baseDeps,
      runtimeRequestImpl: async (_path, init) => {
        if (init.body === undefined) return { ok: true, picker: pickerStatus("restart_required", "server-ca-sha") };
        throw new Error("ECONNREFUSED");
      },
    })).toBe(1);
    expect(untrusted).toEqual(["untrust"]);

    untrusted.length = 0;
    expect(await handleClaudeDesktopCommand(["picker", "trust"], {
      ...baseDeps,
      runtimeRequestImpl: async (_path, init) => {
        if (init.body === undefined) return { ok: true, picker: pickerStatus("restart_required", "server-ca-sha") };
        throw new RuntimeApiError("request timed out", 503, null);
      },
    })).toBe(1);
    expect(untrusted).toEqual([]);
    expect(error.mock.calls.flat().join(" ")).toContain("state unknown - run ocx claude desktop picker status");
  } finally { error.mockRestore(); }
});

test("first-party apply delegates to the live local hub and prints its picker state", async () => {
  const posted: Record<string, unknown>[] = [];
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await handleClaudeDesktopCommand(["apply", "--first-party"], {
      findLiveProxyImpl: async () => ({ pid: 42, port: 10100, hostname: "127.0.0.1", source: "runtime" }),
      runtimeRequestImpl: async (_path, init) => {
        posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return { ok: true, path: "/daemon", picker: pickerStatus("restart_required") };
      },
    })).toBe(0);
    expect(posted).toEqual([{ mode: "first-party" }]);
    expect(log.mock.calls.flat().join(" ")).toContain('"reason":"restart_required"');
  } finally { log.mockRestore(); }
});
