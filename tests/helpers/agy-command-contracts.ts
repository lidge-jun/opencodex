import { expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { parseAgyTaskArgs, runAgyTaskCommand } from "../../src/cli/agy-task-command";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { registerTaskDelegationComboMcpTool } from "../../src/task-delegation-combo/mcp-tool";
import { selectAgyTargetWithJev } from "../../src/task-delegation-combo/jev-selector";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function withWorkspaceCleanup(check: () => Promise<void>) {
  try {
    await check();
  } finally {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  }
}

async function assertJEVCannotEscapeTheChosenEffortLadderForS() {
    for (const targetKey of ["unknown", "antigravity-acp/gemini-3.8-flash"]) {
    const selected = await selectAgyTargetWithJev({
      config: getDefaultConfig(),
      combo: { decisionQuotaSignals: false, gptTargets: [], agyTargets: [{ model: "gemini-3.8-flash", reasoningEfforts: ["low"] }] },
      request: { workspace: "workspace", task: "inspect" },
      resolveDecision: async () => ({ targetKey, effort: "high", gate: "apply", latencyMs: 1, backend: "typesafe" }),
    });
    expect(selected.reasoningEffort).toBe("low");
    expect(selected.decision).toMatchObject({ targetKey: "antigravity-acp/gemini-3.8-flash", effort: "low" });
  }
  }

async function assertJEVCanDistinguishTwoRowsWithTheSameModel() {
    let duplicateKeys: string[] = [];
    const selected = await selectAgyTargetWithJev({
      config: getDefaultConfig(),
      combo: { decisionQuotaSignals: false, gptTargets: [], agyTargets: [
        { model: "claude-example", reasoningEfforts: ["low"] },
        { model: "claude-example", reasoningEfforts: ["high"] },
      ] },
      request: { task: "Choose the high-effort row", workspace: "workspace" },
      resolveDecision: async options => {
        duplicateKeys = options.candidates.map(candidate => candidate.key);
        return { ...options.fallback, targetKey: options.candidates[1]!.key, effort: "high", gate: "apply", latencyMs: 1, backend: "typesafe" };
      },
    });
    expect(new Set(duplicateKeys).size).toBe(2);
    expect(selected).toMatchObject({ model: "claude-example", reasoningEffort: "high" });
  }

async function assertTheOneShotJEVDefaultIsBoundedByThe() {
    const budgets: Array<number | undefined> = [];
    for (const timeoutMs of [120_000, 900]) {
      await selectAgyTargetWithJev({
        config: getDefaultConfig(),
        combo: { decisionQuotaSignals: false, gptTargets: [], agyTargets: [{ model: "gemini-3.8-flash" }] },
        request: { workspace: "workspace", task: "inspect" },
        timeoutMs,
        resolveDecision: async options => {
          budgets.push(options.timeoutMs);
          return { ...options.fallback, gate: "apply", latencyMs: 1, backend: "typesafe" };
        },
      });
    }
    expect(budgets).toEqual([4_000, 900]);
  }

export async function verifyJEVRespectsTaskEffortAndDeadline() {
  await withWorkspaceCleanup(assertJEVCannotEscapeTheChosenEffortLadderForS);
  await withWorkspaceCleanup(assertJEVCanDistinguishTwoRowsWithTheSameModel);
  await withWorkspaceCleanup(assertTheOneShotJEVDefaultIsBoundedByThe);
}

async function assertMCPCloseSessionSkipsABusyTurnAndClosesThe() {
    const workspace = makeTempDir("ocx-busy-mcp-");
    const config = {
      ...getDefaultConfig(),
      agyDelegation: { enabled: true, allowedWorkspaces: [workspace] },
      taskDelegationCombos: { default: {
        gptTargets: [{ provider: "openai", model: "gpt-6-luna" }],
        agyTargets: [{ model: "gemini-3.8-flash" }],
      } },
    };
    const closed: string[] = [];
    let invoke!: (input: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<{ isError: boolean }>;
    let status: "busy" | "completed" | "failed" = "busy";
    registerTaskDelegationComboMcpTool({
      server: { registerTool: (_name: string, _opts: unknown, call: typeof invoke) => { invoke = call; } } as never,
      sessionPool: {
        hasSession: () => true,
        runTurn: async () => ({ ...(status === "busy" ? { sessionId: "same" } : { sessionReused: true }), status, diagnostics: {} }),
        closeSession: async (id: string) => closed.push(id),
      } as never,
      controller: new AbortController(), pending: new Set(), readFullConfig: () => ({ ok: true, config }),
    });
    const input = { task: "Continue", workspace, sessionId: "same", closeSession: true };
    const extra = { signal: new AbortController().signal };
    expect((await invoke(input, extra)).isError).toBe(true);
    expect(closed).toEqual([]);
    status = "completed";
    expect((await invoke(input, extra)).isError).toBe(false);
    expect(closed).toEqual(["same"]);
    status = "failed";
    expect((await invoke(input, extra)).isError).toBe(true);
    expect(closed).toEqual(["same", "same"]);
  }

async function assertKeepsInjectedMCPProgressNotificationsWhenTheRunnerOnly() {
    const root = makeTempDir("ocx-agy-mcp-progress-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const host = createAgyDelegationMcpServer(
      { configDir: join(root, "home") },
      {
        readConfig: () => resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] }),
        runTask: async (_req, opts) => {
          opts.onProgress?.({ phase: "running", toolCallsObserved: 2 });
          return {
            status: "completed",
            summary: "done",
            changedFiles: [],
            observed: { gitRepo: true, changedFiles: [], changedFilesStatus: "observed", headChanged: false, snapshotTruncated: false, attribution: "workspace_delta_not_process_isolated", toolCallsObserved: 2, permissionRefusals: 0, verificationExecutedByOpenCodex: false },
            completion: { protocolCompleted: true, agentReportedOutcome: "claimed_complete", permissionRefused: false, partialExecution: false, independentlyVerified: false },
            agentReported: { summary: "done", changedFiles: [], verificationClaims: [] },
            diagnostics: { code: "ok", message: "done", outputTruncated: false },
            durationMs: 1,
          };
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "progress-test-client", version: "1.0.0" });
    const progress: Array<{ progress: number; message?: string }> = [];
    client.setNotificationHandler(ProgressNotificationSchema, notification => {
      progress.push(notification.params);
    });
    await Promise.all([host.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({
        name: "delegate_antigravity_task",
        arguments: { task: "Check", workspace: ws },
        _meta: { progressToken: "injected-progress" },
      });
      expect(progress).toHaveLength(1);
      expect(progress[0]?.message).toContain("running");
    } finally {
      host.stop();
      await host.waitForPending();
      await client.close();
      await host.server.close();
    }
  }

async function assertAnIdleChildMustRespectAReducedConcurrencyLimit() {
    const root = makeTempDir("agy-resume-limit-");
    const { acquireCrossProcessSlot } = await import("../../src/agy-delegation/lock");
    const idle = acquireCrossProcessSlot(root, 2, join(root, "a"), process.platform);
    const active = acquireCrossProcessSlot(root, 2, join(root, "b"), process.platform);
    if (!idle.ok || !active.ok) throw new Error("expected both slots");
    try {
      expect(idle.markChildLaunched?.()).toBe(true);
      expect(idle.markChildIdle?.()).toBe(true);
      expect(active.markChildLaunched?.()).toBe(true);
      expect(idle.markChildLaunched?.(1)).toBe(false);
      expect(idle.getLaunchFailureReason?.()).toBe("concurrency_limit");
    } finally {
      active.release();
      idle.release();
    }
  }

export async function verifyMCPHonorsSessionLimitsAndProgress() {
  await withWorkspaceCleanup(assertMCPCloseSessionSkipsABusyTurnAndClosesThe);
  await withWorkspaceCleanup(assertKeepsInjectedMCPProgressNotificationsWhenTheRunnerOnly);
  await withWorkspaceCleanup(assertAnIdleChildMustRespectAReducedConcurrencyLimit);
}

async function assertRejectsModelAndEffortOverridesWhenATaskDelegation() {
    const base = ["run", "--workspace", "/tmp/repo", "--task", "fix"];
    expect(parseAgyTaskArgs([...base, "--combo", "default"])?.subcommand).toBe("run");
    for (const overrides of [
      ["--model", "gpt-6"],
      ["--effort", "high"],
      ["--model", "gpt-6", "--effort", "high"],
    ]) {
      expect(parseAgyTaskArgs([...base, "--combo", "default", ...overrides])).toBeNull();
      expect(parseAgyTaskArgs([...base, ...overrides, "--combo", "default"])).toBeNull();
    }
  }

async function assertRejectsSessionOnOneShotOcxAgyTaskRun() {
    const root = makeTempDir("agy-task-cli-session-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });

    for (const extra of [[], ["--combo", "default"]]) {
      const out: string[] = [];
      const err: string[] = [];
      const jsonCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task", "Continue", "--session", "sess-1", ...extra, "--json"], {
        configDir: root,
        env: {},
        stdout: line => out.push(line),
        stderr: line => err.push(line),
      });
      expect(jsonCode).toBe(64);
      expect(JSON.parse(out[0]!)).toMatchObject({
        status: "invalid_request",
        diagnostics: { code: "session_not_supported_in_cli" },
      });

      const textOut: string[] = [];
      const textErr: string[] = [];
      const textCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task", "Continue", "--session", "sess-1", ...extra], {
        configDir: root,
        env: {},
        stdout: line => textOut.push(line),
        stderr: line => textErr.push(line),
      });
      expect(textCode).toBe(64);
      expect(textErr.join("\n")).toContain("--session");
    }
  }

export async function verifyOneShotCLIRejectsAmbiguousSelectorsAndSessions() {
  await withWorkspaceCleanup(assertRejectsModelAndEffortOverridesWhenATaskDelegation);
  await withWorkspaceCleanup(assertRejectsSessionOnOneShotOcxAgyTaskRun);
}
