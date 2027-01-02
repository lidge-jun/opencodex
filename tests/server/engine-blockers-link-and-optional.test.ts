import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigPath, getDefaultConfig } from "../../src/config";
import { configuredAdminToken } from "../../src/lib/admin-secrets";
import { evaluateLinkAndOptionalEngineBlockers } from "../../src/runtime/engine-blockers/link-and-optional";
import { localEngineSelection, resolveEngineSelection } from "../../src/runtime/engine-selection";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let home: TempHome;
let server: ReturnType<typeof startServer> | undefined;

beforeEach(() => {
  home = createTempHome("ocx-engine-blockers-");
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  await home.removeAfterBackgroundWork();
});

function writeConfig(overrides: Partial<OcxConfig> = {}) {
  writeFileSync(
    getConfigPath(),
    JSON.stringify({ ...getDefaultConfig(), port: 0, ...overrides }),
  );
}

async function runCli(...args: string[]) {
  const child = Bun.spawn([process.execPath, repoPath("src", "cli", "index.ts"), ...args], {
    env: {
      ...process.env,
      HOME: home.root,
      USERPROFILE: home.root,
      CLAUDE_CONFIG_DIR: home.path(".claude"),
      OPENCODEX_SESSION_INSPECTOR: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

function authedFetch(path: string, body?: object) {
  return fetch(new URL(path, server!.url), {
    headers: {
      "x-opencodex-api-key": configuredAdminToken()!,
      "content-type": "application/json",
    },
    ...(body ? { method: "PUT", body: JSON.stringify(body) } : {}),
  });
}

describe("engine blockers registry (link and optional features)", () => {
  test("minimal default config emits zero optional feature blockers", () => {
    const blockers = evaluateLinkAndOptionalEngineBlockers({
      config: getDefaultConfig(),
      configDir: home.root,
      env: {},
    });
    expect(blockers).toEqual([]);
  });

  test.each<[string, Partial<OcxConfig>, string]>([
    ["client-role via runtimeRole", { runtimeRole: "client" }, "client-role"],
    ["hub-role via runtimeRole", { runtimeRole: "hub" }, "hub-role"],
    ["remote-link-home via linkResponsesWebsocket", { linkResponsesWebsocket: true }, "remote-link-home"],
    ["claude-remote via enabled remoteHosts", { claudeCode: { remoteHosts: [{ host: "box", remotePort: 19999 }] } as OcxConfig["claudeCode"] }, "claude-remote"],
    ["claude-intercept via intercept.enabled", { claudeCode: { intercept: { enabled: true } } }, "claude-intercept"],
    ["claude-intercept via intercept.port default-on", { claudeCode: { intercept: { port: 10200 } } }, "claude-intercept"],
    ["claude-intercept via cliFirstParty", { claudeCode: { cliFirstParty: true } }, "claude-intercept"],
    ["advisor via enabled", { advisor: { enabled: true } }, "advisor"],
    ["advisor via autoMountMcp", { advisor: { autoMountMcp: true } }, "advisor"],
    ["jev via combo strategy", { combos: { smart: { strategy: "jev", targets: [] } } }, "jev"],
    ["lab-routing-profile via routingProfiles", { routingProfiles: { fast: { candidates: [{ provider: "openai", model: "gpt-5" }] } } }, "lab-routing-profile"],
    ["desktop-compatibility via startOnProxyStart", { desktopCompatibility: { startOnProxyStart: true } }, "desktop-compatibility"],
    ["token-guardian via enabled", { tokenGuardian: { enabled: true } }, "token-guardian"],
    ["agy-delegation via enabled", { agyDelegation: { enabled: true } as OcxConfig["agyDelegation"] }, "agy-delegation"],
    ["openai-batch via enabled", { openaiBatch: { enabled: true } }, "openai-batch"],
    ["openai-batch via read-only access", { openaiBatchAccess: "read-only" }, "openai-batch"],
    ["quota-reset-notify via enabled", { quotaResetNotify: { enabled: true } }, "quota-reset-notify"],
  ])("reports feature blocker when %s is enabled and clears when disabled", (_label, enabledConfig, expectedId) => {
    const active = evaluateLinkAndOptionalEngineBlockers({
      config: { ...getDefaultConfig(), ...enabledConfig },
      configDir: home.root,
      env: {},
    });
    expect(active.map(b => `${b.kind}/${b.id}`)).toContain(`feature/${expectedId}`);

    const rustSelection = resolveEngineSelection("rust", false, {
      config: { ...getDefaultConfig(), ...enabledConfig },
      configDir: home.root,
      env: {},
    });
    expect(rustSelection.engine).toBe("ts");
    expect(rustSelection.blockers.map(b => `${b.kind}/${b.id}`)).toContain("version/rust-engine");
    expect(rustSelection.blockers.map(b => `${b.kind}/${b.id}`)).toContain(`feature/${expectedId}`);

    // TS remains unblocked even when optional features are enabled.
    const tsSelection = resolveEngineSelection("ts", false, {
      config: { ...getDefaultConfig(), ...enabledConfig },
      configDir: home.root,
      env: {},
    });
    expect(tsSelection.blockers).toEqual([]);
  });

  test("ignores disabled remoteHosts entries and disabled claude intercept", () => {
    const disabled = evaluateLinkAndOptionalEngineBlockers({
      config: {
        ...getDefaultConfig(),
        claudeCode: {
          enabled: true,
          intercept: { enabled: false },
          remoteHosts: [{ host: "box", remotePort: 19999, enabled: false }] as OcxConfig["claudeCode"]["remoteHosts"],
        },
      },
      configDir: home.root,
      env: {},
    });
    expect(disabled).toEqual([]);
  });

  test("detects disk-backed session-inspector, lab automation, and remote link store strictly without following symlinks", () => {
    mkdirSync(join(home.root, "session-inspector"), { recursive: true });
    writeFileSync(join(home.root, "session-inspector", "settings.json"), JSON.stringify({ enabled: true }));
    mkdirSync(join(home.root, "lab"), { recursive: true });
    writeFileSync(join(home.root, "lab", "automation-config.json"), JSON.stringify({ policy: { enabled: true } }));
    mkdirSync(join(home.root, "link"), { recursive: true });
    writeFileSync(join(home.root, "link", "links.json"), JSON.stringify({ version: 1, links: [{ id: "lnk-1" }] }));

    const enabled = evaluateLinkAndOptionalEngineBlockers({
      config: getDefaultConfig(),
      configDir: home.root,
      env: {},
    });
    expect(enabled.map(b => b.id)).toEqual(["remote-link-home", "session-inspector", "lab-routing-profile"]);

    // automation-config.json with policy.enabled=false must NOT fall through to legacy automation-policy.json.
    writeFileSync(join(home.root, "lab", "automation-config.json"), JSON.stringify({ policy: { enabled: false } }));
    writeFileSync(join(home.root, "lab", "automation-policy.json"), JSON.stringify({ enabled: true }));
    writeFileSync(join(home.root, "session-inspector", "settings.json"), JSON.stringify({ enabled: false }));
    writeFileSync(join(home.root, "link", "links.json"), JSON.stringify({ version: 1, links: [] }));
    expect(evaluateLinkAndOptionalEngineBlockers({ config: getDefaultConfig(), configDir: home.root, env: {} })).toEqual([]);

    // OPENCODEX_SESSION_INSPECTOR activates strictly on === "1" (matches isSessionInspectorEnvForced).
    expect(
      evaluateLinkAndOptionalEngineBlockers({
        config: getDefaultConfig(),
        configDir: home.root,
        env: { OPENCODEX_SESSION_INSPECTOR: "true" },
      }),
    ).toEqual([]);
    expect(
      evaluateLinkAndOptionalEngineBlockers({
        config: getDefaultConfig(),
        configDir: home.root,
        env: { OPENCODEX_SESSION_INSPECTOR: "1" },
      }).map(b => b.id),
    ).toEqual(["session-inspector"]);

    // Symlinked settings.json must be ignored safely.
    const realTarget = join(home.root, "real-settings.json");
    writeFileSync(realTarget, JSON.stringify({ enabled: true }));
    unlinkSync(join(home.root, "session-inspector", "settings.json"));
    symlinkSync(realTarget, join(home.root, "session-inspector", "settings.json"));
    expect(evaluateLinkAndOptionalEngineBlockers({ config: getDefaultConfig(), configDir: home.root, env: {} })).toEqual([]);
  });

  test("ocx status, management runtime, health, capabilities, config set, and engine report report identical blockers", async () => {
    writeConfig({
      engine: "rust",
      advisor: { enabled: true },
      claudeCode: { intercept: { enabled: true } },
      combos: {
        smart: {
          strategy: "jev",
          targets: [{ provider: "openai", model: "gpt-5" }],
        },
      },
      routingProfiles: {
        balanced: {
          candidates: [{ provider: "openai", model: "gpt-5" }],
        },
      },
    });
    mkdirSync(join(home.root, "session-inspector"), { recursive: true });
    writeFileSync(join(home.root, "session-inspector", "settings.json"), JSON.stringify({ enabled: true }));
    mkdirSync(join(home.root, "link"), { recursive: true });
    writeFileSync(
      join(home.root, "link", "links.json"),
      JSON.stringify({
        version: 1,
        links: [{
          id: "lnk-1",
          alias: "dev-box",
          direction: "hub-initiated",
          hostKeyFingerprint: "SHA256:test",
          tunnelPort: 19999,
          apiKeyId: "key-1",
          createdAt: "2026-06-01T00:00:00.000Z",
        }],
      }),
    );

    server = startServer(0);

    const [statusCli, runtimeCli, engineReportCli, configSetCli, runtimeRes, healthRes, capRes] = await Promise.all([
      runCli("status", "--json"),
      runCli("status", "--runtime", "--json"),
      runCli("engine", "report", "--json"),
      runCli("config", "set", "engine", "rust", "--json"),
      authedFetch("/api/system/runtime"),
      authedFetch("/api/system/health"),
      authedFetch("/api/system/capabilities"),
    ]);

    expect(statusCli.code).toBe(0);
    expect(runtimeCli.code).toBe(0);
    expect(engineReportCli.code).toBe(0);
    expect(configSetCli.code).toBe(5);
    expect(runtimeRes.status).toBe(200);
    expect(healthRes.status).toBe(200);
    expect(capRes.status).toBe(200);

    const statusBlockers = JSON.parse(statusCli.stdout).engineSelection.blockers;
    const runtimeCliBlockers = JSON.parse(runtimeCli.stdout).engine.selection.blockers;
    const reportBlockers = JSON.parse(engineReportCli.stdout).engineSelection.blockers;
    const configSetBlockers = JSON.parse(configSetCli.stdout).engineSelection.blockers;
    const runtimeApiBlockers = (await runtimeRes.json()).engine.selection.blockers;
    const healthBlockers = (await healthRes.json()).engineSelection.blockers;
    const capBlockers = (await capRes.json()).engineSelection.blockers;

    const expectedIds = [
      "version/rust-engine",
      "feature/claude-intercept",
      "feature/advisor",
      "feature/jev",
      "feature/lab-routing-profile",
      "feature/remote-link-home",
      "feature/session-inspector",
    ];
    expect(statusBlockers.map((b: { kind: string; id: string }) => `${b.kind}/${b.id}`)).toEqual(expectedIds);
    expect(runtimeCliBlockers).toEqual(statusBlockers);
    expect(runtimeApiBlockers).toEqual(statusBlockers);
    expect(healthBlockers).toEqual(statusBlockers);
    expect(capBlockers).toEqual(statusBlockers);
    expect(reportBlockers).toEqual(statusBlockers);
    expect(configSetBlockers).toEqual(statusBlockers);

    // PUT /api/settings { engine: "rust" } refuses with the exact same blockers, while { engine: "ts" } succeeds!
    const refused = await authedFetch("/api/settings", { engine: "rust" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).engineSelection.blockers).toEqual(statusBlockers);

    // Removing disk-backed blockers reflects immediately across status and management runtime without restart.
    writeFileSync(join(home.root, "session-inspector", "settings.json"), JSON.stringify({ enabled: false }));
    writeFileSync(join(home.root, "link", "links.json"), JSON.stringify({ version: 1, links: [] }));
    const [statusAfter, runtimeAfter] = await Promise.all([
      runCli("status", "--json"),
      authedFetch("/api/system/runtime").then(r => r.json()),
    ]);
    const afterIds = JSON.parse(statusAfter.stdout).engineSelection.blockers.map(
      (b: { kind: string; id: string }) => `${b.kind}/${b.id}`,
    );
    expect(afterIds).toEqual([
      "version/rust-engine",
      "feature/claude-intercept",
      "feature/advisor",
      "feature/jev",
      "feature/lab-routing-profile",
    ]);
    expect(runtimeAfter.engine.selection.blockers).toEqual(JSON.parse(statusAfter.stdout).engineSelection.blockers);

    // Resetting back to TS succeeds even with optional features enabled.
    const resetRes = await authedFetch("/api/settings", { engine: "ts" });
    expect(resetRes.status).toBe(200);
    expect(localEngineSelection("ts", home.root).blockers).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("config import preserves engine rust alongside optional features", async () => {
    writeConfig({ engine: "ts" });
    const backup = home.path("rust-with-advisor.json");
    writeFileSync(
      backup,
      JSON.stringify({ ...getDefaultConfig(), port: 0, engine: "rust", advisor: { enabled: true } }),
    );
    const imported = await runCli("config", "import", backup, "--yes", "--json");
    expect(imported.code).toBe(0);
    const payload = JSON.parse(imported.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.engineSelection.blockers.map((b: { kind: string; id: string }) => `${b.kind}/${b.id}`)).toEqual([
      "version/rust-engine",
      "feature/advisor",
    ]);
  }, SPAWN_BUDGET_MS);
});
