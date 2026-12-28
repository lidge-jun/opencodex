import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAcpPolicyRefusal } from "../../src/adapters/agy-acp/policy";
import { resolveAgyDelegationConfig, validateAgyDelegationConfigCandidate } from "../../src/agy-delegation/config";
import { runAgyTaskCommand } from "../../src/cli/agy-task-command";
import { loadConfig } from "../../src/config";
import { configDiagnosticsFromRaw, validateConfigCandidate } from "../../src/config/diagnostics";
import { armClaudeCodeBaseline, saveConfigPreservingClaudeCode } from "../../src/config/live-reconcile";
import { getConfigPath } from "../../src/config/paths";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agyDelegation config schema, Windows path support, and agy-acp policy preservation", () => {
  test("degrades malformed agyDelegation on load without dropping providers, and rejects invalid writes", () => {
    const raw = JSON.stringify({
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1" },
      },
      agyDelegation: {
        enabled: "yes",
        allowedWorkspaces: ["relative/path"],
      },
    });
    const diag = configDiagnosticsFromRaw(raw);
    expect(diag.source).toBe("file");
    expect(diag.error).toBeNull();
    expect(resolveAgyDelegationConfig(diag.config.agyDelegation).enabled).toBe(false);

    const candidate = validateConfigCandidate({
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1" },
      },
      agyDelegation: {
        enabled: true,
        binaryPath: "relative/agy.exe",
      },
    });
    expect(candidate.ok).toBe(false);
    if (!candidate.ok) expect(candidate.error).toContain("agyDelegation.binaryPath");
  });

  test("accepts valid host-native custom agy path, executionMode, and workspace allowlist, and flags invalid binaryPath", () => {
    const sampleBin = process.platform === "win32" ? "C:\\Program Files\\Antigravity\\agy.exe" : "/opt/antigravity/agy";
    const sampleWs = process.platform === "win32" ? "D:\\Worktrees\\opencodex-fix" : "/tmp/opencodex-fix";
    const issues = validateAgyDelegationConfigCandidate({
      enabled: true,
      binaryPath: sampleBin,
      allowedWorkspaces: [sampleWs],
      defaultTimeoutMs: 180_000,
      maxConcurrentTasks: 2,
      executionMode: "accept-edits",
    });
    expect(issues).toEqual([]);

    const badMode = validateAgyDelegationConfigCandidate({ executionMode: "unsafe" });
    expect(badMode.length).toBe(1);
    expect(badMode[0]?.path).toEqual(["agyDelegation", "executionMode"]);

    const badResolved = resolveAgyDelegationConfig({
      enabled: true,
      binaryPath: "relative/agy",
      allowedWorkspaces: [sampleWs],
    });
    expect(badResolved.invalidBinaryPath).toBe(true);
    expect(badResolved.binaryPath).toBeUndefined();
  });

  test.skipIf(process.platform !== "win32")("accepts Windows drive-letter paths in agyDelegation config", () => {
    const issues = validateAgyDelegationConfigCandidate({
      enabled: true,
      binaryPath: "C:\\Program Files\\Antigravity\\agy.exe",
      allowedWorkspaces: ["D:\\Worktrees\\opencodex-fix"],
      defaultTimeoutMs: 180_000,
      maxConcurrentTasks: 2,
      executionMode: "accept-edits",
    });
    expect(issues).toEqual([]);
  });

  test("a restricted agy-acp row keeps its interactive-only and local-only guards, and an unrestricted row has none", () => {
    const subagentHeaders = new Headers({ "x-codex-parent-thread-id": "parent-1" });
    const restricted = { restrictToLocalInteractive: true };
    const refusal = agyAcpPolicyRefusal({ headers: subagentHeaders, local: true }, restricted);
    expect(refusal?.status).toBe(403);
    expect(refusal?.code).toBe("agy_acp_interactive_only");

    const remoteRefusal = agyAcpPolicyRefusal({ headers: new Headers(), local: false }, restricted);
    expect(remoteRefusal?.status).toBe(403);
    expect(remoteRefusal?.code).toBe("agy_acp_local_only");
    expect(agyAcpPolicyRefusal({ headers: subagentHeaders, local: false }, {})).toBeUndefined();
  });

  test("preserves initial CLI agyDelegation opt-in across unrelated live proxy config saves", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-live-reconcile-"));
    tempDirs.push(root);
    const configDir = join(root, "home");
    const ws = join(root, "ws");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    const prevHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = configDir;
    try {
      writeFileSync(
        getConfigPath(),
        JSON.stringify({ port: 10100, defaultProvider: "openai", providers: {} }, null, 2),
        "utf8",
      );
      const liveConfig = loadConfig();
      armClaudeCodeBaseline(liveConfig);
      const enableCode = await runAgyTaskCommand(["enable", "--workspace", ws, "--mode", "auto", "--json"], {
        configDir,
        env: {},
        stdout: () => {},
        stderr: () => {},
      });
      expect(enableCode).toBe(0);

      liveConfig.codexAutoStart = true;
      saveConfigPreservingClaudeCode(liveConfig);

      const reloaded = loadConfig();
      expect(reloaded.codexAutoStart).toBe(true);
      expect(reloaded.agyDelegation?.enabled).toBe(true);
      expect(reloaded.agyDelegation?.executionMode).toBe("auto");
      expect(reloaded.agyDelegation?.allowedWorkspaces).toEqual([realpathSync.native(ws)]);
    } finally {
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
    }
  });
});
