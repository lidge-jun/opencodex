import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CLAUDE_CLI_PROFILE_NAME,
  allocateClaudeCliProfileSlug,
  assertIsolatedFromDefaultClaudeHome,
  createClaudeCliProfile,
  formatClaudeProfileDisplayLabel,
  listClaudeCliProfiles,
  readClaudeCliSettings,
  readClaudeProfileLocalIdentity,
  readNamedProfileCredentialsFile,
  recordClaudeCliProfileIdentity,
  removeClaudeCliProfile,
  resolveClaudeCliProfile,
  selectClaudeCliProfile,
  selectedClaudeCliProfile,
  updateClaudeCliSettings,
} from "../../src/adapters/claude-cli/account-profiles";
import { buildArgs } from "../../src/adapters/claude-cli/adapter";
import {
  CLAUDE_CLI_INTERACTIVE_ONLY,
  CLAUDE_CLI_LOCAL_ONLY,
  claudeCliPolicyRefusal,
  isClaudeCliDelegationOpen,
  setClaudeDelegationEnvStateForTests,
} from "../../src/adapters/claude-cli/delegation";
import { CLAUDE_CLI_PROFILE } from "../../src/adapters/claude-cli/profiles";
import { handleInboundControlRequest } from "../../src/adapters/claude-cli/stream-control";
import {
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setPlatformForTests,
} from "../../src/lib/windows-secret-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxParsedRequest, OcxProviderConfig } from "../../src/types";

let workDir: string;
let configDir: string;
let defaultClaudeHome: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ocx-claude-profiles-"));
  configDir = join(workDir, "ocx-home");
  defaultClaudeHome = join(workDir, "default-claude");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(defaultClaudeHome, { recursive: true, mode: 0o700 });
  setClaudeDelegationEnvStateForTests();
});

afterEach(() => {
  setClaudeDelegationEnvStateForTests();
  removeTreeWithRetry(workDir);
});

describe("Claude Code (SDK) multi-account profile store + zero-friction labels", () => {
  test("CLAUDE_CLI_PROFILE exposes 1st-class Claude Code (SDK) displayName", () => {
    expect(CLAUDE_CLI_PROFILE.providerId).toBe("claude-cli");
    expect(CLAUDE_CLI_PROFILE.displayName).toBe("Claude Code (SDK)");
  });

  test("creating profiles with omitted/empty label auto-assigns account-2, account-3", async () => {
    const opts = { configDir, defaultClaudeHome };
    const p2 = await createClaudeCliProfile({}, opts);
    expect(p2.name).toBe("account-2");
    expect(p2.isDefault).toBe(false);
    expect(p2.configDir).toBe(join(configDir, "claude-cli-profiles", "account-2"));
    expect(p2.displayLabel).toBe("account-2");

    const p3 = await createClaudeCliProfile({ label: "   " }, opts);
    expect(p3.name).toBe("account-3");
    expect(p3.displayLabel).toBe("account-3");

    // Removing account-2 lets the next zero-friction creation cleanly reuse account-2.
    await removeClaudeCliProfile("account-2", opts);
    const reused = await createClaudeCliProfile({}, opts);
    expect(reused.name).toBe("account-2");
  });

  test("free-form optional label derives a clean slug and persists label separately", async () => {
    const opts = { configDir, defaultClaudeHome };
    const created = await createClaudeCliProfile({ label: "My Team Seat!" }, opts);
    expect(created.name).toBe("my-team-seat");
    expect(created.label).toBe("My Team Seat!");
    expect(created.displayLabel).toBe("My Team Seat!");

    // Colliding free-form label auto-disambiguates without failing.
    const second = await createClaudeCliProfile({ label: "My Team Seat!" }, opts);
    expect(second.name).toBe("my-team-seat-2");
    expect(second.label).toBe("My Team Seat!");
  });

  test("real email, org, and subscription tier become primary displayLabel without storing tokens", async () => {
    const opts = { configDir, defaultClaudeHome };
    const created = await createClaudeCliProfile({ label: "Secondary" }, opts);
    const dir = created.configDir!;

    // Write isolated .claude.json and .credentials.json inside profileDir (mode 0600).
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({
      oauthAccount: {
        accountUuid: "acct-uuid-2",
        emailAddress: "alice@example.com",
        organizationName: "Acme Labs",
        billingType: "max_20x",
      },
    }), { mode: 0o600 });
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: {
        accessToken: "test-profile-access-value",
        refreshToken: "test-profile-refresh-value",
        expiresAt: Date.now() + 3_600_000,
        rateLimitTier: "default_claude_max_20x",
      },
    }), { mode: 0o600 });

    const resolved = resolveClaudeCliProfile(created.name, opts)!;
    expect(resolved.hasLocalCredentials).toBe(true);
    expect(resolved.identity.email).toBe("alice@example.com");
    expect(resolved.identity.organizationName).toBe("Acme Labs");
    expect(resolved.identity.subscriptionTier).toBe("Max 20x");
    expect(resolved.displayLabel).toBe("alice@example.com (Acme Labs · Max 20x)");

    // Sibling ../.claude.json is NEVER read for a named profile.
    writeFileSync(join(configDir, "claude-cli-profiles", ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "wrong-sibling@example.com" },
    }), { mode: 0o600 });
    const other = await createClaudeCliProfile({}, opts);
    expect(readClaudeProfileLocalIdentity(other.configDir!).email).toBeUndefined();

    // Recording extracted identity persists only non-secret fields, never tokens.
    recordClaudeCliProfileIdentity(created.name, resolved.identity, configDir);
    const rawSettings = readFileSync(join(configDir, "claude-cli-settings.json"), "utf8");
    expect(rawSettings).toContain("alice@example.com");
    expect(rawSettings).not.toContain("test-profile-access-value");
    expect(rawSettings).not.toContain("test-profile-refresh-value");
  });

  test("security: refuses symlinks on profile root, profile dir, credentials, and settings", async () => {
    const opts = { configDir, defaultClaudeHome };
    const created = await createClaudeCliProfile({}, opts);
    const dir = created.configDir!;

    // Symlinked .credentials.json must be rejected.
    const decoy = join(workDir, "decoy-creds.json");
    writeFileSync(decoy, JSON.stringify({
      claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 60_000 },
    }), { mode: 0o600 });
    symlinkSync(decoy, join(dir, ".credentials.json"));
    expect(readNamedProfileCredentialsFile(dir)).toBeNull();

    // Symlinked profile dir is skipped on listing and refused on removal.
    const externalDir = join(workDir, "external-dir");
    mkdirSync(externalDir, { mode: 0o700 });
    symlinkSync(externalDir, join(configDir, "claude-cli-profiles", "evil-link"));
    expect(listClaudeCliProfiles(opts).map(p => p.name)).not.toContain("evil-link");
    expect(() => removeClaudeCliProfile("evil-link", opts)).toThrow(/symlink/i);

    // Symlinked profile root is rejected on creation.
    const symlinkRoot = join(workDir, "symlink-root");
    symlinkSync(externalDir, symlinkRoot);
    await expect(createClaudeCliProfile({}, { configDir, profilesRoot: symlinkRoot, defaultClaudeHome }))
      .rejects.toThrow(/symlink/i);
  });

  test("security: enforces non-overlap with ~/.claude and inherited CLAUDE_CONFIG_DIR", () => {
    expect(() =>
      assertIsolatedFromDefaultClaudeHome(defaultClaudeHome, { configDir, defaultClaudeHome }),
    ).toThrow(/isolated/i);
    expect(() =>
      assertIsolatedFromDefaultClaudeHome(join(defaultClaudeHome, "sub"), { configDir, defaultClaudeHome }),
    ).toThrow(/isolated/i);
    expect(() =>
      assertIsolatedFromDefaultClaudeHome(join(workDir, "host-claude"), {
        configDir,
        defaultClaudeHome,
        hostClaudeConfigDir: join(workDir, "host-claude"),
      }),
    ).toThrow(/isolated/i);
  });

  describe("Windows filesystem with a macOS Keychain", () => {
    const success = { success: true, exitCode: 0, timedOut: false, stdout: "" };

    beforeEach(() => {
      setPlatformForTests("win32");
      setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
      setIcaclsRunnerForTests(() => success); // Config mutation lock.
    });

    afterEach(() => {
      setAsyncIcaclsRunnerForTests(null);
      setIcaclsRunnerForTests(null);
      setPlatformForTests(null);
      resetHardenedStateForTests();
    });

    test("hardens both directories and ignores synthetic mode bits on reads and removal", async () => {
      const root = join(configDir, "claude-cli-profiles");
      const dir = join(root, "work");
      const events: string[] = [];
      setAsyncIcaclsRunnerForTests(async ([path, step]) => {
        if (step === "/grant:r") events.push(path);
        return success;
      });
      const opts = {
        configDir, defaultClaudeHome, platform: "darwin" as const,
        deleteKeychainService: async () => {
          events.push("keychain");
          return "absent" as const;
        },
      };
      mkdirSync(root);
      if (process.platform !== "win32") chmodSync(root, 0o777);
      await createClaudeCliProfile({ name: "work" }, opts);
      expect(events).toEqual([root, "keychain", dir]);
      const file = join(dir, ".credentials.json");
      writeFileSync(file, JSON.stringify({
        claudeAiOauth: { accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 60_000 },
      }));
      if (process.platform !== "win32") {
        // Mimic the mode bits reported by Windows, even under a restrictive umask.
        expect(lstatSync(root).mode & 0o777).toBe(0o777);
        chmodSync(dir, 0o777);
        chmodSync(file, 0o666);
      }
      expect(resolveClaudeCliProfile("work", opts)?.configDir).toBe(dir);
      expect(readNamedProfileCredentialsFile(dir, opts.platform)?.credentials.access).toBe("tok");
      await removeClaudeCliProfile("work", opts);
      expect(lstatSync(dir, { throwIfNoEntry: false })).toBeUndefined();
    });

    test.each(["root", "profile"])("rejects a failed %s ACL and allows retry", async target => {
      const root = join(configDir, "claude-cli-profiles");
      const dir = join(root, "work");
      const denied = target === "root" ? root : dir;
      const opts = {
        configDir, defaultClaudeHome, platform: "darwin" as const,
        deleteKeychainService: async () => "absent" as const,
      };
      setAsyncIcaclsRunnerForTests(async ([path]) =>
        path === denied ? { ...success, success: false, exitCode: 1 } : success);
      await expect(createClaudeCliProfile({ name: "work" }, opts)).rejects.toThrow(/EICACLS/);
      expect(lstatSync(dir, { throwIfNoEntry: false })).toBeUndefined();
      expect(readClaudeCliSettings(configDir).profiles).not.toHaveProperty("work");
      setAsyncIcaclsRunnerForTests(async () => success);
      expect((await createClaudeCliProfile({ name: "work" }, opts)).configDir).toBe(dir);
    });
  });

  test("security: POSIX mode checks reject world-readable credentials file", async () => {
    if (process.platform === "win32") return;
    const opts = { configDir, defaultClaudeHome };
    const created = await createClaudeCliProfile({}, opts);
    const credPath = join(created.configDir!, ".credentials.json");
    writeFileSync(credPath, JSON.stringify({
      claudeAiOauth: { accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 60_000 },
    }), { mode: 0o644 });
    chmodSync(credPath, 0o644);
    expect(readNamedProfileCredentialsFile(created.configDir!)).toBeNull();
    chmodSync(credPath, 0o600);
    expect(readNamedProfileCredentialsFile(created.configDir!)?.credentials.access).toBe("tok");
  });

  test("select, remove resets active selection to default, and default cannot be deleted", async () => {
    const opts = { configDir, defaultClaudeHome };
    const p2 = await createClaudeCliProfile({}, opts);
    selectClaudeCliProfile(p2.name, opts);
    expect(selectedClaudeCliProfile(opts).name).toBe("account-2");

    await expect(removeClaudeCliProfile(DEFAULT_CLAUDE_CLI_PROFILE_NAME, opts)).rejects.toThrow(/named/i);
    await removeClaudeCliProfile(p2.name, opts);
    expect(selectedClaudeCliProfile(opts).name).toBe("default");
    expect(lstatSync(p2.configDir!, { throwIfNoEntry: false })).toBeUndefined();
    expect(readClaudeCliSettings(configDir).selected).toBe("default");
  });

  test("allocateClaudeCliProfileSlug validates explicit slugs and rejects default", () => {
    expect(allocateClaudeCliProfileSlug(new Set())).toBe("account-2");
    expect(allocateClaudeCliProfileSlug(new Set(["account-2"]))).toBe("account-3");
    expect(() => allocateClaudeCliProfileSlug(new Set(), { name: "default" })).toThrow(/Invalid/);
    expect(() => allocateClaudeCliProfileSlug(new Set(["work"]), { name: "work" })).toThrow(/already exists/);
    expect(formatClaudeProfileDisplayLabel("default", {}, undefined)).toBe("Default (OS Login)");
  });
});

describe("default-open delegation + 3-state env semantics + tool lockdown", () => {
  test("default-open allows local, subagents, combos, Hub, and Child turns", () => {
    setClaudeDelegationEnvStateForTests("unset");
    expect(isClaudeCliDelegationOpen(configDir)).toBe(true);

    const subagentHeaders = new Headers({ "x-codex-parent-thread-id": "thr_parent" });
    expect(claudeCliPolicyRefusal({ headers: subagentHeaders, local: true }, { configDir })).toBeUndefined();
    expect(claudeCliPolicyRefusal({ comboAttempt: true, local: true }, { configDir })).toBeUndefined();
    expect(claudeCliPolicyRefusal({ internalDecisionCall: true, local: true }, { configDir })).toBeUndefined();
    expect(claudeCliPolicyRefusal({ subagentFallback: true, local: true }, { configDir })).toBeUndefined();
    expect(claudeCliPolicyRefusal({ local: false }, { configDir })).toBeUndefined();
  });

  test("3-state env: 0 restricts even when config is open; inherited 1 allows even when config opts out; unset defers to config", () => {
    // 1) unset + config opt-out -> restricts delegated and remote turns, allows local interactive
    setClaudeDelegationEnvStateForTests("unset");
    updateClaudeCliSettings({ delegationMode: "local-interactive-only" }, configDir);
    expect(isClaudeCliDelegationOpen(configDir)).toBe(false);

    const subRefusal = claudeCliPolicyRefusal(
      { headers: new Headers({ "x-codex-parent-thread-id": "thr_1" }), local: true },
      { configDir },
    );
    expect(subRefusal?.status).toBe(403);
    expect(subRefusal?.code).toBe(CLAUDE_CLI_INTERACTIVE_ONLY);

    const remoteRefusal = claudeCliPolicyRefusal({ headers: new Headers(), local: false }, { configDir });
    expect(remoteRefusal?.status).toBe(403);
    expect(remoteRefusal?.code).toBe(CLAUDE_CLI_LOCAL_ONLY);

    expect(claudeCliPolicyRefusal({ headers: new Headers(), local: true }, { configDir })).toBeUndefined();

    // 2) inherited OS 1 overrides config opt-out
    setClaudeDelegationEnvStateForTests("allow");
    expect(isClaudeCliDelegationOpen(configDir)).toBe(true);
    expect(claudeCliPolicyRefusal({ comboAttempt: true, local: false }, { configDir })).toBeUndefined();

    // 3) env 0 restricts even when config is open
    updateClaudeCliSettings({ delegationMode: "open" }, configDir);
    setClaudeDelegationEnvStateForTests("restrict");
    expect(isClaudeCliDelegationOpen(configDir)).toBe(false);
    expect(claudeCliPolicyRefusal({ comboAttempt: true, local: true }, { configDir })?.code)
      .toBe(CLAUDE_CLI_INTERACTIVE_ONLY);
  });

  test("built-in tool, MCP, and filesystem lockdown stays enforced when delegation is open", () => {
    setClaudeDelegationEnvStateForTests("allow");
    const parsed = {
      modelId: "claude-sonnet-5",
      context: { messages: [] },
      options: {},
    } as unknown as OcxParsedRequest;
    const provider = {
      adapter: "claude-cli",
      baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl,
    } as OcxProviderConfig;
    const args = buildArgs(CLAUDE_CLI_PROFILE, parsed, provider);
    expect(args).toContain("--tools");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--setting-sources");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");

    // Built-in Bash/Read tools are unconditionally denied via control_request can_use_tool.
    const denied = handleInboundControlRequest("req_1", {
      subtype: "can_use_tool",
      tool_name: "Bash",
      tool_use_id: "tu_1",
      input: { command: "rm -rf /" },
    }, { activeTurn: true, allowedToolNames: new Set(["mcp__opencodex__search"]) });
    expect((denied.response as { response?: { behavior?: string } }).response?.behavior).toBe("deny");
  });
});
