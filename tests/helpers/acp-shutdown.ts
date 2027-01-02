import { expect } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { FakeAgyChild, createTestRoot, restoreFixture } from "./acp-pool-fixture";

async function assertPreservesModelRefusalWhenStdoutEndsWhileSessionDeletionIs() {
  try {
    const root = createTestRoot("ocx-agy-delete-stdout-end-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const child = new FakeAgyChild();
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
        buffer = buffer.slice(newline + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "delete-end", configOptions: [
          { id: "model", category: "model", type: "select", currentValue: "offered", options: [{ value: "offered", name: "Offered" }] },
        ] } });
        else if (frame.method === "session/delete") child.stdout.end();
      }
    });
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Request an unavailable model", workspace, model: "missing" },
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
      expect(result.diagnostics.code).toBe("agy_model_not_offered");
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertAppliesASeparateStdoutConfigUpdateEmittedImmediatelyAfterThe() {
  try {
    const root = createTestRoot("ocx-agy-terminal-config-update-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const child = new FakeAgyChild();
    const modelA = "gemini-2.5-pro";
    const modelB = "gemini-2.5-flash";
    const optionsFor = (model: string) => [{
      id: "model", category: "model", type: "select", currentValue: model,
      options: [{ value: modelA, name: "Gemini 2.5 Pro" }, { value: modelB, name: "Gemini 2.5 Flash" }],
    }];
    let model = modelA;
    let promptCount = 0;
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string; params?: { configId?: string; value?: string } };
        buffer = buffer.slice(newline + 1);
        if (frame.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (frame.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "terminal-config-session", configOptions: optionsFor(model) } });
        } else if (frame.method === "session/set_config_option") {
          model = frame.params?.value ?? model;
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { configOptions: optionsFor(model) } });
        } else if (frame.method === "session/prompt") {
          promptCount++;
          if (promptCount === 1) {
            model = modelB;
            const terminal = `${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } })}\n`;
            const update = `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "terminal-config-session", update: { sessionUpdate: "config_option_update", configOptions: optionsFor(model) } } })}\n`;
            child.stdout.write(terminal);
            child.stdout.write(update);
          } else {
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const deps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => {
        const dir = join(root, `turn-${promptCount}`); mkdirSync(dir);
        return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
      },
      spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
      reap: async () => child.finishExit(),
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };
    try {
      const first = await pool.runTurn({ task: "First turn", workspace, model: modelA, keepSession: true }, options, deps);
      expect(first.status).toBe("completed");
      expect(first.sessionId).toBeDefined();
      const second = await pool.runTurn({ task: "Follow up", workspace, sessionId: first.sessionId, model: modelA }, options, deps);
      expect(second.status).toBe("completed");
      expect(promptCount).toBe(2);
      expect(model).toBe(modelA);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertShutdownAbortsAndAwaitsAnActiveTurnBeforeClosingThe() {
  try {
    resetOptionalShutdownHooksForTests();
    const root = createTestRoot("ocx-agy-active-shutdown-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);

    const child = new FakeAgyChild();
    let buffer = "";
    let promptId: unknown;
    let promptWasSent!: () => void;
    const promptReady = new Promise<void>(resolve => { promptWasSent = resolve; });
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const frame = JSON.parse(line) as { id: unknown; method?: string };
        if (frame.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (frame.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "shutdown-session", configOptions: [] } });
        } else if (frame.method === "session/prompt") {
          promptId = frame.id;
          promptWasSent();
        } else if (frame.method === "session/cancel") {
          child.emitFrame({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
        }
      }
    });

    let reaped = false;
    let beginReap!: () => void;
    const reapStarted = new Promise<void>(resolve => { beginReap = resolve; });
    let finishReap!: () => void;
    const reapGate = new Promise<void>(resolve => { finishReap = resolve; });
    const pool = createAgyDelegationSessionPool();
    const running = pool.runTurn(
      { task: "Wait for shutdown", workspace },
      {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
        configDir,
      },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async (): Promise<TurnWorkspace> => {
          const dir = join(root, "turn");
          mkdirSync(dir);
          return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
        },
        spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
        reap: async () => { beginReap(); await reapGate; reaped = true; child.finishExit(); },
        runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      },
    );

    try {
      await promptReady;
      const shutdown = runOptionalShutdownHooks();
      await reapStarted;
      let shutdownFinished = false;
      void shutdown.then(() => { shutdownFinished = true; });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(shutdownFinished).toBe(false);
      finishReap();
      expect(await shutdown).toBe(true);
      const result = await running;
      expect(result.status).toBe("cancelled");
      expect(reaped).toBe(true);
      expect(pool.size()).toBe(0);
      expect(pool.hasSession("shutdown-session")).toBe(false);
    } finally {
      finishReap();
      resetOptionalShutdownHooksForTests();
    }
  } finally {
    restoreFixture();
  }
}

async function assertShutdownRefusesATaskWaitingForIdleChildReclaim() {
  try {
    resetOptionalShutdownHooksForTests();
    const root = createTestRoot("ocx-agy-shutdown-idle-reclaim-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = ""; let prompts = 0; let spawns = 0;
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "shutdown-idle-session", configOptions: [] } });
        else if (frame.method === "session/prompt") { prompts++; child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }); }
      }
    });
    let beginReap!: () => void; const reapStarted = new Promise<void>(resolve => { beginReap = resolve; });
    let finishReap!: () => void; const reapGate = new Promise<void>(resolve => { finishReap = resolve; });
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const deps = {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, `turn-${spawns}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => { spawns++; return child as unknown as AgyAcpChild; }) as AgyAcpSpawn,
      reap: async () => { beginReap(); await reapGate; child.finishExit(); }, runGit: async () => null,
    };
    try {
      const first = await pool.runTurn({ task: "Retain session", workspace }, options, deps);
      const waiting = pool.runTurn({ task: "Wait on reclaim", workspace }, options, deps);
      await reapStarted;
      const shutdown = runOptionalShutdownHooks();
      finishReap();
      expect(await shutdown).toBe(true);
      const refused = await waiting;
      expect(refused.diagnostics.code).toBe("agy_pool_shutting_down");
      expect(first.status).toBe("completed");
      expect(spawns).toBe(1);
      expect(prompts).toBe(1);
      expect(pool.size()).toBe(0);
    } finally {
      finishReap();
      await pool.closeAll();
      resetOptionalShutdownHooksForTests();
    }
  } finally {
    restoreFixture();
  }
}

async function assertWindowsTreeCleanup(exitedBeforeReap: boolean) {
  try {
    const root = createTestRoot("ocx-agy-win-reap-order-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const child = new FakeAgyChild();
    let buffer = "";
    let stdinEnded = false;
    let reaperSawLiveLeader = false;
    child.stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
        buffer = buffer.slice(newline + 1);
        const result = frame.method === "initialize"
          ? { protocolVersion: 1, agentCapabilities: {} }
          : frame.method === "session/new"
            ? { sessionId: "win-reap-order", configOptions: [] }
            : { stopReason: "end_turn" };
        child.emitFrame({ jsonrpc: "2.0", id: frame.id, result });
        if (exitedBeforeReap && frame.method === "session/prompt") child.exitCode = 0;
      }
    });
    Object.defineProperty(child.stdin, "end", { value: () => { stdinEnded = true; child.finishExit(); return child.stdin; } });
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Retain for Windows cleanup", workspace, keepSession: true },
        { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async () => {
            const dir = join(root, "turn"); mkdirSync(dir);
            return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
          },
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          reap: async target => {
            if (exitedBeforeReap) throw new Error("Cannot confirm descendant cleanup");
            reaperSawLiveLeader = target.exitCode === null && !stdinEnded;
            child.finishExit();
          },
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
          platform: "win32",
        },
      );
      if (exitedBeforeReap) {
        expect(result).toMatchObject({ status: "failed", diagnostics: { cleanupUnconfirmed: true, code: "agy_cleanup_unconfirmed" } });
        expect(result.sessionId).toBeUndefined();
        return;
      }
      expect(result.status).toBe("completed");
      expect(await pool.closeSession(result.sessionId!)).toBe(true);
      expect(reaperSawLiveLeader).toBe(true);
      expect(stdinEnded).toBe(true);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

export async function assertAcpShutdown() {
  await assertPreservesModelRefusalWhenStdoutEndsWhileSessionDeletionIs();
  await assertAppliesASeparateStdoutConfigUpdateEmittedImmediatelyAfterThe();
  await assertShutdownAbortsAndAwaitsAnActiveTurnBeforeClosingThe();
  await assertShutdownRefusesATaskWaitingForIdleChildReclaim();
  await assertWindowsTreeCleanup(false);
  await assertWindowsTreeCleanup(true);
}
