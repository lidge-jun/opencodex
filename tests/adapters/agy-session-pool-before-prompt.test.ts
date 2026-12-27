import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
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

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("AGY session pool per-prompt admission", () => {
  test("a denied beforePrompt hook sends no prompt and reaps the child", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-before-prompt-"));
    roots.push(root);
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
    const pool = createAgyDelegationSessionPool();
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
    expect(reaped).toBe(1);
    expect(workspaceRemoved).toBe(true);
  });

  test("a configured invalid binary path fails closed before spawning", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-invalid-binary-"));
    roots.push(root);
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
