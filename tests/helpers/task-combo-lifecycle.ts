import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgyAcpChild, AgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { clearUnconfirmedDelegationLocks, createAgyDelegationLimiter, type AgyDelegationDeps } from "../../src/agy-delegation/runner";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { FakeAgyChild, DEFAULT_CONFIG_OPTIONS, makeTempDir, makeConfig, attachFakeAgySession, makeTempWorkspace, prepareFixture, restoreFixture } from "./task-combo-fixture";

async function assertBlocksOverlappingWorkspacesDuringPendingCleanupCleanup() {
  for (const cleanup of ["idle reclaim", "close", "unexpected exit", "eviction", "overlapping new task"]) {
    prepareFixture();
    try {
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
        // Eviction reserves retention after the sibling prompt has already run.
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
        clearUnconfirmedDelegationLocks(configDir, { expectedEntries: state.entries });
        expect((await run(nested)).status).toBe("completed");
      } else {
        expect((await run(ws)).status).toBe("completed");
      }
    } finally {
      restoreFixture();
    }
  }
}

async function assertMCPDelegateTaskComboExecutesGPTFirstAndReturnsStructured() {
  prepareFixture();
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertOmitsEffortForOrchestratorTargetsInJEVSelectionAndAgy() {
  prepareFixture();
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotPromptWhenAnEffortUpdateDropsTheRequested() {
  prepareFixture();
  try {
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
          const value = msg.params?.value;
          if (typeof value !== "string") throw new TypeError("Expected a string config option");
          currentOptions = currentOptions
            .filter(option => msg.params?.configId !== "thought_level" || option.id !== "model")
            .map(option => option.id === msg.params?.configId ? { ...option, currentValue: value } : option);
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
  } finally {
    restoreFixture();
  }
}

async function assertDefaultVersionProbeRunsAgyVersionWhenDepsProbeVersionIs() {
  prepareFixture();
  try {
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
  } finally {
    restoreFixture();
  }
}

export async function assertTaskComboLifecycle() {
  await assertBlocksOverlappingWorkspacesDuringPendingCleanupCleanup();
  await assertMCPDelegateTaskComboExecutesGPTFirstAndReturnsStructured();
  await assertOmitsEffortForOrchestratorTargetsInJEVSelectionAndAgy();
  await assertDoesNotPromptWhenAnEffortUpdateDropsTheRequested();
  await assertDefaultVersionProbeRunsAgyVersionWhenDepsProbeVersionIs();
}
