import { describe, expect, spyOn, test } from "bun:test";
import { withClaudeContextSettings } from "../../src/cli/claude-context-settings";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import {
  buildClaudeEnv as buildClaudeEnvWithIo,
  buildNativeClaudeEnv,
  claudeLaunchPlan,
  claudeLaunchPreflight,
  claudeNotFoundHint,
  ensureProxyForClaude,
  fetchClaudeCodeState,
  isProxyOnlyModelId,
  readConnectedClaudeContextWindows,
  nativeClaudeModelIds,
  nativeModelOverride,
  readPickerDefaultModel,
  rootSkipPermissionsNotice,
  shouldAllowRootSkipPermissions,
} from "../../src/cli/claude";
import { buildClaudeContextWindows } from "../../src/claude/context-windows";
import { buildDesktop3pRegistry, legacyDesktop3pAlias } from "../../src/claude/desktop-3p";
import { commandInvocation } from "../../src/lib/win-exec";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LivenessIo, LiveProxy } from "../../src/server/proxy-liveness";
import type { OcxConfig } from "../../src/types";

function cfg(extra?: Partial<OcxConfig>): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://x/v1" } },
    ...extra,
  } as OcxConfig;
}

/**
 * These cases assert SUBSCRIPTION behaviour, so detection must be pinned. Under `auto`
 * the resolver reads the real machine (files + keychain), and on a developer box with
 * no Claude auth it would legitimately resolve to proxy and invert every assertion.
 */
const AUTH_PRESENT = {
  authDetect: {
    readClaudeJson: () => ({ oauthAccount: { emailAddress: "dev-fixture" } }),
    credentialsFileExists: () => true,
    keychainProbe: () => "present" as const,
  },
};

/** Environment assembly tests must not probe the runner's files or macOS Keychain. */
function buildClaudeEnv(
  ...[config, target, base, windows = {}, deps = {}]: Parameters<typeof buildClaudeEnvWithIo>
) {
  return buildClaudeEnvWithIo(config, target, base, windows, {
    ...deps,
    authDetect: {
      readClaudeJson: () => undefined,
      credentialsFileExists: () => false,
      keychainProbe: () => "absent" as const,
      ...deps.authDetect,
    },
  });
}

describe("ocx claude per-model compact settings", () => {
  const windows = { "mock/mid": 524_000, "ocx-claude-mock--mid": 524_000, "native-large": 872_000 };
  const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "829800", KEEP: "unchanged" };
  const build = (args: string[] = [], base: Record<string, string> = {}, map = windows, config = cfg()) =>
    withClaudeContextSettings(args, env, config, map, base, { selectors: Object.keys(map) });
  const settings = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]!);

  test("switchable selectors get safe windows without changing the large-model default or source env", () => {
    const result = build(["--model", "mock/mid"]);
    expect(settings(result.args)).toEqual({ autoCompactWindow: 829_800, modelSettings: {
      "mock/mid": { autoCompactWindow: 497_800 }, "ocx-claude-mock--mid": { autoCompactWindow: 497_800 },
    } });
    expect(result.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(result.env.KEEP).toBe("unchanged");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("829800");
  });

  test("only discovery selectors and launcher model slots are emitted", () => {
    const map = { ...windows, "claude-ocx-mock--mid": 524_000, mid: 524_000, "mock/other": 400_000 };
    const config = cfg({ claudeCode: { authMode: "proxy", tierModels: { sonnet: "mock/mid" } } });
    const childEnv = buildClaudeEnv(config, 10100, {}, map);
    const result = withClaudeContextSettings([], childEnv, config, map, {}, {
      selectors: ["ocx-claude-mock--mid", "unknown"], platform: "win32",
    });
    expect(settings(result.args).modelSettings).toEqual({
      "mock/mid": { autoCompactWindow: 497_800 },
      "ocx-claude-mock--mid": { autoCompactWindow: 497_800 },
    });
  });

  test("large Windows settings fall back to the original argv and compact env", () => {
    const map = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`ocx-claude-fixture--model-${i}`, 524_000]));
    const args = ["--print", "hello"];
    const result = withClaudeContextSettings(args, env, cfg(), map, {}, { selectors: Object.keys(map), platform: "win32" });
    expect(result).toEqual({ args, env });
    expect(result.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("829800");
  });

  test("escaped Windows shim command falls back when the JSON fits but the full command is too long", () => {
    const map = Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`ocx-claude-fixture--model-${i}`, 524_000]));
    const args = ["--print", "hello world ".repeat(210)];
    const config = cfg({ claudeCode: { authMode: "proxy" } });
    const childEnv = buildClaudeEnv(config, 10100, {}, map);
    const selectors = Object.keys(map);
    const cmdLength = (argv: string[]) => {
      const shim = "C:\\tools\\node_modules\\.bin\\claude.cmd";
      const inv = commandInvocation(shim, argv, "win32", { env: {} });
      return [inv.file, ...inv.args].join(" ").length;
    };

    for (const platform of ["darwin", "linux"] as const) {
      const result = withClaudeContextSettings(args, childEnv, config, map, {}, { selectors, platform });
      expect(result.args[0]).toBe("--settings");
      expect(result.args[1]!.length).toBeLessThan(4_000);
      expect(Object.keys(settings(result.args).modelSettings)).toEqual(selectors);
      expect(result.args.slice(2)).toEqual(args);
      expect(result.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
      expect(cmdLength(result.args)).toBeGreaterThan(8_191);
    }

    const result = withClaudeContextSettings(args, childEnv, config, map, {}, { selectors, platform: "win32" });
    expect(result.args).toEqual(args);
    expect(result.env).toEqual(childEnv);
    expect(result.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("829800");
    expect(cmdLength(result.args)).toBeLessThan(7_000);
  });

  test("a large registry with one pickable model stays small", () => {
    const map = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`unused-${i}`, 524_000]));
    map["mock/mid"] = 524_000;
    const result = withClaudeContextSettings([], env, cfg(), map, {}, { selectors: ["mock/mid"], platform: "win32" });
    expect(settings(result.args).modelSettings).toEqual({ "mock/mid": { autoCompactWindow: 497_800 } });
    expect(result.args[1]!.length).toBeLessThanOrEqual(4000);
  });

  test("preserves explicit compact env, autocompact CLI, disabled accounting and missing metadata", () => {
    for (const result of [
      build([], { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600000" }),
      build(["--autocompact", "400k"]), build(["--autocompact=400k"]),
      build([], {}, windows, cfg({ claudeCode: { autoContext: false } })),
      build([], {}, windows, cfg({ claudeCode: { contextAccounting: "200k" } })),
      build([], {}, windows, cfg({ claudeCode: { maxContextTokens: 500_000 } })),
      build([], {}, {}), build([], {}, { huge: 1_000_000, invalid: Number.NaN, tiny: 50_000 }),
    ]) {
      expect(result.args).not.toContain("--settings");
      expect(result.env).toEqual(env);
    }
  });

  test("repeated settings and option values retain native client semantics", () => {
    for (const args of [
      ["--settings", '{"env":{"EXAMPLE":"discarded"}}', "--settings", '{"theme":"dark"}'],
      ["--append-system-prompt", "--settings", "{}"],
    ]) {
      expect(build(args)).toEqual({ args, env });
    }
  });

  test("explicit settings are forwarded unchanged and flags after the delimiter stay positional", () => {
    for (const args of [["--settings", '{"autoCompactWindow":350000}'], ["--settings={\"theme\":\"dark\"}"]]) {
      expect(build(args)).toEqual({ args, env });
    }
    const positional = ["--", "--settings", "literal prompt"];
    expect(build(positional).args.slice(-3)).toEqual(positional);
    expect(settings(build(positional).args).modelSettings["mock/mid"].autoCompactWindow).toBe(497_800);
  });

  test.each([
    [["remote-control", "--help"]],
    [["rc", "--help"]],
    [["bridge", "--help"]],
    [["remote", "--help"]],
    [["sync", "--help"]],
    [["--verbose", "remote-control", "--help"]],
    [["--model", "mock/mid", "remote-control", "--help"]],
    [["--", "remote-control", "--help"]],
    [["-nfixture", "remote-control", "--help"]],
    [["--name", "-x", "remote-control", "--help"]],
    [["--debug-to-stderr", "remote-control", "--help"]],
    [["--model=mock/mid", "rc", "--help"]],
    [["--verbose", "bridge"]],
    [["--debug", "hooks", "--verbose", "bridge", "--help"]],
    [["--append-system-prompt", "rc", "remote", "--help"]],
    [["--settings", "{}", "remote-control", "--help"]],
    [["--remote-control", "rc"]],
    [["--print", "remote-control"]],
    [["--verbose", "-p", "rc"]],
    [["--model", "remote-control"]],
    [["--model", "rc"]],
    [["--append-system-prompt", "rc"]],
    [["--debug", "rc"]],
    [["--tools", "Read", "rc"]],
    [["--verbose", "explain", "remote-control"]],
  ])("preserves argv and env when a Remote Control token appears in %j", args => {
    const original = { args: [...args], env: { ...env } };
    const result = build(args);
    expect(result).toEqual(original);
    expect(result.args).toBe(args);
    expect(result.env).toBe(env);
  });

  test.each([
    [[]],
    [["--print", "hello"]],
    [["--verbose", "-p", "hello"]],
    [["--remote-control"]],
    [["--remote-control", "fixture"]],
    [["--remote-control=rc"]],
    [["--verbose", "explain remote-control"]],
  ])("still injects session settings for %j", args => {
    const result = build(args);
    expect(settings(result.args).modelSettings["mock/mid"].autoCompactWindow).toBe(497_800);
    expect(result.args.slice(2)).toEqual(args);
    expect(result.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  test("injected options precede variadic client options and the positional prompt", () => {
    const input = ["--mcp-config", '{"mcpServers":{}}', "/context"];
    const result = build(input);
    expect(result.args.slice(0, 1)).toEqual(["--settings"]);
    expect(result.args.slice(2)).toEqual(input);
  });

  test("settings files and invalid settings remain the client's responsibility", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-compact-settings-"));
    try {
      const path = join(dir, "settings.json");
      const text = '{"modelSettings":{"mock/mid":{"autoCompactWindow":420000}},"env":{"OTHER":"value"}}';
      writeFileSync(path, text);
      expect(build(["--settings", path])).toEqual({ args: ["--settings", path], env });
      for (const input of ["{", "[]", join(dir, "missing.json")]) {
        const result = build(["--settings", input]);
        expect(result.args).toEqual(["--settings", input]);
        expect(result.env).toEqual(env);
      }
    } finally { removeTreeWithRetry(dir); }
  });
});

describe("ocx claude proxy liveness", () => {
  test("retries the initial liveness probe before spawning a proxy", async () => {
    const seen: (number | undefined)[] = [];
    const findLiveProxy = async (io?: LivenessIo): Promise<LiveProxy> => {
      seen.push(io?.attempts);
      // retry semantics are covered by tests/server/proxy-liveness.test.ts:102-119; this pins that the launcher hands the stop-path budget down.
      return { pid: 4242, port: 10100, source: "runtime" };
    };

    expect(await ensureProxyForClaude({ findLiveProxy })).toBe(10100);
    expect(seen).toEqual([3]);
  });
});

describe("ocx claude native fallback", () => {
  test("owned applied and stale proxy settings bypass the intercept", () => {
    const owned = { HTTPS_PROXY: "http://opencodex:t@127.0.0.1:10200", NODE_EXTRA_CA_CERTS: "/tmp/owned-ca.pem" };
    for (const kind of ["applied", "stale"] as const) {
      const env = buildNativeClaudeEnv(cfg(), { HTTPS_PROXY: owned.HTTPS_PROXY,
        NODE_EXTRA_CA_CERTS: owned.NODE_EXTRA_CA_CERTS }, { ownedInterceptSettings: { kind, env: owned } });
      expect(env.NO_PROXY).toBe("*");
      expect(env.no_proxy).toBe("*");
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
      const foreignCa = buildNativeClaudeEnv(cfg(), { HTTPS_PROXY: owned.HTTPS_PROXY,
        NODE_EXTRA_CA_CERTS: "/tmp/foreign-ca.pem" }, { ownedInterceptSettings: { kind, env: owned } });
      expect(foreignCa.NODE_EXTRA_CA_CERTS).toBe("/tmp/foreign-ca.pem");
    }
    const noInheritedProxy = buildNativeClaudeEnv(cfg(), { ALL_PROXY: "http://corp:3128" },
      { ownedInterceptSettings: { kind: "applied", env: owned } });
    expect(noInheritedProxy).toMatchObject({ NO_PROXY: "*", no_proxy: "*", ALL_PROXY: "http://corp:3128" });
  });

  test("foreign inherited proxy preserves env and warns exactly once", () => {
    const owned = { HTTPS_PROXY: "http://opencodex:t@127.0.0.1:10200", NODE_EXTRA_CA_CERTS: "/tmp/owned-ca.pem" };
    for (const name of ["HTTPS_PROXY", "https_proxy"] as const) {
      const warnings: string[] = [];
      const base = { [name]: "http://corp:3128", NO_PROXY: "localhost",
        NODE_EXTRA_CA_CERTS: owned.NODE_EXTRA_CA_CERTS };
      const env = buildNativeClaudeEnv(cfg(), base, { ownedInterceptSettings: { kind: "applied", env: owned },
        warn: line => warnings.push(line) });
      expect(env[name]).toBe("http://corp:3128");
      expect(env.NO_PROXY).toBe("localhost");
      expect(env.no_proxy).toBeUndefined();
      expect(env.NODE_EXTRA_CA_CERTS).toBe(owned.NODE_EXTRA_CA_CERTS);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Turn Desktop/CLI first-party off");
    }
  });

  test("absent, foreign, unreadable and CA-only stale settings leave inherited proxies alone", () => {
    const states = [{ kind: "absent" }, { kind: "foreign", env: { HTTPS_PROXY: "http://corp:3128" } },
      { kind: "unreadable", path: "/settings.json" },
      { kind: "stale", env: { NODE_EXTRA_CA_CERTS: "/tmp/owned-ca.pem" } }] as const;
    for (const state of states) {
      const warnings: string[] = [];
      const env = buildNativeClaudeEnv(cfg(), { ALL_PROXY: "http://corp:3128",
        NODE_EXTRA_CA_CERTS: "/tmp/owned-ca.pem" },
        { ownedInterceptSettings: state, warn: line => warnings.push(line) });
      expect(env.ALL_PROXY).toBe("http://corp:3128");
      expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/owned-ca.pem");
      expect(env.NO_PROXY).toBeUndefined();
      expect(env.no_proxy).toBeUndefined();
      expect(warnings).toEqual([]);
    }
    const noSettings = buildNativeClaudeEnv(cfg(), { HTTPS_PROXY: "http://corp:3128",
      NODE_EXTRA_CA_CERTS: "/tmp/corp-ca.pem" });
    expect(noSettings.HTTPS_PROXY).toBe("http://corp:3128");
    expect(noSettings.NODE_EXTRA_CA_CERTS).toBe("/tmp/corp-ca.pem");
    expect(noSettings.NO_PROXY).toBeUndefined();
  });
  test("routes unless configured or live Claude routing is explicitly disabled", () => {
    expect(claudeLaunchPlan(true, true)).toEqual({ kind: "routed" });
    expect(claudeLaunchPlan(true, undefined)).toEqual({ kind: "routed" });
    expect(claudeLaunchPlan(false, true)).toMatchObject({ kind: "native" });
    expect(claudeLaunchPlan(true, false)).toMatchObject({ kind: "native" });
  });

  test("rejects an invalid connected client before configuration-disabled fallback", () => {
    expect(claudeLaunchPreflight(false, { kind: "invalid", reason: "bad client state" }))
      .toEqual({ kind: "error", message: "Client state is invalid: bad client state" });
    expect(claudeLaunchPreflight(false, {
      kind: "connected",
      value: {
        serverUrl: "https://hub.example.test",
        apiKeyId: "remote",
        tokenFingerprint: "expected",
        selectedClients: ["claude"],
      },
    }, { kind: "present", token: "secret", fingerprint: "changed" }))
      .toEqual({ kind: "error", message: "Connected service token ownership changed." });
  });

  test("removes proxy-owned state while preserving user credentials and native model ids", () => {
    const config = cfg({
      apiKeys: [{ id: "local", name: "local", key: "ocx_data_local_key", createdAt: "2026-01-01" }],
      providers: { mock: { adapter: "openai-chat", baseUrl: "http://x/v1" } },
    });
    const env = buildNativeClaudeEnv(config, {
      PATH: "/usr/bin",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:10100",
      ANTHROPIC_AUTH_TOKEN: "ocx_data_local_key",
      ANTHROPIC_API_KEY: "sk-ant-user-key",
      ANTHROPIC_MODEL: "claude-ocx-mock--model",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "mock/model",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet",
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "829800",
    }, {
      preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"],
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-user-key");
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("sonnet");
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY).toBeUndefined();
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  test("drops the picker label opencodex paired with a stripped alias slot, never a user label (#6926)", () => {
    const env = buildNativeClaudeEnv(cfg(), {
      ANTHROPIC_DEFAULT_OPUS_MODEL: "ocx-claude-native--gpt-6.1-sol",
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "gpt-6.1-sol (native)",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "ocx-claude-native--gpt-6-luna",
      ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: "My helper",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "Sonnet (mine)",
    }, { preBunAnthropicSlots: [] });
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe("My helper");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5-5");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBe("Sonnet (mine)");
  });

  test("preserves an unrelated gateway, its user credential, and its host-managed guard", () => {
    for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:10100"]) {
      const env = buildNativeClaudeEnv(cfg({ port: 10100 }), {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: "sk-ant-user-key",
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      }, {
        preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"],
      });

      expect(env.ANTHROPIC_BASE_URL).toBe(baseUrl);
      expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-user-key");
      expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    }
  });

  test("keeps unrelated slash model ids and recognizes configured provider routes", () => {
    expect(isProxyOnlyModelId("mock/model", ["mock"])).toBe(true);
    expect(isProxyOnlyModelId("claude-ocx2-abcd")).toBe(true);
    expect(isProxyOnlyModelId("ocx-claude-mock--model")).toBe(true);
    expect(isProxyOnlyModelId("ocx-claude2-openrouter--a~sb[1m]")).toBe(true);
    expect(isProxyOnlyModelId("arn:aws:bedrock:region:acct:inference-profile/us.anthropic.model", ["mock"])).toBe(false);
    expect(isProxyOnlyModelId("claude-opus-5")).toBe(false);
    expect(isProxyOnlyModelId("claude-fable-5-p000[1m]")).toBe(true);
    expect(isProxyOnlyModelId("claude-opus-4-8-p000")).toBe(true);
    expect(isProxyOnlyModelId("claude-fable-5")).toBe(false);
    for (const alias of ["claude-fable-5-p000", "claude-opus-4-8-p000", "claude-opus-4-8-abc"]) {
      expect(isProxyOnlyModelId(`${alias}--fast`)).toBe(true);
      expect(isProxyOnlyModelId(`${alias}--fast[1m]`)).toBe(true);
      expect(nativeModelOverride(`${alias}--fast[1m]`, "opus", []))
        .toMatchObject({ flag: ["--model", "opus"] });
      const env = buildNativeClaudeEnv(cfg(), {
        ANTHROPIC_MODEL: `${alias}--fast`,
        ANTHROPIC_DEFAULT_FABLE_MODEL: `${alias}--fast[1m]`,
      });
      expect(env.ANTHROPIC_MODEL).toBeUndefined();
      expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
    }
    expect(isProxyOnlyModelId("claude-fable-5--fast")).toBe(false);
  });

  test("overrides a persisted proxy model only with a configured native model", () => {
    expect(nativeModelOverride("claude-ocx2-abcd", "opus", [], ["mock"]))
      .toMatchObject({ flag: ["--model", "opus"] });
    expect(nativeModelOverride("claude-ocx2-abcd", "mock/model", [], ["mock"]).flag).toBeUndefined();
    expect(nativeModelOverride("claude-ocx2-abcd", "opus", ["--model", "sonnet"], ["mock"]))
      .toEqual({});
  });

  test("genuine Anthropic IDs are not replaced or stripped when they resemble profile aliases", () => {
    try {
      for (const id of ["claude-fable-5-p000", "claude-opus-4-8-p000"]) {
        buildDesktop3pRegistry([], [{ provider: "anthropic", id }]);
        expect(isProxyOnlyModelId(id)).toBe(false);
        expect(nativeModelOverride(id, "opus", [])).toEqual({});
        expect(buildNativeClaudeEnv(cfg(), { ANTHROPIC_MODEL: `${id}[1m]` }).ANTHROPIC_MODEL).toBe(`${id}[1m]`);
        buildDesktop3pRegistry([], []);
        const configured = cfg({
          providers: { anthropic: { adapter: "anthropic", models: [`${id}--fast`] } },
          claudeCode: { desktopProfile: {
            version: 1, assignments: { [`anthropic/${id}`]: { family: "opus", alias: id } },
            defaults: { opus: `anthropic/${id}`, fable: null, sonnet: null, haiku: null },
          } },
        });
        const env = buildNativeClaudeEnv(configured, {
          ANTHROPIC_MODEL: id, ANTHROPIC_DEFAULT_FABLE_MODEL: `${id}--fast[1m]`,
        });
        expect(env.ANTHROPIC_MODEL).toBe(id);
        expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe(`${id}--fast[1m]`);
        configured.providers.anthropic!.models = undefined;
        configured.providers.anthropic!.selectedModels = [`${id}--fast`];
        expect(buildNativeClaudeEnv(configured, { ANTHROPIC_MODEL: `${id}--fast` }).ANTHROPIC_MODEL)
          .toBe(`${id}--fast`);
        configured.providers.anthropic!.selectedModels = undefined;
        configured.providers.anthropic!.retainModels = [`${id}--fast`];
        expect(buildNativeClaudeEnv(configured, { ANTHROPIC_MODEL: `${id}--fast[1m]` }).ANTHROPIC_MODEL)
          .toBe(`${id}--fast[1m]`);
        const retainedOnly = cfg({ providers: { anthropic: { adapter: "anthropic", retainModels: [id] } } });
        expect(buildNativeClaudeEnv(retainedOnly, { ANTHROPIC_MODEL: `${id}[1m]` }).ANTHROPIC_MODEL)
          .toBe(`${id}[1m]`);
        expect(nativeModelOverride(id, "opus", [], ["anthropic"], [id])).toEqual({});
        // The same spelling without genuine-model evidence is still proxy-only.
        expect(isProxyOnlyModelId(id)).toBe(true);
      }
    } finally { buildDesktop3pRegistry([], []); }
  });

  test("an active synthetic binding takes priority over stale genuine-model declarations", () => {
    const id = "claude-fable-5-p000";
    const profile = { version: 1 as const,
      assignments: { "mock/model": { family: "opus" as const, alias: "claude-opus-4-8-20260101" } },
      defaults: { opus: "mock/model", fable: null, sonnet: null, haiku: null },
    };
    try {
      buildDesktop3pRegistry([], [{ provider: "mock", id: "model" }], profile);
      expect(isProxyOnlyModelId(id, [], [id])).toBe(true);
      expect(isProxyOnlyModelId(`${id}--fast[1m]`, [], [`${id}--fast`])).toBe(true);
      expect(nativeModelOverride(id, "opus", [], [], [id])).toMatchObject({ flag: ["--model", "opus"] });
    } finally { buildDesktop3pRegistry([], []); }
  });

  test("cold native launch sheds profile bindings despite stale Anthropic catalog seeds", () => {
    buildDesktop3pRegistry([], []);
    const configured = cfg({
      providers: { anthropic: { adapter: "anthropic", retainModels: ["claude-fable-5-p000--fast"],
        models: ["claude-fable-5-p000"], selectedModels: ["claude-opus-4-8-p000"] } },
      claudeCode: { desktopProfile: { version: 1,
        assignments: { "mock/model": { family: "opus", alias: "claude-opus-4-8-20260101" } },
        defaults: { opus: "mock/model", fable: null, sonnet: null, haiku: null },
      } },
    });
    const env = buildNativeClaudeEnv(configured, {
      ANTHROPIC_MODEL: "claude-fable-5-p000",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-p000--fast[1m]",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-8-p000",
    });
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
  });

  test("cold native launch keeps a genuine alias-shaped Anthropic defaultModel", () => {
    buildDesktop3pRegistry([], []);
    const id = "claude-fable-5-p000";
    const configured = cfg({
      providers: { anthropic: { adapter: "anthropic", liveModels: false, defaultModel: id } },
    });
    const env = buildNativeClaudeEnv(configured, {
      ANTHROPIC_MODEL: id, ANTHROPIC_DEFAULT_FABLE_MODEL: `${id}[1m]`,
    });
    expect(env.ANTHROPIC_MODEL).toBe(id);
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe(`${id}[1m]`);
    expect(nativeModelOverride(id, "opus", [], Object.keys(configured.providers), nativeClaudeModelIds(configured)))
      .toEqual({});

    // An active synthetic binding still outranks the stale default declaration.
    configured.claudeCode = { desktopProfile: { version: 1,
      assignments: { "mock/model": { family: "opus", alias: "claude-opus-4-8-20260101" } },
      defaults: { opus: "mock/model", fable: null, sonnet: null, haiku: null },
    } };
    const bound = buildNativeClaudeEnv(configured, { ANTHROPIC_MODEL: id });
    expect(bound.ANTHROPIC_MODEL).toBeUndefined();
    expect(nativeModelOverride(id, "opus", [], Object.keys(configured.providers), nativeClaudeModelIds(configured)))
      .toMatchObject({ flag: ["--model", "opus"] });
  });

  test("cold native launch sheds a legacy Desktop alias despite a stale Anthropic declaration", () => {
    buildDesktop3pRegistry([], []);
    const id = legacyDesktop3pAlias("mock", "model");
    const configured = cfg({
      providers: { anthropic: { adapter: "anthropic", defaultModel: id } },
      claudeCode: { desktopProfile: { version: 1,
        assignments: { "mock/model": { family: "opus", alias: "claude-opus-4-8-20260101" } },
        defaults: { opus: "mock/model", fable: null, sonnet: null, haiku: null },
      } },
    });

    expect(nativeClaudeModelIds(configured)).not.toContain(id);
    expect(buildNativeClaudeEnv(configured, { ANTHROPIC_MODEL: id }).ANTHROPIC_MODEL).toBeUndefined();
    expect(nativeModelOverride(id, "opus", [], Object.keys(configured.providers), nativeClaudeModelIds(configured)))
      .toMatchObject({ flag: ["--model", "opus"] });
  });

  test("a connected client's window map keeps legacy claude-ocx selectors next to the current ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-claude-connected-catalog-"));
    try {
      const path = join(dir, "catalog.json");
      writeFileSync(path, JSON.stringify({ models: [
        { slug: "cursor/gpt-5.6-luna", context_window: 1_000_000 },
        { slug: "gpt-5.6-sol", context_window: 272_000 },
      ] }));
      const windows = readConnectedClaudeContextWindows(path);
      expect(windows["ocx-claude-cursor--gpt-5.6-luna"]).toBe(1_000_000);
      expect(windows["claude-ocx-cursor--gpt-5.6-luna"]).toBe(1_000_000);
      expect(windows["ocx-claude-native--gpt-5.6-sol"]).toBe(272_000);
      expect(windows["claude-ocx-native--gpt-5.6-sol"]).toBe(272_000);
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("readConnectedClaudeContextWindows reads omittedContextWindows from an adjusted catalog (#10035)", async () => {
    const { adjustCatalogForCodex } = await import("../../src/client/catalog-adjustment");
    const { desktop3pAlias } = await import("../../src/claude/desktop-3p");
    const dir = mkdtempSync(join(tmpdir(), "ocx-claude-omitted-ctx-"));
    try {
      const hubCatalog = JSON.stringify({
        models: [
          { slug: "vendor/keep", supported_reasoning_levels: [{ effort: "low", description: "low" }], context_window: 128_000 },
          { slug: "vendor/new", supported_reasoning_levels: [{ effort: "future", description: "future" }], context_window: 1_000_000 },
          { slug: "openrouter/org/nested", supported_reasoning_levels: [{ effort: "future", description: "future" }], context_window: 500_000 },
          { slug: "gpt-future-native", supported_reasoning_levels: [{ effort: "future", description: "future" }], context_window: 400_000 },
        ],
      });
      const adjusted = adjustCatalogForCodex(hubCatalog, new Set(["low", "medium", "high", "xhigh"]), "0.137.0");
      expect(adjusted).toBeDefined();
      const parsed = JSON.parse(adjusted!.body);
      // Add an invalid window and a conflicting entry for a present model to verify precedence & validation.
      parsed.opencodex_adjusted.omittedContextWindows["vendor/keep"] = 999_999;
      parsed.opencodex_adjusted.omittedContextWindows["vendor/bad"] = -1;
      const path = join(dir, "catalog.json");
      writeFileSync(path, JSON.stringify(parsed));

      const windows = readConnectedClaudeContextWindows(path);
      // Present model wins over any omittedContextWindows entry.
      expect(windows["vendor/keep"]).toBe(128_000);
      expect(windows["ocx-claude-vendor--keep"]).toBe(128_000);
      // Omitted routed model gets slug + current/legacy route aliases + desktop3p alias.
      expect(windows["vendor/new"]).toBe(1_000_000);
      expect(windows["ocx-claude-vendor--new"]).toBe(1_000_000);
      expect(windows["claude-ocx-vendor--new"]).toBe(1_000_000);
      expect(windows[desktop3pAlias("vendor", "new")]).toBe(1_000_000);
      // Omitted routed model with slash in model id gets v2 escaped aliases + desktop3p alias.
      expect(windows["openrouter/org/nested"]).toBe(500_000);
      expect(windows["ocx-claude2-openrouter--org~snested"]).toBe(500_000);
      expect(windows["claude-ocx2-openrouter--org~snested"]).toBe(500_000);
      expect(windows[desktop3pAlias("openrouter", "org/nested")]).toBe(500_000);
      // Omitted native model gets slug + current/legacy native aliases + desktop3p alias.
      expect(windows["gpt-future-native"]).toBe(400_000);
      expect(windows["ocx-claude-native--gpt-future-native"]).toBe(400_000);
      expect(windows["claude-ocx-native--gpt-future-native"]).toBe(400_000);
      expect(windows[desktop3pAlias("native", "gpt-future-native")]).toBe(400_000);
      // Invalid window is ignored.
      expect(windows["vendor/bad"]).toBeUndefined();
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("a saved current ocx-claude selector also falls back to the configured native model", () => {
    expect(nativeModelOverride("ocx-claude-mock--model", "opus", [], ["mock"]))
      .toMatchObject({ flag: ["--model", "opus"] });
    expect(nativeModelOverride("ocx-claude2-openrouter--a~sb", "opus", [], ["mock"]))
      .toMatchObject({ flag: ["--model", "opus"] });
  });

  test("preserves the root opt-in on native fallback", () => {
    const env = buildNativeClaudeEnv(cfg(), {}, { allowRootSkipPermissions: true });
    expect(env.IS_SANDBOX).toBe("1");
  });

  // A corrupt settings.json used to be indistinguishable from an absent one, so the
  // "saved model requires the proxy" warning vanished exactly when the file was broken.
  test("an absent picker settings file is silent, a corrupt one warns and names the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-claude-picker-"));
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...parts: unknown[]) => { warnings.push(parts.join(" ")); };
    try {
      expect(readPickerDefaultModel(dir)).toBeNull();
      expect(warnings).toEqual([]);

      writeFileSync(join(dir, "settings.json"), '{"model": "claude-ocx2-abcd"');
      expect(readPickerDefaultModel(dir)).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(join(dir, "settings.json"));
      expect(warnings[0]).not.toContain("claude-ocx2-abcd");

      writeFileSync(join(dir, "settings.json"), '{"model": "claude-ocx2-abcd"}');
      expect(readPickerDefaultModel(dir)).toBe("claude-ocx2-abcd");
      expect(warnings).toHaveLength(1);
    } finally {
      console.warn = realWarn;
      removeTreeWithRetry(dir);
    }
  });
});

describe("ocx claude env assembly", () => {
  test("connected target injects only the hub base and client admission token", () => {
    const env = buildClaudeEnv(cfg(), {
      baseUrl: "https://hub.example.test",
      admissionToken: "ocx_data_connected",
    }, {}, {}, AUTH_PRESENT);
    expect(env.ANTHROPIC_BASE_URL).toBe("https://hub.example.test");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ocx_data_connected");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
  });

  test("a connected target keeps its admission token even when the local env reads as subscription", () => {
    // #3148 resolves the auth mode before adding proxy-owned credentials, which is right for
    // an ordinary launch. A connected launch is different: the caller already named a hub and
    // supplied the client admission token for it, so a machine whose own environment looks
    // like a Claude subscription must not strip the credential the launch was built with.
    const env = buildClaudeEnv(cfg(), {
      baseUrl: "https://hub.example.test",
      admissionToken: "ocx_data_connected",
    }, {}, {}, AUTH_PRESENT);
    expect(env.ANTHROPIC_BASE_URL).toBe("https://hub.example.test");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ocx_data_connected");
  });

  test("user-owned connected destination wins and cannot receive the hub token", () => {
    const env = buildClaudeEnv(cfg(), {
      baseUrl: "https://hub.example.test",
      admissionToken: "ocx_data_connected",
    }, {
      ANTHROPIC_BASE_URL: "https://user-gateway.example.test",
      ANTHROPIC_AUTH_TOKEN: "ocx_data_connected",
    }, {}, {
      ...AUTH_PRESENT,
      preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("https://user-gateway.example.test");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  test("root skip-permissions bypass requires both the explicit flag and uid 0", () => {
    expect(shouldAllowRootSkipPermissions(["--dangerously-skip-permissions"], () => 0)).toBe(true);
    expect(shouldAllowRootSkipPermissions([], () => 0)).toBe(false);
    expect(shouldAllowRootSkipPermissions(["--dangerously-skip-permissions"], () => 1000)).toBe(false);
    expect(shouldAllowRootSkipPermissions(["--dangerously-skip-permissions"], null)).toBe(false);
  });

  test("root skip-permissions opt-in marks only that launch as sandboxed", () => {
    const bypass = buildClaudeEnv(cfg(), 10100, {}, {}, {
      ...AUTH_PRESENT,
      allowRootSkipPermissions: true,
    });
    expect(bypass.IS_SANDBOX).toBe("1");

    const ordinary = buildClaudeEnv(cfg(), 10100, {}, {}, AUTH_PRESENT);
    expect(ordinary.IS_SANDBOX).toBeUndefined();
  });

  test("an explicit user sandbox value wins over the root skip-permissions opt-in", () => {
    const env = buildClaudeEnv(cfg(), 10100, { IS_SANDBOX: "0" }, {}, {
      ...AUTH_PRESENT,
      allowRootSkipPermissions: true,
    });
    expect(env.IS_SANDBOX).toBe("0");
    expect(rootSkipPermissionsNotice(env)).toContain("preserving user IS_SANDBOX=0");
    expect(rootSkipPermissionsNotice(env)).toContain("root guard remains in control");
  });

  test("the unsafe root bypass notice discloses that no OS sandbox was created", () => {
    const notice = rootSkipPermissionsNotice({ IS_SANDBOX: "1" });
    expect(notice).toContain("set IS_SANDBOX=1");
    expect(notice).toContain("did not create an OS sandbox");
  });

  test("injects base URL, discovery flag and model slots — NO auth token by default (subscription mode)", () => {
    const env = buildClaudeEnv(cfg({
      claudeCode: { model: "claude-ocx-gemini--gemini-3-pro", smallFastModel: "gemini/gemini-3-flash" },
    }), 10123, {}, {}, AUTH_PRESENT);
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10123");
    // Setting ANTHROPIC_AUTH_TOKEN disables claude.ai connectors and kills subscription
    // OAuth — the launcher must leave it unset on an open loopback proxy.
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY).toBe("1");
    // A legacy configured slot leaves in the current spelling (same route, real window).
    expect(env.ANTHROPIC_MODEL).toBe("ocx-claude-gemini--gemini-3-pro");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("gemini/gemini-3-flash");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("gemini/gemini-3-flash");
    // Never both token vars (Claude Code auth-conflict warning, 003 E1).
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    // Do NOT set _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL — it disables gateway model discovery.
    expect(env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBeUndefined();
  });

  test("an exported tier model wins over the native [1m] default (#5755)", () => {
    const env = buildClaudeEnv(cfg(), 10100, { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5" }, buildClaudeContextWindows([], [], undefined, {}), AUTH_PRESENT);
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5-5[1m]");
    // Claude Code names its own first-party ids; only an alias slot gets a label.
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBeUndefined();
  });

  test.each([
    ["2.1.280", "claude-fable-5-1[1m]"],
    ["2.1.290", "claude-fable-5-2[1m]"],
    [null, "claude-fable-5-1[1m]"],
  ])("the launcher fills Fable for Claude Code %s", (claudeCodeVersion, expected) => {
    const windows = buildClaudeContextWindows([], [], undefined, {});
    const deps = { ...AUTH_PRESENT, claudeCodeVersion };
    expect(buildClaudeEnv(cfg(), 10100, {}, windows, deps).ANTHROPIC_DEFAULT_FABLE_MODEL).toBe(expected);
  });

  test("an alias tier slot this launch writes carries its /model label (#6926)", () => {
    const config = cfg({ claudeCode: { tierModels: { opus: "ocx-claude-native--gpt-6.1-sol", haiku: "claude-ocx-cursor--gpt-5.6-luna" } } });
    const env = buildClaudeEnv(config, 10100, {}, {}, AUTH_PRESENT);
    // The alias stays the submitted id; only the label is added.
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("ocx-claude-native--gpt-6.1-sol");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe("gpt-6.1-sol (native)");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("ocx-claude-cursor--gpt-5.6-luna");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe("gpt-5.6-luna (cursor)");
    // ANTHROPIC_SMALL_FAST_MODEL has no label variable in Claude Code.
    expect(env.ANTHROPIC_SMALL_FAST_MODEL_NAME).toBeUndefined();

    // A slot the user exported is theirs: no label is paired with a value opencodex did not write.
    const userSlot = buildClaudeEnv(config, 10100, { ANTHROPIC_DEFAULT_OPUS_MODEL: "ocx-claude-cursor--other" }, {}, AUTH_PRESENT);
    expect(userSlot.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("ocx-claude-cursor--other");
    expect(userSlot.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBeUndefined();

    // A label the user exported wins over the generated one.
    const userLabel = buildClaudeEnv(config, 10100, { ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "Sol" }, {}, AUTH_PRESENT);
    expect(userLabel.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("ocx-claude-native--gpt-6.1-sol");
    expect(userLabel.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe("Sol");
  });

  test("configured API key becomes the auth token (admission required)", () => {
    const env = buildClaudeEnv(cfg({
      apiKeys: [{ id: "1", name: "main", key: "sk-ocx-123", createdAt: "2026-01-01" }],
      claudeCode: { authMode: "proxy" },
    }), 10100, {});
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("sk-ocx-123");
  });

  test("subscription mode keeps configured proxy keys out of Claude auth", () => {
    const env = buildClaudeEnv(cfg({
      apiKeys: [{ id: "1", name: "main", key: "sk-ocx-123", createdAt: "2026-01-01" }],
      claudeCode: { authMode: "subscription" },
    }), 10100, {}, {}, AUTH_PRESENT);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
  });

  test("subscription mode removes an inherited proxy admission token", () => {
    const env = buildClaudeEnv(cfg({
      apiKeys: [{ id: "1", name: "main", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01" }],
      claudeCode: { authMode: "subscription" },
    }), 10100, {
      ANTHROPIC_AUTH_TOKEN: "ocx_data_this_proxy_key",
    }, {}, {
      ...AUTH_PRESENT,
      preBunAnthropicSlots: ["ANTHROPIC_AUTH_TOKEN"],
    });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
  });

  // Host-managed routing guard (devlog 260720_claude_authmode_persist/020):
  // defends the spawn env against leftover cc-switch/CCR settings.json env hijack.
  test("subscription mode leaves the host-managed auth assertion unset", () => {
    const env = buildClaudeEnv(cfg({ claudeCode: {} }), 10100, {}, {}, AUTH_PRESENT);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
  });

  test("proxy-owned authentication sets CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1", () => {
    const proxy = buildClaudeEnv(cfg({ claudeCode: { authMode: "proxy" } }), 10100, {});
    expect(proxy.ANTHROPIC_AUTH_TOKEN).toBe("opencodex-proxy");
    expect(proxy.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");

    const admission = buildClaudeEnv(cfg({
      apiKeys: [{ id: "1", name: "main", key: "sk-ocx-123", createdAt: "2026-01-01" }],
      claudeCode: { authMode: "proxy" },
    }), 10100, {});
    expect(admission.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
  });

  test("a user pre-export of the host-managed flag wins (opt-out preserved)", () => {
    const env = buildClaudeEnv(cfg({ claudeCode: {} }), 10100, {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "0",
    }, {}, AUTH_PRESENT);
    // isEnvTruthy("0") is false inside Claude Code, so "0" disables the strip.
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("0");
  });

  test("model-slot injection is independent of the host-managed flag", () => {
    // With no configured model, the flag rides along but no model slots appear —
    // the intentional contract: settings.env slots are stripped by Claude Code,
    // so users migrate to config model or the top-level settings "model" field.
    const env = buildClaudeEnv(cfg({ claudeCode: {} }), 10100, {}, {}, AUTH_PRESENT);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
    // And with a configured model both coexist.
    const withModel = buildClaudeEnv(cfg({ claudeCode: { model: "mock/test-model" } }), 10100, {}, {}, AUTH_PRESENT);
    expect(withModel.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(withModel.ANTHROPIC_MODEL).toBe("mock/test-model");
  });

  test("lever env defaults OFF: no effort forcing, no context override (devlog 136 B6)", () => {
    const env = buildClaudeEnv(cfg({ claudeCode: {} }), 10100, {});
    expect(env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT).toBeUndefined();
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(env.DISABLE_COMPACT).toBeUndefined();
    // Auto-context IS on by default (devlog 020). The window now matches the auto-compaction
    // limit the Codex catalog ships for the same native rows (829,800 under a 922,000 window),
    // so one model does not compact at two different points depending on the client.
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("829800");
  });

  test("opt-in levers: maxContextTokens sets the window without disabling compact", () => {
    const env = buildClaudeEnv(cfg({
      claudeCode: { alwaysEnableEffort: true, maxContextTokens: 1_000_000 },
    }), 10100, {});
    expect(env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT).toBe("1");
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("1000000");
    // Current ocx-claude ids do not start with claude-, so Claude Code honors
    // the window without DISABLE_COMPACT. Do not inject it.
    expect(env.DISABLE_COMPACT).toBeUndefined();
    // maxContextTokens still disables the auto-compact window env.
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  test("user-exported lever values win over config levers", () => {
    const env = buildClaudeEnv(cfg({
      claudeCode: { alwaysEnableEffort: true, maxContextTokens: 1_000_000 },
    }), 10100, {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "500000",
      DISABLE_COMPACT: "0",
      CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: "0",
    });
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("500000");
    expect(env.DISABLE_COMPACT).toBe("0");
    expect(env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT).toBe("0");
  });

  test("maxContextTokens outside the compact window range never produces a compact lever", () => {
    for (const value of [50_000, 2_000_000]) {
      const env = buildClaudeEnv(cfg({ claudeCode: { maxContextTokens: value } }), 10100, {});
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(value));
      expect(env.DISABLE_COMPACT).toBeUndefined();
      expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    }
  });

  test("invalid maxContextTokens values inject nothing", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const env = buildClaudeEnv(cfg({ claudeCode: { maxContextTokens: bad } }), 10100, {});
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
      expect(env.DISABLE_COMPACT).toBeUndefined();
    }
  });

  test("tier slots inject ANTHROPIC_DEFAULT_*_MODEL with [1m] auto-marking (devlog 260712 B2)", () => {
    const windows = { "cursor/gpt-5.6-luna": 1_000_000, "mock/small": 128_000 };
    const env = buildClaudeEnv(cfg({
      claudeCode: {
        model: "cursor/gpt-5.6-luna",
        smallFastModel: "mock/small",
        tierModels: { opus: "cursor/gpt-5.6-luna", sonnet: "mock/small", fable: "cursor/gpt-5.6-luna[1m]" },
      },
    }), 10100, {}, windows);
    expect(env.ANTHROPIC_MODEL).toBe("cursor/gpt-5.6-luna[1m]");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("cursor/gpt-5.6-luna[1m]");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("mock/small");
    // already-marked value passes through unchanged (no double suffix).
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("cursor/gpt-5.6-luna[1m]");
    // effective-haiku feeds both variables.
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("mock/small");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("mock/small");
  });

  test("user-exported tier slots win over config tier slots", () => {
    const env = buildClaudeEnv(cfg({
      claudeCode: { tierModels: { opus: "cursor/gpt-5.6-luna" } },
    }), 10100, { ANTHROPIC_DEFAULT_OPUS_MODEL: "my-own" }, { "cursor/gpt-5.6-luna": 1_000_000 });
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("my-own");
  });

  test("no context map -> no [1m] marking (conservative fallback)", () => {
    const env = buildClaudeEnv(cfg({ claudeCode: { model: "cursor/gpt-5.6-luna" } }), 10100, {});
    expect(env.ANTHROPIC_MODEL).toBe("cursor/gpt-5.6-luna");
  });

  test("auto-context: a slot wide enough for the compact window gets [1m], and the window rides along (devlog 020)", () => {
    // The fixture has to clear the default compact window (829,800) — marking a model that
    // cannot host it is the #854 defect the predicate exists to prevent.
    const windows = { "mock/big": 900_000, "mock/small": 128_000 };
    const env = buildClaudeEnv(cfg({
      claudeCode: { model: "mock/big", smallFastModel: "mock/small" },
    }), 10100, {}, windows);
    expect(env.ANTHROPIC_MODEL).toBe("mock/big[1m]");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("mock/small"); // below floor, unmarked
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("829800");
    // And a real native row at 922,000 clears it too — that is the model this default tracks.
    const native = buildClaudeEnv(cfg({
      claudeCode: { model: "gpt-5.6-sol" },
    }), 10100, {}, { "gpt-5.6-sol": 922_000 });
    expect(native.ANTHROPIC_MODEL).toBe("gpt-5.6-sol[1m]");
  });

  test("auto-context: custom window moves both the env and the marking threshold", () => {
    const windows = { "mock/big": 372_000 };
    const env = buildClaudeEnv(cfg({
      claudeCode: { model: "mock/big", autoCompactWindow: 380_000 },
    }), 10100, {}, windows);
    // 372k real < 380k threshold -> marking would strand the safety net: no [1m].
    expect(env.ANTHROPIC_MODEL).toBe("mock/big");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("380000");
  });

  test("auto-context: user-exported env value drives the predicate (audit 021 #2)", () => {
    const windows = { "mock/big": 372_000 };
    // User exported 500k: 372k model must NOT be marked (threshold beyond real window).
    const env = buildClaudeEnv(cfg({
      claudeCode: { model: "mock/big" },
    }), 10100, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000" }, windows);
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("500000"); // user wins
    expect(env.ANTHROPIC_MODEL).toBe("mock/big");
    // Invalid user value: CLI would ignore it -> auto marking fully disabled.
    const env2 = buildClaudeEnv(cfg({
      claudeCode: { model: "mock/big" },
    }), 10100, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "banana" }, windows);
    expect(env2.ANTHROPIC_MODEL).toBe("mock/big");
    expect(env2.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("banana"); // untouched (user wins)
    // >=1M models still get marked even with an invalid override (non-auto path).
    const env3 = buildClaudeEnv(cfg({
      claudeCode: { model: "mock/huge" },
    }), 10100, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "banana" }, { "mock/huge": 1_000_000 });
    expect(env3.ANTHROPIC_MODEL).toBe("mock/huge[1m]");
  });

  test("auto-context off: no env injection, no sub-1M marking", () => {
    const windows = { "mock/big": 372_000 };
    const env = buildClaudeEnv(cfg({
      claudeCode: { model: "mock/big", autoContext: false },
    }), 10100, {}, windows);
    expect(env.ANTHROPIC_MODEL).toBe("mock/big");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  test("user-exported env always wins; unset slots stay unset", () => {
    const env = buildClaudeEnv(cfg(), 10100, {
      ANTHROPIC_BASE_URL: "http://my-own-gateway:9",
      ANTHROPIC_MODEL: "my-model",
      PATH: "/usr/bin",
    }, {}, { preBunAnthropicSlots: ["ANTHROPIC_BASE_URL"] });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://my-own-gateway:9");
    expect(env.ANTHROPIC_MODEL).toBe("my-model");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBeUndefined();
  });

  // A stale loopback ANTHROPIC_BASE_URL is rewritten to this launch's port. The credentials
  // in that environment were minted by the proxy we just stopped pointing at, so keeping
  // them makes Claude Code launch as a host-managed provider instead of using its own
  // subscription OAuth.
  test("replacing a stale loopback base URL drops the admission credential paired with it", () => {
    // This proxy requires no admission key, so the launch must stay in subscription mode.
    // The inherited token was minted by the proxy on :19999 that we just stopped targeting.
    const env = buildClaudeEnv(cfg(), 10100, {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:19999",
      ANTHROPIC_AUTH_TOKEN: "ocx_data_other_proxy_key",
    }, {}, { ...AUTH_PRESENT, preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10100");
    // A surviving token makes Claude Code authenticate as a host-managed provider and
    // overrides the caller's own claude.ai OAuth.
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("a stale admission token is replaced by THIS proxy's key, never carried over", () => {
    const env = buildClaudeEnv(
      cfg({
        claudeCode: { authMode: "proxy" },
        apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
      }),
      10100,
      {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:19999",
        ANTHROPIC_AUTH_TOKEN: "ocx_data_other_proxy_key",
      },
      {},
      { ...AUTH_PRESENT, preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] },
    );
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10100");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ocx_data_this_proxy_key");
  });

  test("a user sk-ant- credential survives the stale base-URL rewrite (native passthrough auth)", () => {
    const env = buildClaudeEnv(cfg(), 10100, {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:19999",
      ANTHROPIC_API_KEY: "sk-ant-user-owned-key",
    }, {}, { ...AUTH_PRESENT, preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"] });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10100");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-user-owned-key");
  });

});

/**
 * Which local socket `ocx claude` dials (#4236).
 *
 * `ocx claude` is handed the live PUBLIC port. On a hub bound to a tailnet address nothing
 * answers on `127.0.0.1:<public port>`, so the launch resolves the unauthenticated loopback
 * listener instead — the same port `ocx sync` already writes into Codex. With NO listener the
 * destination is the BIND address: reachable, but it demands a data-plane credential, so the
 * launch has to carry one or say out loud that it cannot. The first round of this change
 * returned loopback unconditionally and these tests pinned that as intended.
 */
describe("ocx claude local inference destination", () => {
  const hub = (listener?: { enabled: boolean; port?: number }) => cfg({
    hostname: "100.76.170.81",
    runtimeRole: "hub",
    ...(listener ? { unauthenticatedLoopbackListener: listener } : {}),
  } as Partial<OcxConfig>);

  test("a ported listener moves the base URL to the listener's port", () => {
    const env = buildClaudeEnv(hub({ enabled: true, port: 10104 }), 10100, {});
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10104");
  });

  test("a companion listener keeps the public port, which is the point of that form", () => {
    const env = buildClaudeEnv(hub({ enabled: true }), 10100, {});
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10100");
  });

  test("a plain loopback install is byte-identical to before", () => {
    expect(buildClaudeEnv(cfg(), 10100, {}).ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10100");
  });

  test("with the listener OFF the destination is the bind address, not a dead loopback port", () => {
    // The #4236 topology itself. `127.0.0.1:10100` does not exist on this hub, so returning it
    // — which the first round of this change did — is a guaranteed connect failure. The bind
    // address answers, and the admission token the launch carries is what makes it usable.
    const config = cfg({
      claudeCode: { authMode: "proxy" },
      hostname: "100.76.170.81",
      runtimeRole: "hub",
      apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
    } as Partial<OcxConfig>);
    const env = buildClaudeEnv(config, 10100, {}, {}, AUTH_PRESENT);
    expect(env.ANTHROPIC_BASE_URL).toBe("http://100.76.170.81:10100");
    // `targetsLocalClaudeProxy` has to recognize the value we just wrote, or the launch would
    // refuse to attach the credential to its own destination one line later.
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ocx_data_this_proxy_key");
  });

  test("a wildcard bind keeps loopback but still carries the credential it demands", () => {
    const config = cfg({
      claudeCode: { authMode: "proxy" },
      hostname: "0.0.0.0",
      apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
    } as Partial<OcxConfig>);
    const env = buildClaudeEnv(config, 10100, {}, {}, AUTH_PRESENT);
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10100");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ocx_data_this_proxy_key");
  });

  test("a subscription launch on a bind that demands admission degrades out loud", () => {
    // Asserting a host token would log a claude.ai subscriber out (#253), so the launch cannot
    // carry one — and a silent 401 on the first request is the failure this warning replaces.
    const config = cfg({
      claudeCode: { authMode: "subscription" },
      hostname: "100.76.170.81",
      runtimeRole: "hub",
      apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
    } as Partial<OcxConfig>);
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      const env = buildClaudeEnv(config, 10100, {}, {}, AUTH_PRESENT);
      expect(env.ANTHROPIC_BASE_URL).toBe("http://100.76.170.81:10100");
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    } finally {
      console.error = realError;
    }
    expect(errors.some(line =>
      line.includes("http://100.76.170.81:10100") && line.includes("data-plane credential"),
    )).toBe(true);
  });

  test("both live local ports are ours; a port nothing answers on is not", () => {
    // On a LOOPBACK or wildcard bind the public port and the listener port BOTH answer on
    // 127.0.0.1, so a URL naming either was written by us. Rewriting one into the other would
    // strip the admission token minted for it and silently downgrade the launch.
    for (const hostname of ["127.0.0.1", "0.0.0.0"]) {
      const config = cfg({
        claudeCode: { authMode: "proxy" },
        hostname,
        runtimeRole: "hub",
        unauthenticatedLoopbackListener: { enabled: true, port: 10104 },
        apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
      } as Partial<OcxConfig>);
      for (const origin of ["http://127.0.0.1:10100", "http://127.0.0.1:10104"]) {
        const env = buildClaudeEnv(config, 10100, { ANTHROPIC_BASE_URL: origin }, {}, {
          ...AUTH_PRESENT,
          preBunAnthropicSlots: ["ANTHROPIC_BASE_URL"],
        });
        expect({ hostname, origin, baseUrl: env.ANTHROPIC_BASE_URL }).toEqual({ hostname, origin, baseUrl: origin });
        expect({ hostname, origin, token: env.ANTHROPIC_AUTH_TOKEN })
          .toEqual({ hostname, origin, token: "ocx_data_this_proxy_key" });
      }
    }
  });

  test("on a tailnet bind the public port is NOT ours on loopback, so it is replaced", () => {
    // The counterpart of the case above, and the reason the set is computed from the bind scope
    // instead of from "our two port numbers": nothing answers on 127.0.0.1:10100 here, so an
    // inherited value naming it is stale and must be rewritten to the listener.
    const config = cfg({
      claudeCode: { authMode: "proxy" },
      hostname: "100.76.170.81",
      runtimeRole: "hub",
      unauthenticatedLoopbackListener: { enabled: true, port: 10104 },
      apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
    } as Partial<OcxConfig>);
    const env = buildClaudeEnv(config, 10100, { ANTHROPIC_BASE_URL: "http://127.0.0.1:10100" }, {}, {
      ...AUTH_PRESENT,
      preBunAnthropicSlots: ["ANTHROPIC_BASE_URL"],
    });
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10104");
    // Still ours: the listener admits without a credential, but the launch keeps the one it has.
    const ported = buildClaudeEnv(config, 10100, { ANTHROPIC_BASE_URL: "http://127.0.0.1:10104" }, {}, {
      ...AUTH_PRESENT,
      preBunAnthropicSlots: ["ANTHROPIC_BASE_URL"],
    });
    expect(ported.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10104");
  });

  test("a genuinely foreign loopback port is replaced with the resolved destination", () => {
    const env = buildClaudeEnv(
      hub({ enabled: true, port: 10104 }),
      10100,
      { ANTHROPIC_BASE_URL: "http://127.0.0.1:19999" },
      {},
      { ...AUTH_PRESENT, preBunAnthropicSlots: ["ANTHROPIC_BASE_URL"] },
    );
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:10104");
  });

  test("a native launch sheds the managed destination on either local port", () => {
    // Shedding asks a WIDER question than replacement: "could we have written this?". The
    // public port qualifies on every topology, because an earlier config on this machine may
    // have been loopback-bound — and leaving such a URL behind with its token stripped (which
    // always happens) would point the native launch at a dead socket with no credential.
    const config = cfg({
      hostname: "100.76.170.81",
      runtimeRole: "hub",
      unauthenticatedLoopbackListener: { enabled: true, port: 10104 },
      apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
    } as Partial<OcxConfig>);
    for (const origin of ["http://127.0.0.1:10100", "http://127.0.0.1:10104"]) {
      const env = buildNativeClaudeEnv(config, {
        ANTHROPIC_BASE_URL: origin,
        ANTHROPIC_AUTH_TOKEN: "ocx_data_this_proxy_key",
      }, { preBunAnthropicSlots: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] });
      expect({ origin, baseUrl: env.ANTHROPIC_BASE_URL }).toEqual({ origin, baseUrl: undefined });
    }
  });
});

/**
 * The OTHER destination contract (#4236): `/api/claude-code` is management state, never served
 * by the unauthenticated loopback listener, so it resolves to the authenticated surface — a
 * hub's loopback management ingress when it has one — and keeps carrying the local admin token.
 * `enabled: false` from this call is what makes `ocx claude` launch natively, so a wrong
 * destination here downgrades every launch on the machine.
 */
describe("ocx claude management discovery destination", () => {
  const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  const FAKE_ADMIN_TOKEN = `ocx_admin_${"t".repeat(43)}`;

  async function captureDiscovery(config: OcxConfig): Promise<{ url: string; header: string | null }> {
    const realFetch = globalThis.fetch;
    let seen = { url: "", header: null as string | null };
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = FAKE_ADMIN_TOKEN;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input as never, init);
      seen = { url: request.url, header: request.headers.get("x-opencodex-api-key") };
      return new Response(JSON.stringify({ enabled: true, contextWindows: { "claude-x": 200_000 } }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const state = await fetchClaudeCodeState(config, 10100);
      expect(state.enabled).toBe(true);
      return seen;
    } finally {
      globalThis.fetch = realFetch;
      if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
    }
  }

  test.each([
    ["TimeoutError", "Timed out after 3000 ms while loading model context information"],
    ["TypeError", "Could not load model context information"],
  ])("reports a %s without exposing raw error text", async (name, message) => {
    const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("private diagnostic detail", name));
    const warn = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await fetchClaudeCodeState(cfg({}), 10100)).toEqual({ contextWindows: {} });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(`⚠ ${message}. Automatic [1m] marking is skipped for this launch.`);
    } finally {
      fetch.mockRestore();
      warn.mockRestore();
    }
  });

  test("a hub with a management ingress is asked on the ingress, not the proxy bind", async () => {
    const seen = await captureDiscovery(cfg({
      hostname: "100.76.170.81",
      runtimeRole: "hub",
      hub: { managementIngress: { enabled: true, port: 10102 } },
      unauthenticatedLoopbackListener: { enabled: true, port: 10104 },
    } as Partial<OcxConfig>));
    expect(seen.url).toBe("http://127.0.0.1:10102/api/claude-code?view=launch");
    // The listener's port must NOT be used: it serves no /api/* at all.
    expect(seen.url).not.toContain("10104");
    expect(seen.header).toBe(FAKE_ADMIN_TOKEN);
  });

  test("a hub without an ingress falls back to its own public bind", async () => {
    const seen = await captureDiscovery(cfg({
      hostname: "100.76.170.81",
      runtimeRole: "hub",
      unauthenticatedLoopbackListener: { enabled: true },
    } as Partial<OcxConfig>));
    expect(seen.url).toBe("http://100.76.170.81:10100/api/claude-code?view=launch");
    expect(seen.header).toBe(FAKE_ADMIN_TOKEN);
  });

  test("a loopback or wildcard install keeps asking 127.0.0.1 on the public port", async () => {
    for (const hostname of [undefined, "127.0.0.1", "localhost", "0.0.0.0"]) {
      const seen = await captureDiscovery(cfg(hostname === undefined ? {} : { hostname }));
      const expected = hostname === "localhost"
        ? "http://localhost:10100/api/claude-code?view=launch"
        : "http://127.0.0.1:10100/api/claude-code?view=launch";
      expect({ hostname, url: seen.url }).toEqual({ hostname, url: expected });
    }
  });
});

describe("ocx claude Windows launch (devlog 260715_cross_platform_audit/020)", () => {
  test("win32 .cmd shim launches through cmd.exe with preserved arg boundaries", () => {
    const deps = {
      env: { PATH: "C:\\Users\\u\\AppData\\Roaming\\npm", ComSpec: "C:\\WINDOWS\\system32\\cmd.exe" },
      exists: (p: string) => p === "C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd",
    };
    const inv = commandInvocation("claude", ["chat", "hello world", 'say "hi"', "50%"], "win32", deps);
    expect(inv.file).toBe("C:\\WINDOWS\\system32\\cmd.exe");
    expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(inv.args[3]).toBe(
      '"C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd ^"chat^" ^"hello^ world^" ^"say^ \\^"hi\\^"^" ^"50^%^""',
    );
    expect(inv.options).toEqual({ windowsVerbatimArguments: true });
  });

  test("POSIX launch is byte-identical to the pre-launcher behavior", () => {
    expect(commandInvocation("claude", ["chat"], "darwin"))
      .toEqual({ file: "claude", args: ["chat"], options: {} });
  });

  test("exit-9009 hint fires only for win32 non-signal not-found exits", () => {
    expect(claudeNotFoundHint(9009, null, "win32")).toContain("npm install -g @anthropic-ai/claude-code");
    expect(claudeNotFoundHint(9009, "SIGTERM", "win32")).toBeNull();
    expect(claudeNotFoundHint(9009, null, "darwin")).toBeNull();
    expect(claudeNotFoundHint(1, null, "win32")).toBeNull();
    expect(claudeNotFoundHint(0, null, "win32")).toBeNull();
  });
});

describe("ocx claude tool-search deferral (#4838)", () => {
  test("nothing is injected by default, so a routed session keeps today's behaviour", () => {
    const env = buildClaudeEnv(cfg(), 10100, {});
    expect(env.ENABLE_TOOL_SEARCH).toBeUndefined();
  });

  test("opting in injects Claude Code's own vocabulary verbatim", () => {
    expect(buildClaudeEnv(cfg({ claudeCode: { toolSearch: true } }), 10100, {}).ENABLE_TOOL_SEARCH)
      .toBe("true");
    expect(buildClaudeEnv(cfg({ claudeCode: { toolSearch: "auto:25" } }), 10100, {}).ENABLE_TOOL_SEARCH)
      .toBe("auto:25");
    expect(buildClaudeEnv(cfg({ claudeCode: { toolSearch: "force" } }), 10100, {}).ENABLE_TOOL_SEARCH)
      .toBe("force");
  });

  test("false, blank and absent inject nothing rather than forcing the variable off", () => {
    // Claude Code reads a literal "false" as an explicit opt-out that also loses the
    // auto/force forms, and the operator asked for the default, not for an override.
    for (const toolSearch of [false, "", "   "] as const) {
      expect(buildClaudeEnv(cfg({ claudeCode: { toolSearch } }), 10100, {}).ENABLE_TOOL_SEARCH)
        .toBeUndefined();
    }
  });

  test("an operator who exported the variable keeps their own value", () => {
    const env = buildClaudeEnv(cfg({ claudeCode: { toolSearch: true } }), 10100, {
      ENABLE_TOOL_SEARCH: "auto:40",
    });
    expect(env.ENABLE_TOOL_SEARCH).toBe("auto:40");
  });

  test("a native fallback keeps the value: first-party deferral is the user's own knob", () => {
    // Every other lever in NATIVE_STRIPPED_LEVERS points a native session at a gateway
    // that is not there. This one is meaningful natively, so shedding it would delete a
    // working preference.
    const env = buildNativeClaudeEnv(cfg({ claudeCode: { toolSearch: true } }), {
      ENABLE_TOOL_SEARCH: "auto:40",
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    });
    expect(env.ENABLE_TOOL_SEARCH).toBe("auto:40");
    expect(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY).toBeUndefined();
  });
});
