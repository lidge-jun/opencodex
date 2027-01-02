import { expect } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { FakeAgyChild, createTestRoot, restoreFixture } from "./acp-pool-fixture";

async function assertARetainedSessionWaitsUntilAnotherWorkspaceReleasesTheOnly() {
  try {
    const root = createTestRoot("ocx-agy-retained-slot-");
    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    const configDir = join(root, "config");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    mkdirSync(configDir);

    const childA = new FakeAgyChild();
    const childB = new FakeAgyChild();
    let promptCountA = 0;
    let promptIdB: unknown;
    let signalBPrompt!: () => void;
    const bPromptReady = new Promise<void>(resolve => { signalBPrompt = resolve; });
    let replyToB!: () => void;
    const bReplyGate = new Promise<void>(resolve => { replyToB = resolve; });
    const attach = (child: FakeAgyChild, sessionId: string, onPrompt: (id: unknown) => void): void => {
      let buffer = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
          buffer = buffer.slice(newline + 1);
          if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId, configOptions: [] } });
          else if (frame.method === "session/prompt") onPrompt(frame.id);
        }
      });
    };
    attach(childA, "retained-a", id => {
      promptCountA++;
      childA.emitFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    });
    attach(childB, "active-b", id => {
      promptIdB = id;
      signalBPrompt();
      void bReplyGate.then(() => childB.emitFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
    });

    const pool = createAgyDelegationSessionPool();
    const poolB = createAgyDelegationSessionPool();
    let depsSpawnCount = 0;
    let turnCount = 0;
    const deps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => {
        const dir = join(root, `turn-${++turnCount}`);
        mkdirSync(dir);
        return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
      },
      spawn: (() => { const child = depsSpawnCount++ === 0 ? childA : childB; return child as unknown as AgyAcpChild; }) as AgyAcpSpawn,
      reap: async (child: AgyAcpChild) => (child as unknown as FakeAgyChild).finishExit(),
      runGit: async () => null,
    };
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspaceA, workspaceB], maxConcurrentTasks: 1 }), configDir };
    const firstA = await pool.runTurn({ task: "A first", workspace: workspaceA, keepSession: true }, options, deps);
    expect(firstA.status).toBe("completed");
    const taskB = poolB.runTurn({ task: "B active", workspace: workspaceB, keepSession: true }, options, deps);
    try {
      await bPromptReady;
      const blockedA = await pool.runTurn({ task: "A blocked", workspace: workspaceA, sessionId: firstA.sessionId }, options, deps);
      expect(blockedA.status).toBe("busy");
      expect(blockedA.diagnostics.code).toBe("delegation_busy");
      expect(promptCountA).toBe(1);
      replyToB();
      expect((await taskB).status).toBe("completed");
      const resumedA = await pool.runTurn({ task: "A resumed", workspace: workspaceA, sessionId: firstA.sessionId }, options, deps);
      expect(resumedA.status).toBe("completed");
      expect(resumedA.sessionReused).toBe(true);
      expect(promptCountA).toBe(2);
      expect(await runOptionalShutdownHooks()).toBe(true);
      expect(pool.size()).toBe(0);
      expect(poolB.size()).toBe(0);
    } finally {
      replyToB();
      await taskB;
      await pool.closeAll();
      await poolB.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertUsesTheUpdatedModelWhenSwitchingTo() {
  for (const [initialModel, requestedModel, expectedMethods] of [
      ["gemini-pro-orchestrator", "gemini-2.5-pro", ["session/set_config_option", "session/set_config_option", "session/prompt"]],
      ["gemini-2.5-pro", "gemini-pro-orchestrator", ["session/set_config_option", "session/prompt"]],
    ] as const) {
    try {
      const root = createTestRoot("ocx-agy-model-switch-");
      const workspace = join(root, "workspace");
      const configDir = join(root, "config");
      mkdirSync(workspace);
      mkdirSync(configDir);
      const child = new FakeAgyChild();
      const methods: string[] = [];
      const configuredValues: Array<{ configId: string; value: string }> = [];
      const promptModels: string[] = [];
      let activeModel: string = initialModel;
      let activeEffort = "low";
      let buffer = "";
      const optionsFor = (model: string, effort = "low") => [
        { id: "model", category: "model", type: "select", currentValue: model, options: [
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
          { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        ] },
        { id: "thought_level", category: "thought_level", type: "select", currentValue: effort, options: [
          { value: "low", name: "Low" }, { value: "high", name: "High" },
        ] },
      ];
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string; params?: { configId?: string; value?: string } };
          buffer = buffer.slice(newline + 1);
          if (!frame.method) continue;
          methods.push(frame.method);
          let result: Record<string, unknown> = {};
          if (frame.method === "initialize") result = { protocolVersion: 1, agentCapabilities: {} };
          else if (frame.method === "session/new") result = { sessionId: "model-switch", configOptions: optionsFor(initialModel) };
          else if (frame.method === "session/set_config_option") {
            const configId = frame.params?.configId!;
            const value = frame.params?.value!;
            configuredValues.push({ configId, value });
            if (configId === "model") activeModel = value;
            if (configId === "thought_level") activeEffort = value;
            result = { configOptions: optionsFor(activeModel, activeEffort) };
          } else if (frame.method === "session/prompt") {
            promptModels.push(activeModel);
            result = { stopReason: "end_turn" };
          }
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result });
        }
      });
      const pool = createAgyDelegationSessionPool();
      try {
        const result = await pool.runTurn(
          { task: "Check model selection", workspace, model: requestedModel, reasoningEffort: "high" },
          { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir },
          {
            resolveBinary: () => process.execPath,
            probeVersion: async () => ({ ok: true, version: "1.6.4" }),
            createTempWorkspace: async () => {
              const dir = join(root, "turn"); mkdirSync(dir);
              return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
            },
            spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
            reap: async () => child.finishExit(),
            runGit: async () => null,
            limiter: createAgyDelegationLimiter(),
          },
        );
        expect(result.status).toBe("completed");
        if (requestedModel === "gemini-pro-orchestrator") {
          const repeated = await pool.runTurn(
            { task: "Repeat effort", workspace, sessionId: result.sessionId, model: requestedModel, reasoningEffort: "high" },
            { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir },
            {
              resolveBinary: () => process.execPath,
              probeVersion: async () => ({ ok: true, version: "1.6.4" }),
              createTempWorkspace: async () => {
                const dir = join(root, "turn-repeat"); mkdirSync(dir);
                return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
              },
              spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
              reap: async () => child.finishExit(),
              runGit: async () => null,
              limiter: createAgyDelegationLimiter(),
            },
          );
          expect(repeated.status).toBe("completed");
        }
        expect(methods.filter(method => method === "session/set_config_option" || method === "session/prompt")).toEqual(
          [...expectedMethods, ...(requestedModel === "gemini-pro-orchestrator" ? ["session/prompt"] : [])],
        );
        expect(promptModels.length).toBe(requestedModel === "gemini-pro-orchestrator" ? 2 : 1);
        expect(promptModels.every(model => model === requestedModel)).toBe(true);
        expect(configuredValues.filter(({ configId }) => configId === "model").map(({ value }) => value)).toEqual(
          initialModel === requestedModel ? [] : [requestedModel],
        );
        expect(configuredValues.filter(({ configId }) => configId === "thought_level")).toEqual(
          requestedModel === "gemini-pro-orchestrator" ? [] : [{ configId: "thought_level", value: "high" }],
        );
      } finally {
        await pool.closeAll();
      }
    } finally {
      restoreFixture();
    }
  }
}

async function assertAcceptsTheModelACPSelectedWhenAFollowUpSupplies() {
  try {
    const root = createTestRoot("ocx-agy-default-model-followup-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = ""; let prompts = 0;
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "default-model-session", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-2.5-pro", options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }] }] } });
        else if (frame.method === "session/prompt") { prompts++; child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }); }
      }
    });
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const deps = {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, "turn"); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null,
    };
    try {
      const admitted: Array<string | undefined> = [];
      const first = await pool.runTurn({ task: "Use ACP default", workspace }, {
        ...options, beforePrompt: model => { admitted.push(model); },
      }, deps);
      expect(admitted).toEqual(["gemini-2.5-pro"]);
      const followup = await pool.runTurn({ task: "Continue", workspace, sessionId: first.sessionId, model: "gemini-2.5-pro" }, options, deps);
      expect(first.status).toBe("completed");
      expect(followup.status).toBe("completed");
      expect(prompts).toBe(2);
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

async function assertInheritsTheLatestModeAfterWorkspaceValidationAndSendsOnly() {
  try {
    const prompts: string[] = [];
    const root = createTestRoot("ocx-agy-retained-mode-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = ""; let mode = "default"; const modeChanges: string[] = [];
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string; params?: { value?: string } }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "mode-retain", configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] }] } });
        else if (frame.method === "session/set_config_option") { mode = frame.params?.value ?? mode; modeChanges.push(mode); child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] }] } }); }
        else if (frame.method === "session/prompt") {
          prompts.push((frame.params as { prompt: { text: string }[] }).prompt[0]!.text);
          child.emitFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mode-retain", update: { sessionUpdate: "usage_update", used: 50000 } } });
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 100 } } });
        }
      }
    });
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const deps = { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, `turn-${modeChanges.length}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null, limiter: createAgyDelegationLimiter() };
    try {
      const first = await pool.runTurn({ task: "Start", workspace }, options, deps);
      const gate = Promise.withResolvers<void>();
      const pending = pool.runTurn({
        task: "Continue", workspace, sessionId: first.sessionId,
        constraints: ["No edits"], acceptanceCriteria: ["Report checks"],
      }, options, { ...deps, workspaceFs: {
        realpath: async path => { await gate.promise; return realpathSync(path); },
        isDirectory: async () => true,
      } });
      const second = await pool.runTurn({ task: "Plan", workspace, sessionId: first.sessionId, mode: "plan" }, options, deps);
      gate.resolve();
      const third = await pending;
      expect([first.status, second.status, third.status]).toEqual(["completed", "completed", "completed"]);
      expect(modeChanges).toEqual(["plan"]);
      expect(third.diagnostics.executionMode).toBe("plan");
      expect(prompts.at(-1)).toBe("Continue\n\n## Constraints\n- No edits\n\n## Acceptance Criteria\n- Report checks");
      expect(third.usage).toMatchObject({ inputTokens: 1000, outputTokens: 100, contextTotalTokens: 50000 });
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

async function assertCarriesAPartialStdoutFrameFromIdleDrainIntoA() {
  try {
    const root = createTestRoot("ocx-agy-idle-buffer-"); const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = ""; let promptCount = 0;
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: number; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "buffer-session", configOptions: [] } });
        else if (frame.method === "session/prompt") {
          promptCount++;
          if (promptCount === 1) child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
          else child.stdout.write(`${JSON.stringify(frame.id)},"result":{"stopReason":"end_turn"}}\n`);
        }
      }
    });
    const pool = createAgyDelegationSessionPool();
    try {
      const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
      const deps = { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, `turn-${promptCount}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null, limiter: createAgyDelegationLimiter() };
      const first = await pool.runTurn({ task: "First", workspace }, options, deps);
      child.stdout.write(`{"jsonrpc":"2.0","id":`);
      const second = await pool.runTurn({ task: "Second", workspace, sessionId: first.sessionId }, options, deps);
      expect(second.status).toBe("completed");
      expect(promptCount).toBe(2);
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

async function assertQuotaFailureAfterActivityForbidsRetry(activity: "permission" | "tool" | "text" | "buffered text" | "banner") {
  try {
    const bufferedText = "⚠️ Applied the first change";
    const banner = "⚠ Individual quota reached";
    const root = createTestRoot("ocx-agy-permission-quota-"); const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "permission-quota", configOptions: [] } });
        else if (frame.method === "session/prompt") {
          if (activity === "permission") child.emitFrame({ jsonrpc: "2.0", method: "session/request_permission", id: "permission-1", params: {} });
          else child.emitFrame({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: "permission-quota", update: activity !== "tool"
              ? { sessionUpdate: "agent_message_chunk", content: { type: "text", text: activity === "banner" ? banner : activity === "buffered text" ? bufferedText : "Applied the first change" } }
              : { sessionUpdate: "tool_call", toolCallId: "write", title: "Write file" },
          } });
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "Request failed", data: { status: 429 } } });
        }
      }
    });
    const guards = createAgyDelegationGuards(); const pool = createAgyDelegationSessionPool({ guards });
    try {
      const result = await pool.runTurn(
        { task: "Permission then quota", workspace },
        { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir },
        { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, "turn"); mkdirSync(dir); return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null },
      );
      expect(result.status).toBe("quota_exhausted");
      expect(result.observed.toolCallsObserved).toBe(activity === "tool" ? 1 : 0);
      expect(result.diagnostics.retryable).toBe(activity === "banner");
      if (activity !== "banner") expect(result.diagnostics.doNotRetry).toBe(true);
      if (activity === "buffered text") expect(result.summary).toBe(bufferedText);
      if (activity === "banner") expect(result.summary).not.toContain(banner);
      expect(result.completion.partialExecution).toBe(activity === "text" || activity === "buffered text");
      expect(guards.checkAdmission().allowed).toBe(false);
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

async function assertFailsClosedWhenTheConfiguredDefaultModeIsNotOffered() {
  try {
    const root = createTestRoot("ocx-agy-default-mode-missing-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const child = new FakeAgyChild();
    let buffer = "";
    let promptCount = 0;
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
        buffer = buffer.slice(newline + 1);
        if (frame.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (frame.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "default-mode-missing", configOptions: [
            { id: "mode", category: "mode", type: "select", currentValue: "yolo", options: [{ value: "yolo", name: "YOLO" }] },
          ] } });
        } else if (frame.method === "session/prompt") {
          promptCount++;
        }
      }
    });
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Do not run without default mode", workspace },
        { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }), configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => {
            const dir = join(root, "turn"); mkdirSync(dir);
            return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
          },
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          reap: async () => child.finishExit(),
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      );
      expect(result.status).toBe("invalid_request");
      expect(result.diagnostics.code).toBe("agy_mode_not_offered");
      expect(promptCount).toBe(0);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

export async function assertAcpModelChanges() {
  await assertARetainedSessionWaitsUntilAnotherWorkspaceReleasesTheOnly();
  await assertUsesTheUpdatedModelWhenSwitchingTo();
  await assertAcceptsTheModelACPSelectedWhenAFollowUpSupplies();
  await assertInheritsTheLatestModeAfterWorkspaceValidationAndSendsOnly();
  await assertCarriesAPartialStdoutFrameFromIdleDrainIntoA();
  for (const activity of ["permission", "tool", "text", "buffered text", "banner"] as const) await assertQuotaFailureAfterActivityForbidsRetry(activity);
  await assertFailsClosedWhenTheConfiguredDefaultModeIsNotOffered();
}
