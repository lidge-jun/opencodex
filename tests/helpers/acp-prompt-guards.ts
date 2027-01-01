import { expect } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { applyRecursiveDelegationMarkerEnv, classifyAgyGuardError, createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { FakeAgyChild, createTestRoot, restoreFixture } from "./acp-pool-fixture";

async function assertPreflightFailureUsesThePoolClock() {
  try {
    let time = 1000;
    const pool = createAgyDelegationSessionPool({ now: () => time++ });
    const result = await pool.runTurn({ task: "Disabled", workspace: tmpdir() }, {
      config: resolveAgyDelegationConfig({ enabled: false }), configDir: tmpdir(),
    });
    expect(result.diagnostics.code).toBe("delegation_disabled");
    expect(result.durationMs).toBe(1);
  } finally {
    restoreFixture();
  }
}

async function assertNoProcessSpawnFailureDoesNotReap() {
  try {
    const root = createTestRoot("ocx-agy-spawn-denied-");
    const workspace = join(root, "workspace"), configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild();
    const processChild = child as unknown as AgyAcpChild;
    processChild.pid = undefined;
    child.stdin.once("data", () => {
      setImmediate(() => child.emit("error", Object.assign(new Error("spawn denied"), { code: "EACCES" })));
    });
    let reaps = 0, removed = false;
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn({ task: "Start", workspace }, {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir,
      }, {
        resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }),
        createTempWorkspace: async () => ({ dir: root, tmp: root, remove: async () => { removed = true; } }),
        spawn: () => processChild, reap: async () => { reaps++; throw new Error("no process to reap"); }, runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      });
      expect(result.diagnostics.code).toBe("agy_spawn_failed");
      expect(result.diagnostics.cleanupUnconfirmed).toBeUndefined();
      expect(reaps).toBe(0);
      expect(removed).toBe(true);
    } finally { await pool.closeAll(); }
  } finally { restoreFixture(); }
}

async function assertFlushesTheFinalBufferedTextBeforeTheCompletedEvent() {
  try {
    const root = createTestRoot("ocx-agy-completion-flush-");
    const workspace = join(root, "workspace"), configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(), controller = new AbortController(); let buffer = "", cancels = 0;
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", chunk => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "completion-flush", configOptions: [] } });
        else if (frame.method === "session/prompt") {
          child.emitFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "completion-flush", update: { sessionUpdate: "agent_message_chunk", content: { text: "INVALID_ARGUMENT (code 400):" } } } });
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        } else if (frame.method === "session/cancel") cancels++;
      }
    });
    const events: Array<{ type: string; text?: string; phase?: string }> = [];
    const pool = createAgyDelegationSessionPool();
    try {
      const result = await pool.runTurn(
        { task: "Finish with buffered text", workspace },
        { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir, signal: controller.signal, onEvent: event => { events.push(event); if (event.type === "text_delta") controller.abort(); } },
        { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, "turn"); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null },
      );
      const finalText = events.findIndex(event => event.type === "text_delta" && event.text?.includes("INVALID_ARGUMENT"));
      const completed = events.findIndex(event => event.type === "phase" && event.phase === "completed");
      expect(result.status).toBe("completed");
      expect(finalText).toBeGreaterThanOrEqual(0);
      expect(finalText).toBeLessThan(completed);
      expect(controller.signal.aborted).toBe(true);
      expect(cancels).toBe(0);
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

async function assertFlushesBufferedOutputWhenCancellationEndsBy() {
  for (const scenario of ["stdin closed", "cancel grace expires"] as const) {
    try {
      const root = createTestRoot("ocx-agy-cancel-flush-");
      const workspace = join(root, "workspace"), configDir = join(root, "config");
      mkdirSync(workspace); mkdirSync(configDir);
      const child = new FakeAgyChild(); let buffer = ""; let promptSent!: () => void;
      let cancels = 0;
      const promptReady = new Promise<void>(resolve => { promptSent = resolve; });
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", chunk => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
          if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "cancel-flush", configOptions: [] } });
          else if (frame.method === "session/prompt") {
            child.emitFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cancel-flush", update: { sessionUpdate: "agent_message_chunk", content: { text: "INVALID_ARGUMENT (code 400):" } } } });
            promptSent();
          } else if (frame.method === "session/cancel") cancels++;
        }
      });
      const controller = new AbortController(), pool = createAgyDelegationSessionPool();
      try {
        const running = pool.runTurn(
          { task: "Cancel with buffered text", workspace },
          { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir, signal: controller.signal },
          { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, "turn"); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null },
        );
        await promptReady;
        if (scenario === "stdin closed") child.stdin.destroy();
        controller.abort();
        const result = await running;
        expect(result.status).toBe("cancelled");
        expect(result.summary).toContain("INVALID_ARGUMENT (code 400):");
        if (scenario === "cancel grace expires") {
          // runTurn awaits reapLiveChild, which ends stdin. Drain its frames without triggering EOF ourselves.
          expect(child.stdin.writableEnded).toBe(true);
          await finished(child.stdin);
        }
        expect(cancels).toBe(scenario === "stdin closed" ? 0 : 1);
      } finally { await pool.closeAll(); }
    } finally {
      restoreFixture();
    }
  }
}

async function assertAbortsAnInFlightVersionProbeOn() {
  for (const cause of ["caller abort", "deadline"] as const) {
    try {
      const root = createTestRoot("ocx-agy-probe-abort-");
      const workspace = join(root, "workspace"), configDir = join(root, "config");
      mkdirSync(workspace); mkdirSync(configDir);
      const controller = new AbortController(), pool = createAgyDelegationSessionPool();
      let probeStarted!: () => void;
      const started = new Promise<void>(resolve => { probeStarted = resolve; });
      let spawned = false, entered = false, probeAborted = false;
      try {
        const resultPromise = pool.runTurn(
          { task: "Abort startup probe", workspace },
          { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir, ...(cause === "caller abort" ? { signal: controller.signal } : { budgetMs: 1000 }) },
          { resolveBinary: () => process.execPath, probeVersion: async (_binary, signal) => { entered = true; probeStarted(); return new Promise(resolve => signal.addEventListener("abort", () => { probeAborted = true; resolve({ ok: false, reason: "unavailable" }); }, { once: true })); }, spawn: (() => { spawned = true; throw new Error("should not spawn"); }) as AgyAcpSpawn, runGit: async () => null },
        );
        if (cause === "caller abort") { await started; controller.abort(); }
        const result = await resultPromise;
        expect(result.diagnostics.code).toBe(cause === "caller abort" ? "agy_delegation_cancelled" : "agy_delegation_timeout");
        expect(entered).toBe(true);
        expect(probeAborted).toBe(true);
        expect(spawned).toBe(false);
      } finally { await pool.closeAll(); }
    } finally {
      restoreFixture();
    }
  }
}

async function assertCancellationDuringTemporaryWorkspaceCreationStopsBeforeSpawnAndRemoves() {
  try {
    const root = createTestRoot("ocx-agy-startup-abort-");
    const workspace = join(root, "workspace"), configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const controller = new AbortController(), pool = createAgyDelegationSessionPool();
    let removed = false, spawned = false;
    try {
      const result = await pool.runTurn(
        { task: "Cancel startup", workspace },
        { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir, signal: controller.signal },
        { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, "turn"); mkdirSync(dir); controller.abort(); return { dir, tmp: dir, remove: async () => { removed = true; rmSync(dir, { recursive: true, force: true }); } }; }, spawn: (() => { spawned = true; throw new Error("should not spawn"); }) as AgyAcpSpawn, runGit: async () => null },
      );
      expect(result.diagnostics.code).toBe("agy_delegation_cancelled");
      expect(removed).toBe(true);
      expect(spawned).toBe(false);
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

function assertClassifiesStructuredACPHTTPStatusDataFor401403And() {
  try {
    expect(classifyAgyGuardError({ code: -32603, message: "Rate limit for unauthenticated requests", data: { status: 429 } }).kind).toBe("rate_limit_429");
    expect(classifyAgyGuardError({ code: -32603, message: "Request failed", data: { status: 401 } }).kind).toBe("auth_401");
    expect(classifyAgyGuardError({ code: -32603, message: "Request failed", data: { status: 403 } }).kind).toBe("forbidden_403");
    expect(classifyAgyGuardError({ code: -32603, message: "Request failed", data: { status: 429 } }).kind).toBe("rate_limit_429");
  } finally {
    restoreFixture();
  }
}

function assertAnOlderSuccessfulAGYTurnCannotClearANewerShared() {
  try {
    const guards = createAgyDelegationGuards();
    const olderAttempt = guards.beginAttempt();
    const newerAttempt = guards.beginAttempt();
    guards.recordAuthOrForbidden("auth_401", 100, newerAttempt);
    guards.recordSuccess(olderAttempt);
    expect(guards.checkAdmission(101).allowed).toBe(false);
  } finally {
    restoreFixture();
  }
}

function assertAGuardResetInvalidatesResultsFromAttemptsAlreadyInFlight() {
  try {
    const guards = createAgyDelegationGuards();
    const staleAttempt = guards.beginAttempt();
    guards.reset();
    guards.recordAuthOrForbidden("auth_401", 100, staleAttempt);
    guards.excludeModel("stale-model", 100, undefined, staleAttempt);
    const currentAttempt = guards.beginAttempt();
    guards.excludeModel("current-model", 101, undefined, currentAttempt);
    expect(guards.checkAdmission(101).allowed).toBe(true);
    expect(guards.isModelExcluded("stale-model", 101)).toBe(false);
    expect(guards.isModelExcluded("current-model", 102)).toBe(true);
  } finally {
    restoreFixture();
  }
}

function assertConcurrentFailuresCountRegardlessOfCompletionOrder() {
  try {
    const guards = createAgyDelegationGuards({ consecutiveFailureThreshold: 3, failureBaseCooldownMs: 1000 });
    const attempts = [guards.beginAttempt(), guards.beginAttempt(), guards.beginAttempt()];
    guards.recordFailure(100, attempts[2]);
    guards.recordFailure(101, attempts[1]);
    guards.recordFailure(102, attempts[0]);
    expect(guards.checkAdmission(103).kind).toBe("failure_cooldown");
  } finally {
    restoreFixture();
  }
}

function assertAnOlderAuthRefusalRemainsValidAfterANewerGeneric() {
  try {
    const guards = createAgyDelegationGuards();
    const older = guards.beginAttempt();
    const newer = guards.beginAttempt();
    guards.recordFailure(100, newer);
    guards.recordAuthOrForbidden("auth_401", 101, older);
    expect(guards.checkAdmission(102).kind).toBe("auth_circuit");
  } finally {
    restoreFixture();
  }
}

async function assertTheSessionPoolBlocksRecursiveDelegationBeforeNewAndRetained() {
  try {
    const root = createTestRoot("ocx-agy-recursive-pool-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let prompts = 0; let spawns = 0; let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "recursive-pool", configOptions: [] } });
        else if (frame.method === "session/prompt") { prompts++; child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }); }
      }
    });
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const normalDeps = {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, `turn-${spawns}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => { spawns++; return child as unknown as AgyAcpChild; }) as AgyAcpSpawn,
      reap: async () => child.finishExit(), runGit: async () => null, limiter: createAgyDelegationLimiter(),
    };
    const markedEnv: NodeJS.ProcessEnv = {};
    applyRecursiveDelegationMarkerEnv(markedEnv, {});
    try {
      const first = await pool.runTurn({ task: "Start", workspace }, options, normalDeps);
      const rejectedNew = await pool.runTurn({ task: "Recursive new", workspace }, options, { ...normalDeps, env: markedEnv });
      const rejectedRetained = await pool.runTurn({ task: "Recursive retained", workspace, sessionId: first.sessionId }, options, { ...normalDeps, env: markedEnv });
      expect(rejectedNew.diagnostics.code).toBe("agy_recursive_delegation_blocked");
      expect(rejectedRetained.diagnostics.code).toBe("agy_recursive_delegation_blocked");
      expect(spawns).toBe(1);
      expect(prompts).toBe(1);
    } finally { await pool.closeAll(); }
  } finally {
    restoreFixture();
  }
}

export async function assertAcpPromptGuards() {
  await assertPreflightFailureUsesThePoolClock();
  await assertNoProcessSpawnFailureDoesNotReap();
  await assertFlushesTheFinalBufferedTextBeforeTheCompletedEvent();
  await assertFlushesBufferedOutputWhenCancellationEndsBy();
  await assertAbortsAnInFlightVersionProbeOn();
  await assertCancellationDuringTemporaryWorkspaceCreationStopsBeforeSpawnAndRemoves();
  assertClassifiesStructuredACPHTTPStatusDataFor401403And();
  assertAnOlderSuccessfulAGYTurnCannotClearANewerShared();
  assertAGuardResetInvalidatesResultsFromAttemptsAlreadyInFlight();
  assertConcurrentFailuresCountRegardlessOfCompletionOrder();
  assertAnOlderAuthRefusalRemainsValidAfterANewerGeneric();
  await assertTheSessionPoolBlocksRecursiveDelegationBeforeNewAndRetained();
}
