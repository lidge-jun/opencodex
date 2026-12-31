import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { applyRecursiveDelegationMarkerEnv, classifyAgyGuardError, createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";

test("preflight failure uses the pool clock", async () => {
  let time = 1000;
  const pool = createAgyDelegationSessionPool({ now: () => time++ });
  const result = await pool.runTurn({ task: "Disabled", workspace: tmpdir() }, {
    config: resolveAgyDelegationConfig({ enabled: false }), configDir: tmpdir(),
  });
  expect(result.diagnostics.code).toBe("delegation_disabled");
  expect(result.durationMs).toBe(1);
});

test("flushes the final buffered text before the completed event", async () => {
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
});

test.each(["stdin closed", "cancel grace expires"] as const)("flushes buffered output when cancellation ends by %s", async scenario => {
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
});

test.each(["caller abort", "deadline"] as const)("aborts an in-flight version probe on %s", async cause => {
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
});

test("cancellation during temporary workspace creation stops before spawn and removes it", async () => {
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
});

test("classifies structured ACP HTTP status data for 401, 403, and 429", () => {
  expect(classifyAgyGuardError({ code: -32603, message: "Rate limit for unauthenticated requests", data: { status: 429 } }).kind).toBe("rate_limit_429");
  expect(classifyAgyGuardError({ code: -32603, message: "Request failed", data: { status: 401 } }).kind).toBe("auth_401");
  expect(classifyAgyGuardError({ code: -32603, message: "Request failed", data: { status: 403 } }).kind).toBe("forbidden_403");
  expect(classifyAgyGuardError({ code: -32603, message: "Request failed", data: { status: 429 } }).kind).toBe("rate_limit_429");
});

test("an older successful AGY turn cannot clear a newer shared guard refusal", () => {
  const guards = createAgyDelegationGuards();
  const olderAttempt = guards.beginAttempt();
  const newerAttempt = guards.beginAttempt();
  guards.recordAuthOrForbidden("auth_401", 100, newerAttempt);
  guards.recordSuccess(olderAttempt);
  expect(guards.checkAdmission(101).allowed).toBe(false);
});

test("a guard reset invalidates results from attempts already in flight", () => {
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
});

test("concurrent failures count regardless of completion order", () => {
  const guards = createAgyDelegationGuards({ consecutiveFailureThreshold: 3, failureBaseCooldownMs: 1000 });
  const attempts = [guards.beginAttempt(), guards.beginAttempt(), guards.beginAttempt()];
  guards.recordFailure(100, attempts[2]);
  guards.recordFailure(101, attempts[1]);
  guards.recordFailure(102, attempts[0]);
  expect(guards.checkAdmission(103).kind).toBe("failure_cooldown");
});

test("an older auth refusal remains valid after a newer generic failure", () => {
  const guards = createAgyDelegationGuards();
  const older = guards.beginAttempt();
  const newer = guards.beginAttempt();
  guards.recordFailure(100, newer);
  guards.recordAuthOrForbidden("auth_401", 101, older);
  expect(guards.checkAdmission(102).kind).toBe("auth_circuit");
});

test("the session pool blocks recursive delegation before new and retained prompts", async () => {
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
});

class FakeAgyChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 7171;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(): boolean { return true; }

  emitFrame(frame: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  finishExit(): void {
    this.exitCode = 0;
    this.stdout.end();
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
  }
}

const roots: string[] = [];

function createTestRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("AGY session pool per-prompt admission", () => {
  test.each([401, 403, 429])("records an HTTP %i guard before another prompt is admitted", async statusCode => {
    const root = createTestRoot("ocx-agy-early-guard-");
    const workspaces = [join(root, "a"), join(root, "b")];
    const configDir = join(root, "config");
    for (const workspace of workspaces) mkdirSync(workspace);
    mkdirSync(configDir);

    const children = [new FakeAgyChild(), new FakeAgyChild()];
    let bSessionNewResolve!: (frameId: unknown) => void;
    const bSessionNew = new Promise<unknown>(resolve => { bSessionNewResolve = resolve; });
    let bFrameId: unknown;
    let cleanupStarted!: () => void;
    const cleanupIsStarted = new Promise<void>(resolve => { cleanupStarted = resolve; });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
    let bPromptCount = 0;

    children.forEach((child, index) => {
      let buffer = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, newline)) as { id: unknown; method?: string };
          buffer = buffer.slice(newline + 1);
          if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (frame.method === "session/new") {
            if (index === 0) { bFrameId = frame.id; bSessionNewResolve(frame.id); }
            else child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "auth-refusal", configOptions: [] } });
          } else if (frame.method === "session/prompt") {
            if (index === 0) bPromptCount++;
            const error = statusCode === 429 ? { code: 429, message: "HTTP 429" }
              : { code: -32603, message: statusCode === 401 ? "Authentication required" : "HTTP 403 Forbidden" };
            child.emitFrame({ jsonrpc: "2.0", id: frame.id, error });
          }
        }
      });
    });

    const guards = createAgyDelegationGuards();
    const pool = createAgyDelegationSessionPool({ guards });
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: workspaces, maxConcurrentTasks: 2 }), configDir };
    let spawned = 0;
    const deps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => {
        const dir = join(root, `turn-${spawned}`); mkdirSync(dir);
        return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) };
      },
      spawn: (() => children[spawned++] as unknown as AgyAcpChild) as AgyAcpSpawn,
      reap: async target => {
        if (target === children[1]) { cleanupStarted(); await cleanupGate; }
        (target as unknown as FakeAgyChild).finishExit();
      },
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };

    try {
      const secondPromise = pool.runTurn({ task: "B", workspace: workspaces[1]! }, options, deps);
      bFrameId = await bSessionNew;
      const firstPromise = pool.runTurn({ task: "A", workspace: workspaces[0]! }, options, deps);
      await cleanupIsStarted;
      children[0]!.emitFrame({ jsonrpc: "2.0", id: bFrameId, result: { sessionId: "pending-b", configOptions: [] } });

      const second = await secondPromise;
      expect(second.diagnostics.code).toBe(statusCode === 429 ? "agy_cooldown_active" : "agy_auth_circuit_open");
      expect(bPromptCount).toBe(0);
      releaseCleanup();
      await firstPromise;
    } finally {
      releaseCleanup();
      await pool.closeAll();
    }
  });

  test("does not exceed maxSessions when a retained turn is still completing", async () => {
    const root = realpathSync(createTestRoot("ocx-agy-retention-cap-"));
    const workspaces = [join(root, "a"), join(root, "b")]; const configDir = join(root, "config");
    for (const workspace of workspaces) mkdirSync(workspace);
    mkdirSync(configDir);
    const children = [new FakeAgyChild(), new FakeAgyChild()]; const prompted = [false, false]; let spawned = 0; let turnDir = 0; let releaseGit!: () => void; let gitStarted!: () => void;
    const gitGate = new Promise<void>(resolve => { releaseGit = resolve; });
    const firstPostGitStarted = new Promise<void>(resolve => { gitStarted = resolve; });
    children.forEach((child, index) => {
      let buffer = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk; let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
          if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: `retention-${index}`, configOptions: [] } });
          else if (frame.method === "session/prompt") { prompted[index] = true; child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }); }
        }
      });
    });
    const pool = createAgyDelegationSessionPool({ maxSessions: 1 });
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: workspaces, maxConcurrentTasks: 2 }), configDir };
    const deps = {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, `turn-${turnDir++}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => children[spawned++] as unknown as AgyAcpChild) as AgyAcpSpawn,
      reap: async child => (child as unknown as FakeAgyChild).finishExit(),
      runGit: async cwd => { const index = workspaces.indexOf(cwd); if (index === 0 && prompted[0]) { gitStarted(); await gitGate; } return null; },
      limiter: createAgyDelegationLimiter(),
    };
    try {
      const firstPromise = pool.runTurn({ task: "First", workspace: workspaces[0]!, keepSession: true }, options, deps);
      await firstPostGitStarted;
      const second = await pool.runTurn({ task: "Second", workspace: workspaces[1]!, keepSession: true }, options, deps);
      expect(second.status).toBe("completed");
      expect(second.sessionId).toBeUndefined();
      expect(pool.size()).toBe(1);
      releaseGit();
      expect((await firstPromise).sessionId).toBeDefined();
      expect(pool.size()).toBe(1);
    } finally { releaseGit(); await pool.closeAll(); }
  });

  test("keeps a retained turn active through post-turn Git capture", async () => {
    const root = createTestRoot("ocx-agy-retained-git-race-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let promptCount = 0; let turnDir = 0; let releaseGit!: () => void; let gitStarted!: () => void;
    const gitGate = new Promise<void>(resolve => { releaseGit = resolve; });
    const postTurnGitStarted = new Promise<void>(resolve => { gitStarted = resolve; });
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "retained-git-race", configOptions: [] } });
        else if (frame.method === "session/prompt") { promptCount++; child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }); }
      }
    });
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], maxConcurrentTasks: 2 }), configDir };
    const deps = {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, `turn-${turnDir++}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(),
      runGit: async () => { if (promptCount === 2) { gitStarted(); await gitGate; } return null; }, limiter: createAgyDelegationLimiter(),
    };
    try {
      const first = await pool.runTurn({ task: "Start", workspace }, options, deps);
      const retained = pool.runTurn({ task: "Follow up", workspace, sessionId: first.sessionId }, options, deps);
      await postTurnGitStarted;
      const overlap = await pool.runTurn({ task: "Overlapping follow up", workspace, sessionId: first.sessionId }, options, deps);
      expect(overlap.diagnostics.code).toBe("session_busy");
      let closeFinished = false;
      const closing = pool.closeSession(first.sessionId!).then(closed => { closeFinished = true; return closed; });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(closeFinished).toBe(false);
      releaseGit();
      expect((await retained).status).toBe("completed");
      expect(await closing).toBe(true);
    } finally {
      releaseGit();
      await pool.closeAll();
    }
  });

  test("reclaims an overlapping idle lane before admitting a fresh lane", async () => {
    const root = createTestRoot("ocx-agy-overlap-idle-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const children = [new FakeAgyChild(), new FakeAgyChild()]; let spawned = 0; let reaped = 0;
    for (const [index, child] of children.entries()) {
      let buffer = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
        buffer += chunk; let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
          if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: `overlap-${index}`, configOptions: [] } });
          else if (frame.method === "session/prompt") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      });
    }
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const deps = {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }), runGit: async () => null,
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, `turn-${spawned}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => children[spawned++] as unknown as AgyAcpChild) as AgyAcpSpawn,
      reap: async child => { reaped++; (child as unknown as FakeAgyChild).finishExit(); },
    };
    try {
      const first = await pool.runTurn({ task: "first lane", workspace }, options, deps);
      expect(first.status).toBe("completed");
      const second = await pool.runTurn({ task: "second lane", workspace }, options, deps);
      expect(second.status).toBe("completed");
      expect(reaped).toBe(1);
      expect(pool.hasSession(first.sessionId!)).toBe(true);
    } finally { await pool.closeAll(); }
  });

  test("rechecks the executable version before cold-resuming a reclaimed session", async () => {
    const root = createTestRoot("ocx-agy-reclaim-version-");
    const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = ""; let binary = process.execPath; let spawns = 0;
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "reclaimed-version", configOptions: [] } });
        else if (frame.method === "session/prompt") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      }
    });
    const probes: string[] = [];
    const pool = createAgyDelegationSessionPool();
    const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
    const deps = {
      resolveBinary: () => binary,
      probeVersion: async (path: string) => {
        probes.push(path);
        return probes.length === 1 ? { ok: true as const, version: "1.6.4" } : { ok: false as const, reason: "too_old" as const, version: "1.5.2" };
      },
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, `turn-${spawns}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => { spawns++; return child as unknown as AgyAcpChild; }) as AgyAcpSpawn,
      reap: async () => child.finishExit(), runGit: async () => null,
    };
    try {
      const first = await pool.runTurn({ task: "Start session", workspace }, options, deps);
      expect(first.status).toBe("completed");
      expect(await pool.reclaimIdle(first.sessionId!)).toBe(true);
      binary = join(root, "replacement-agy");
      writeFileSync(binary, "mock executable", { mode: 0o700 });
      const resumed = await pool.runTurn({ task: "Resume session", workspace, sessionId: first.sessionId }, options, deps);
      expect(resumed.diagnostics.code).toBe("agy_version_unsupported");
      expect(probes).toEqual([realpathSync(process.execPath), realpathSync(binary)]);
      expect(spawns).toBe(1);
    } finally { await pool.closeAll(); }
  });

  test("drops a new session when post-turn Git evidence rejects", async () => {
    const root = createTestRoot("ocx-agy-git-reject-"); const workspace = join(root, "workspace"); const configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const child = new FakeAgyChild(); let buffer = ""; let snapshots = 0; let reaped = false;
    child.stdin.setEncoding("utf8"); child.stdin.on("data", (chunk: string) => {
      buffer += chunk; let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) { const frame = JSON.parse(buffer.slice(0, nl)) as { id: unknown; method?: string }; buffer = buffer.slice(nl + 1);
        if (frame.method === "initialize") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (frame.method === "session/new") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "git-reject", configOptions: [] } });
        else if (frame.method === "session/prompt") child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      }
    });
    const pool = createAgyDelegationSessionPool();
    const result = await pool.runTurn({ task: "complete", workspace }, { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir }, {
      resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
      createTempWorkspace: async (): Promise<TurnWorkspace> => { const dir = join(root, "turn"); mkdirSync(dir); return { dir, tmp: dir, remove: async () => rmSync(dir, { recursive: true, force: true }) }; },
      spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
      reap: async () => { reaped = true; child.finishExit(); },
      runGit: async (_cwd, args) => { if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return workspace; if (args[0] === "rev-parse" && args[1] === "--verify") return ++snapshots === 1 ? "a".repeat(40) : "b".repeat(40); if (args[0] === "status" || args[0] === "diff") { if (args.includes("--name-only")) throw new Error("Git comparison failed"); return ""; } if (args[0] === "config") return "true"; return null; },
    });
    expect(result.status).toBe("failed"); expect(pool.size()).toBe(0); expect(reaped).toBe(true);
    await pool.closeAll();
  });

  test("a retained session waits until another workspace releases the only launch slot", async () => {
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
      reap: async child => (child as unknown as FakeAgyChild).finishExit(),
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
  });

  test.each([
    ["gemini-pro-orchestrator", "gemini-2.5-pro", ["session/set_config_option", "session/set_config_option", "session/prompt"]],
    ["gemini-2.5-pro", "gemini-pro-orchestrator", ["session/set_config_option", "session/prompt"]],
  ] as const)("uses the updated model when switching %s to %s", async (initialModel, requestedModel, expectedMethods) => {
    const root = createTestRoot("ocx-agy-model-switch-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const child = new FakeAgyChild();
    const methods: string[] = [];
    const configuredValues: Array<{ configId: string; value: string }> = [];
    const promptModels: string[] = [];
    let activeModel = initialModel;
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
        requestedModel === "gemini-pro-orchestrator" ? [...expectedMethods, "session/prompt"] : expectedMethods,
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
  });

  test("accepts the model ACP selected when a follow-up supplies it explicitly", async () => {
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
  });

  test("inherits the latest mode after workspace validation and sends only new follow-up requirements", async () => {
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
    const deps = { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, `turn-${modeChanges.length}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null, limiter: createAgyDelegationLimiter() };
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
  });

  test("carries a partial stdout frame from idle drain into a live follow-up", async () => {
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
          else child.stdout.write(`,\"result\":{\"stopReason\":\"end_turn\"}}\n`);
        }
      }
    });
    const pool = createAgyDelegationSessionPool();
    try {
      const options = { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }), configDir };
      const deps = { resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.6.4" }), createTempWorkspace: async () => { const dir = join(root, `turn-${promptCount}`); mkdirSync(dir); return { dir, tmp: dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } }; }, spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn, reap: async () => child.finishExit(), runGit: async () => null, limiter: createAgyDelegationLimiter() };
      const first = await pool.runTurn({ task: "First", workspace }, options, deps);
      child.stdout.write(`{\"jsonrpc\":\"2.0\",\"id\":4`);
      const second = await pool.runTurn({ task: "Second", workspace, sessionId: first.sessionId }, options, deps);
      expect(second.status).toBe("completed");
      expect(promptCount).toBe(2);
    } finally { await pool.closeAll(); }
  });

  test("permission refusal plus quota failure records cooldown and forbids retry", async () => {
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
          child.emitFrame({ jsonrpc: "2.0", method: "session/request_permission", id: "permission-1", params: {} });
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
      expect(result.diagnostics).toMatchObject({ retryable: false, doNotRetry: true });
      expect(guards.checkAdmission().allowed).toBe(false);
    } finally { await pool.closeAll(); }
  });

  test("fails closed when the configured default mode is not offered", async () => {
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
  });

  test("preserves model refusal when stdout ends while session deletion is pending", async () => {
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
  });

  test("applies a separate stdout config update emitted immediately after the terminal reply", async () => {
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
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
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
  });

  test("shutdown aborts and awaits an active turn before closing the pool", async () => {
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
  });

  test("shutdown refuses a task waiting for idle-child reclaim", async () => {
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
  });

  test("starts Windows tree reaping before stdin EOF can exit the leader", async () => {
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
            reaperSawLiveLeader = target.exitCode === null && !stdinEnded;
            child.finishExit();
          },
          runGit: async () => null,
          limiter: createAgyDelegationLimiter(),
          platform: "win32",
        },
      );
      expect(result.status).toBe("completed");
      expect(await pool.closeSession(result.sessionId!)).toBe(true);
      expect(reaperSawLiveLeader).toBe(true);
      expect(stdinEnded).toBe(true);
    } finally {
      await pool.closeAll();
    }
  });

  test("a late follow-up admission refusal preserves the session for a live retry", async () => {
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
  });

  test("an asynchronous stdin EPIPE fails an active turn without escaping", async () => {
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
  });

  test.each(["admission refused", "deadline expired during session/new"])("%s sends no prompt and reaps the child", async scenario => {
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
  });

  test("a guard opened during ACP initialization refuses before committing send admission", async () => {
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
  });

  test.each([true, false])("a model excluded during ACP initialization refuses before send (explicit: %s)", async explicit => {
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
  });

  test("a configured invalid binary path fails closed before spawning", async () => {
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
  });

  test("removes the temporary workspace when spawning throws synchronously", async () => {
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
  });

  test("a failed child-idle lock transition reaps instead of retaining the session", async () => {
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
  });
});
