import { expect, test } from "bun:test";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgyAcpChild, AgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { resolveTaskDelegationCombosConfig } from "../../src/task-delegation-combo/config";
import { evaluateGptTargetQuota } from "../../src/task-delegation-combo/gpt-quota";
import { selectAgyTargetWithJev } from "../../src/task-delegation-combo/jev-selector";
import { isDecisionModelQuotaExhausted } from "../../src/task-delegation-combo/combo-agy-delegation";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { buildCodexExecArgs } from "../../src/task-delegation-combo/codex-task-arguments";
import { runLocalCodexGptTask } from "../../src/task-delegation-combo/codex-task-executor";
import { FakeAgyChild, makeTempDir, makeConfig, attachFakeAgySession, makeTempWorkspace, prepareFixture, restoreFixture } from "./task-combo-fixture";

async function assertRejectsUnknownExplicitSessionIdWithSessionNotFoundInsteadOf() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-missing-sess-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const pool = createAgyDelegationSessionPool();
    let gptCalls = 0;
    let jevCalls = 0;
    try {
      const res = await runTaskDelegationCombo(
        { task: "Continue missing", workspace: ws, sessionId: "does-not-exist" },
        { config: makeConfig(ws), configDir },
        {
          sessionPool: pool,
          runGptTask: async () => { gptCalls++; return { status: "completed", summary: "no", durationMs: 1 }; },
          resolveJevDecision: async ({ fallback }) => { jevCalls++; return { ...fallback, gate: "apply", latencyMs: 1, backend: "typesafe" }; },
        },
      );
      expect(res.status).toBe("invalid_request");
      expect(res.diagnostics.code).toBe("session_not_found");
      expect(res.diagnostics.doNotRetry).toBe(true);
      expect(gptCalls).toBe(0);
      expect(jevCalls).toBe(0);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertMapsRequestModeConstraintsAcceptanceCriteriaAndQualifiedProviderInRunLocalCodexGptTask() {
  prepareFixture();
  try {
    const builtPlan = buildCodexExecArgs(
      { provider: "acct-a", model: "gpt-6.1-sol", reasoningEffort: "high" },
      {
        task: "Refactor helper",
        workspace: "/tmp/ws",
        mode: "plan",
        constraints: ["No new deps"],
        acceptanceCriteria: ["bun test passes"],
      },
    );
    expect(builtPlan.ok).toBe(true);
    if (builtPlan.ok) {
      expect(builtPlan.args).toContain("--sandbox");
      expect(builtPlan.args).toContain("read-only");
      expect(builtPlan.args).toContain("acct-a/gpt-6.1-sol");
      expect(builtPlan.args.at(-2)).toBe("--");
      const prompt = builtPlan.args.at(-1)!;
      expect(prompt).toContain("No new deps");
      expect(prompt).toContain("bun test passes");
    }
    const builtWrite = buildCodexExecArgs(
      { provider: "openai", model: "gpt-6-luna" },
      { task: "Edit file", workspace: "/tmp/ws", mode: "accept-edits" },
    );
    expect(builtWrite.ok).toBe(true);
    if (builtWrite.ok) expect(builtWrite.args).toContain("workspace-write");
    const badMode = await runLocalCodexGptTask({
      target: { provider: "openai", model: "gpt-6-luna" },
      request: { task: "Bad mode", workspace: "/tmp/ws", mode: "yolo" as never },
    });
    expect(badMode).toMatchObject({ status: "failed", code: "unsupported_execution_mode", localError: true });
  } finally {
    restoreFixture();
  }
}

async function assertRejectsAGPTWorkspaceReplacedWhileReclaimingAnIdleSession() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-gpt-replacement-");
    const ws = join(root, "repo");
    const configDir = join(root, "config");
    mkdirSync(ws);
    mkdirSync(configDir);
    const sessionPool = createAgyDelegationSessionPool();
    sessionPool.reclaimIdleOverlapping = async () => {
      renameSync(ws, join(root, "original"));
      mkdirSync(ws);
      return true;
    };
    let calls = 0;
    const result = await runTaskDelegationCombo(
      { task: "Do not launch", workspace: ws },
      { config: makeConfig(ws), configDir },
      { sessionPool, runGptTask: async () => { calls++; return { status: "completed", summary: "unexpected", durationMs: 1 }; } },
    );
    expect(calls).toBe(0);
    expect(result.diagnostics.code).toBe("invalid_workspace");
  } finally {
    restoreFixture();
  }
}

async function assertRejectsAGPTWorkspaceOutsideTheCanonicalAuthorizationRootsBefore() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-combo-gpt-workspace-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const configDir = join(root, "ocx-home");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const config = makeConfig(allowed);
    let gptCalls = 0;
    const result = await runTaskDelegationCombo(
      { task: "Do not launch", workspace: outside },
      { config, configDir },
      { runGptTask: async () => { gptCalls++; return { status: "completed", summary: "unexpected", durationMs: 1 }; } },
    );
    expect(result.status).toBe("invalid_request");
    expect(result.diagnostics.code).toBe("workspace_not_authorized");
    expect(gptCalls).toBe(0);
  } finally {
    restoreFixture();
  }
}

async function assertSeparatesPublicTimeoutMsValidationFromRemainingInternalBudgetAndDeducts() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-budget-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const invalid = await runTaskDelegationCombo(
      { task: "Too short", workspace: ws, timeoutMs: 500 },
      { config: makeConfig(ws), configDir },
    );
    expect(invalid.status).toBe("invalid_request");
    expect(invalid.diagnostics.code).toBe("invalid_task_request");

    // Advance clock during GPT & JEV so remaining budget shrinks below 5_000 without failing validation.
    let clock = 10_000;
    let gptBudgetSeen: number | undefined;
    let jevBudgetSeen: number | undefined;
    const child = new FakeAgyChild();
    attachFakeAgySession(child, "sess-budget-ok", (_text, msgId) => {
      child.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
    });
    const okRes = await runTaskDelegationCombo(
      { task: "Tight budget", workspace: ws, timeoutMs: 6_000 },
      { config: makeConfig(ws), configDir },
      {
        now: () => clock,
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
        runGptTask: async ({ timeoutBudgetMs }) => {
          gptBudgetSeen = timeoutBudgetMs;
          clock += 2_000;
          return { status: "quota_exhausted", message: "exhausted", durationMs: 2_000, executionStarted: false };
        },
        resolveJevDecision: async ({ fallback, timeoutMs }) => {
          jevBudgetSeen = timeoutMs;
          clock += 1_500;
          return { ...fallback, gate: "apply", latencyMs: 1_500, backend: "typesafe" };
        },
        agyRunnerDeps: {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => makeTempWorkspace(root, "budget"),
          reap: async c => (c as unknown as FakeAgyChild).finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      },
    );
    expect(gptBudgetSeen).toBe(6_000);
    expect(jevBudgetSeen).toBe(4_000);
    expect(okRes.status).toBe("completed");

    // If JEV consumes the entire remaining budget, do NOT spawn AGY.
    clock = 20_000;
    let spawnedAfterOverrun = false;
    const overrunRes = await runTaskDelegationCombo(
      { task: "JEV overrun", workspace: ws, timeoutMs: 5_000 },
      { config: makeConfig(ws), configDir },
      {
        now: () => clock,
        quotaDeps: { isDestinationQuotaExhausted: () => true },
        resolveJevDecision: async ({ fallback }) => {
          clock += 5_500;
          return { ...fallback, gate: "apply", latencyMs: 5_500, backend: "typesafe" };
        },
        agyRunnerDeps: {
          spawn: (() => { spawnedAfterOverrun = true; return new FakeAgyChild() as unknown as AgyAcpChild; }) as AgyAcpSpawn,
        },
      },
    );
    expect(overrunRes.status).toBe("timed_out");
    expect(overrunRes.diagnostics.code).toBe("task_timeout");
    expect(spawnedAfterOverrun).toBe(false);
  } finally {
    restoreFixture();
  }
}

async function assertLiveFollowupRunsApplyModeOrProceedUnconfirmedReapRetainsBlockMarkChildLaunchedBlocks() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-pool-hard-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const cfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws], executionMode: "accept-edits" });
    const child = new FakeAgyChild();
    const setModeCalls: string[] = [];
    const promptModes: string[] = [];
    let currentOptions = [
      { id: "model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "Flash" }] },
      {
        id: "mode",
        category: "mode",
        type: "select",
        currentValue: "accept-edits",
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    ];
    let buf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-mode-1", configOptions: currentOptions } });
        } else if (msg.method === "session/set_config_option") {
          if (msg.params?.configId === "mode") setModeCalls.push(String(msg.params.value));
          currentOptions = currentOptions.map(o => o.id === msg.params?.configId ? { ...o, currentValue: String(msg.params?.value) } : o);
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
        } else if (msg.method === "session/prompt") {
          promptModes.push(String(currentOptions.find(o => o.id === "mode")?.currentValue));
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const pool = createAgyDelegationSessionPool();
    const first = await pool.runTurn(
      { task: "Initial", workspace: ws, mode: "accept-edits", keepSession: true },
      { config: cfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => makeTempWorkspace(root, "mode1"),
        reap: async () => { throw new Error("unconfirmed reap failure"); },
        spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      },
    );
    expect(first.status).toBe("completed");
    expect(first.sessionId).toBeTruthy();

    // Live follow-up narrowing to plan must call set_config_option(mode="plan") before prompting.
    const wrongModel = await pool.runTurn(
      { task: "Must not switch retained model", workspace: ws, sessionId: first.sessionId, model: "gemini-4-neon" },
      { config: cfg, configDir },
    );
    expect(wrongModel.diagnostics).toMatchObject({ code: "agy_session_model_mismatch", doNotRetry: true });
    const unknownSession = await pool.runTurn(
      { task: "Must not start a different session", workspace: ws, sessionId: "missing-session" },
      { config: cfg, configDir },
    );
    expect(unknownSession.diagnostics).toMatchObject({ code: "session_not_found", doNotRetry: true });
    const follow = await pool.runTurn(
      { task: "Followup plan", workspace: ws, sessionId: first.sessionId, mode: "plan", keepSession: true },
      { config: cfg, configDir },
      { runGit: async () => null, limiter: createAgyDelegationLimiter() },
    );
    expect(follow.status).toBe("completed");
    expect(setModeCalls).toContain("plan"); expect(promptModes).toEqual(["accept-edits", "plan"]);

    // closeSession with failing reap must taint workspace so subsequent runTurn is blocked.
    await pool.closeSession(first.sessionId!);
    const blocked = await pool.runTurn(
      { task: "After failed reap", workspace: ws },
      { config: cfg, configDir },
      { runGit: async () => null, limiter: createAgyDelegationLimiter() },
    );
    expect(blocked.status).toBe("busy");
    expect(blocked.diagnostics.cleanupUnconfirmed).toBe(true);

    // markChildLaunched returning false must block spawn.
    const ws2 = join(root, "repo2");
    mkdirSync(ws2, { recursive: true });
    let spawned = false;
    const pool2 = createAgyDelegationSessionPool();
    const cfg2 = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws2], executionMode: "default" });
    const launchBlocked = await pool2.runTurn(
      { task: "Blocked launch", workspace: ws2 },
      { config: cfg2, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => makeTempWorkspace(root, "no-launch"),
        spawn: (() => { spawned = true; return new FakeAgyChild() as unknown as AgyAcpChild; }) as AgyAcpSpawn,
        runGit: async () => null,
        limiter: {
          tryAcquire: () => ({ ok: true, markChildLaunched: () => false, release: () => true }),
          activeCount: () => 0,
        },
      },
    );
    expect(spawned).toBe(false);
    expect(launchBlocked.status).toBe("unavailable");
    expect(launchBlocked.diagnostics.code).toBe("delegation_lock_unavailable");

    // permissionRefused ending in agy_acp_cancelled preserves retryable:false / doNotRetry:true.
    const permChild = new FakeAgyChild();
    attachFakeAgySession(permChild, "sess-perm-cancel", (_text, msgId) => {
      permChild.emitFrame({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: {} });
      permChild.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "cancelled" } });
    });
    const permCancel = await pool2.runTurn(
      { task: "Cancelled after permission refusal", workspace: ws2 },
      { config: cfg2, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => makeTempWorkspace(root, "perm-cancel"),
        reap: async c => (c as unknown as FakeAgyChild).finishExit(0),
        spawn: (() => permChild as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      },
    );
    expect(permCancel.status).toBe("permission_refused");
    expect(permCancel.diagnostics.retryable).toBe(false);
    expect(permCancel.diagnostics.doNotRetry).toBe(true);
    await pool2.closeAll();
  } finally {
    restoreFixture();
  }
}

async function assertRespectsGptQuotaExhaustedPercentOverNearlyExhaustedForwardsCodexAccountIdValidatesSharedSchema() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-misc-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const cfg = makeConfig(ws);
    cfg.codexAccounts = [{ id: "acc-pinned", label: "Pinned", authPath: join(root, "auth.json") } as never];
    cfg.codexAccountNamespaces = { pinned: "acc-pinned" } as never;

    let seenAccountId: string | undefined;
    const evalOk = evaluateGptTargetQuota(
      cfg,
      { provider: "pinned", model: "gpt-6-luna" },
      Date.now(),
      95,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: (_c, _p, _m, _ts, fixedAccountId) => {
          seenAccountId = fixedAccountId;
          return { tier: "nearly_exhausted", usedPercent: 92 };
        },
      },
    );
    expect(evalOk.available).toBe(true);
    expect(seenAccountId).toBe("acc-pinned");

    const evalBlocked = evaluateGptTargetQuota(
      cfg,
      { provider: "openai", model: "gpt-6-luna" },
      Date.now(),
      95,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "nearly_exhausted", usedPercent: 95 }),
      },
    );
    expect(evalBlocked.available).toBe(false);
    expect(evalBlocked.reason).toBe("quota_threshold_reached");

    const evalAdvisoryOnly = evaluateGptTargetQuota(
      cfg,
      { provider: "openai", model: "gpt-6-luna" },
      Date.now(),
      100,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "nearly_exhausted" }),
      },
    );
    expect(evalAdvisoryOnly.available).toBe(false);
    expect(evalAdvisoryOnly.reason).toBe("quota_exhausted");

    // Shared Zod schema rejects invalid model families in resolveTaskDelegationCombosConfig too.
    expect(resolveTaskDelegationCombosConfig({
      badGpt: { gptTargets: [{ provider: "openai", model: "gemini-3.8-flash" }], agyTargets: [{ model: "gemini-3.8-flash" }] },
    })).toEqual({});
    expect(resolveTaskDelegationCombosConfig({
      badAgy: { gptTargets: [{ provider: "openai", model: "gpt-6-luna" }], agyTargets: [{ model: "gpt-6-luna" }] },
    })).toEqual({});
    // decisionModel wires routed invokeModel instead of failing with missing_key.
    let invokerCalled = false;
    const comboWithModel = { ...cfg.taskDelegationCombos!.default!, decisionModel: "openai/gpt-6-luna" };
    const selected = await selectAgyTargetWithJev({
      config: cfg,
      combo: comboWithModel,
      request: { task: "Pick target", workspace: ws },
      invokeModel: async ({ input }) => {
        invokerCalled = true;
        const parsed = JSON.parse(input) as { options: Record<string, string> };
        const key = Object.keys(parsed.options).find(k => k.includes("gemini-4-neon") && k.includes("high"));
        return { text: JSON.stringify({ choice: key }) };
      },
    });
    expect(invokerCalled).toBe(true);
    expect(selected.model).toBe("gemini-4-neon");
    expect(selected.reasoningEffort).toBe("high");
    let minimalCandidateKey: string | undefined;
    const minimalSelected = await selectAgyTargetWithJev({
      config: cfg,
      combo: { ...comboWithModel, agyTargets: [{ model: "gemini-3.8-flash", reasoningEfforts: ["minimal"] }] },
      request: { task: "Use minimal effort", workspace: ws },
      resolveDecision: async options => {
        minimalCandidateKey = options.candidates[0]!.key;
        return { ...options.fallback, gate: "apply", latencyMs: 1, backend: "typesafe" };
      },
    });
    expect(minimalCandidateKey).toEndWith(":minimal");
    expect(minimalSelected.reasoningEffort).toBe("minimal");
    // A rejected turn must not close a session it did not acquire.
    const fakePool = {
      hasSession: () => true,
      size: () => 1,
      checkAdmission: () => ({ allowed: true as const }),
      getExcludedModels: () => new Set<string>(),
      isModelExcluded: () => false,
      guards: createAgyDelegationGuards(),
      runTurn: async () => (runTurnCalls++, {
        status: "failed" as const,
        summary: "failed without sessionId",
        changedFiles: [],
        observed: {
          gitRepo: false,
          changedFiles: [],
          changedFilesStatus: "unavailable" as const,
          headChanged: false,
          snapshotTruncated: false,
          attribution: "workspace_delta_not_process_isolated" as const,
          toolCallsObserved: 0,
          permissionRefusals: 0,
          verificationExecutedByOpenCodex: false as const,
        },
        completion: {
          protocolCompleted: false,
          agentReportedOutcome: "unknown" as const,
          permissionRefused: false,
          partialExecution: false,
          independentlyVerified: false as const,
        },
        agentReported: { summary: "", changedFiles: [], verificationClaims: [] },
        diagnostics: { code: "failed", message: "boom", outputTruncated: false },
          durationMs: 1,
      }),
      reclaimIdle: async () => false,
      reclaimIdleOverlapping: async () => false,
      closeSession: async (id: string) => { closedIds.push(id); return true; },
      closeAll: async () => {},
    };
    const closedIds: string[] = []; let runTurnCalls = 0;
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { registerTaskDelegationComboMcpTool } = await import("../../src/task-delegation-combo/mcp-tool");
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const controller = new AbortController();
    const pending = new Set<Promise<unknown>>();
    registerTaskDelegationComboMcpTool({
      server,
      sessionPool: fakePool,
      controller,
      pending,
      configDir,
      readFullConfig: () => ({ ok: true, config: cfg }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const response = await client.callTool({
        name: "delegate_task_combo",
        arguments: { comboId: "default", task: "Close me", workspace: ws, sessionId: "sess-close-me", closeSession: true },
      });
      const result = JSON.parse((response.content as Array<{ text: string }>)[0]!.text); expect(runTurnCalls).toBe(1);
      expect(result).toMatchObject({ status: "failed", diagnostics: { code: "failed", message: "boom" } }); expect(closedIds).toEqual([]);
    } finally {
      controller.abort();
      await client.close();
      await server.close();
    }
  } finally {
    restoreFixture();
  }
}

function assertAccountPinnedGPTTargetDoesNotFallBackToProvider() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-acct-pin-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const cfg = makeConfig(ws);
    cfg.codexAccounts = [
      { id: "acct-1", email: "a1@example.com", accessToken: "tok", refreshToken: "ref", accountId: "acct-1" },
    ] as never;
    cfg.codexAccountNamespaces = { acct1: "acct-1" };

    const exhausted = { usedPercent: 99, exhausted: true, source: "disk_cache" } as const;
    const decisionExhausted = (externalSnapshot: Record<string, typeof exhausted>) =>
      isDecisionModelQuotaExhausted(cfg, "acct1/gpt-6.1-sol", Date.now(), {
        externalSnapshot, isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "unknown" }),
      });
    expect(decisionExhausted({ openai: exhausted })).toBe(false);
    expect(decisionExhausted({ "codexAccount:acct-1": exhausted })).toBe(true);

    const evaluate = (externalSnapshot: Record<string, typeof exhausted>) =>
      evaluateGptTargetQuota(cfg, { provider: "acct1", model: "gpt-6.1-sol" }, Date.now(), 95, {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot,
      });
    const result = evaluate({ openai: exhausted, acct1: exhausted });
    expect(result.available).toBe(true);
    expect(result.reason).toBe("ok");
    expect(result.tier).toBe("unknown");

    const pinnedExhausted = evaluate({ "codexAccount:acct-1": exhausted });
    expect(pinnedExhausted.available).toBe(false);
    expect(pinnedExhausted.reason).toBe("quota_exhausted");
  } finally {
    restoreFixture();
  }
}

export async function assertTaskComboSelectors() {
  await assertRejectsUnknownExplicitSessionIdWithSessionNotFoundInsteadOf();
  await assertMapsRequestModeConstraintsAcceptanceCriteriaAndQualifiedProviderInRunLocalCodexGptTask();
  await assertRejectsAGPTWorkspaceReplacedWhileReclaimingAnIdleSession();
  await assertRejectsAGPTWorkspaceOutsideTheCanonicalAuthorizationRootsBefore();
  await assertSeparatesPublicTimeoutMsValidationFromRemainingInternalBudgetAndDeducts();
  await assertLiveFollowupRunsApplyModeOrProceedUnconfirmedReapRetainsBlockMarkChildLaunchedBlocks();
  await assertRespectsGptQuotaExhaustedPercentOverNearlyExhaustedForwardsCodexAccountIdValidatesSharedSchema();
  assertAccountPinnedGPTTargetDoesNotFallBackToProvider();
}
