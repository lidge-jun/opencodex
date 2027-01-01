import { expect } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgyAcpChild, AgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationLimiter, type AgyDelegationDeps } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { taskDelegationCombosConfigError } from "../../src/task-delegation-combo/config";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { FakeAgyChild, makeTempDir, makeConfig, attachFakeAgySession, makeTempWorkspace, prepareFixture, restoreFixture } from "./task-combo-fixture";

function assertValidatesConfigTaskDelegationCombosSeparatelyFromTurnLevelCombos() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-cfg-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const cfg = makeConfig(ws);
    expect(taskDelegationCombosConfigError(cfg)).toBeNull();
    expect(validateConfigCandidate(cfg).ok).toBe(true);

    const collision = structuredClone(cfg);
    collision.codexAccountNamespaces = { work: "account-a" };
    collision.providers.agy = { ...collision.providers.openai!, adapter: "agy-acp", alias: "work" };
    collision.taskDelegationCombos!.default!.gptTargets = [{ provider: "work", model: "gpt-5" }];
    expect(taskDelegationCombosConfigError(collision)).toBeNull();
    delete collision.codexAccountNamespaces;
    expect(taskDelegationCombosConfigError(collision)).toContain("cannot use an Antigravity");

    const bad = structuredClone(cfg);
    bad.taskDelegationCombos!.default!.gptTargets = [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }];
    expect(taskDelegationCombosConfigError(bad)).toContain("cannot use an Antigravity");
    expect(validateConfigCandidate(bad).ok).toBe(false);
    const key = "sk-" + "example".repeat(4);
    for (const combo of [bad.taskDelegationCombos!.default, null]) {
      const error = taskDelegationCombosConfigError({ ...bad, taskDelegationCombos: { [key]: combo } });
      expect(error).toBeTruthy();
      expect(error).not.toContain(key);
    }
  } finally {
    restoreFixture();
  }
}

async function assertPrefersGPTWhenQuotaHasHeadroomWithoutInvokingJEVOr() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-gpt-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    let jevCalls = 0;
    let agySpawns = 0;
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await runTaskDelegationCombo(
        { task: "Write helper", workspace: ws },
        { config: makeConfig(ws), configDir },
        {
          sessionPool: pool,
          quotaDeps: {
            isDestinationQuotaExhausted: () => false,
            readQuotaSignal: () => ({ tier: "healthy", usedPercent: 20 }),
          },
          runGptTask: async ({ target }) => {
            const state = await Bun.file(join(configDir, "agy-delegation-locks", "active.json")).json() as {
              entries: Array<{ status: string; workspacePath: string }>;
            };
            expect(state.entries).toMatchObject([{ status: "child_launched", workspacePath: ws }]);
            return { status: "completed", summary: `Done on ${target.model}`, durationMs: 12 };
          },
          resolveJevDecision: async () => {
            jevCalls++;
            throw new Error("JEV must not be called");
          },
          agyRunnerDeps: {
            spawn: (() => {
              agySpawns++;
              throw new Error("agy must not spawn");
            }) as AgyAcpSpawn,
          },
        },
      );

      expect(result.backend).toBe("gpt");
      expect(result.status).toBe("completed");
      expect(result.selectedModel).toBe("gpt-6.1-sol");
      expect(result.jevInvoked).toBe(false);
      expect(jevCalls).toBe(0);
      expect(agySpawns).toBe(0);
      const releasedState = await Bun.file(join(configDir, "agy-delegation-locks", "active.json")).json() as { entries: unknown[] };
      expect(releasedState.entries).toEqual([]);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertReclaimsAnOverlappingIdlePoolSessionBeforeAcquiringTheGPT() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-gpt-reclaim-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const pool = createAgyDelegationSessionPool();
    const config = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] });
    const child = new FakeAgyChild();
    let reapCount = 0;
    attachFakeAgySession(child, "acp-gpt-reclaim", (_text, id) => {
      child.emitFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    });
    try {
      const first = await pool.runTurn(
        { task: "Keep session", workspace: ws, keepSession: true },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => makeTempWorkspace(root, "gpt-reclaim"),
          spawn: () => child as unknown as AgyAcpChild,
          reap: async value => { reapCount++; (value as unknown as FakeAgyChild).finishExit(); },
          runGit: async () => null,
        },
      );
      expect(first.sessionId).toBeTruthy();

      const gpt = await runTaskDelegationCombo(
        { task: "New task", workspace: ws },
        { config: makeConfig(ws), configDir },
        {
          sessionPool: pool,
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
          runGptTask: async () => ({ status: "completed", summary: "GPT completed", durationMs: 2 }),
        },
      );
      expect(gpt.status).toBe("completed");
      expect(gpt.backend).toBe("gpt");
      expect(reapCount).toBe(1);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertFallsBackOnGPTQuotaExhaustionCallsJEVOnceAnd() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-live-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const child = new FakeAgyChild();
    const promptsSeen: string[] = [];
    const { frames } = attachFakeAgySession(child, "acp-sess-1", (text, msgId) => {
      promptsSeen.push(text);
      child.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { text: `Reply #${promptsSeen.length}` } } },
      });
      child.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
    });

    let jevCalls = 0;
    let spawnCount = 0;
    const pool = createAgyDelegationSessionPool();
    const agyRunnerDeps: AgyDelegationDeps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.28" }),
      createTempWorkspace: async () => makeTempWorkspace(root, String(spawnCount)),
      reap: async () => child.finishExit(0),
      spawn: (() => {
        spawnCount++;
        return child as unknown as AgyAcpChild;
      }) as AgyAcpSpawn,
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };

    try {
      const first = await runTaskDelegationCombo(
        { task: "Initial independent task", workspace: ws },
        { config: makeConfig(ws, "accept-edits"), configDir },
        {
          sessionPool: pool,
          quotaDeps: {
            isDestinationQuotaExhausted: () => false,
            readQuotaSignal: () => ({ tier: "nearly_exhausted", usedPercent: 99 }),
          },
          resolveJevDecision: async opts => {
            jevCalls++;
            expect(opts.candidates).toHaveLength(2);
            return {
              backend: "typesafe",
              targetKey: "antigravity-acp/gemini-4-neon",
              effort: "high",
              gate: "apply",
              latencyMs: 5,
            };
          },
          agyRunnerDeps,
        },
      );

      expect(first).toMatchObject({ backend: "agy-acp", status: "completed" });
      expect(first.fallbackReason).toBe("gpt_quota_exhausted");
      expect(first.diagnostics.executionMode).toBe("default");
      expect(first.jevInvoked).toBe(true);
      expect(first.selectedModel).toBe("gemini-4-neon");
      expect(first.selectedEffort).toBe("high");
      expect(first.sessionReused).toBe(false);
      expect(first.sessionId).toBeTruthy();
      expect(jevCalls).toBe(1);
      expect(spawnCount).toBe(1);

      // Follow-up reuses the live session directly with ONLY the concise new instruction.
      const second = await runTaskDelegationCombo(
        { task: "Now add a null check", workspace: ws, sessionId: first.sessionId,
          constraints: ["Keep the API stable"], acceptanceCriteria: ["Handle null input"] },
        { config: makeConfig(ws), configDir },
        {
          sessionPool: pool,
          resolveJevDecision: async () => {
            jevCalls++;
            throw new Error("JEV must not be called on follow-up");
          },
          agyRunnerDeps,
        },
      );

      expect(second.backend).toBe("agy-acp");
      expect(second.status).toBe("completed");
      expect(second.sessionReused).toBe(true);
      expect(second.jevInvoked).toBe(false);
      expect(second.summary).toBe("Reply #2");
      expect(jevCalls).toBe(1);
      expect(spawnCount).toBe(1);
      expect(frames.filter(f => f.method === "session/new")).toHaveLength(1);
      const sessionNewParams = frames.find(f => f.method === "session/new")?.params;
      expect(sessionNewParams?.systemPrompt).toBeUndefined();
      // Second prompt contains ONLY the concise follow-up instruction, not the initial task history.
      expect(promptsSeen[1]).toContain("Now add a null check");
      expect(promptsSeen[1]).not.toContain("Initial independent task");
      expect(promptsSeen[1]).toContain("Keep the API stable");
      expect(promptsSeen[1]).toContain("Handle null input");
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertFallsBackOnConfirmedPreLaunchErrorsButNotOn() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-err-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    let jevCalls = 0;
    const child = new FakeAgyChild();
    attachFakeAgySession(child, "acp-sess-err", (_text, msgId) => {
      child.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
    });

    const pool = createAgyDelegationSessionPool();
    try {
      const controller = new AbortController();
      const cancelled = await runTaskDelegationCombo(
        { task: "Cancel me", workspace: ws },
        { config: makeConfig(ws), configDir, signal: controller.signal },
        {
          sessionPool: pool,
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
          runGptTask: async () => {
            controller.abort();
            return { status: "cancelled", message: "aborted before launch", durationMs: 5, executionStarted: false };
          },
          resolveJevDecision: async () => {
            jevCalls++;
            throw new Error("Should not call JEV on cancel");
          },
        },
      );
      expect(cancelled.status).toBe("cancelled");
      expect(jevCalls).toBe(0);

      const fallback = await runTaskDelegationCombo(
        { task: "Retry on error", workspace: ws },
        { config: makeConfig(ws), configDir },
        {
          sessionPool: pool,
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
          runGptTask: async () => ({ status: "failed", message: "before launch", executionStarted: false, durationMs: 5 }),
          resolveJevDecision: async () => {
            jevCalls++;
            return { backend: "typesafe", targetKey: "antigravity-acp/gemini-3.8-flash", effort: "low", gate: "apply", latencyMs: 3 };
          },
          agyRunnerDeps: {
            resolveBinary: () => process.execPath,
            probeVersion: async () => ({ ok: true, version: "1.5.28" }),
            createTempWorkspace: async () => makeTempWorkspace(root, "err"),
            reap: async () => child.finishExit(0),
            spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
            runGit: async () => null,
            limiter: createAgyDelegationLimiter(),
          },
        },
      );
      expect(fallback.backend).toBe("agy-acp");
      expect(fallback.fallbackReason).toBe("gpt_error");
      expect(fallback.jevInvoked).toBe(true);
      expect(jevCalls).toBe(1);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertColdResumesViaSessionResumeAfterIdleReclaimAndSuppresses() {
  prepareFixture();
  try {
    const root = makeTempDir("ocx-tdc-resume-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const children = [new FakeAgyChild(), new FakeAgyChild()];
    let spawnIndex = 0;
    const seenBySpawn: Array<{ frames: Array<{ method?: string; params?: Record<string, unknown> }>; prompts: string[] }> = [];

    for (let i = 0; i < children.length; i++) {
      const prompts: string[] = [];
      const attached = attachFakeAgySession(children[i]!, "acp-sess-resume", (text, msgId) => {
        prompts.push(text);
        if (i === 1) {
          children[i]!.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-sess-resume",
              update: {
                sessionUpdate: "notice",
                title: "Notice",
                description: "All your subagents and background tasks have been stopped due to server restart.",
              },
            },
          });
        }
        children[i]!.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "acp-sess-resume", update: { sessionUpdate: "agent_message_chunk", content: { text: `ok-${i + 1}` } } },
        });
        children[i]!.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
      });
      seenBySpawn.push({ frames: attached.frames, prompts });
    }

    let jevCalls = 0;
    const pool = createAgyDelegationSessionPool();
    const agyRunnerDeps: AgyDelegationDeps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.28" }),
      createTempWorkspace: async () => makeTempWorkspace(root, `r${spawnIndex}`),
      reap: async child => (child as unknown as FakeAgyChild).finishExit(0),
      spawn: (() => children[spawnIndex++] as unknown as AgyAcpChild) as AgyAcpSpawn,
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };

    try {
      const first = await runTaskDelegationCombo(
        { task: "Start task", workspace: ws },
        { config: makeConfig(ws), configDir },
        {
          sessionPool: pool,
          quotaDeps: { isDestinationQuotaExhausted: () => true },
          resolveJevDecision: async () => {
            jevCalls++;
            return { backend: "typesafe", targetKey: "antigravity-acp/gemini-3.8-flash", effort: "medium", gate: "apply", latencyMs: 2 };
          },
          agyRunnerDeps,
        },
      );
      expect(first.sessionId).toBeTruthy();
      const reclaimed = await pool.reclaimIdle(first.sessionId!);
      expect(reclaimed).toBe(true);
      const resume = () => runTaskDelegationCombo(
        { task: "Continue after idle", workspace: ws, sessionId: first.sessionId },
        { config: makeConfig(ws), configDir },
        { sessionPool: pool, agyRunnerDeps },
      );
      const results = await Promise.all([resume(), resume()]);
      expect(results.filter(r => r.diagnostics.code === "session_busy")).toHaveLength(1);
      const second = results.find(r => r.status === "completed")!;
      expect(second.sessionReused).toBe(true);
      expect(second.jevInvoked).toBe(false);
      expect(jevCalls).toBe(1);
      expect(spawnIndex).toBe(2);
      const resumeFrame = seenBySpawn[1]!.frames.find(f => f.method === "session/resume");
      expect(resumeFrame).toBeDefined();
      const disabled = ((resumeFrame?.params?._meta as { antigravity?: { disabledTools?: string[] } } | undefined)?.antigravity?.disabledTools) ?? [];
      expect(disabled).not.toContain("run_command");
      expect(seenBySpawn[1]!.prompts[0]).toBe("Continue after idle");
      expect(second.summary).toBe("ok-2");
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

export async function assertTaskComboAdmission() {
  assertValidatesConfigTaskDelegationCombosSeparatelyFromTurnLevelCombos();
  await assertPrefersGPTWhenQuotaHasHeadroomWithoutInvokingJEVOr();
  await assertReclaimsAnOverlappingIdlePoolSessionBeforeAcquiringTheGPT();
  await assertFallsBackOnGPTQuotaExhaustionCallsJEVOnceAnd();
  await assertFallsBackOnConfirmedPreLaunchErrorsButNotOn();
  await assertColdResumesViaSessionResumeAfterIdleReclaimAndSuppresses();
}
