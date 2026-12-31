import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationLimiter, type AgyDelegationDeps } from "../../src/agy-delegation/runner";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { resolveTaskDelegationCombosConfig, taskDelegationCombosConfigError } from "../../src/task-delegation-combo/config";
import { evaluateGptTargetQuota, loadExternalGptQuotaSnapshot } from "../../src/task-delegation-combo/gpt-quota";
import { selectAgyTargetWithJev } from "../../src/task-delegation-combo/jev-selector";
import { isDecisionModelQuotaExhausted } from "../../src/task-delegation-combo/combo-agy-delegation";
import { buildCodexExecArgs, runLocalCodexGptTask, runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import type { OcxConfig } from "../../src/types";

class FakeAgyChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 7171;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean { return true; }
  emitFrame(frame: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(frame)}\n`); }
  finishExit(code = 0): void {
    this.exitCode = code;
    this.stdout.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

const DEFAULT_CONFIG_OPTIONS = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "accept-edits", name: "Accept edits" },
    ],
  },
];

const tempRoots: string[] = [], inheritedRecursionMarkers = { active: process.env.OCX_AGY_DELEGATION_ACTIVE, depth: process.env.OCX_AGY_DELEGATION_DEPTH };
beforeEach(() => { delete process.env.OCX_AGY_DELEGATION_ACTIVE; delete process.env.OCX_AGY_DELEGATION_DEPTH; });

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}
function makeConfig(workspace: string, executionMode: "default" | "accept-edits" = "default"): OcxConfig {
  return {
    ...getDefaultConfig(),
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        models: ["gpt-6-luna", "gpt-6.1-sol"],
      },
      "antigravity-acp": {
        adapter: "agy-acp",
        baseUrl: "https://antigravity.google/docs/cli/acp",
        models: ["gemini-4-neon", "gemini-3.8-flash"],
      },
    },
    agyDelegation: {
      enabled: true,
      allowedWorkspaces: [workspace],
      executionMode,
    },
    taskDelegationCombos: {
      default: {
        gptTargets: [{ provider: "openai", model: "gpt-6.1-sol", reasoningEffort: "medium" }],
        agyTargets: [
          { model: "gemini-3.8-flash", reasoningEfforts: ["low", "medium", "high"], costTier: "low" },
          { model: "gemini-4-neon", reasoningEfforts: ["medium", "high"], costTier: "high" },
        ],
      },
    },
  };
}

function attachFakeAgySession(
  child: FakeAgyChild,
  sessionId: string,
  onPrompt: (text: string, msgId: unknown, frame: Record<string, unknown>) => void,
): { frames: Array<{ method?: string; params?: Record<string, unknown> }>; cancels: Array<Record<string, unknown>> } {
  const frames: Array<{ method?: string; params?: Record<string, unknown> }> = [];
  const cancels: Array<Record<string, unknown>> = [];
  let currentOptions = structuredClone(DEFAULT_CONFIG_OPTIONS);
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
      frames.push(msg);
      if (msg.method === "initialize") {
        child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === "session/new") {
        child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: currentOptions } });
      } else if (msg.method === "session/resume") {
        child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? sessionId, configOptions: currentOptions } });
      } else if (msg.method === "session/set_config_option") {
        const configId = msg.params?.configId;
        const value = msg.params?.value;
        currentOptions = currentOptions.map(opt => opt.id === configId ? { ...opt, currentValue: value } : opt);
        child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
      } else if (msg.method === "session/prompt") {
        const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt as Array<{ text?: string }> : [];
        onPrompt(blocks.map(b => b.text ?? "").join("\n"), msg.id, msg);
      } else if (msg.method === "session/cancel") {
        cancels.push(msg);
      }
    }
  });
  return { frames, cancels };
}

function makeTempWorkspace(root: string, suffix: string): TurnWorkspace {
  const dir = join(root, `temp-${suffix}`);
  const tmp = join(dir, ".tmp");
  mkdirSync(tmp, { recursive: true });
  return {
    dir,
    tmp,
    remove: async () => { rmSync(dir, { recursive: true, force: true }); },
  };
}

afterEach(() => {
  if (inheritedRecursionMarkers.active === undefined) delete process.env.OCX_AGY_DELEGATION_ACTIVE; else process.env.OCX_AGY_DELEGATION_ACTIVE = inheritedRecursionMarkers.active;
  if (inheritedRecursionMarkers.depth === undefined) delete process.env.OCX_AGY_DELEGATION_DEPTH; else process.env.OCX_AGY_DELEGATION_DEPTH = inheritedRecursionMarkers.depth;
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("task-delegation combo", () => {
  test("validates config.taskDelegationCombos separately from turn-level combos", () => {
    const root = makeTempDir("ocx-tdc-cfg-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const cfg = makeConfig(ws);
    expect(taskDelegationCombosConfigError(cfg)).toBeNull();
    expect(validateConfigCandidate(cfg).ok).toBe(true);

    const bad = structuredClone(cfg);
    bad.taskDelegationCombos!.default!.gptTargets = [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }];
    expect(taskDelegationCombosConfigError(bad)).toContain("cannot use an Antigravity");
    expect(validateConfigCandidate(bad).ok).toBe(false);
  });

  test("prefers GPT when quota has headroom without invoking JEV or agy-acp", async () => {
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
  });

  test("reclaims an overlapping idle pool session before acquiring the GPT workspace lock", async () => {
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
  });

  test("falls back on GPT quota exhaustion, calls JEV once, and reuses live agy-acp session without history replay", async () => {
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
      expect(promptsSeen[1]).toContain("Keep the API stable");
      expect(promptsSeen[1]).toContain("Handle null input");
    } finally {
      await pool.closeAll();
    }
  });

  test("falls back on confirmed pre-launch errors, but not on caller abort", async () => {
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
  });

  test("cold-resumes via session/resume after idle reclaim and suppresses false restart notice", async () => {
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
  });

  for (const cleanup of ["idle reclaim", "close", "unexpected exit", "eviction", "overlapping new task"]) {
    test(`blocks overlapping workspaces during pending cleanup (${cleanup})`, async () => {
      const root = makeTempDir("ocx-tdc-cleanup-");
      const parent = join(root, "repo");
      const ws = join(parent, "project");
      const nested = join(ws, "src");
      const sibling = join(parent, "project-other");
      mkdirSync(nested, { recursive: true });
      mkdirSync(sibling);
      const configDir = join(root, "ocx-home");
      mkdirSync(configDir);
      const config = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [parent] });
      const pool = createAgyDelegationSessionPool({ maxSessions: 1 });
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const children: FakeAgyChild[] = [];
      const deps: AgyDelegationDeps = {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => makeTempWorkspace(root, String(children.length)),
        spawn: () => {
          const child = new FakeAgyChild();
          children.push(child);
          attachFakeAgySession(child, "acp-cleanup", (_, id) => {
            child.emitFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
          });
          return child as unknown as AgyAcpChild;
        },
        reap: async child => {
          const fake = child as unknown as FakeAgyChild;
          if (fake === children[0]) {
            started.resolve();
            await finish.promise;
            if (cleanup === "unexpected exit") throw new Error("unconfirmed cleanup");
          }
          fake.finishExit();
        },
        runGit: async () => null,
      };
      const run = (workspace: string, keepSession = false, sessionId?: string, target = pool) =>
        target.runTurn({ task: "Check cleanup", workspace, keepSession, sessionId }, { config, configDir }, deps);
      const first = await run(ws, true);
      expect(first.sessionId).toBeTruthy();
      const id = first.sessionId!;
      let pending: Promise<unknown> | undefined;
      try {
        if (cleanup === "idle reclaim") pending = pool.reclaimIdle(id);
        if (cleanup === "close") pending = pool.closeSession(id);
        if (cleanup === "unexpected exit") children[0]!.finishExit(1);
        if (cleanup === "eviction") pending = run(sibling, true);
        if (cleanup === "overlapping new task") pending = run(ws);
        await started.promise;
        if (cleanup === "overlapping new task") expect(children).toHaveLength(1);
        let gptCalls = 0;
        const blocked = await runTaskDelegationCombo(
          { task: "New task", workspace: ws },
          { config: makeConfig(ws), configDir },
          {
            sessionPool: pool,
            quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 10 }) },
            runGptTask: async () => { gptCalls++; return { status: "completed", summary: "unexpected", durationMs: 1 }; },
          },
        );
        expect(blocked.diagnostics.code).toBe("workspace_busy");
        expect(gptCalls).toBe(0);
        for (const workspace of [ws, parent, nested]) {
          const result = await run(workspace);
          expect(result.status).toBe("busy");
          expect(result.diagnostics.code).toBe("workspace_busy");
          expect(result.diagnostics.cleanupUnconfirmed).toBeUndefined();
        }
        if (cleanup === "idle reclaim" || cleanup === "unexpected exit") {
          expect((await run(ws, false, id)).diagnostics.code).toBe("workspace_busy");
        }
        if (cleanup === "unexpected exit") pending = pool.closeSession(id);
        expect((await run(ws, false, undefined, createAgyDelegationSessionPool())).diagnostics.code).toBe("workspace_busy");
        if (cleanup !== "eviction") expect((await run(sibling)).status).toBe("completed");
        expect(children).toHaveLength(2);
      } finally {
        finish.resolve();
        const settled = await pending;
        if (cleanup === "overlapping new task") expect(settled).toMatchObject({ status: "completed" });
        await pool.closeAll();
      }
      if (cleanup === "unexpected exit") {
        expect((await run(nested)).diagnostics.cleanupUnconfirmed).toBe(true);
        const state = await Bun.file(join(configDir, "agy-delegation-locks", "active.json")).json();
        expect(state.entries).toMatchObject([{ status: "unconfirmed_cleanup" }]);
      } else {
        expect((await run(ws)).status).toBe("completed");
      }
    });
  }

  test("MCP delegate_task_combo executes GPT-first and returns structured result", async () => {
    const root = makeTempDir("ocx-tdc-mcp-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const cfg = makeConfig(ws);

    const host = createAgyDelegationMcpServer(
      { configDir },
      {
        readConfig: () => resolveAgyDelegationConfig(cfg.agyDelegation),
        readFullConfig: () => ({ ok: true, config: cfg }),
        comboDeps: {
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 5 }) },
          runGptTask: async () => ({ status: "completed", summary: "MCP GPT OK", durationMs: 4 }),
        },
      },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([host.server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: "delegate_task_combo",
        arguments: { comboId: "default", task: "Run check", workspace: ws },
      });
      expect(res.isError).toBe(false);
      const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(parsed.backend).toBe("gpt");
      expect(parsed.summary).toBe("MCP GPT OK");
    } finally {
      host.stop();
      await host.waitForPending();
      await client.close();
      await host.server.close();
    }
  });

  test("omits effort for Orchestrator targets in JEV selection and agy session pool", async () => {
    const root = makeTempDir("ocx-tdc-orch-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const cfg = makeConfig(ws);
    cfg.taskDelegationCombos!.default!.agyTargets = [
      { model: "gemini-pro-orchestrator-neon", reasoningEfforts: ["high"] },
      { model: "gemini-pro-orchestrator" },
    ];

    const child = new FakeAgyChild();
    const setConfigCalls: Array<Record<string, unknown>> = [];
    const promptsSeen: string[] = [];
    let currentOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }],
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
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-orch-1", configOptions: currentOptions } });
        } else if (msg.method === "session/set_config_option") {
          setConfigCalls.push(msg.params ?? {});
          if (msg.params?.configId === "model") {
            currentOptions = currentOptions
              .filter(opt => opt.id !== "thought_level")
              .map(opt => opt.id === "model" ? { ...opt, currentValue: String(msg.params?.value) } : opt);
          }
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
        } else if (msg.method === "session/prompt") {
          const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt as Array<{ text?: string }> : [];
          promptsSeen.push(blocks.map(b => b.text ?? "").join("\n"));
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "acp-orch-1", update: { sessionUpdate: "agent_message_chunk", content: { text: `Orch #${promptsSeen.length}` } } },
          });
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const pool = createAgyDelegationSessionPool();
    const agyRunnerDeps: AgyDelegationDeps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
      createTempWorkspace: async () => makeTempWorkspace(root, "orch"),
      reap: async () => child.finishExit(0),
      spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };

    try {
      let seenCandidatesEfforts: Array<readonly string[]> = [];
      const first = await runTaskDelegationCombo(
        { task: "Orchestrate multi-step task", workspace: ws },
        { config: cfg, configDir },
        {
          sessionPool: pool,
          quotaDeps: { isDestinationQuotaExhausted: () => true },
          resolveJevDecision: async opts => {
            seenCandidatesEfforts = opts.candidates.map(c => c.reasoningEfforts);
            return {
              backend: "typesafe",
              targetKey: "antigravity-acp/gemini-pro-orchestrator-neon",
              effort: null,
              gate: "apply",
              latencyMs: 3,
            };
          },
          agyRunnerDeps,
        },
      );

      expect(seenCandidatesEfforts).toEqual([[], []]);
      expect(first.status).toBe("completed");
      expect(first.selectedModel).toBe("gemini-pro-orchestrator-neon");
      expect(first.selectedEffort).toBeUndefined();
      expect(setConfigCalls.map(c => c.configId)).toEqual(["model"]);

      const second = await runTaskDelegationCombo(
        { task: "Follow up on orchestrator", workspace: ws, sessionId: first.sessionId },
        { config: cfg, configDir },
        { sessionPool: pool, agyRunnerDeps },
      );

      expect(second.status).toBe("completed");
      expect(second.sessionReused).toBe(true);
      expect(second.summary).toBe("Orch #2");
      expect(setConfigCalls.some(c => c.configId === "thought_level")).toBe(false);
    } finally {
      await pool.closeAll();
    }
  });

  test("does not prompt when an effort update drops the requested model selector", async () => {
    const root = makeTempDir("ocx-tdc-model-drop-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    for (const dir of [ws, configDir]) mkdirSync(dir, { recursive: true });
    const child = new FakeAgyChild();
    let currentOptions = structuredClone(DEFAULT_CONFIG_OPTIONS);
    let promptCount = 0, buf = "";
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
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-model-drop", configOptions: currentOptions } });
        } else if (msg.method === "session/set_config_option") {
          currentOptions = currentOptions
            .filter(option => msg.params?.configId !== "thought_level" || option.id !== "model")
            .map(option => option.id === msg.params?.configId ? { ...option, currentValue: msg.params?.value } : option);
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
        } else if (msg.method === "session/prompt") {
          promptCount++;
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Check requested model", workspace: ws, model: "gemini-3.8-flash", reasoningEffort: "high" },
        { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] }), configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => makeTempWorkspace(root, "model-drop"),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          reap: async () => child.finishExit(0),
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      );

      expect(result.diagnostics.code).toBe("agy_model_unconfirmed");
      expect(promptCount).toBe(0);
    } finally {
      await pool.closeAll();
    }
  });

  test("default version probe runs agy --version when deps.probeVersion is omitted", async () => {
    const root = makeTempDir("ocx-tdc-probe-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const acpChild = new FakeAgyChild();
    attachFakeAgySession(acpChild, "acp-probe-1", (_text, msgId) => {
      acpChild.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-probe-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "probe-ok" } } },
      });
      acpChild.emitFrame({ jsonrpc: "2.0", id: msgId, result: { stopReason: "end_turn" } });
    });

    const spawnArgsSeen: string[][] = [];
    let tempSeq = 0;
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Check default probe", workspace: ws },
        { config: resolveAgyDelegationConfig(makeConfig(ws).agyDelegation), configDir },
        {
          resolveBinary: () => process.execPath,
          createTempWorkspace: async () => makeTempWorkspace(root, `p${tempSeq++}`),
          reap: async child => (child as unknown as FakeAgyChild).finishExit(0),
          spawn: ((_bin: string, args: readonly string[]) => {
            spawnArgsSeen.push([...args]);
            if (args[0] === "--version") {
              const versionChild = new FakeAgyChild();
              setImmediate(() => {
                versionChild.stdout.write("1.6.4\n");
                versionChild.finishExit(0);
              });
              return versionChild as unknown as AgyAcpChild;
            }
            return acpChild as unknown as AgyAcpChild;
          }) as AgyAcpSpawn,
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      );

      expect(spawnArgsSeen[0]).toEqual(["--version"]);
      expect(result.status).toBe("completed");
      expect(result.diagnostics.cliVersion).toBe("1.6.4");
      expect(result.summary).toBe("probe-ok");
    } finally {
      await pool.closeAll();
    }
  });
});

describe("audit hardening guards", () => {
  test.each([
    ["failed", "completed"], ["quota_exhausted", "completed"],
    ["failed", "failed"], ["failed", "quota_exhausted"],
  ] as const)("fallbackOnGptError=false tries remaining GPT but blocks JEV after an error (%s, %s)", async (first, last) => {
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
  });

  test("launched quota and write-capable failures never replay through another target or AGY", async () => {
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
  });

  test("GPT execution remains available during an ACP circuit cooldown", async () => {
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
  });

  test("pre-launch lock recording failure releases without taint", async () => {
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
  });

  test("a subsequent request succeeds after a transient launch-state write failure", async () => {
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
  });

  test("retains the workspace lock after cancellation or timeout with uncertain child cleanup", async () => {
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
  });

  test("tries all gptTargets before falling back to JEV and agy-acp", async () => {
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
  });

  test("does not fall back on local GPT execution error or timeout", async () => {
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
  });

  test("loads standalone GPT quota snapshot and ignores reauth accounts", async () => {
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
  });

  test("sends session/delete and excludes model on agy_model_not_offered", async () => {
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
  });

  test("trips 401/403 circuit breaker, 429/consecutive-failure cooldown, blocks recursion, and marks permission_refused doNotRetry", async () => {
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
  });
  test("rejects unknown explicit sessionId with session_not_found instead of starting a new task", async () => {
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
  });
  test("maps request.mode, constraints, acceptanceCriteria, and qualified provider in runLocalCodexGptTask", async () => {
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
  });
  test("rejects a GPT workspace replaced while reclaiming an idle session", async () => {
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
  });

  test("rejects a GPT workspace outside the canonical authorization roots before execution", async () => {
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
  });
  test("separates public timeoutMs validation from remaining internal budget and deducts JEV time", async () => {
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
  });

  test("live_followup runs applyModeOrProceed, unconfirmed reap retains block, markChildLaunched blocks launch, and agy_acp_cancelled preserves doNotRetry", async () => {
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
  });

  test("respects gptQuotaExhaustedPercent over nearly_exhausted, forwards codexAccountId, validates shared schema, and wires decisionModel invoker", async () => {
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
  });

  test("account-pinned GPT target does not fall back to provider-wide externalSnapshot when codexAccount entry is missing", () => {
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
  });
});
