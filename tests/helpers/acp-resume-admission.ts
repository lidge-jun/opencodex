import { expect } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { FakeAgyChild, createTestRoot, restoreFixture } from "./acp-pool-fixture";

async function assertALateFollowUpAdmissionRefusalPreservesTheSessionFor() {
  try {
    const root = createTestRoot("ocx-agy-before-prompt-retry-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);

    const child = new FakeAgyChild();
    let beginIdleReap!: () => void;
    const idleReapStarted = new Promise<void>(resolve => { beginIdleReap = resolve; });
    let finishIdleReap!: () => void;
    const idleReapGate = new Promise<void>(resolve => { finishIdleReap = resolve; });
    const methods: string[] = [];
    let promptCount = 0;
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const frame = JSON.parse(line) as { id: unknown; method?: string };
        if (!frame.method) continue;
        methods.push(frame.method);
        if (frame.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (frame.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "session-retry", configOptions: [] } });
        } else if (frame.method === "session/prompt") {
          promptCount++;
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const pool = createAgyDelegationSessionPool({ guards: createAgyDelegationGuards({ consecutiveFailureThreshold: 1 }) });
    const deps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => {
        const dir = join(root, "turn");
        mkdirSync(dir);
        return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
      },
      spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
      reap: async () => { beginIdleReap(); await idleReapGate; child.finishExit(); },
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };
    const options = {
      config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
      configDir,
    };

    try {
      const first = await pool.runTurn({ task: "Start task", workspace }, options, deps);
      expect(first.status).toBe("completed");
      expect(first.sessionId).toBeDefined();

      const denied = await pool.runTurn(
        { task: "Continue task", workspace, sessionId: first.sessionId },
        { ...options, beforePrompt: () => { throw new Error("send admission denied"); } },
        deps,
      );
      expect(denied.diagnostics.code).toBe("agy_send_admission_refused");
      expect(denied.sessionId).toBe(first.sessionId);
      expect(pool.hasSession(first.sessionId!)).toBe(true);
      expect(pool.checkAdmission().allowed).toBe(true);
      expect(promptCount).toBe(1);

      const retried = await pool.runTurn(
        { task: "Retry task", workspace, sessionId: first.sessionId },
        options,
        deps,
      );
      expect(retried.status).toBe("completed");
      expect(retried.sessionReused).toBe(true);
      expect(retried.sessionId).toBe(first.sessionId);
      expect(promptCount).toBe(2);
      expect(methods.filter(method => method === "session/new")).toHaveLength(1);
      child.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
      await idleReapStarted;
      expect(pool.hasSession(first.sessionId!)).toBe(false);
      const shutdown = runOptionalShutdownHooks();
      let shutdownFinished = false;
      void shutdown.then(() => { shutdownFinished = true; });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(shutdownFinished).toBe(false);
      finishIdleReap();
      expect(await shutdown).toBe(true);
    } finally {
      finishIdleReap();
      await pool.closeAll();
      resetOptionalShutdownHooksForTests();
    }
  } finally {
    restoreFixture();
  }
}

async function assertAnAsynchronousStdinEPIPEFailsAnActiveTurnWithoutEscaping() {
  try {
    const root = createTestRoot("ocx-agy-stdin-epipe-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);

    const child = new FakeAgyChild();
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", () => {
      queueMicrotask(() => child.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" })));
    });
    let reaped = false;
    const pool = createAgyDelegationSessionPool();
    const result = await pool.runTurn(
      { task: "Start task", workspace },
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
        reap: async () => {
          child.stdin.emit("error", Object.assign(new Error("late broken pipe"), { code: "EPIPE" }));
          reaped = true;
          child.finishExit();
        },
        runGit: async () => null,
      },
    );

    expect(result.status).toBe("failed");
    expect(result.diagnostics.code).toBe("agy_acp_stdin_write_failed");
    expect(reaped).toBe(true);
    expect(pool.size()).toBe(0);
    await pool.closeAll();
  } finally {
    restoreFixture();
  }
}

async function assertSendsNoPromptAndReapsTheChild() {
  for (const scenario of ["admission refused", "deadline expired during session/new"] as const) {
    try {
      const expired = scenario === "deadline expired during session/new";
      let time = 100_000;
      let admissions = 0;
      const root = createTestRoot("ocx-agy-before-prompt-");
      const workspace = join(root, "workspace");
      const configDir = join(root, "config");
      mkdirSync(workspace);
      mkdirSync(configDir);

      const child = new FakeAgyChild();
      const methods: string[] = [];
      let buffer = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const frame = JSON.parse(line) as { id: unknown; method?: string };
          if (!frame.method) continue;
          methods.push(frame.method);
          if (frame.method === "initialize") {
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (frame.method === "session/new") {
            if (expired) time += 5_000;
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "session-denied", configOptions: [] } });
          } else if (frame.method === "session/prompt") {
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
          }
        }
      });

      let reaped = 0;
      let workspaceRemoved = false;
      const pool = createAgyDelegationSessionPool({ now: () => time, guards: createAgyDelegationGuards({ consecutiveFailureThreshold: 1 }) });
      const result = await pool.runTurn(
        { task: "Do not send this", workspace, timeoutMs: 5_000 },
        {
          config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
          configDir,
          beforePrompt: () => { admissions++; if (!expired) throw new Error("send admission denied"); },
        },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.6.4" }),
          createTempWorkspace: async (): Promise<TurnWorkspace> => {
            const dir = join(root, "turn");
            mkdirSync(dir);
            return { dir, tmp: dir, remove: async () => { workspaceRemoved = true; rmSync(dir, { recursive: true, force: true }); } };
          },
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          reap: async () => { reaped++; child.finishExit(); },
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
        },
      );

      expect(methods).toEqual(["initialize", "session/new"]);
      expect(admissions).toBe(expired ? 0 : 1);
      expect(result.status).toBe(expired ? "timed_out" : "failed");
      expect(result.diagnostics.code).toBe(expired ? "agy_delegation_timeout" : "agy_send_admission_refused");
      if (!expired) expect(pool.checkAdmission().allowed).toBe(true);
      expect(reaped).toBe(1);
      expect(workspaceRemoved).toBe(true);
    } finally {
      restoreFixture();
    }
  }
}

async function assertAGuardOpenedDuringACPInitializationRefusesBeforeCommittingSend() {
  try {
    const root = createTestRoot("ocx-agy-prompt-guard-race-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);

    const child = new FakeAgyChild();
    const methods: string[] = [];
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
        buffer = buffer.slice(newline + 1);
        if (!frame.method) continue;
        methods.push(frame.method);
        if (frame.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (frame.method === "session/new") {
          guards.recordAuthOrForbidden("auth_401");
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "guard-race", configOptions: [] } });
        }
      }
    });

    const guards = createAgyDelegationGuards();
    const pool = createAgyDelegationSessionPool({ guards });
    let admissionCommitted = false;
    try {
      const result = await pool.runTurn(
        { task: "Refuse before admission commit", workspace },
        {
          config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
          configDir,
          beforePrompt: () => { admissionCommitted = true; },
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
          reap: async () => { child.finishExit(); },
          runGit: async () => null,
        },
      );

      expect(result.diagnostics.code).toBe("agy_auth_circuit_open");
      expect(result.diagnostics.retryable).toBe(false);
      expect(result.diagnostics.doNotRetry).toBe(true);
      expect(admissionCommitted).toBe(false);
      expect(methods).toEqual(["initialize", "session/new"]);
    } finally {
      await pool.closeAll();
    }
  } finally {
    restoreFixture();
  }
}

async function assertAModelExcludedDuringACPInitializationRefusesBeforeSendExplicit() {
  for (const explicit of [true, false] as const) {
    try {
      const root = createTestRoot("ocx-agy-model-exclusion-race-");
      const workspace = join(root, "workspace");
      const configDir = join(root, "config");
      mkdirSync(workspace);
      mkdirSync(configDir);
      const model = "gemini-2.5-pro";
      const guards = createAgyDelegationGuards();
      const child = new FakeAgyChild();
      const methods: string[] = [];
      let buffer = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
          buffer = buffer.slice(newline + 1);
          if (!frame.method) continue;
          methods.push(frame.method);
          if (frame.method === "initialize") {
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (frame.method === "session/new") {
            guards.excludeModel(model);
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "model-exclusion-race", configOptions: [{ id: "model", category: "model", type: "select", currentValue: model, options: [{ value: model, name: model }] }] } });
          }
        }
      });

      const pool = createAgyDelegationSessionPool({ guards });
      let admissionCommitted = false;
      try {
        const result = await pool.runTurn(
          { task: "Refuse excluded model", workspace, model: explicit ? model : undefined },
          {
            config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
            configDir,
            beforePrompt: () => { admissionCommitted = true; },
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
            reap: async () => { child.finishExit(); },
            runGit: async () => null,
          },
        );

        expect(result.diagnostics.code).toBe("agy_model_temporarily_excluded");
        expect(admissionCommitted).toBe(false);
        expect(methods).toEqual(["initialize", "session/new"]);
      } finally {
        await pool.closeAll();
      }
    } finally {
      restoreFixture();
    }
  }
}

async function assertAConfiguredInvalidBinaryPathFailsClosedBeforeSpawning() {
  try {
    const root = createTestRoot("ocx-agy-invalid-binary-");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    let spawned = false;
    const result = await createAgyDelegationSessionPool().runTurn(
      { task: "Do not start", workspace },
      {
        config: resolveAgyDelegationConfig({ enabled: true, binaryPath: "relative-agy", allowedWorkspaces: [workspace] }),
        configDir: join(root, "config"),
      },
      { spawn: (() => { spawned = true; throw new Error("unexpected spawn"); }) as AgyAcpSpawn },
    );

    expect(result.status).toBe("invalid_request");
    expect(result.diagnostics.code).toBe("agy_binary_invalid");
    expect(spawned).toBe(false);
  } finally {
    restoreFixture();
  }
}

async function assertRemovesTheTemporaryWorkspaceWhenSpawningThrowsSynchronously() {
  try {
    const root = createTestRoot("ocx-agy-sync-spawn-failure-");
    const workspace = join(root, "workspace"), configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    let removed = false;
    const pool = createAgyDelegationSessionPool();
    const result = await pool.runTurn({ task: "Do not launch", workspace }, {
      config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir,
    }, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
      createTempWorkspace: async () => {
        const dir = join(root, "turn"); mkdirSync(dir);
        return { dir, tmp: dir, remove: async () => { removed = true; rmSync(dir, { recursive: true, force: true }); } };
      },
      spawn: () => { throw new Error("fixture spawn failure"); },
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    });
    expect(result.status).toBe("failed");
    expect(removed).toBe(true);
    expect(pool.size()).toBe(0);
  } finally {
    restoreFixture();
  }
}

async function assertAFailedChildIdleLockTransitionReapsInsteadOfRetaining() {
  try {
    const root = createTestRoot("ocx-agy-idle-lock-failure-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const child = new FakeAgyChild();
    let buffer = "";
    let launchWrites = 0;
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
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "idle-lock-session", configOptions: [] } });
        } else if (frame.method === "session/prompt") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    let reaped = false;
    const pool = createAgyDelegationSessionPool();
    const result = await pool.runTurn(
      { task: "Complete then fail idle persistence", workspace },
      { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async (): Promise<TurnWorkspace> => {
          const dir = join(root, "turn");
          mkdirSync(dir);
          return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
        },
        spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
        reap: async () => { reaped = true; child.finishExit(); },
        runGit: async () => null,
        lockHooks: { beforeWrite: operation => { if (operation === "launch" && ++launchWrites === 2) throw new Error("idle write denied"); } },
      },
    );

    expect(result.status).toBe("completed");
    expect(result.sessionId).toBeUndefined();
    expect(pool.size()).toBe(0);
    expect(reaped).toBe(true);
    await pool.closeAll();
  } finally {
    restoreFixture();
  }
}

export async function assertAcpResumeAdmission() {
  await assertALateFollowUpAdmissionRefusalPreservesTheSessionFor();
  await assertAnAsynchronousStdinEPIPEFailsAnActiveTurnWithoutEscaping();
  await assertSendsNoPromptAndReapsTheChild();
  await assertAGuardOpenedDuringACPInitializationRefusesBeforeCommittingSend();
  await assertAModelExcludedDuringACPInitializationRefusesBeforeSendExplicit();
  await assertAConfiguredInvalidBinaryPathFailsClosedBeforeSpawning();
  await assertRemovesTheTemporaryWorkspaceWhenSpawningThrowsSynchronously();
  await assertAFailedChildIdleLockTransitionReapsInsteadOfRetaining();
}
