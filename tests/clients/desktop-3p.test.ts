import { saveConfig, readConfigDiagnostics } from "../../src/config";
import { writeServiceApiTokenFile } from "../../src/lib/service-secrets";
import { withClientLifecycleSync } from "../../src/client/lifecycle-lock";
import { applyRemoteDesktopStore } from "../../src/claude/desktop-remote-store";
import type { OcxConfig } from "../../src/types";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  atomicReplaceDesktopConfig,
  buildDesktop3pRegistry,
  deriveDesktop3pCode,
  desktop3pAlias,
  desktopAppliedLabelsStale,
  desktop3pModelOptions,
  generateDesktop3pConfig,
  generateDesktop3pModels,
  legacyDesktop3pAlias,
  isUnresolvedDesktop3pAlias,
  isKnownDesktop3pModelId,
  parseDesktop3pModeArgs,
  resolveDesktop3pConfigLibraryPath,
  resolveDesktop3pAlias,
  writeDesktop3pConfig,
  writeRemoteDesktop3pConfig,
  type Desktop3pModelEntry,
} from "../../src/claude/desktop-3p";
import { assertDesktopLibraryTextSize, MAX_DESKTOP_PROFILE_FILE_BYTES } from "../../src/claude/desktop-3p-library";
import { assertDesktop3pModelsValid, isDesktop3pLabelValid } from "../../src/claude/desktop-3p-guard";
import { emptyDesktopProfile, moveDesktopRoute, reconcileDesktopProfile, setDesktopFamilyDefault } from "../../src/claude/desktop-profile";
import { resolveInboundModel } from "../../src/claude/inbound";
import { removeTreeWithRetry } from "../helpers/remove-tree";

describe("Claude Desktop 3P models", () => {
  test("replaces native exemptions together with the registry on either install path", () => {
    const dated = "claude-opus-4-8-20260304";
    try {
      buildDesktop3pRegistry([], [{ provider: "anthropic", id: dated }]);
      expect(resolveDesktop3pAlias(dated)).toBeNull();
      expect(isUnresolvedDesktop3pAlias(dated)).toBe(false);
      generateDesktop3pModels(["gpt-5.6-sol"], []);
      expect(isUnresolvedDesktop3pAlias(dated)).toBe(true);
      expect(isUnresolvedDesktop3pAlias("claude-opus-4-8-ncb")).toBe(false);
      expect(isUnresolvedDesktop3pAlias("claude-opus-4-ncb")).toBe(false);
      generateDesktop3pModels([], [{ provider: "anthropic", id: dated }]);
      expect(isUnresolvedDesktop3pAlias(dated)).toBe(false);
      buildDesktop3pRegistry([], []);
      expect(isUnresolvedDesktop3pAlias(dated)).toBe(true);
      expect(isUnresolvedDesktop3pAlias("claude-opus-4-8-ncb")).toBe(true);
      expect(isUnresolvedDesktop3pAlias("claude-opus-4-ncb")).toBe(true);
      for (const id of ["claude-opus-4-8", "claude-haiku-4-5", "claude-opus-4-8-20250201", "claude-ocx-native--claude-fable-5-1"]) {
        expect(isUnresolvedDesktop3pAlias(id)).toBe(false);
      }
    } finally { buildDesktop3pRegistry([], []); }
  });

  test("remote apply preserves exact hub entries and foreign keys without installing aliases", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-desktop-remote-")));
    const previous = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = join(dir, "ocx");
    process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = dir;
    const models: Desktop3pModelEntry[] = [{
      name: "claude-opus-4-8-20260304", labelOverride: "Hub model",
      anthropicFamilyTier: "fable", isFamilyDefault: true, supports1m: true, prefer1m: true,
    }];
    try {
      saveConfig({ providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] } }, defaultProvider: "test", port: 4096 } as OcxConfig);
      expect(readConfigDiagnostics().source).toBe("file");
      const local = writeDesktop3pConfig(4096, ["gpt-5.6-sol"], [], "old-key", "static", undefined, undefined, { lockPath: join(dir, "locks", "desktop.sqlite") });
      expect(local.written).toBe(true);
      const prior = JSON.parse(readFileSync(local.path, "utf8"));
      writeFileSync(local.path, JSON.stringify({ ...prior, foreignSetting: { retained: true } }));
      const token = writeServiceApiTokenFile("remote-fixture-key");
      const owner = { serverUrl: "https://hub.example.test", apiKeyId: "desktop-fixture", connectedAt: "2026-09-06T00:00:00.000Z" };
      saveConfig({ providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] } }, defaultProvider: "test", port: 4096, runtimeRole: "client", client: {
        ...owner, managementUrl: owner.serverUrl, managementTransport: "direct", selectedClients: ["claude"],
        tokenEnv: "OPENCODEX_API_AUTH_TOKEN", tokenFingerprint: token.fingerprint, protocolVersion: 1,
      } } as OcxConfig);
      expect(readConfigDiagnostics().source).toBe("file");
      for (const mode of ["static", "hybrid", "discovery"] as const) {
        const result = withClientLifecycleSync(held => applyRemoteDesktopStore(held, {
          owner, expectedTokenFingerprint: token.fingerprint,
          baseUrl: owner.serverUrl, apiKey: "remote-fixture-key", mode, models,
        }), { lockPath: join(dir, "locks", "desktop.sqlite") });
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.reason);
        expect(result.path).toBe(local.path);
        const written = JSON.parse(readFileSync(result.path!, "utf8"));
        expect(written.inferenceGatewayBaseUrl).toBe("https://hub.example.test");
        expect(written.inferenceGatewayApiKey).toBe("remote-fixture-key");
        expect(written.modelDiscoveryEnabled).toBe(mode !== "static");
        expect(written.inferenceModels).toEqual(mode === "discovery" ? undefined : models);
        expect(written.foreignSetting).toEqual({ retained: true });
        expect(resolveDesktop3pAlias(models[0]!.name)).toBeNull();
        expect(resolveDesktop3pAlias("claude-opus-4-8-ncb")).toBe("native/gpt-5.6-sol");
      }
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
      else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previous;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      buildDesktop3pRegistry([], []);
      removeTreeWithRetry(dir);
    }
  });

  test("local generation and unbound remote failures retain result semantics and existing file bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-generation-"));
    const previous = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = join(dir, "ocx");
    process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = dir;
    try {
      saveConfig({ providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] } }, defaultProvider: "test", port: 4096 } as OcxConfig);
      expect(readConfigDiagnostics().source).toBe("file");
      const initial = writeDesktop3pConfig(4096, [], [{ provider: "test", id: "valid" }], undefined, "static", undefined, undefined, { lockPath: join(dir, "locks", "desktop.sqlite") });
      expect(initial.written).toBe(true);
      const before = readFileSync(initial.path, "utf8");
      const beforeMeta = readFileSync(join(dir, "_meta.json"), "utf8");
      const local = writeDesktop3pConfig(4096, [], [{ provider: "test", id: "x".repeat(90) }], undefined, "static", undefined, undefined, { lockPath: join(dir, "locks", "desktop.sqlite") });
      const remote = writeRemoteDesktop3pConfig({
        baseUrl: "https://hub.example.test", apiKey: "fixture-key", mode: "static",
        lifecycleLockDeps: { lockPath: join(dir, "locks", "desktop.sqlite") },
        models: [{ name: "invalid", labelOverride: "Hub", anthropicFamilyTier: "opus" }],
      });
      expect(local.written).toBe(false);
      expect(local.path).toBe(initial.path);
      expect(local.reason).toContain("exceeds 80 chars");
      // An unbound caller is refused before selecting or touching a Desktop file.
      expect(remote).toMatchObject({ written: false, path: "", reason: "desktop_remote_connection_required" });
      expect(readFileSync(initial.path, "utf8")).toBe(before);
      expect(readFileSync(join(dir, "_meta.json"), "utf8")).toBe(beforeMeta);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
      else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previous;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      buildDesktop3pRegistry([], []);
      removeTreeWithRetry(dir);
    }
  });

  test("resolves the actual cross-platform Claude Desktop config library (#539)", () => {
    // Claude Desktop appends "-3p" to its userData root (app.asar `GE()`), so the
    // suffix-less path is one Desktop never reads. Branch-by-branch coverage lives in
    // tests/claude-integration/claude-desktop-config-path.test.ts; this pins the public entry point.
    expect(resolveDesktop3pConfigLibraryPath({
      env: { OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR: " /custom/library " },
      platform: "darwin",
      homeDir: "/Users/test",
    })).toBe("/custom/library");
    // CLAUDE_USER_DATA_DIR is the one branch where Desktop drops the suffix entirely.
    expect(resolveDesktop3pConfigLibraryPath({
      env: { CLAUDE_USER_DATA_DIR: "/profiles/claude" },
      platform: "darwin",
      homeDir: "/Users/test",
    })).toBe(posix.join("/profiles/claude", "configLibrary"));
    expect(resolveDesktop3pConfigLibraryPath({
      env: {},
      platform: "darwin",
      homeDir: "/Users/test",
    })).toBe("/Users/test/Library/Application Support/Claude-3p/configLibrary");
    // Windows reads LOCALAPPDATA first; APPDATA is only the Electron userData fallback.
    // Asserted with `win32.join` because the separator follows the target platform, not the host.
    expect(resolveDesktop3pConfigLibraryPath({
      env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
      platform: "win32",
      homeDir: "C:\\Users\\test",
    })).toBe(win32.join("C:\\Users\\test\\AppData\\Local", "Claude-3p", "configLibrary"));
    expect(resolveDesktop3pConfigLibraryPath({
      env: { XDG_CONFIG_HOME: "/xdg/config" },
      platform: "linux",
      homeDir: "/home/test",
    })).toBe("/xdg/config/Claude-3p/configLibrary");
    expect(resolveDesktop3pConfigLibraryPath({
      env: {},
      platform: "linux",
      homeDir: "/home/test",
    })).toBe("/home/test/.config/Claude-3p/configLibrary");
  });

  test("derives stable golden codes", () => {
    expect(deriveDesktop3pCode("native/gpt-5.6-sol")).toBe("ncb");
    expect(deriveDesktop3pCode("opencode-go/glm-5.2")).toBe("yrf");
    expect(deriveDesktop3pCode("native/gpt-5.6-sol")).toMatch(/^[a-z][0-9a-z]{2}$/);
  });

  test("aliases use the opus-4-8 prefix and never collide with real dateless ids", () => {
    expect(desktop3pAlias("native", "gpt-5.6-sol")).toBe("claude-opus-4-8-ncb");
    expect(legacyDesktop3pAlias("native", "gpt-5.6-sol")).toBe("claude-opus-4-ncb");
    // Real Anthropic ids pass through untouched (dateless canonical form).
    expect(desktop3pAlias("anthropic", "claude-opus-4-8")).toBe("claude-opus-4-8");
    // Letter-first suffix: can never equal a bare real id or a numeric date suffix.
    expect(desktop3pAlias("native", "gpt-5.6-sol")).toMatch(/^claude-opus-4-8-[a-z][0-9a-z]{2}$/);
  });

  test("generates labeled opus-tier entries and one family default", () => {
    expect(generateDesktop3pModels(
      ["gpt-5.6-sol"],
      [{ provider: "opencode-go", id: "glm-5.2" }],
    )).toEqual([
      {
        name: "claude-opus-4-8-ncb",
        labelOverride: "GPT 5.6 Sol (native)",
        anthropicFamilyTier: "opus",
        isFamilyDefault: true,
      },
      {
        name: "claude-opus-4-8-yrf",
        labelOverride: "GLM 5.2 (opencode-go)",
        anthropicFamilyTier: "opus",
      },
    ]);
  });

  test("an openai context cap reaches the Desktop writer, not just the dashboard", () => {
    // Sol's default window is 272k: no 1M. A 1M provider cap opts it into its 922k
    // ceiling, a long window, so the written config now offers and prefers 1M; an
    // overflow comes back as `prompt is too long`, which Claude compacts on (261009 020).
    // A 272k cap has to take the same path as the default (#854's effective-window
    // contract).
    const uncapped = generateDesktop3pModels(["gpt-5.6-sol"], []);
    expect(uncapped[0]!.supports1m).toBeUndefined();
    expect(uncapped[0]!.prefer1m).toBeUndefined();

    const optedIn = generateDesktop3pModels(["gpt-5.6-sol"], [], undefined, 1_000_000);
    expect(optedIn[0]!.supports1m).toBe(true);
    expect(optedIn[0]!.prefer1m).toBe(true);

    const capped = generateDesktop3pModels(["gpt-5.6-sol"], [], undefined, 272_000);
    expect(capped[0]!.supports1m).toBeUndefined();
    expect(capped[0]!.prefer1m).toBeUndefined();
  });

  test("passes Anthropic Claude model ids through without encoding", () => {
    const models = generateDesktop3pModels([], [
      { provider: "anthropic", id: "claude-opus-4-6" },
    ]);
    expect(models[0]?.name).toBe("claude-opus-4-6");
    expect(models[0]?.anthropicFamilyTier).toBe("opus");
  });

  test("keeps real Anthropic ids OUT of the decode registry (native passthrough survives)", () => {
    buildDesktop3pRegistry([], [
      { provider: "anthropic", id: "claude-opus-4-8" },
      { provider: "anthropic", id: "claude-fable-5" },
    ]);
    expect(resolveDesktop3pAlias("claude-opus-4-8")).toBeNull();
    expect(resolveDesktop3pAlias("claude-fable-5")).toBeNull();
    // resolveInboundModel stays identity → wantsNativePassthrough keeps firing.
    expect(resolveInboundModel("claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(resolveInboundModel("claude-fable-5")).toBe("claude-fable-5");
  });

  test("[1m] strip resolves registry-backed desktop aliases (audit R2#6)", () => {
    buildDesktop3pRegistry(["gpt-5.6-sol"], []);
    expect(resolveInboundModel("claude-opus-4-8-ncb[1m]")).toBe("gpt-5.6-sol");
  });

  test("resolves aliases from the current registry", () => {
    const registry = buildDesktop3pRegistry(
      ["gpt-5.6-sol"],
      [{ provider: "opencode-go", id: "glm-5.2" }],
    );
    expect(registry.get("claude-opus-4-8-ncb")).toBe("native/gpt-5.6-sol");
    expect(resolveDesktop3pAlias("claude-opus-4-8-yrf")).toBe("opencode-go/glm-5.2");
    // Legacy pre-rename aliases still decode (stale Desktop configs).
    expect(resolveDesktop3pAlias("claude-opus-4-ncb")).toBe("native/gpt-5.6-sol");
    expect(resolveDesktop3pAlias("claude-opus-4-yrf")).toBe("opencode-go/glm-5.2");
    expect(resolveDesktop3pAlias("claude-opus-4-8-unknown")).toBeNull();
  });

  test("warns and skips the second route on an alias collision", () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const models = generateDesktop3pModels([], [
        { provider: "test", id: "model-123" },
        { provider: "test", id: "model-155" },
      ]);
      expect(deriveDesktop3pCode("test/model-123")).toBe("vdu");
      expect(deriveDesktop3pCode("test/model-155")).toBe("vdu");
      expect(models).toHaveLength(1);
      expect(resolveDesktop3pAlias("claude-opus-4-8-vdu")).toBe("test/model-123");
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning.mock.calls.flat().join(" ")).toContain("skipping test/model-155");
    } finally {
      warning.mockRestore();
    }
  });

  test("generates a static config by default (list overrides discovery — no merge, devlog 138)", () => {
    const config = generateDesktop3pConfig(
      4096,
      ["gpt-5.6-sol"],
      [{ provider: "anthropic", id: "claude-opus-4-6" }, { provider: "cursor", id: "gpt-5.6-luna", contextWindow: 1_000_000 }],
      "test-key",
    );
    const reparsed = JSON.parse(JSON.stringify(config));
    expect(reparsed).toMatchObject({
      inferenceProvider: "gateway",
      inferenceCredentialKind: "static",
      inferenceGatewayBaseUrl: "http://127.0.0.1:4096",
      inferenceGatewayApiKey: "test-key",
      modelDiscoveryEnabled: false,
    });
    // Static list carries the pinned entries.
    expect(reparsed.inferenceModels.map((m: { name: string }) => m.name)).toEqual([
      "claude-opus-4-8-ncb",
      "claude-opus-4-6",
      desktop3pAlias("cursor", "gpt-5.6-luna"),
    ]);
    // supports1m ONLY where an authoritative contextWindow >= 1M was provided. The routed
    // cursor row declares 1M explicitly; the native gpt-5.6-sol row advertises 922,000 (a cap
    // under its measured ceiling) so it must NOT claim the capability, and claude-opus-4-6
    // was given no window at all.
    const byName = new Map(reparsed.inferenceModels.map((m: { name: string }) => [m.name, m]));
    expect((byName.get(desktop3pAlias("cursor", "gpt-5.6-luna")) as { supports1m?: boolean }).supports1m).toBe(true);
    expect((byName.get("claude-opus-4-8-ncb") as { supports1m?: boolean }).supports1m).toBeUndefined();
    expect((byName.get("claude-opus-4-6") as { supports1m?: boolean }).supports1m).toBeUndefined();
    expect(resolveDesktop3pAlias("claude-opus-4-8-ncb")).toBe("native/gpt-5.6-sol");
  });

  test("hybrid mode keeps the static list AND discovery on (CCR-defensive)", () => {
    const config = generateDesktop3pConfig(4096, ["gpt-5.6-sol"], [], "test-key", "hybrid");
    const reparsed = JSON.parse(JSON.stringify(config));
    expect(reparsed.modelDiscoveryEnabled).toBe(true);
    expect(reparsed.inferenceModels.map((m: { name: string }) => m.name)).toEqual(["claude-opus-4-8-ncb"]);
  });

  test("generates a discovery-only config with --discovery-only", () => {
    const config = generateDesktop3pConfig(4096, ["gpt-5.6-sol"], [], "test-key", "discovery");
    const reparsed = JSON.parse(JSON.stringify(config));
    expect(reparsed.modelDiscoveryEnabled).toBe(true);
    expect(reparsed.inferenceModels).toBeUndefined();
    expect(resolveDesktop3pAlias("claude-opus-4-8-ncb")).toBe("native/gpt-5.6-sol");
  });

  test("parses desktop mode flags with mutual exclusion and unknown-flag rejection", () => {
    expect(parseDesktop3pModeArgs([])).toEqual({ mode: "static" });
    expect(parseDesktop3pModeArgs(["--static"])).toEqual({ mode: "static" });
    expect(parseDesktop3pModeArgs(["--hybrid"])).toEqual({ mode: "hybrid" });
    expect(parseDesktop3pModeArgs(["--discovery-only"])).toEqual({ mode: "discovery" });
    expect("error" in parseDesktop3pModeArgs(["--static", "--discovery-only"])).toBe(true);
    expect("error" in parseDesktop3pModeArgs(["--hybrid", "--static"])).toBe(true);
    expect(parseDesktop3pModeArgs(["--static", "--static"])).toEqual({ mode: "static" });
    expect("error" in parseDesktop3pModeArgs(["--wat"])).toBe(true);
  });

  test("generates a valid static gateway config with --static", () => {
    const config = generateDesktop3pConfig(
      4096,
      ["gpt-5.6-sol"],
      [{ provider: "anthropic", id: "claude-opus-4-6" }],
      "test-key",
      "static",
    );
    const reparsed = JSON.parse(JSON.stringify(config));
    expect(reparsed).toMatchObject({
      inferenceProvider: "gateway",
      inferenceCredentialKind: "static",
      inferenceGatewayBaseUrl: "http://127.0.0.1:4096",
      inferenceGatewayApiKey: "test-key",
      modelDiscoveryEnabled: false,
    });
    expect(reparsed.inferenceModels.map((model: { name: string }) => model.name)).toEqual([
      "claude-opus-4-8-ncb",
      "claude-opus-4-6",
    ]);
    // Static generation also refreshes the decode registry (new + legacy aliases).
    expect(resolveDesktop3pAlias("claude-opus-4-8-ncb")).toBe("native/gpt-5.6-sol");
    expect(resolveDesktop3pAlias("claude-opus-4-ncb")).toBe("native/gpt-5.6-sol");
  });

  test("deduplicates repeated real Anthropic ids without a profile", () => {
    const id = "claude-opus-4-6";
    const rendered = generateDesktop3pModels([], [
      { provider: "anthropic", id },
      { provider: "anthropic", id },
    ]);
    expect(rendered.map(model => model.name)).toEqual([id]);
    expect(resolveDesktop3pAlias(id)).toBeNull();
    expect(resolveInboundModel(id)).toBe(id);
  });

  test("keeps real Anthropic ids authoritative without a profile", () => {
    const currentCollision = { provider: "test", id: "model-14753" };
    const currentAlias = desktop3pAlias(currentCollision.provider, currentCollision.id);
    expect(currentAlias).toBe("claude-opus-4-8-a00");

    const legacyCollision = { provider: "native", id: "gpt-5.6-sol" };
    const legacyAlias = legacyDesktop3pAlias(legacyCollision.provider, legacyCollision.id);
    expect(legacyAlias).toBe("claude-opus-4-ncb");

    const rendered = generateDesktop3pModels([], [
      currentCollision,
      legacyCollision,
      { provider: "anthropic", id: currentAlias },
      { provider: "anthropic", id: legacyAlias },
    ]);
    const legacyCurrentAlias = desktop3pAlias(legacyCollision.provider, legacyCollision.id);
    expect(rendered.map(model => model.name).sort()).toEqual([
      currentAlias,
      legacyAlias,
      legacyCurrentAlias,
    ].sort());
    expect(resolveDesktop3pAlias(currentAlias)).toBeNull();
    expect(resolveDesktop3pAlias(legacyAlias)).toBeNull();
    expect(resolveInboundModel(currentAlias)).toBe(currentAlias);
    expect(resolveInboundModel(legacyAlias)).toBe(legacyAlias);
  });

  test("profile wire ids do not rebind existing three-character aliases", () => {
    const staleRoute = { provider: "test", id: "model-14753" };
    const staleAlias = desktop3pAlias(staleRoute.provider, staleRoute.id);
    expect(staleAlias).toBe("claude-opus-4-8-a00");
    generateDesktop3pModels([], [staleRoute]);
    expect(resolveDesktop3pAlias(staleAlias)).toBe("test/model-14753");

    const profile = {
      version: 1 as const,
      assignments: {
        "other/current": { family: "opus" as const, alias: "claude-opus-4-8-20260101" },
      },
      defaults: { opus: "other/current", fable: null, sonnet: null, haiku: null },
    };
    const rendered = generateDesktop3pModels([], [staleRoute, { provider: "other", id: "current" }], profile);
    expect(rendered.find(model => model.labelOverride.includes("Current"))?.name).toBe("claude-fable-5-p000");
    expect(resolveDesktop3pAlias(staleAlias)).toBe("test/model-14753");
  });

  test("fails closed when a managed wire id matches a real Anthropic id", () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const collision = "claude-fable-5-p000";
    const profile = {
      version: 1 as const,
      assignments: {
        "test/routed": { family: "opus" as const, alias: "claude-opus-4-8-20260101" },
        [`anthropic/${collision}`]: { family: "opus" as const, alias: collision },
      },
      defaults: { opus: "test/routed", fable: null, sonnet: null, haiku: null },
    };
    try {
      const rendered = generateDesktop3pModels([], [
        { provider: "test", id: "routed" },
        { provider: "anthropic", id: collision },
      ], profile);
      expect(rendered.map(model => model.name)).toEqual([collision]);
      expect(resolveDesktop3pAlias(collision)).toBeNull();
      expect(resolveInboundModel(collision)).toBe(collision);
      expect(warning.mock.calls.flat().join(" ")).toContain("conflicts with a real Anthropic model");
    } finally {
      warning.mockRestore();
      buildDesktop3pRegistry([], []);
    }
  });

  test("renders persisted date slots as Desktop-distinct aliases and keeps legacy decoding", () => {
    const routed = [{ provider: "cursor", id: "gpt-5.6-luna", contextWindow: 1_000_000 }];
    let profile = reconcileDesktopProfile(undefined, [
      { route: "native/gpt-5.6-sol", label: "GPT 5.6 Sol" },
      { route: "cursor/gpt-5.6-luna", label: "GPT 5.6 Luna", contextWindow: 1_000_000 },
    ]);
    profile = moveDesktopRoute(profile, "cursor/gpt-5.6-luna", "haiku", true);
    const storedAliases = Object.values(profile.assignments).map(assignment => assignment.alias);
    expect(storedAliases.every(alias => /^claude-opus-4-8-20\d{6}$/.test(alias))).toBe(true);

    const rendered = generateDesktop3pModels(["gpt-5.6-sol"], routed, profile);
    const luna = rendered.find(model => model.labelOverride.includes("Luna"));
    expect(luna).toMatchObject({ anthropicFamilyTier: "haiku", isFamilyDefault: true, supports1m: true });
    expect(rendered.map(model => model.name)).toEqual([
      expect.stringMatching(/^claude-fable-5-p[0-9a-z]{3}$/),
      expect.stringMatching(/^claude-fable-5-p[0-9a-z]{3}$/),
    ]);
    const desktopIdentity = (id: string) => id.replace(/-(\d{8})$/, "");
    expect(new Set(rendered.map(model => desktopIdentity(model.name))).size).toBe(2);
    expect(resolveDesktop3pAlias(luna!.name)).toBe("cursor/gpt-5.6-luna");
    expect(resolveInboundModel(luna!.name)).toBe("cursor/gpt-5.6-luna");
    const legacyDate = profile.assignments["cursor/gpt-5.6-luna"]!.alias;
    expect(resolveDesktop3pAlias(legacyDate)).toBe("cursor/gpt-5.6-luna");
    expect(resolveInboundModel(legacyDate)).toBe("cursor/gpt-5.6-luna");
    const previousWireId = luna!.name.replace("claude-fable-5-", "claude-opus-4-8-");
    expect(resolveInboundModel(previousWireId)).toBe("cursor/gpt-5.6-luna");
    expect(resolveInboundModel(`${previousWireId}[1m]`)).toBe("cursor/gpt-5.6-luna");
    expect(resolveInboundModel(`${luna!.name}[1m]`)).toBe("cursor/gpt-5.6-luna");
    // Desktop 2.31226 normalizes terminal dates, then uses a prefix fallback
    // for fable/mythos. These wire IDs retain identity and reach that fallback.
    expect(rendered.every(model => /^(?:claude-)?(?:fable|mythos)(?:-|$)/.test(desktopIdentity(model.name)))).toBe(true);
    expect(isUnresolvedDesktop3pAlias("claude-fable-5-pzzz")).toBe(true);
    expect(() => resolveInboundModel("claude-fable-5-pzzz")).toThrow("Unknown Claude Desktop alias");
    buildDesktop3pRegistry([], []);
  });

  test("old profile IDs never capture a genuine Anthropic model during migration", () => {
    const collision = "claude-opus-4-8-p000";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const profile = {
      version: 1 as const,
      assignments: {
        "test/routed": { family: "opus" as const, alias: "claude-opus-4-8-20260101" },
        [`anthropic/${collision}`]: { family: "opus" as const, alias: collision },
      },
      defaults: { opus: "test/routed", fable: null, sonnet: null, haiku: null },
    };
    try {
      const rendered = generateDesktop3pModels([], [{ provider: "test", id: "routed" }, { provider: "anthropic", id: collision }], profile);
      expect(rendered.map(model => model.name)).toEqual(["claude-fable-5-p000", collision]);
      expect(resolveInboundModel("claude-fable-5-p000")).toBe("test/routed");
      expect(resolveInboundModel(collision)).toBe(collision);
      expect(resolveDesktop3pAlias(collision)).toBeNull();
      expect(warning.mock.calls.flat().join(" ")).toContain("conflicts with a real Anthropic model");
    } finally {
      warning.mockRestore();
      buildDesktop3pRegistry([], []);
    }
  });

  test("backs up owned config and preserves old bytes when atomic replacement fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-atomic-"));
    const path = join(dir, "owned.json");
    try {
      writeFileSync(path, "old bytes\n");
      const success = atomicReplaceDesktopConfig(path, "new bytes\n", readFileSync(path));
      expect(readFileSync(path, "utf8")).toBe("new bytes\n");
      expect(readFileSync(success.backupPath!, "utf8")).toBe("old bytes\n");

      writeFileSync(path, "stable bytes\n");
      expect(() => atomicReplaceDesktopConfig(path, "never written\n", readFileSync(path), () => { throw new Error("injected"); })).toThrow("injected");
      expect(readFileSync(path, "utf8")).toBe("stable bytes\n");
      expect(readFileSync(`${path}.bak`, "utf8")).toBe("stable bytes\n");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  /**
   * Claude Desktop is a LOCAL client (#4236): the gateway base URL it is given must be the
   * unauthenticated loopback listener when one is enabled, because on a hub bound to a tailnet
   * address `127.0.0.1:<public port>` is a closed port — and with NO listener it must be the
   * bind address, which is the case the first round of this change still wrote as loopback.
   * Resolved inside `writeDesktop3pConfig` from the config it already re-reads, so every caller
   * gets the same answer.
   */
  test("the written gateway base URL follows the unauthenticated loopback listener", () => {
    const cases = [
      { listener: { enabled: true, port: 10104 }, expected: "http://127.0.0.1:10104" },
      { listener: { enabled: true }, expected: "http://127.0.0.1:4096" },
      // No listener on a tailnet-bound hub: the bind address, not a closed loopback port.
      { listener: undefined, expected: "http://100.76.170.81:4096" },
    ] as const;
    for (const { listener, expected } of cases) {
      const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-listener-"));
      const previous = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
      const previousHome = process.env.OPENCODEX_HOME;
      process.env.OPENCODEX_HOME = join(dir, "ocx");
      process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = dir;
      try {
        saveConfig({
          providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] } },
          defaultProvider: "test",
          port: 4096,
          // A non-loopback bind is what makes the companion form legal at all.
          hostname: "100.76.170.81",
          runtimeRole: "hub",
          ...(listener ? { unauthenticatedLoopbackListener: listener } : {}),
        } as OcxConfig);
        expect(readConfigDiagnostics().source).toBe("file");
        const written = writeDesktop3pConfig(4096, ["gpt-5.6-sol"], [], "k", "static", undefined, undefined, {
          lockPath: join(dir, "locks", "desktop.sqlite"),
        });
        expect({ listener, written: written.written }).toEqual({ listener, written: true });
        const profile = JSON.parse(readFileSync(written.path, "utf8"));
        const applied = profile[Object.keys(profile)[0]];
        const baseUrl = typeof profile.inferenceGatewayBaseUrl === "string"
          ? profile.inferenceGatewayBaseUrl
          : applied?.inferenceGatewayBaseUrl;
        expect({ listener, baseUrl }).toEqual({ listener, baseUrl: expected });
        // The exported profile carries the DATA-PLANE key it was handed and nothing more: a
        // management credential must never enter a client configuration (review on #4236).
        const apiKey = typeof profile.inferenceGatewayApiKey === "string"
          ? profile.inferenceGatewayApiKey
          : applied?.inferenceGatewayApiKey;
        expect({ listener, apiKey }).toEqual({ listener, apiKey: "k" });
      } finally {
        if (previous === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
        else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previous;
        if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previousHome;
        removeTreeWithRetry(dir);
      }
    }
  });

  test("generateDesktop3pConfig accepts a resolved origin as well as a bare port", () => {
    // The pure generator gained the origin form because a bind-address destination is not
    // expressible as a port. A bare port still means `http://127.0.0.1:<port>`, so every other
    // caller and every existing expectation is unchanged.
    const byPort = generateDesktop3pConfig(4096, ["gpt-5.6-sol"], [], "k") as Record<string, unknown>;
    const byOrigin = generateDesktop3pConfig("http://100.76.170.81:4096", ["gpt-5.6-sol"], [], "k") as Record<string, unknown>;
    expect(byPort.inferenceGatewayBaseUrl).toBe("http://127.0.0.1:4096");
    expect(byOrigin.inferenceGatewayBaseUrl).toBe("http://100.76.170.81:4096");
  });

  test("re-applying an owned profile preserves foreign profile keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-merge-"));
    const previous = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = join(dir, "ocx");
    process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = dir;
    try {
      saveConfig({ providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] } }, defaultProvider: "test", port: 4096 } as OcxConfig);
      expect(readConfigDiagnostics().source).toBe("file");
      const id = "owned-profile";
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "_meta.json"), JSON.stringify({
        appliedId: id,
        entries: [{ id, name: "opencodex" }],
      }));
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({
        inferenceProvider: "gateway",
        inferenceCredentialKind: "static",
        inferenceGatewayBaseUrl: "http://127.0.0.1:1",
        inferenceGatewayApiKey: "old-key",
        modelDiscoveryEnabled: false,
        inferenceModels: [],
        foreignDeploymentSetting: { allowed: true },
      }));

      const written = writeDesktop3pConfig(4096, ["gpt-5.6-sol"], [], "new-key", "static", undefined, undefined, { lockPath: join(dir, "locks", "desktop.sqlite") });
      expect(written.written).toBe(true);
      const profile = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8"));
      expect(profile.foreignDeploymentSetting).toEqual({ allowed: true });
      expect(profile.inferenceGatewayBaseUrl).toBe("http://127.0.0.1:4096");
      expect(profile.inferenceGatewayApiKey).toBe("new-key");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
      else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previous;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(dir);
    }
  });

  test("legacy hash collisions stay bound to the same route when default ordering changes", () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const routed = [
        { provider: "test", id: "model-123" },
        { provider: "test", id: "model-155" },
      ];
      let profile = reconcileDesktopProfile(undefined, routed.map(model => ({
        route: `${model.provider}/${model.id}`,
        label: model.id,
      })));
      profile = setDesktopFamilyDefault(profile, "opus", "test/model-155");
      generateDesktop3pModels([], routed, profile);
      expect(legacyDesktop3pAlias("test", "model-123")).toBe(legacyDesktop3pAlias("test", "model-155"));
      expect(resolveDesktop3pAlias(legacyDesktop3pAlias("test", "model-123"))).toBe("test/model-123");
      expect(warning.mock.calls.flat().join(" ")).toContain("stays bound to test/model-123");
    } finally {
      warning.mockRestore();
    }
  });
});


test("Desktop FAST base validation preserves exact catalog IDs and clears stale exemptions", () => {
  const unknown = "claude-opus-4-8-20260202--fast";
  const registry = buildDesktop3pRegistry([], [{ provider: "routed", id: "model-one" }]);
  const known = registry.keys().next().value!;
  try {
    expect(isKnownDesktop3pModelId(known)).toBe(true);
    expect(isUnresolvedDesktop3pAlias(known + "--fast")).toBe(false);
    expect(isUnresolvedDesktop3pAlias(unknown)).toBe(true);
    generateDesktop3pModels([], [{ provider: "anthropic", id: unknown }]);
    expect(isKnownDesktop3pModelId(unknown)).toBe(true);
    expect(isUnresolvedDesktop3pAlias(unknown)).toBe(false);
    buildDesktop3pRegistry([], []);
    expect(isKnownDesktop3pModelId(unknown)).toBe(false);
    expect(isUnresolvedDesktop3pAlias(unknown)).toBe(true);
  } finally { buildDesktop3pRegistry([], []); }
});

// Multi-MiB real-file fixtures plus ACL-hardened writes need extra Windows wall-clock budget.
test("oversized Desktop replacement is refused before writing a backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-bound-"));
  const path = join(dir, "profile.json");
  try {
    writeFileSync(path, '{"original":true}');
    expect(() => atomicReplaceDesktopConfig(path, "x".repeat(MAX_DESKTOP_PROFILE_FILE_BYTES + 1), Buffer.from('{"original":true}')))
      .toThrow("desktop_config_too_large");
    expect(readFileSync(path, "utf8")).toBe('{"original":true}');
    expect(existsSync(path + ".bak")).toBe(false);
    expect(() => assertDesktopLibraryTextSize("é".repeat(MAX_DESKTOP_PROFILE_FILE_BYTES / 2))).not.toThrow();
    expect(() => assertDesktopLibraryTextSize("é".repeat(MAX_DESKTOP_PROFILE_FILE_BYTES / 2 + 1)))
      .toThrow("desktop_config_too_large");
  } finally { removeTreeWithRetry(dir); }
}, 20_000);

test.each(["profile", "metadata"] as const)("oversized Desktop %s output refuses before file mutation", kind => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-write-bound-"));
  const previous = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  const previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = join(dir, "ocx");
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = dir;
  try {
    saveConfig({
      providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1",
        allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] } },
      defaultProvider: "test", port: 4096,
    } as OcxConfig);
    const id = "owned-profile";
    const metadata = {
      appliedId: id, entries: [{ id, name: "opencodex" }],
      ...(kind === "metadata" ? { foreignRows: Array(500_000).fill("x") } : {}),
    };
    const profile = {
      inferenceProvider: "gateway", inferenceCredentialKind: "static",
      inferenceGatewayBaseUrl: "http://127.0.0.1:1", inferenceGatewayApiKey: "old-key",
      modelDiscoveryEnabled: false, inferenceModels: [],
      ...(kind === "profile" ? { foreignPad: "x".repeat(MAX_DESKTOP_PROFILE_FILE_BYTES - 512) } : {}),
    };
    const metadataPath = join(dir, "_meta.json");
    const profilePath = join(dir, `${id}.json`);
    const beforeMeta = JSON.stringify(metadata);
    const beforeProfile = JSON.stringify(profile);
    expect(Buffer.byteLength(beforeMeta)).toBeLessThan(MAX_DESKTOP_PROFILE_FILE_BYTES);
    expect(Buffer.byteLength(beforeProfile)).toBeLessThan(MAX_DESKTOP_PROFILE_FILE_BYTES);
    if (kind === "metadata") {
      expect(Buffer.byteLength(JSON.stringify(metadata, null, 2) + "\n")).toBeGreaterThan(MAX_DESKTOP_PROFILE_FILE_BYTES);
    }
    writeFileSync(metadataPath, beforeMeta);
    writeFileSync(profilePath, beforeProfile);
    const models = Array.from({ length: 100 }, (_, index) => ({ provider: "test", id: `fixture-${index}` }));
    const result = writeDesktop3pConfig(4096, [], models, "new-key", "static", undefined, undefined, {
      lockPath: join(dir, "locks", "desktop.sqlite"),
    });
    expect(result.written).toBe(false);
    expect(result.reason).toBe("desktop_config_too_large");
    expect(readFileSync(profilePath, "utf8")).toBe(beforeProfile);
    expect(readFileSync(metadataPath, "utf8")).toBe(beforeMeta);
    expect(existsSync(profilePath + ".bak")).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
    else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previous;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(dir);
  }
}, 20_000);

describe("configured display names (#9327)", () => {
  test("native labels do not mark a profile stale", () => {
    buildDesktop3pRegistry(["gpt-5.6-sol"], []);
    const config = { providers: {}, claudeCode: {} } as unknown as OcxConfig;
    expect(desktopAppliedLabelsStale(config, [
      { name: desktop3pAlias("native", "gpt-5.6-sol"), label: "GPT 5.6 SOL (native)" },
    ])).toBe(false);
    buildDesktop3pRegistry([], []);
  });

  test("customModels.displayName precedes modelDisplayNames while preserving ids, tiers, 1M flags, and native isolation", () => {
    const config = {
      providers: {
        native: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", modelDisplayNames: { "gpt-5.6-sol": "Never Native" } },
        openai: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", modelDisplayNames: { "gpt-6.2-sol": "Shadowed", "bracket-custom": "Provider Rescue" } },
        anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", modelDisplayNames: { "claude-opus-4-8": "₂Opus 4.8" } },
        deepseek: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1" },
      },
      customModels: [
        { id: "c0", provider: "native", modelId: "gpt-5.6-sol", displayName: "Never Custom Native", addedAt: "2026-12-04T00:00:00Z" },
        { id: "c1", provider: "openai", modelId: "gpt-6.2-sol", displayName: "₁Sol 6.2", addedAt: "2026-12-04T00:00:00Z" },
        { id: "c2", provider: "openai", modelId: "bracket-custom", displayName: "Bad [1m]", addedAt: "2026-12-04T00:00:00Z" },
      ],
    } as unknown as OcxConfig;
    const routed = [
      { provider: "openai", id: "gpt-6.2-sol", contextWindow: 1_000_000 },
      { provider: "openai", id: "bracket-custom" },
      { provider: "anthropic", id: "claude-opus-4-8" },
      { provider: "deepseek", id: "deepseek-flash" },
    ];
    const options = desktop3pModelOptions(undefined, config);
    const plain = generateDesktop3pModels(["gpt-5.6-sol"], routed);
    const named = generateDesktop3pModels(["gpt-5.6-sol"], routed, undefined, undefined, options);
    expect(named.map(m => ({ ...m, labelOverride: "" }))).toEqual(plain.map(m => ({ ...m, labelOverride: "" })));
    expect(named.map(m => m.labelOverride)).toEqual(["GPT 5.6 Sol (native)", "₁Sol 6.2", "Provider Rescue", "₂Opus 4.8", "Deepseek Flash (deepseek)"]);

    const profile = reconcileDesktopProfile(undefined, ["native/gpt-5.6-sol", ...routed.map(r => `${r.provider}/${r.id}`)].map(route => ({ route, label: route })));
    const withProfile = generateDesktop3pModels(["gpt-5.6-sol"], routed, profile, undefined, options);
    expect(new Map(withProfile.map(m => [m.name, m.labelOverride])).get("claude-opus-4-8")).toBe("₂Opus 4.8");
    expect(withProfile.map(m => m.labelOverride)).toContain("GPT 5.6 Sol (native)");
    expect(withProfile.map(m => m.labelOverride)).toContain("₁Sol 6.2");
    // Synced empty-profile wire slots colliding with native slugs stay non-stale until renamed; live anthropic passthrough detects clear.
    const collideCfg = {
      providers: {
        openrouter: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", models: ["llama-4-1370"] },
        anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", modelDisplayNames: { "claude-opus-4-8": "₂Opus 4.8" } },
      },
      claudeCode: { desktopProfile: emptyDesktopProfile() },
    } as unknown as OcxConfig;
    const synced = generateDesktop3pModels(["gpt-5.6-luna"], [{ provider: "openrouter", id: "llama-4-1370" }, { provider: "anthropic", id: "claude-opus-4-8" }],
      emptyDesktopProfile(), undefined, desktop3pModelOptions(undefined, collideCfg)).map(m => ({ name: m.name, label: m.labelOverride }));
    expect(desktopAppliedLabelsStale(collideCfg, synced)).toBe(false);
    expect(desktopAppliedLabelsStale({ ...collideCfg, providers: { ...collideCfg.providers, anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com" } } }, synced)).toBe(true);
    buildDesktop3pRegistry([], []);
    expect(desktopAppliedLabelsStale({ ...config, claudeCode: { desktopProfile: emptyDesktopProfile() } }, [
      { name: desktop3pAlias("openai", "gpt-6.2-sol"), label: "GPT 6.2 Sol (openai)" },
    ])).toBe(true);
  });

  test("writeDesktop3pConfig and guard reject or fall back on >80-char, bracketed, blank, and control-char labels", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-labels-"));
    const [prevDir, prevHome] = [process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR, process.env.OPENCODEX_HOME];
    process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = dir;
    process.env.OPENCODEX_HOME = join(dir, "ocx");
    try {
      const ids = ["good", "overlong", "bracketed", "blank", "ctrl", "sep"];
      saveConfig({
        port: 4096, defaultProvider: "test",
        providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ids,
          modelDisplayNames: { good: "₄GLM 5.4", overlong: "x".repeat(81) } } },
        customModels: [
          { id: "1", provider: "test", modelId: "bracketed", displayName: "Bad [1m]", addedAt: "2026-12-04T00:00:00Z" },
          { id: "2", provider: "test", modelId: "blank", displayName: "   ", addedAt: "2026-12-04T00:00:00Z" },
          { id: "3", provider: "test", modelId: "ctrl", displayName: "Bad\u0007Name", addedAt: "2026-12-04T00:00:00Z" },
          { id: "4", provider: "test", modelId: "sep", displayName: "Bad\u2028Name", addedAt: "2026-12-04T00:00:00Z" },
        ],
      } as unknown as OcxConfig);
      const res = writeDesktop3pConfig(4096, [], ids.map(id => ({ provider: "test", id })), "k", "static", undefined, undefined, { lockPath: join(dir, "locks", "desktop.sqlite") });
      expect(res.written).toBe(true);
      const written = JSON.parse(readFileSync(res.path, "utf8")) as { inferenceModels: Desktop3pModelEntry[] };
      expect(written.inferenceModels.map(m => m.labelOverride)).toEqual(["₄GLM 5.4", "Overlong (test)", "Bracketed (test)", "Blank (test)", "Ctrl (test)", "Sep (test)"]);
      for (const bad of ["", "   ", "a\u0000b", "a\u009bb", "a\u2028b"]) {
        expect(isDesktop3pLabelValid(bad)).toBe(false);
        expect(() => assertDesktop3pModelsValid([{ name: "claude-opus-4-8-abc", labelOverride: bad, anthropicFamilyTier: "opus" }])).toThrow(/blank or contains control/);
      }
    } finally {
      if (prevDir === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR; else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = prevDir;
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = prevHome;
      buildDesktop3pRegistry([], []);
      removeTreeWithRetry(dir);
    }
  });
});
