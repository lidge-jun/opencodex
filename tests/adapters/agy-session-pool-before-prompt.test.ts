import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";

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
  test("a late follow-up admission refusal preserves the session for a live retry", async () => {
    const root = createTestRoot("ocx-agy-before-prompt-retry-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);

    const child = new FakeAgyChild();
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
      reap: async () => { child.finishExit(); },
      runGit: async () => null,
      limiter: createAgyDelegationLimiter(),
    };
    const options = {
      config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
      configDir,
    };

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
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(pool.hasSession(first.sessionId!)).toBe(false);
    await pool.closeAll();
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

  test("a denied beforePrompt hook sends no prompt and reaps the child", async () => {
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
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "session-denied", configOptions: [] } });
        }
      }
    });

    let reaped = 0;
    let workspaceRemoved = false;
    const pool = createAgyDelegationSessionPool({ guards: createAgyDelegationGuards({ consecutiveFailureThreshold: 1 }) });
    const result = await pool.runTurn(
      { task: "Do not send this", workspace },
      {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace] }),
        configDir,
        beforePrompt: () => { throw new Error("send admission denied"); },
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
    expect(result.status).toBe("failed");
    expect(result.diagnostics.code).toBe("agy_send_admission_refused");
    expect(pool.checkAdmission().allowed).toBe(true);
    expect(reaped).toBe(1);
    expect(workspaceRemoved).toBe(true);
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
});
