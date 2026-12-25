import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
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
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { taskDelegationCombosConfigError } from "../../src/task-delegation-combo/config";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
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

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function makeConfig(workspace: string): OcxConfig {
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
      executionMode: "default",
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
          runGptTask: async ({ target }) => ({
            status: "completed",
            summary: `Done on ${target.model}`,
            durationMs: 12,
          }),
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
        { config: makeConfig(ws), configDir },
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

      expect(first.backend).toBe("agy-acp");
      expect(first.status).toBe("completed");
      expect(first.fallbackReason).toBe("gpt_quota_exhausted");
      expect(first.jevInvoked).toBe(true);
      expect(first.selectedModel).toBe("gemini-4-neon");
      expect(first.selectedEffort).toBe("high");
      expect(first.sessionReused).toBe(false);
      expect(first.sessionId).toBeTruthy();
      expect(jevCalls).toBe(1);
      expect(spawnCount).toBe(1);

      // Follow-up reuses the live session directly with ONLY the concise new instruction.
      const second = await runTaskDelegationCombo(
        { task: "Now add a null check", workspace: ws, sessionId: first.sessionId },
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
      expect(promptsSeen[1]).toBe("Now add a null check");
    } finally {
      await pool.closeAll();
    }
  });

  test("falls back on GPT runtime error, but never falls back on caller abort", async () => {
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
            return { status: "cancelled", message: "aborted", durationMs: 5 };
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
          runGptTask: async () => ({ status: "failed", message: "boom", durationMs: 5 }),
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

      const second = await runTaskDelegationCombo(
        { task: "Continue after idle", workspace: ws, sessionId: first.sessionId },
        { config: makeConfig(ws), configDir },
        { sessionPool: pool, agyRunnerDeps },
      );

      expect(second.status).toBe("completed");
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
