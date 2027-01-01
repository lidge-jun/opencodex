import { expect } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { FakeAgyChild, createTestRoot, restoreFixture } from "./acp-pool-fixture";

async function assertRecordsAnHTTPGuardBeforeAnotherPromptIsAdmitted() {
  for (const statusCode of [401, 403, 429] as const) {
    try {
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
        reap: async (target: AgyAcpChild) => {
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
    } finally {
      restoreFixture();
    }
  }
}

async function assertDoesNotExceedMaxSessionsWhenARetainedTurnIsStill() {
  try {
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
      reap: async (child: AgyAcpChild) => (child as unknown as FakeAgyChild).finishExit(),
      runGit: async (cwd: string) => { const index = workspaces.indexOf(cwd); if (index === 0 && prompted[0]) { gitStarted(); await gitGate; } return null; },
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
  } finally {
    restoreFixture();
  }
}

async function assertKeepsARetainedTurnActiveThroughPostTurnGitCapture() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertReclaimsAnOverlappingIdleLaneBeforeAdmittingAFreshLane() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertRechecksTheExecutableVersionBeforeColdResumingAReclaimedSession() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertDropsANewSessionWhenPostTurnGitEvidenceRejects() {
  try {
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
  } finally {
    restoreFixture();
  }
}

export async function assertAcpSessionReclaim() {
  await assertRecordsAnHTTPGuardBeforeAnotherPromptIsAdmitted();
  await assertDoesNotExceedMaxSessionsWhenARetainedTurnIsStill();
  await assertKeepsARetainedTurnActiveThroughPostTurnGitCapture();
  await assertReclaimsAnOverlappingIdleLaneBeforeAdmittingAFreshLane();
  await assertRechecksTheExecutableVersionBeforeColdResumingAReclaimedSession();
  await assertDropsANewSessionWhenPostTurnGitEvidenceRejects();
}
