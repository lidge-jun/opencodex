import { describe, expect, test } from "bun:test";
import { agyAcpPolicyRefusal } from "../../src/adapters/agy-acp/policy";
import { resolveAgyDelegationConfig, validateAgyDelegationConfigCandidate } from "../../src/agy-delegation/config";
import { configDiagnosticsFromRaw, validateConfigCandidate } from "../../src/config/diagnostics";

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

  test("preserves existing agy-acp interactive-only and local-only routing guards regardless of delegation config", () => {
    const subagentHeaders = new Headers({ "x-codex-parent-thread-id": "parent-1" });
    const refusal = agyAcpPolicyRefusal({ headers: subagentHeaders, local: true });
    expect(refusal?.status).toBe(403);
    expect(refusal?.code).toBe("agy_acp_interactive_only");

    const remoteRefusal = agyAcpPolicyRefusal({ headers: new Headers(), local: false });
    expect(remoteRefusal?.status).toBe(403);
    expect(remoteRefusal?.code).toBe("agy_acp_local_only");
  });
});
