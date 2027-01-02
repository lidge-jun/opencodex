import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgyAcpChild, AgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { loadExternalGptQuotaSnapshot } from "../../src/task-delegation-combo/gpt-quota";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { FakeAgyChild, DEFAULT_CONFIG_OPTIONS, makeTempDir, makeConfig, attachFakeAgySession, makeTempWorkspace, prepareFixture, restoreFixture } from "./task-combo-fixture";

async function assertFallbackOnGptErrorFalseTriesRemainingGPTButBlocksJEVAfterAn() {
  for (const [first, last] of [
      ["failed", "completed"], ["quota_exhausted", "completed"],
      ["failed", "failed"], ["failed", "quota_exhausted"],
    ] as const) {
    prepareFixture();
    try {
      const ws = makeTempDir("ocx-tdc-fallback-");
      const config = makeConfig(ws);
      const combo = config.taskDelegationCombos!.default!;
      combo.fallbackOnGptError = false;
      combo.gptTargets = [{ provider: "openai", model: "gpt-6.1-sol" }, { provider: "openai", model: "gpt-6-luna" }];
      const attempts: string[] = [];
      let jevCalls = 0;
      const result = await runTaskDelegationCombo(
        { task: "Check fallback", workspace: ws },
        { config, configDir: join(makeTempDir("ocx-tdc-fallback-config-"), "home") },
        {
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
          runGptTask: async ({ target }) => {
            attempts.push(target.model);
            const status = attempts.length === 1 ? first : last;
            if (status === "completed") return { status, summary: "done", durationMs: 1 };
            return { status, message: "upstream", durationMs: 1, executionStarted: false };
          },
          resolveJevDecision: async () => { jevCalls++; throw new Error("Unexpected JEV decision"); },
        },
      );
      expect(attempts).toEqual(["gpt-6.1-sol", "gpt-6-luna"]);
      expect(result.status).toBe(last === "completed" ? "completed" : "failed");
      expect(result.jevInvoked).toBe(false);
      expect(jevCalls).toBe(0);
    } finally {
      restoreFixture();
    }
  }
}

async function assertLaunchedQuotaAndWriteCapableFailuresNeverReplayThroughAnother() {
  prepareFixture();
  try {
    const ws = makeTempDir("ocx-tdc-no-replay-");
    const config = makeConfig(ws);
    const combo = config.taskDelegationCombos!.default!;
    config.agyDelegation!.executionMode = "accept-edits";
    combo.gptTargets = [
      { provider: "openai", model: "gpt-6.1-sol" },
      { provider: "openai", model: "gpt-6-luna" },
    ];
    combo.fallbackOnGptError = true;
    for (const resultValue of [
      { status: "quota_exhausted" as const, message: "quota after launch", durationMs: 1, executionStarted: true },
      { status: "failed" as const, message: "partial write", durationMs: 1, localError: true, executionStarted: true },
    ]) {
      let calls = 0;
      let jevCalls = 0;
      const result = await runTaskDelegationCombo(
        { task: "Edit", workspace: ws, mode: "accept-edits" },
        { config, configDir: makeTempDir("ocx-tdc-no-replay-home-") },
        {
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
          runGptTask: async () => { calls++; return resultValue; },
          resolveJevDecision: async () => { jevCalls++; throw new Error("unexpected JEV"); },
        },
      );
      expect(calls).toBe(1);
      expect(jevCalls).toBe(0);
      expect(result.diagnostics.doNotRetry).toBe(true);
    }
  } finally {
    restoreFixture();
  }
}

async function assertGPTExecutionRemainsAvailableDuringAnACPCircuitCooldown() {
  prepareFixture();
  try {
    const ws = makeTempDir("ocx-tdc-gpt-during-cooldown-");
    const config = makeConfig(ws);
    const guards = createAgyDelegationGuards();
    guards.recordRateLimit(Date.now());
    const pool = createAgyDelegationSessionPool({ guards });
    let gptCalls = 0;
    const result = await runTaskDelegationCombo(
      { task: "Read-only check", workspace: ws },
      { config, configDir: makeTempDir("ocx-tdc-cooldown-home-") },
      {
        sessionPool: pool,
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
        runGptTask: async () => { gptCalls++; return { status: "completed", summary: "GPT ok", durationMs: 1 }; },
      },
    );
    expect(gptCalls).toBe(1);
    expect(result.status).toBe("completed");
    await pool.closeAll();
  } finally {
    restoreFixture();
  }
}

async function assertPreLaunchLockRecordingFailureReleasesWithoutTaint() {
  prepareFixture();
  try {
    const ws = makeTempDir("ocx-tdc-launch-record-");
    const configDir = makeTempDir("ocx-tdc-launch-record-home-");
    const config = makeConfig(ws);
    const writes: string[] = [];
    const result = await runTaskDelegationCombo(
      { task: "No child started", workspace: ws },
      { config, configDir },
      {
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
        runGptTask: async () => { throw new Error("executor must not run"); },
        agyRunnerDeps: { lockHooks: { beforeWrite: op => { writes.push(op); if (op === "launch") throw new Error("record failed"); } } },
      },
    );
    expect(result.diagnostics.code).toBe("delegation_lock_unavailable");
    expect(writes).toContain("release");
    expect(writes).not.toContain("taint");
  } finally {
    restoreFixture();
  }
}

async function assertASubsequentRequestSucceedsAfterATransientLaunchStateWrite() {
  prepareFixture();
  try {
    const ws = makeTempDir("ocx-tdc-launch-retry-");
    const configDir = makeTempDir("ocx-tdc-launch-retry-home-");
    const config = makeConfig(ws);
    const writes: string[] = [];
    let gptCalls = 0;
    const result = await runTaskDelegationCombo(
      { task: "Retry lock state", workspace: ws },
      { config, configDir },
      {
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
        runGptTask: async () => { gptCalls++; return { status: "completed", summary: "ok", durationMs: 1 }; },
        agyRunnerDeps: { lockHooks: { beforeWrite: op => { writes.push(op); if (op === "launch" && writes.filter(v => v === "launch").length === 1) throw new Error("transient record failure"); } } },
      },
    );
    expect(result.diagnostics.code).toBe("delegation_lock_unavailable");
    expect(gptCalls).toBe(0);
    const next = await runTaskDelegationCombo(
      { task: "Retry lock state", workspace: ws },
      { config, configDir },
      {
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
        runGptTask: async () => { gptCalls++; return { status: "completed", summary: "ok", durationMs: 1 }; },
      },
    );
    expect(gptCalls).toBe(1);
    expect(next.status).toBe("completed");
  } finally {
    restoreFixture();
  }
}

async function assertRetainsTheWorkspaceLockAfterCancellationOrTimeoutWithUncertain() {
  prepareFixture();
  try {
    for (const status of ["cancelled", "timed_out"] as const) {
      const ws = makeTempDir(`ocx-tdc-retained-${status}-`);
      const config = makeConfig(ws);
      const configDir = makeTempDir(`ocx-tdc-retained-home-${status}-`);
      const first = await runTaskDelegationCombo(
        { task: "May have launched", workspace: ws },
        { config, configDir },
        {
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
          runGptTask: async () => ({ status, message: "cleanup uncertain", durationMs: 1 }),
        },
      );
      expect(first.diagnostics).toMatchObject({ cleanupUnconfirmed: true, doNotRetry: true });
      const second = await runTaskDelegationCombo(
        { task: "Must remain blocked", workspace: ws },
        { config, configDir },
        { quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) }, runGptTask: async () => { throw new Error("unexpected executor"); } },
      );
      expect(second.status).toBe("busy");
      expect(second.diagnostics.code).toBe("workspace_busy");
    }
  } finally {
    restoreFixture();
  }
}

async function assertTriesAllGptTargetsBeforeFallingBackToJEVAndAgy() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-combo-all-gpt-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const config = makeConfig(ws);
    config.taskDelegationCombos = {
      default: {
        gptTargets: [
          { provider: "openai", model: "gpt-6.1-sol" },
          { provider: "openai", model: "gpt-6-luna" },
        ],
        agyTargets: [{ model: "gemini-3.8-flash", reasoningEfforts: ["low", "medium"] }],
      },
    };

    const triedModels: string[] = [];
    let jevCalls = 0;
    const child = new FakeAgyChild();
    attachFakeAgySession(child, "sess-after-all-gpt", (_text, msgId) => {
      child.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-after-all-gpt", update: { sessionUpdate: "agent_message_chunk", content: { text: "agy-ok" } } },
      });
      child.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
    });

    const result = await runTaskDelegationCombo(
      { task: "Do task", workspace: ws },
      { config, configDir },
      {
        quotaDeps: {
          isDestinationQuotaExhausted: () => false,
          readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }),
        },
        runGptTask: async ({ target }) => {
          triedModels.push(target.model);
          return { status: "quota_exhausted", code: "gpt_quota_exhausted", message: "limit", durationMs: 5, executionStarted: false };
        },
        resolveJevDecision: async ({ fallback }) => {
          jevCalls++;
          return { ...fallback, gate: "apply", reason: "ok", source: "typesafe", durationMs: 5 };
        },
        agyRunnerDeps: {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => makeTempWorkspace(root, "all-gpt"),
          reap: async c => (c as unknown as FakeAgyChild).finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      },
    );

    expect(triedModels).toEqual(["gpt-6.1-sol", "gpt-6-luna"]);
    expect(jevCalls).toBe(1);
    expect(result).toMatchObject({ backend: "agy-acp", status: "completed" });
    expect(child.exitCode).toBe(0);
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotFallBackOnLocalGPTExecutionErrorOr() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-combo-local-err-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const config = makeConfig(ws);
    config.taskDelegationCombos = {
      default: {
        gptTargets: [
          { provider: "openai", model: "gpt-6.1-sol" },
          { provider: "openai", model: "gpt-6-luna" },
        ],
        agyTargets: [{ model: "gemini-3.8-flash" }],
      },
    };

    let jevCalls = 0;
    const localModels: string[] = [];
    const localRes = await runTaskDelegationCombo(
      { task: "Do task", workspace: ws },
      { config, configDir },
      {
        quotaDeps: {
          isDestinationQuotaExhausted: () => false,
          readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }),
        },
        runGptTask: async ({ target }) => {
          localModels.push(target.model);
          return { status: "failed", code: "codex_exec_unavailable", localError: true, message: "spawn enoent", durationMs: 2 };
        },
        resolveJevDecision: async ({ fallback }) => {
          jevCalls++;
          return { ...fallback, gate: "apply", reason: "ok", source: "typesafe", durationMs: 2 };
        },
      },
    );

    expect(localModels).toEqual(["gpt-6.1-sol"]);
    expect(jevCalls).toBe(0);
    expect(localRes.backend).toBe("gpt");
    expect(localRes.status).toBe("failed");
    expect(localRes.diagnostics.localError).toBe(true);
    expect(localRes.diagnostics.retryable).toBe(false);

    const timeoutRes = await runTaskDelegationCombo(
      { task: "Slow task", workspace: ws, timeoutMs: 5_000 },
      { config, configDir },
      {
        quotaDeps: {
          isDestinationQuotaExhausted: () => false,
          readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }),
        },
        runGptTask: async ({ request, timeoutBudgetMs }) => {
          expect(request.timeoutMs).toBe(5_000);
          expect(timeoutBudgetMs).toBeLessThanOrEqual(5_000);
          return { status: "timed_out", code: "codex_exec_timeout", message: "timed out", durationMs: 5_000 };
        },
        resolveJevDecision: async ({ fallback }) => {
          jevCalls++;
          return { ...fallback, gate: "apply", reason: "ok", source: "typesafe", durationMs: 2 };
        },
      },
    );

    expect(jevCalls).toBe(0);
    expect(timeoutRes.backend).toBe("gpt");
    expect(timeoutRes.status).toBe("timed_out");
  } finally {
    restoreFixture();
  }
}

async function assertLoadsStandaloneGPTQuotaSnapshotAndIgnoresReauthAccounts() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-combo-ext-quota-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const config = makeConfig(ws);
    const now = Date.now();

    const snapshot = (accounts: import("../../src/quota-pool/contract").QuotaPoolAccount[]) =>
      loadExternalGptQuotaSnapshot(config, { configDir, now }, {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "2.100.0", role: "standalone", homeId: "h1" },
          generatedAt: new Date(now).toISOString(),
          providers: [{ provider: "openai", accounts, pooled: { windows: [] } }],
        }),
      });
    const window = {
      id: "5h", kind: "burst_5h", label: "5h", source: "measured",
      observedAt: new Date(now - 60_000).toISOString(),
    } as const;
    const fromProxy = await snapshot([{
      provider: "openai", accountRef: "acc-1", state: "exhausted",
      windows: [{ ...window, usedPercent: 100, exhausted: true }],
    }]);
    expect(fromProxy?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });

    const withReauthAccount = await snapshot([
      { provider: "openai", accountRef: "full", state: "exhausted", windows: [] },
      { provider: "openai", accountRef: "reauth", state: "reauth", windows: [{ ...window, usedPercent: 10 }] },
    ]);
    expect(withReauthAccount?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });

    writeFileSync(
      join(configDir, "codex-quota-cache.json"),
      JSON.stringify({
        version: 1,
        quotas: {
          "__main__": {
            updatedAt: now - 60_000,
            shortPercent: 98,
            shortResetAt: now + 3_600_000,
          },
        },
      }),
      "utf8",
    );
    const fromDisk = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => null },
    );
    expect(fromDisk?.openai).toMatchObject({ usedPercent: 98, source: "disk_cache" });

    writeFileSync(
      join(configDir, "codex-quota-cache.json"),
      JSON.stringify({
        version: 1,
        quotas: {
          "__main__": {
            updatedAt: now,
            shortPercent: 100,
            shortObservedAt: now - 6 * 60_000,
          },
        },
      }),
      "utf8",
    );
    const staleShort = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => null },
    );
    expect(staleShort?.openai).toBeUndefined();
  } finally {
    restoreFixture();
  }
}

async function assertSendsSessionDeleteAndExcludesModelOnAgyModelNot() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-combo-model-del-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const child = new FakeAgyChild();
    const sentMethods: string[] = [];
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
        if (msg.method) sentMethods.push(msg.method);
        if (msg.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: true } } } });
        } else if (msg.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-del-1", configOptions: DEFAULT_CONFIG_OPTIONS } });
        } else if (msg.method === "session/delete") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      }
    });

    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Check missing model", workspace: ws, model: "missing-model" },
        { config: resolveAgyDelegationConfig(makeConfig(ws).agyDelegation), configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => makeTempWorkspace(root, "del"),
          reap: async c => (c as unknown as FakeAgyChild).finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      );

      expect(result.status).toBe("invalid_request");
      expect(result.diagnostics.code).toBe("agy_model_not_offered");
      expect(sentMethods).toContain("session/delete");
      expect(pool.isModelExcluded("missing-model")).toBe(true);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertTrips401403CircuitBreaker429ConsecutiveFailureCooldownBlocks() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-combo-guards-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    let clock = 1_000_000;
    const guards = createAgyDelegationGuards({
      authCircuitTtlMs: 60_000,
      rateLimitBaseCooldownMs: 30_000,
      consecutiveFailureThreshold: 3,
      failureBaseCooldownMs: 20_000,
    });
    const pool = createAgyDelegationSessionPool({ guards, now: () => clock });
    const cfg = resolveAgyDelegationConfig(makeConfig(ws).agyDelegation);

    // Recursive guard blocks before spawn
    const recursiveRes = await pool.runTurn(
      { task: "Nested task", workspace: ws },
      { config: cfg, configDir },
      { env: { OCX_AGY_DELEGATION_ACTIVE: "1" } },
    );
    expect(recursiveRes.status).toBe("invalid_request");
    expect(recursiveRes.diagnostics.code).toBe("agy_recursive_delegation_blocked");
    expect(recursiveRes.diagnostics.doNotRetry).toBe(true);

    // Spawned child receives recursive delegation marker env
    let spawnedEnv: Record<string, string> | undefined;
    const permChild = new FakeAgyChild();
    attachFakeAgySession(permChild, "sess-perm-1", (_text, msgId) => {
      permChild.emitFrame({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {} });
      permChild.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
    });
    const permRes = await pool.runTurn(
      { task: "Needs approval", workspace: ws },
      { config: cfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => makeTempWorkspace(root, "perm"),
        reap: async c => (c as unknown as FakeAgyChild).finishExit(0),
        spawn: ((_bin: string, _args: readonly string[], opts: { env: Record<string, string> }) => {
          spawnedEnv = opts.env;
          return permChild as unknown as AgyAcpChild;
        }) as AgyAcpSpawn,
        runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      },
    );
    expect(spawnedEnv?.OCX_AGY_DELEGATION_ACTIVE).toBe("1");
    expect(spawnedEnv?.OCX_AGY_DELEGATION_DEPTH).toBe("1");
    expect(permRes.status).toBe("permission_refused");
    expect(permRes.diagnostics.retryable).toBe(false);
    expect(permRes.diagnostics.doNotRetry).toBe(true);
    // 403 trips auth circuit breaker (0 spawns on follow-up)
    const errChild = new FakeAgyChild();
    let buf = "";
    errChild.stdin.setEncoding("utf8");
    errChild.stdin.on("data", chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: string };
        if (msg.method === "initialize") {
          errChild.emitFrame({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "PERMISSION_DENIED: forbidden" } });
        }
      }
    });
    const forbiddenRes = await pool.runTurn(
      { task: "Forbidden task", workspace: ws },
      { config: cfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => makeTempWorkspace(root, "403"),
        reap: async c => (c as unknown as FakeAgyChild).finishExit(0),
        spawn: (() => errChild as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      },
    );
    expect(forbiddenRes.diagnostics.code).toBe("agy_access_forbidden");
    expect(forbiddenRes.diagnostics.doNotRetry).toBe(true);
    let spawnCount = 0;
    const blockedRes = await pool.runTurn(
      { task: "Should skip spawn", workspace: ws },
      { config: cfg, configDir },
      {
        spawn: (() => { spawnCount++; return new FakeAgyChild() as unknown as AgyAcpChild; }) as AgyAcpSpawn,
      },
    );
    expect(spawnCount).toBe(0);
    expect(blockedRes.diagnostics.code).toBe("agy_auth_circuit_open");
    expect(blockedRes.diagnostics.doNotRetry).toBe(true);
    clock += 60_001;
    expect(guards.checkAdmission(clock).allowed).toBe(true);
    // 429 cooldown & 3-consecutive-failure cooldown
    guards.reset();
    guards.recordRateLimit(clock);
    expect(guards.checkAdmission(clock)).toMatchObject({ allowed: false, kind: "rate_limit_cooldown", code: "agy_cooldown_active" });
    clock += 30_001;
    expect(guards.checkAdmission(clock).allowed).toBe(true);
    guards.recordFailure(clock);
    guards.recordFailure(clock);
    expect(guards.checkAdmission(clock).allowed).toBe(true);
    guards.recordFailure(clock);
    expect(guards.checkAdmission(clock)).toMatchObject({ allowed: false, kind: "failure_cooldown", code: "agy_cooldown_active" });
    clock += 20_001;
    expect(guards.checkAdmission(clock).allowed).toBe(true);
    await pool.closeAll();
  } finally {
    restoreFixture();
  }
}

export async function assertTaskComboFallback() {
  await assertFallbackOnGptErrorFalseTriesRemainingGPTButBlocksJEVAfterAn();
  await assertLaunchedQuotaAndWriteCapableFailuresNeverReplayThroughAnother();
  await assertGPTExecutionRemainsAvailableDuringAnACPCircuitCooldown();
  await assertPreLaunchLockRecordingFailureReleasesWithoutTaint();
  await assertASubsequentRequestSucceedsAfterATransientLaunchStateWrite();
  await assertRetainsTheWorkspaceLockAfterCancellationOrTimeoutWithUncertain();
  await assertTriesAllGptTargetsBeforeFallingBackToJEVAndAgy();
  await assertDoesNotFallBackOnLocalGPTExecutionErrorOr();
  await assertLoadsStandaloneGPTQuotaSnapshotAndIgnoresReauthAccounts();
  await assertSendsSessionDeleteAndExcludesModelOnAgyModelNot();
  await assertTrips401403CircuitBreaker429ConsecutiveFailureCooldownBlocks();
}
