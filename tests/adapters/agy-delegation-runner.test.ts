import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { captureGitWorkspaceSnapshot, diffGitWorkspaceSnapshots } from "../../src/agy-delegation/git-evidence";
import { createAgyDelegationLimiter, runAgyDelegatedTask, type AgyDelegationDeps } from "../../src/agy-delegation/runner";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { isPathWithinRoot, validateAuthorizedWorkspace } from "../../src/agy-delegation/workspace";

class FakeAgyChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  emitFrame(frame: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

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
    name: "Model",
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
    name: "Thinking",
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
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "auto", name: "Auto" },
    ],
  },
];

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function makeWritableRecursive(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        makeWritableRecursive(full);
      } else {
        chmodSync(full, 0o666);
      }
    }
    chmodSync(dir, 0o777);
  } catch {
    /* best effort for Windows read-only git object cleanup */
  }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    makeWritableRecursive(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeTempWorkspace(root: string): { workspace: TurnWorkspace; isRemoved: () => boolean } {
  const dir = join(root, "temp-ws");
  const tmp = join(dir, ".tmp");
  mkdirSync(tmp, { recursive: true });
  let removed = false;
  return {
    workspace: {
      dir,
      tmp,
      remove: async () => {
        removed = true;
        rmSync(dir, { recursive: true, force: true });
      },
    },
    isRemoved: () => removed,
  };
}

function attachScriptedAcp(
  child: FakeAgyChild,
  onPrompt: (params: { sessionId: string; promptText: string; frameId: unknown }) => void,
): { sawMethods: string[]; receivedInit: Record<string, unknown>[]; receivedNew: Record<string, unknown>[] } {
  const sawMethods: string[] = [];
  const receivedInit: Record<string, unknown>[] = [];
  const receivedNew: Record<string, unknown>[] = [];
  let buf = "";
  let currentOptions = structuredClone(DEFAULT_CONFIG_OPTIONS);

  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      if (!msg.method) continue;
      sawMethods.push(msg.method);
      if (msg.method === "initialize") {
        receivedInit.push(msg.params ?? {});
        child.emitFrame({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: {} },
        });
      } else if (msg.method === "session/new") {
        receivedNew.push(msg.params ?? {});
        child.emitFrame({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "sess-1", configOptions: currentOptions },
        });
      } else if (msg.method === "session/set_config_option") {
        const configId = msg.params?.configId;
        const value = msg.params?.value;
        currentOptions = currentOptions.map(opt => (opt.id === configId ? { ...opt, currentValue: value } : opt));
        child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
      } else if (msg.method === "session/prompt") {
        const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt as Array<{ text?: string }> : [];
        const promptText = promptBlocks.map(b => b.text ?? "").join("\n");
        onPrompt({
          sessionId: String(msg.params?.sessionId ?? ""),
          promptText,
          frameId: msg.id,
        });
      }
    }
  });
  return { sawMethods, receivedInit, receivedNew };
}

describe("agy-delegation runner and workspace security", () => {
  test("executes a complete delegated task, observes git changes, and does not capture native tool calls", async () => {
    const root = makeTempDir("ocx-agy-del-");
    const configDir = join(root, "ocx-home");
    const repoDir = join(root, "repo");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "parser.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "parser.ts"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const { workspace: tempWs, isRemoved } = createFakeTempWorkspace(root);
    let spawnedArgs: string[] = [];
    let spawnedCwd = "";
    let spawnedEnv: Record<string, string> = {};
    const child = new FakeAgyChild();

    const scripted = attachScriptedAcp(child, ({ sessionId, promptText, frameId }) => {
      expect(promptText).toContain("Fix the parser");
      expect(promptText).toContain("Keep public API unchanged");
      expect(promptText).toContain("bun test passes");
      // Antigravity runs its own tool calls internally
      child.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", name: "edit_file" } },
      });
      child.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } },
      });
      // Simulate Antigravity editing a file inside repoDir
      writeFileSync(join(repoDir, "parser.ts"), "export const v = 2;\n");
      child.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Updated parser.ts.\nRan `bun test`: 3 passed, 0 failed." },
          },
        },
      });
      child.emitFrame({
        jsonrpc: "2.0",
        id: frameId,
        result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 40, cachedReadTokens: 20 } },
      });
    });

    const deps: AgyDelegationDeps = {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.28" }),
      createTempWorkspace: async () => tempWs,
      reap: async () => {
        child.finishExit(0);
      },
      env: {
        PATH: process.env.PATH,
        GEMINI_API_KEY: "secret-gemini-key",
        OPENCODEX_API_AUTH_TOKEN: "secret-ocx-token",
      },
      spawn: ((_bin, args, opts) => {
        spawnedArgs = args;
        spawnedCwd = opts.cwd;
        spawnedEnv = opts.env;
        return child as unknown as AgyAcpChild;
      }) as AgyAcpSpawn,
    };

    const config = resolveAgyDelegationConfig({
      enabled: true,
      allowedWorkspaces: [repoDir],
    });
    const result = await runAgyDelegatedTask(
      {
        task: "Fix the parser",
        workspace: repoDir,
        constraints: ["Keep public API unchanged"],
        acceptanceCriteria: ["bun test passes"],
        model: "gemini-3.8-flash",
        reasoningEffort: "high",
      },
      { config, configDir },
      deps,
    );

    expect(result.status).toBe("completed");
    expect(spawnedArgs).toEqual(["acp", "--sandbox"]);
    expect(spawnedArgs).not.toContain("--dangerously-skip-permissions");
    expect(spawnedCwd).toBe(realpathSync(repoDir));
    expect(spawnedEnv.GEMINI_API_KEY).toBeUndefined();
    expect(spawnedEnv.OPENCODEX_API_AUTH_TOKEN).toBeUndefined();
    expect(scripted.receivedInit[0]?.clientCapabilities).toEqual({});
    expect(scripted.receivedNew[0]?.mcpServers).toEqual([]);
    expect(scripted.sawMethods).toContain("session/set_config_option");
    expect(result.changedFiles).toEqual(["parser.ts"]);
    expect(result.observed.gitRepo).toBe(true);
    expect(result.observed.toolCallsObserved).toBe(1);
    expect(result.observed.permissionRefusals).toBe(0);
    expect(result.observed.verificationExecutedByOpenCodex).toBe(false);
    expect(result.agentReported.verificationClaims.length).toBeGreaterThan(0);
    expect(result.diagnostics.model).toBe("gemini-3.8-flash");
    expect(result.diagnostics.cliVersion).toBe("1.5.28");
    expect(result.usage?.inputTokens).toBe(120);
    expect(isRemoved()).toBe(true);
  });

  test("refuses delegation when disabled", async () => {
    const root = makeTempDir("ocx-agy-disabled-");
    const result = await runAgyDelegatedTask(
      { task: "Do work", workspace: root },
      { config: resolveAgyDelegationConfig(undefined), configDir: join(root, "home") },
    );
    expect(result.status).toBe("invalid_request");
    expect(result.diagnostics.code).toBe("delegation_disabled");
  });

  test("enforces workspace allowlist, rejects symlinks escaping root, OPENCODEX_HOME, and Windows cross-drive/case rules", async () => {
    const root = makeTempDir("ocx-agy-ws-");
    const configDir = join(root, "ocx-home");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const relRes = await validateAuthorizedWorkspace("relative/path", [allowed], { configDir });
    expect(relRes.ok).toBe(false);

    const outsideRes = await validateAuthorizedWorkspace(outside, [allowed], { configDir });
    expect(outsideRes.ok).toBe(false);
    if (!outsideRes.ok) expect(outsideRes.code).toBe("workspace_not_authorized");

    const homeRes = await validateAuthorizedWorkspace(configDir, [configDir], { configDir });
    expect(homeRes.ok).toBe(false);
    if (!homeRes.ok) expect(homeRes.code).toBe("workspace_not_authorized");

    const escapeLink = join(allowed, "escape-link");
    try {
      symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
      const linkRes = await validateAuthorizedWorkspace(escapeLink, [allowed], { configDir });
      expect(linkRes.ok).toBe(false);
      if (!linkRes.ok) expect(linkRes.code).toBe("workspace_not_authorized");
    } catch {
      /* symlink/junction creation may be restricted on some Windows hosts without Developer Mode */
    }

    expect(isPathWithinRoot("C:\\Work\\Repo\\Sub", "c:\\work\\repo", "win32")).toBe(true);
    expect(isPathWithinRoot("D:\\Work\\Repo", "C:\\Work", "win32")).toBe(false);
    expect(isPathWithinRoot("C:\\Work\\Repo-Other", "C:\\Work\\Repo", "win32")).toBe(false);
  });

  test("fails with unavailable when binary is missing or CLI version is too old", async () => {
    const root = makeTempDir("ocx-agy-bin-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const config = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] });

    const missing = await runAgyDelegatedTask(
      { task: "Check", workspace: ws },
      { config, configDir: join(root, "home") },
      { resolveBinary: () => undefined },
    );
    expect(missing.status).toBe("unavailable");
    expect(missing.diagnostics.code).toBe("agy_binary_missing");

    const tooOld = await runAgyDelegatedTask(
      { task: "Check", workspace: ws },
      { config, configDir: join(root, "home") },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: false, reason: "too_old", version: "1.5.2" }),
      },
    );
    expect(tooOld.status).toBe("unavailable");
    expect(tooOld.diagnostics.code).toBe("agy_version_unsupported");
  });

  test("refuses session/request_permission and reports permission_refused instead of completed", async () => {
    const root = makeTempDir("ocx-agy-perm-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const { workspace: tempWs } = createFakeTempWorkspace(root);
    const child = new FakeAgyChild();
    const sentFrames: Record<string, unknown>[] = [];
    child.stdin.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) sentFrames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    attachScriptedAcp(child, ({ sessionId, frameId }) => {
      child.emitFrame({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: { sessionId, toolCall: { name: "run_command" } },
      });
      setTimeout(() => {
        child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "cancelled" } });
      }, 15);
    });

    const result = await runAgyDelegatedTask(
      { task: "Run privileged command", workspace: ws },
      { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] }), configDir: join(root, "home") },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs,
        reap: async () => child.finishExit(0),
        spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGitStatus: async () => null,
      },
    );

    expect(result.status).toBe("permission_refused");
    expect(result.observed.permissionRefusals).toBe(1);
    const permReply = sentFrames.find(f => f.id === 99);
    expect(permReply?.result).toEqual({ outcome: { outcome: "cancelled" } });

    // Also verify end_turn with empty output after a permission refusal returns permission_refused.
    const { workspace: tempWs2 } = createFakeTempWorkspace(root);
    const child2 = new FakeAgyChild();
    attachScriptedAcp(child2, ({ sessionId, frameId }) => {
      child2.emitFrame({
        jsonrpc: "2.0",
        id: 100,
        method: "session/request_permission",
        params: { sessionId, toolCall: { name: "edit_file" } },
      });
      setTimeout(() => {
        child2.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      }, 15);
    });
    const result2 = await runAgyDelegatedTask(
      { task: "Edit without permission", workspace: ws },
      { config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] }), configDir: join(root, "home") },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs2,
        reap: async () => child2.finishExit(0),
        spawn: (() => child2 as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGitStatus: async () => null,
      },
    );
    expect(result2.status).toBe("permission_refused");
    expect(result2.observed.permissionRefusals).toBe(1);
  });

  test("handles cancellation, timeout, concurrency limits, quota banner, auth failure, and secret redaction", async () => {
    const root = makeTempDir("ocx-agy-edge-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const config = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws], maxConcurrentTasks: 1 });
    const configDir = join(root, "home");

    // 1. Cancellation
    {
      const { workspace: tempWs, isRemoved } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      const ac = new AbortController();
      attachScriptedAcp(child, () => {
        ac.abort();
      });
      const res = await runAgyDelegatedTask(
        { task: "Slow task", workspace: ws },
        { config, configDir, signal: ac.signal },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(res.status).toBe("cancelled");
      expect(isRemoved()).toBe(true);
    }

    // 2. Timeout (using AbortSignal/short timer via injected drive)
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, () => {
        /* never replies */
      });
      const res = await runAgyDelegatedTask(
        { task: "Hanging task", workspace: ws, timeoutMs: 5_000 },
        { config: { ...config, defaultTimeoutMs: 5_000 }, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(res.status).toBe("timed_out");
    }

    // 3. Concurrency limiter
    {
      const limiter = createAgyDelegationLimiter();
      const hold = limiter.tryAcquire(1);
      expect(hold).not.toBeNull();
      const busy = await runAgyDelegatedTask(
        { task: "Blocked by limit", workspace: ws },
        { config, configDir },
        { limiter },
      );
      expect(busy.status).toBe("busy");
      if (hold.ok) hold.release();
    }

    // 4. Quota banner & Secret redaction
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ sessionId, frameId }) => {
        child.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached\n" } },
          },
        });
        child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const quotaRes = await runAgyDelegatedTask(
        { task: "Quota test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(quotaRes.status).toBe("quota_exhausted");
    }

    // 5. Redaction of Bearer/API keys in final summary
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ sessionId, frameId }) => {
        child.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done with Bearer supersecret12345 and sk-ant-secretkey123456" },
            },
          },
        });
        child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const redactedRes = await runAgyDelegatedTask(
        { task: "Redaction test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(redactedRes.status).toBe("completed");
      expect(redactedRes.summary).not.toContain("supersecret12345");
      expect(redactedRes.summary).not.toContain("sk-ant-secretkey123456");
    }

    // 6. Auth failure (-32000 -> login_required)
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ frameId }) => {
        child.emitFrame({ jsonrpc: "2.0", id: frameId, error: { code: -32000, message: "Authentication required" } });
      });
      const authRes = await runAgyDelegatedTask(
        { task: "Auth test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(authRes.status).toBe("login_required");
    }

    // 7. Malformed ACP frame
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, () => {
        child.stdout.write("{not-valid-json\n");
      });
      const badFrameRes = await runAgyDelegatedTask(
        { task: "Malformed frame test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(1),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(badFrameRes.status).toBe("failed");
      expect(badFrameRes.diagnostics.code).toBe("agy_acp_protocol");
    }

    // 8. Harness stderr crash & output truncation
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ sessionId }) => {
        child.stderr.write("E1210 12:00:00.000000 1234 local_connection.py:42] harness stderr: Agent run failed: crash\n");
        child.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
        });
      });
      const crashRes = await runAgyDelegatedTask(
        { task: "Crash test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(1),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(crashRes.status).toBe("failed");
      expect(crashRes.diagnostics.code).toBe("agy_acp_harness_failed");
    }

    // 9. Output truncation (> 65536 chars)
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ sessionId, frameId }) => {
        child.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(70_000) } },
          },
        });
        child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const truncRes = await runAgyDelegatedTask(
        { task: "Truncate test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(truncRes.status).toBe("completed");
      expect(truncRes.diagnostics.outputTruncated).toBe(true);
      expect(truncRes.summary.length).toBeLessThanOrEqual(65_536);
    }

    // 10. Windows natural-exit vs live-leader reap behavior
    {
      const { workspace: tempWs1 } = createFakeTempWorkspace(root);
      const child1 = new FakeAgyChild();
      let reapCount1 = 0;
      attachScriptedAcp(child1, ({ frameId }) => {
        child1.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
        child1.finishExit(0);
      });
      const winNatural = await runAgyDelegatedTask(
        { task: "Win natural exit", workspace: ws },
        { config, configDir },
        {
          platform: "win32",
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs1,
          reap: async () => { reapCount1++; },
          spawn: (() => child1 as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(winNatural.status).toBe("completed");
      expect(reapCount1).toBe(0);

      const { workspace: tempWs2 } = createFakeTempWorkspace(root);
      const child2 = new FakeAgyChild();
      let reapCount2 = 0;
      attachScriptedAcp(child2, ({ frameId }) => {
        child2.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const winLive = await runAgyDelegatedTask(
        { task: "Win live leader", workspace: ws },
        { config, configDir },
        {
          platform: "win32",
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs2,
          reap: async () => { reapCount2++; child2.finishExit(0); },
          spawn: (() => child2 as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(winLive.status).toBe("completed");
      expect(winLive.completion.protocolCompleted).toBe(true);
      expect(winLive.completion.independentlyVerified).toBe(false);
      expect(reapCount2).toBe(1);
    }
  });

  test("detects content edits on already-dirty tracked/untracked files, staged changes, creations, deletions, renames, and HEAD commits without false attribution", async () => {
    const root = makeTempDir("ocx-agy-git-");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });

    writeFileSync(join(repoDir, "dirty-edited.ts"), "export const a = 1;\n");
    writeFileSync(join(repoDir, "dirty-untouched.ts"), "export const b = 1;\n");
    writeFileSync(join(repoDir, "staged.ts"), "export const c = 1;\n");
    writeFileSync(join(repoDir, "to-delete.ts"), "export const d = 1;\n");
    writeFileSync(join(repoDir, "old-name.ts"), "export const e = 1;\n");
    writeFileSync(join(repoDir, "to-commit.ts"), "export const f = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // Pre-existing dirty state before delegation begins
    writeFileSync(join(repoDir, "dirty-edited.ts"), "export const a = 2;\n");
    writeFileSync(join(repoDir, "dirty-untouched.ts"), "export const b = 2;\n");
    writeFileSync(join(repoDir, "untracked-edited.txt"), "v1\n");
    writeFileSync(join(repoDir, "untracked-untouched.txt"), "stay\n");
    writeFileSync(join(repoDir, "staged.ts"), "export const c = 2;\n");
    execFileSync("git", ["add", "staged.ts"], { cwd: repoDir, stdio: "ignore" });

    const before = await captureGitWorkspaceSnapshot(repoDir);
    expect(before).not.toBeNull();

    // Modifications occurring during delegation
    writeFileSync(join(repoDir, "dirty-edited.ts"), "export const a = 3;\n");
    writeFileSync(join(repoDir, "untracked-edited.txt"), "v2\n");
    writeFileSync(join(repoDir, "staged.ts"), "export const c = 3;\n");
    execFileSync("git", ["add", "staged.ts"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "created.ts"), "export const created = true;\n");
    unlinkSync(join(repoDir, "to-delete.ts"));
    execFileSync("git", ["mv", "old-name.ts", "new-name.ts"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "to-commit.ts"), "export const f = 2;\n");
    execFileSync("git", ["add", "to-commit.ts"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "agent commit"], { cwd: repoDir, stdio: "ignore" });

    const after = await captureGitWorkspaceSnapshot(repoDir);
    const diff = await diffGitWorkspaceSnapshots(before, after);

    expect(diff.gitRepo).toBe(true);
    expect(diff.headChanged).toBe(true);
    expect(diff.changedFiles).toContain("dirty-edited.ts");
    expect(diff.changedFiles).toContain("untracked-edited.txt");
    expect(diff.changedFiles).toContain("staged.ts");
    expect(diff.changedFiles).toContain("created.ts");
    expect(diff.changedFiles).toContain("to-delete.ts");
    expect(diff.changedFiles).toContain("old-name.ts");
    expect(diff.changedFiles).toContain("new-name.ts");
    expect(diff.changedFiles).toContain("to-commit.ts");
    expect(diff.changedFiles).not.toContain("dirty-untouched.ts");
    expect(diff.changedFiles).not.toContain("untracked-untouched.txt");
  });

  test("classifies nonempty output after permission refusal as partial and max_tokens as partial", async () => {
    const root = makeTempDir("ocx-agy-partial-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const config = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] });
    const configDir = join(root, "home");

    // 1. Permission refusal + end_turn + nonempty output -> partial (never completed)
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ sessionId, frameId }) => {
        child.emitFrame({
          jsonrpc: "2.0",
          id: 77,
          method: "session/request_permission",
          params: { sessionId, toolCall: { name: "run_command" } },
        });
        child.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I inspected the code and completed partial analysis." } },
          },
        });
        setTimeout(() => {
          child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
        }, 10);
      });
      const res = await runAgyDelegatedTask(
        { task: "Inspect and test", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(res.status).toBe("partial");
      expect(res.completion.protocolCompleted).toBe(true);
      expect(res.completion.permissionRefused).toBe(true);
      expect(res.completion.partialExecution).toBe(true);
      expect(res.completion.independentlyVerified).toBe(false);
    }

    // 2. max_tokens -> partial
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ sessionId, frameId }) => {
        child.emitFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Truncated answer..." } },
          },
        });
        child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "max_tokens" } });
      });
      const res = await runAgyDelegatedTask(
        { task: "Long task", workspace: ws },
        { config, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(res.status).toBe("partial");
      expect(res.completion.partialExecution).toBe(true);
      expect(res.completion.stopReason).toBe("max_tokens");
    }
  });

  test("enforces executionMode ceiling, official ACP mode selection, per-workspace overlap locking, and TOCTOU check", async () => {
    const root = makeTempDir("ocx-agy-mode-");
    const ws = join(root, "ws");
    const sub = join(ws, "sub");
    mkdirSync(sub, { recursive: true });
    const configDir = join(root, "home");

    // 1. Disallow mode escalation above configured ceiling
    const defaultCfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws], executionMode: "default" });
    const escalated = await runAgyDelegatedTask(
      { task: "Edit files", workspace: ws, mode: "auto" },
      { config: defaultCfg, configDir },
    );
    expect(escalated.status).toBe("invalid_request");
    expect(escalated.diagnostics.code).toBe("mode_not_authorized");

    // 2. Allow configured auto mode & send set_config_option mode
    const autoCfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws], executionMode: "auto" });
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      const setCalls: Array<{ configId: unknown; value: unknown }> = [];
      let buf = "";
      let currentOpts = structuredClone(DEFAULT_CONFIG_OPTIONS);
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", (chunk: string) => {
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
            child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-mode", configOptions: currentOpts } });
          } else if (msg.method === "session/set_config_option") {
            setCalls.push({ configId: msg.params?.configId, value: msg.params?.value });
            currentOpts = currentOpts.map(o => (o.id === msg.params?.configId ? { ...o, currentValue: msg.params?.value } : o));
            child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOpts } });
          } else if (msg.method === "session/prompt") {
            child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      const res = await runAgyDelegatedTask(
        { task: "Fix bug", workspace: ws, mode: "accept-edits" },
        { config: autoCfg, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => child.finishExit(0),
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      expect(res.status).toBe("completed");
      expect(setCalls).toContainEqual({ configId: "mode", value: "accept-edits" });
    }

    // 3. Per-workspace overlap lock (same or nested workspace rejected with workspace_busy)
    {
      const limiter = createAgyDelegationLimiter();
      const held = limiter.tryAcquire(2, realpathSync(ws));
      expect(held.ok).toBe(true);
      const nestedBusy = await runAgyDelegatedTask(
        { task: "Nested task", workspace: sub },
        { config: autoCfg, configDir },
        { limiter },
      );
      expect(nestedBusy.status).toBe("busy");
      expect(nestedBusy.diagnostics.code).toBe("workspace_busy");
      if (held.ok) held.release();
    }

    // 4. TOCTOU workspace swap between initial check and spawn
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      let realpathCalls = 0;
      const toctouRes = await runAgyDelegatedTask(
        { task: "TOCTOU check", workspace: ws },
        { config: autoCfg, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          workspaceFs: {
            realpath: async target => {
              if (target === ws) {
                realpathCalls++;
                return realpathCalls <= 2 ? realpathSync(ws) : realpathSync(sub);
              }
              return realpathSync(target);
            },
            isDirectory: async () => true,
          },
        },
      );
      expect(toctouRes.status).toBe("invalid_request");
      expect(toctouRes.diagnostics.code).toBe("invalid_workspace");
    }
  });
});
