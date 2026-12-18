import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AgyAcpCleanupError, AgyAcpTreeCleanupError, type AgyAcpChild, type AgyAcpSpawn, type TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { captureGitWorkspaceSnapshot, diffGitWorkspaceSnapshots } from "../../src/agy-delegation/git-evidence";
import { clearUnconfirmedDelegationLocks, createAgyDelegationLimiter, runAgyDelegatedTask, type AgyDelegationDeps, type CrossProcessLockStatus } from "../../src/agy-delegation/runner";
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

function createRunnerDeps(root: string, child: FakeAgyChild, extra: Partial<AgyDelegationDeps> = {}): AgyDelegationDeps {
  return {
    resolveBinary: () => process.execPath,
    probeVersion: async () => ({ ok: true, version: "1.5.28" }),
    createTempWorkspace: async () => createFakeTempWorkspace(root).workspace,
    reap: async () => child.finishExit(0),
    spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
    runGit: async () => null,
    ...extra,
  };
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
    expect(spawnedCwd).toBe(realpathSync.native(repoDir));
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

  test("keeps configured and requested workspaces separate from the application home", async () => {
    const fs = { realpath: async (path: string) => path, isDirectory: async () => true };
    const options = { fs, platform: "win32" as const, configDir: "C:/Parent/State" };
    const repo = "C:/parent/work";
    for (const dir of ["C:/PARENT", "C:/parent/state", "C:/parent/State/sub"]) {
      expect(await validateAuthorizedWorkspace(dir, [dir], options)).toMatchObject({ ok: false, code: "workspace_not_authorized" });
    }
    expect((await validateAuthorizedWorkspace(repo, ["C:/parent"], options)).ok).toBe(false);
    expect((await validateAuthorizedWorkspace(repo, ["C:/parent", repo], options)).ok).toBe(true);
    for (const dir of ["C:/parent/state-tools", "D:/parent"]) {
      expect((await validateAuthorizedWorkspace(dir, [dir], options)).ok).toBe(true);
    }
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
    let linkCreated = false;
    try {
      symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EPERM" && code !== "EACCES") throw error;
    }
    if (linkCreated) {
      const linkRes = await validateAuthorizedWorkspace(escapeLink, [allowed], { configDir });
      expect(linkRes.ok).toBe(false);
      if (!linkRes.ok) expect(linkRes.code).toBe("workspace_not_authorized");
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
        runGit: async () => null,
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
        runGit: async () => null,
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

    // 10. Windows exited-leader fail-closed vs live-leader reap behavior
    {
      const child1 = new FakeAgyChild();
      let reapCount1 = 0;
      attachScriptedAcp(child1, ({ frameId }) => {
        child1.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
        child1.finishExit(0);
      });
      const winExitedLeader = await runAgyDelegatedTask(
        { task: "Win exited leader", workspace: ws },
        { config, configDir },
        createRunnerDeps(root, child1, {
          platform: "win32",
          reap: async () => { reapCount1++; throw new AgyAcpTreeCleanupError("win32"); },
        }),
      );
      expect(reapCount1).toBe(1);
      expect(winExitedLeader.status).toBe("failed");
      expect(winExitedLeader.diagnostics.code).toBe("agy_cleanup_unconfirmed");
      expect(winExitedLeader.diagnostics.cleanupUnconfirmed).toBe(true);

      const blockedAfterWinExit = await runAgyDelegatedTask(
        { task: "Blocked after win exited leader", workspace: ws },
        { config, configDir },
      );
      expect(blockedAfterWinExit.status).toBe("busy");
      expect(blockedAfterWinExit.diagnostics.code).toBe("workspace_busy");
      clearUnconfirmedDelegationLocks(configDir);

      const child2 = new FakeAgyChild();
      let reapCount2 = 0;
      attachScriptedAcp(child2, ({ frameId }) => {
        child2.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const winLive = await runAgyDelegatedTask(
        { task: "Win live leader", workspace: ws },
        { config, configDir },
        createRunnerDeps(root, child2, {
          platform: "win32",
          reap: async () => { reapCount2++; child2.finishExit(0); },
        }),
      );
      expect(winLive.status).toBe("completed");
      expect(winLive.diagnostics.cleanupUnconfirmed).toBeUndefined();
      expect(winLive.completion.protocolCompleted).toBe(true);
      expect(winLive.completion.independentlyVerified).toBe(false);
      expect(reapCount2).toBe(1);

      const child3 = new FakeAgyChild();
      attachScriptedAcp(child3, ({ frameId }) => {
        child3.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const winConsecutive = await runAgyDelegatedTask(
        { task: "Win consecutive run", workspace: ws },
        { config, configDir },
        createRunnerDeps(root, child3, { platform: "win32" }),
      );
      expect(winConsecutive.status).toBe("completed");

      // Early exit before ACP startup on win32 must still call reap and lock workspace if unconfirmed.
      const child4 = new FakeAgyChild();
      let reapCount4 = 0;
      const winEarlyExit = await runAgyDelegatedTask(
        { task: "Win early exit before ACP", workspace: ws },
        { config, configDir },
        createRunnerDeps(root, child4, {
          platform: "win32",
          reap: async () => { reapCount4++; throw new AgyAcpTreeCleanupError("win32"); },
          spawn: (() => { child4.finishExit(1); return child4 as unknown as AgyAcpChild; }) as AgyAcpSpawn,
        }),
      );
      expect(reapCount4).toBe(1);
      expect(winEarlyExit.status).toBe("failed");
      expect(winEarlyExit.diagnostics.cleanupUnconfirmed).toBe(true);
      expect(winEarlyExit.diagnostics.message).toContain("exited before ACP startup");
      clearUnconfirmedDelegationLocks(configDir);
    }
  }, 20_000);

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
      const held = limiter.tryAcquire(2, realpathSync.native(ws));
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
                return realpathCalls <= 2 ? realpathSync.native(ws) : realpathSync.native(sub);
              }
              return realpathSync.native(target);
            },
            isDirectory: async () => true,
          },
        },
      );
      expect(toctouRes.status).toBe("invalid_request");
      expect(toctouRes.diagnostics.code).toBe("invalid_workspace");
    }
  });

  test("hardens invalid binaryPath, subdirectory git scoping, mode re-verification, cancel-on-EOF/error, partial-on-cancel, and tainted cleanup locks", async () => {
    const root = makeTempDir("ocx-agy-hardening-");
    const repo = join(root, "repo");
    const pkgApi = join(repo, "packages", "api");
    const pkgWeb = join(repo, "packages", "web");
    mkdirSync(pkgApi, { recursive: true });
    mkdirSync(pkgWeb, { recursive: true });
    const configDir = join(root, "home");
    mkdirSync(configDir, { recursive: true });

    // 1. Invalid configured binaryPath fails closed without falling back to PATH
    const badBinRes = await runAgyDelegatedTask(
      { task: "Check", workspace: pkgApi },
      { config: resolveAgyDelegationConfig({ enabled: true, binaryPath: "relative/agy", allowedWorkspaces: [pkgApi] }), configDir },
    );
    expect(badBinRes.status).toBe("invalid_request");
    expect(badBinRes.diagnostics.code).toBe("invalid_configuration");

    // 2. Subdirectory workspace Git evidence rebasing & incomplete index/commit handling
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(pkgApi, "index.ts"), "export const api = 1;\n");
    writeFileSync(join(pkgWeb, "index.ts"), "export const web = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    const snapBefore = await captureGitWorkspaceSnapshot(pkgApi);
    writeFileSync(join(pkgApi, "index.ts"), "export const api = 2;\n");
    writeFileSync(join(pkgWeb, "index.ts"), "export const web = 2;\n");
    const snapAfter = await captureGitWorkspaceSnapshot(pkgApi);
    const scopedDiff = await diffGitWorkspaceSnapshots(snapBefore, snapAfter);
    expect(scopedDiff.changedFiles).toEqual(["index.ts"]);
    expect(scopedDiff.changedFilesStatus).toBe("observed");

    const failedIndexBefore = await captureGitWorkspaceSnapshot(pkgApi, async (_dir, args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${repo}\n`;
      if (args[0] === "status") return "";
      if (args[0] === "diff" && args[1] === "--cached") return null;
      return "";
    });
    const failedIndexDiff = await diffGitWorkspaceSnapshots(failedIndexBefore, snapAfter);
    expect(failedIndexDiff.changedFilesStatus).toBe("truncated");
    expect(failedIndexDiff.snapshotTruncated).toBe(true);

    // 3. set_model reply altering mode fails closed before prompt
    const autoCfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [pkgApi], executionMode: "accept-edits" });
    const { workspace: tempWs1 } = createFakeTempWorkspace(root);
    const childModeTamper = new FakeAgyChild();
    let promptSent = false;
    childModeTamper.stdin.setEncoding("utf8");
    childModeTamper.stdin.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          childModeTamper.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          childModeTamper.emitFrame({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "sess-1",
              configOptions: [
                { id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default" }, { value: "accept-edits" }] },
                { id: "model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1" }, { value: "m2" }] },
              ],
            },
          });
        } else if (msg.method === "session/set_config_option") {
          const p = (JSON.parse(line) as { params: { configId: string; value: string } }).params;
          if (p.configId === "mode") {
            childModeTamper.emitFrame({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                configOptions: [
                  { id: "mode", category: "mode", type: "select", currentValue: "accept-edits", options: [{ value: "default" }, { value: "accept-edits" }] },
                  { id: "model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1" }, { value: "m2" }] },
                ],
              },
            });
          } else {
            // CLI unexpectedly switches mode to auto during set_model
            childModeTamper.emitFrame({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                configOptions: [
                  { id: "mode", category: "mode", type: "select", currentValue: "auto", options: [{ value: "default" }, { value: "accept-edits" }, { value: "auto" }] },
                  { id: "model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1" }, { value: "m2" }] },
                ],
              },
            });
          }
        } else if (msg.method === "session/prompt") {
          promptSent = true;
        }
      }
    });
    const modeTamperRes = await runAgyDelegatedTask(
      { task: "Check mode", workspace: pkgApi, model: "m2", mode: "accept-edits" },
      { config: autoCfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs1,
        reap: async () => childModeTamper.finishExit(0),
        spawn: (() => childModeTamper as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
      },
    );
    expect(promptSent).toBe(false);
    expect(modeTamperRes.status).toBe("failed");
    expect(modeTamperRes.diagnostics.code).toBe("agy_mode_unconfirmed");

    // 4. Output + permission refusal + ACP cancelled classifies as partial
    const { workspace: tempWs2 } = createFakeTempWorkspace(root);
    const childPartial = new FakeAgyChild();
    attachScriptedAcp(childPartial, ({ sessionId, frameId }) => {
      childPartial.emitFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "Analyzed parser.ts before refusal." } } },
      });
      childPartial.emitFrame({ jsonrpc: "2.0", id: 55, method: "session/request_permission", params: { sessionId } });
      setTimeout(() => childPartial.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "cancelled" } }), 15);
    });
    const partialCancelRes = await runAgyDelegatedTask(
      { task: "Partial work", workspace: pkgApi },
      { config: autoCfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs2,
        reap: async () => childPartial.finishExit(0),
        spawn: (() => childPartial as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
      },
    );
    expect(partialCancelRes.status).toBe("partial");
    expect(partialCancelRes.completion.partialExecution).toBe(true);
    expect(partialCancelRes.completion.permissionRefused).toBe(true);

    // 5. Cleanup failure preserves ACP end_turn completion AND taints workspace lock until cleared
    const { workspace: tempWs3 } = createFakeTempWorkspace(root);
    const childCleanupFail = new FakeAgyChild();
    attachScriptedAcp(childCleanupFail, ({ frameId }) => {
      setTimeout(() => childCleanupFail.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 15);
    });
    const { AgyAcpCleanupError } = await import("../../src/adapters/agy-acp/process");
    const { clearUnconfirmedDelegationLocks } = await import("../../src/agy-delegation/runner");
    const cleanupFailRes = await runAgyDelegatedTask(
      { task: "Cleanup fail", workspace: pkgApi },
      { config: autoCfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs3,
        reap: async () => { throw new AgyAcpCleanupError("Could not confirm tree termination"); },
        spawn: (() => childCleanupFail as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
      },
    );
    expect(cleanupFailRes.status).toBe("failed");
    expect(cleanupFailRes.diagnostics.code).toBe("agy_cleanup_unconfirmed");
    expect(cleanupFailRes.diagnostics.cleanupUnconfirmed).toBe(true);
    expect(cleanupFailRes.completion.protocolCompleted).toBe(true);
    expect(cleanupFailRes.completion.stopReason).toBe("end_turn");

    const blockedByTaint = await runAgyDelegatedTask(
      { task: "Should be blocked by tainted lock", workspace: pkgApi },
      { config: autoCfg, configDir },
    );
    expect(blockedByTaint.status).toBe("busy");
    expect(blockedByTaint.diagnostics.code).toBe("workspace_busy");
    clearUnconfirmedDelegationLocks(configDir);

    const { workspace: tempWs4 } = createFakeTempWorkspace(root);
    const childAfterReset = new FakeAgyChild();
    attachScriptedAcp(childAfterReset, ({ frameId }) => {
      setTimeout(() => childAfterReset.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 15);
    });
    const admittedAfterReset = await runAgyDelegatedTask(
      { task: "Allowed after operator reset", workspace: pkgApi },
      { config: autoCfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs4,
        reap: async () => childAfterReset.finishExit(0),
        spawn: (() => childAfterReset as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
      },
    );
    expect(admittedAfterReset.status).toBe("completed");

    // 6. External cross-process lock reset (`resetEpoch` bump) restores admission in an already-running host
    const { workspace: tempWsTaint2 } = createFakeTempWorkspace(root);
    const childCleanupFail2 = new FakeAgyChild();
    attachScriptedAcp(childCleanupFail2, ({ frameId }) => {
      setTimeout(() => childCleanupFail2.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 15);
    });
    const cleanupFail2 = await runAgyDelegatedTask(
      { task: "Cleanup fail 2", workspace: pkgApi },
      { config: autoCfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWsTaint2,
        reap: async () => { throw new AgyAcpCleanupError("Could not confirm tree termination"); },
        spawn: (() => childCleanupFail2 as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
      },
    );
    expect(cleanupFail2.status).toBe("failed");
    const lockStatePath = join(configDir, "agy-delegation-locks", "active.json");
    const lockBeforeReset = JSON.parse(readFileSync(lockStatePath, "utf8")) as { resetEpoch: number; entries: unknown[] };
    writeFileSync(lockStatePath, JSON.stringify({ resetEpoch: lockBeforeReset.resetEpoch + 1, entries: [] }), "utf8");

    const { workspace: tempWsExtReset } = createFakeTempWorkspace(root);
    const childAfterExtReset = new FakeAgyChild();
    attachScriptedAcp(childAfterExtReset, ({ frameId }) => {
      setTimeout(() => childAfterExtReset.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 15);
    });
    const admittedAfterExtReset = await runAgyDelegatedTask(
      { task: "Allowed after external reset", workspace: pkgApi },
      { config: autoCfg, configDir },
      createRunnerDeps(root, childAfterExtReset),
    );
    expect(admittedAfterExtReset.status).toBe("completed");

    // 7. `..notes` subdirectory workspace scoping via real snapshot capture & POSIX literal backslash preservation
    const dotNotesDir = join(repo, "..notes");
    mkdirSync(dotNotesDir, { recursive: true });
    writeFileSync(join(repo, "out.ts"), "export const out = 1;\n");
    writeFileSync(join(dotNotesDir, "in.ts"), "export const inside = 1;\n");
    const dotNotesBefore = await captureGitWorkspaceSnapshot(dotNotesDir);
    writeFileSync(join(dotNotesDir, "in.ts"), "export const inside = 2;\n");
    writeFileSync(join(repo, "out.ts"), "export const out = 2;\n");
    if (process.platform !== "win32") {
      writeFileSync(join(dotNotesDir, "a\\b"), "posix backslash\n");
    }
    const dotNotesAfter = await captureGitWorkspaceSnapshot(dotNotesDir);
    const dotNotesDiff = await diffGitWorkspaceSnapshots(dotNotesBefore, dotNotesAfter);
    expect(dotNotesDiff.changedFiles).toContain("in.ts");
    expect(dotNotesDiff.changedFiles).not.toContain("out.ts");
    if (process.platform !== "win32") {
      expect(dotNotesDiff.changedFiles).toContain("a\\b");
    }
    const { parseGitPorcelainZ } = await import("../../src/agy-delegation/git-evidence");
    const posixParsed = parseGitPorcelainZ("?? ..notes/a\\b\0?? out.ts\0", 200, "..notes", "linux");
    expect([...posixParsed.statuses.keys()]).toEqual(["a\\b"]);

    // 8. Repository-wide HEAD commit outside delegated workspace does NOT turn permission_refused into partial
    const { workspace: tempWs5 } = createFakeTempWorkspace(root);
    const childSiblingCommit = new FakeAgyChild();
    attachScriptedAcp(childSiblingCommit, ({ sessionId, frameId }) => {
      childSiblingCommit.emitFrame({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: { sessionId } });
      setTimeout(() => childSiblingCommit.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "cancelled" } }), 15);
    });
    let gitCalls = 0;
    const siblingCommitRes = await runAgyDelegatedTask(
      { task: "Refused with sibling commit", workspace: pkgApi },
      { config: autoCfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs5,
        reap: async () => childSiblingCommit.finishExit(0),
        spawn: (() => childSiblingCommit as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async (_dir, args) => {
          if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${repo}\n`;
          if (args[0] === "rev-parse" && args[1] === "--verify") {
            gitCalls++;
            return gitCalls <= 1 ? "aaa111\n" : "bbb222\n";
          }
          return "";
        },
      },
    );
    expect(siblingCommitRes.status).toBe("permission_refused");
    expect(siblingCommitRes.completion.partialExecution).toBe(false);
    expect(siblingCommitRes.observed.headChanged).toBe(true);
  });

  test("enforces 3-state cross-process lock invariants across real-process reset, dead child_launched, and cleanup failure", async () => {
    const root = makeTempDir("agy-lock-invariants-");
    const configDir = join(root, "config");
    const wsActive = join(root, "ws-active");
    const wsOther = join(root, "ws-other");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(wsActive, { recursive: true });
    mkdirSync(wsOther, { recursive: true });
    const realWsActive = realpathSync.native(wsActive);
    const realWsOther = realpathSync.native(wsOther);
    const cfg = resolveAgyDelegationConfig(
      { enabled: true, allowedWorkspaces: [wsActive, wsOther], executionMode: "auto", maxConcurrentTasks: 2 },
      configDir,
    );

    const lockDir = join(configDir, "agy-delegation-locks");
    const lockStatePath = join(lockDir, "active.json");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      lockStatePath,
      JSON.stringify({
        resetEpoch: 0,
        entries: [
          {
            id: "prior-taint",
            pid: 99999999,
            startedAt: Date.now() - 60_000,
            workspacePath: realWsOther,
            status: "unconfirmed_cleanup",
          },
        ],
      }),
      "utf8",
    );

    // Dead child_launched entry on wsActive must NOT auto-prune, blocking new admission until operator reset.
    writeFileSync(
      lockStatePath,
      JSON.stringify({
        resetEpoch: 0,
        entries: [
          {
            id: "dead-child-launched",
            pid: 99999999,
            startedAt: Date.now() - 30_000,
            workspacePath: realWsActive,
            status: "child_launched",
          },
        ],
      }),
      "utf8",
    );
    const blockedByDeadChild = await runAgyDelegatedTask(
      { task: "Blocked by orphaned child_launched", workspace: wsActive },
      { config: cfg, configDir },
    );
    expect(blockedByDeadChild.status).toBe("busy");
    expect(blockedByDeadChild.diagnostics.code).toBe("workspace_busy");

    // Operator reset clears dead child_launched and prior unconfirmed_cleanup.
    writeFileSync(
      lockStatePath,
      JSON.stringify({
        resetEpoch: 0,
        entries: [
          {
            id: "dead-child-launched",
            pid: 99999999,
            startedAt: Date.now() - 30_000,
            workspacePath: realWsActive,
            status: "child_launched",
          },
          {
            id: "prior-taint",
            pid: 99999999,
            startedAt: Date.now() - 60_000,
            workspacePath: realWsOther,
            status: "unconfirmed_cleanup",
          },
        ],
      }),
      "utf8",
    );
    clearUnconfirmedDelegationLocks(configDir);

    // Put a prior unconfirmed_cleanup on wsOther while running an active task on wsActive.
    const stateAfterClear = JSON.parse(readFileSync(lockStatePath, "utf8")) as { resetEpoch: number; entries: unknown[] };
    expect(stateAfterClear.entries).toEqual([]);
    writeFileSync(
      lockStatePath,
      JSON.stringify({
        resetEpoch: stateAfterClear.resetEpoch,
        entries: [
          {
            id: "prior-taint-2",
            pid: 99999999,
            startedAt: Date.now() - 10_000,
            workspacePath: realWsOther,
            status: "unconfirmed_cleanup",
          },
        ],
      }),
      "utf8",
    );

    const { workspace: tempWs } = createFakeTempWorkspace(root);
    const child = new FakeAgyChild();
    let finishPrompt!: () => void;
    let promptStarted!: () => void;
    const promptStartedPromise = new Promise<void>(resolve => { promptStarted = resolve; });
    attachScriptedAcp(child, ({ frameId }) => {
      promptStarted();
      finishPrompt = () => child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
    });

    const runningPromise = runAgyDelegatedTask(
      { task: "Active task during external reset", workspace: wsActive },
      { config: cfg, configDir },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWs,
        reap: async () => { throw new AgyAcpCleanupError("Process tree still alive"); },
        spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
        runGit: async () => null,
      },
    );

    await promptStartedPromise;

    // Verify lock transitioned to child_launched before/during ACP prompt.
    const duringRun = JSON.parse(readFileSync(lockStatePath, "utf8")) as {
      resetEpoch: number;
      entries: Array<{ workspacePath: string; status: string }>;
    };
    expect(duringRun.entries.some(e => e.workspacePath === realWsActive && e.status === "child_launched")).toBe(true);

    // Run clearUnconfirmedDelegationLocks in a separate process while active task is running.
    const runnerPath = new URL("../../src/agy-delegation/runner.ts", import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        "-e",
        `const { clearUnconfirmedDelegationLocks } = await import(process.env.RUNNER_PATH); clearUnconfirmedDelegationLocks(process.env.TEST_CONFIG_DIR);`,
      ],
      {
        cwd: root,
        env: { ...process.env, RUNNER_PATH: runnerPath, TEST_CONFIG_DIR: configDir },
        stdio: "pipe",
      },
    );

    // Invariant 1 & 5: prior taint on wsOther cleared, resetEpoch bumped, active child_launched on wsActive preserved!
    const afterSeparateReset = JSON.parse(readFileSync(lockStatePath, "utf8")) as {
      resetEpoch: number;
      entries: Array<{ workspacePath: string; status: string }>;
    };
    expect(afterSeparateReset.resetEpoch).toBe(stateAfterClear.resetEpoch + 1);
    expect(afterSeparateReset.entries.some(e => e.workspacePath === realWsOther)).toBe(false);
    expect(afterSeparateReset.entries.some(e => e.workspacePath === realWsActive && e.status === "child_launched")).toBe(true);

    const blockedWhileRunning = await runAgyDelegatedTask(
      { task: "Must remain blocked while active task still owns lock", workspace: wsActive },
      { config: cfg, configDir },
    );
    expect(blockedWhileRunning.status).toBe("busy");
    expect(blockedWhileRunning.diagnostics.code).toBe("workspace_busy");

    // Invariant 2: subsequent cleanup failure on active task MUST still be recorded despite bumped resetEpoch.
    finishPrompt();
    const activeResult = await runningPromise;
    expect(activeResult.status).toBe("failed");
    expect(activeResult.diagnostics.cleanupUnconfirmed).toBe(true);

    const afterCleanupFail = JSON.parse(readFileSync(lockStatePath, "utf8")) as {
      resetEpoch: number;
      entries: Array<{ workspacePath: string; status: string }>;
    };
    expect(afterCleanupFail.entries.some(e => e.workspacePath === realWsActive && e.status === "unconfirmed_cleanup")).toBe(true);

    const blockedAfterCleanupFail = await runAgyDelegatedTask(
      { task: "Blocked by post-reset cleanup failure", workspace: wsActive },
      { config: cfg, configDir },
    );
    expect(blockedAfterCleanupFail.status).toBe("busy");
    expect(blockedAfterCleanupFail.diagnostics.code).toBe("workspace_busy");

    // Invariant 6: second operator reset clears the new unconfirmed_cleanup lock and allows admission.
    clearUnconfirmedDelegationLocks(configDir);
    const { workspace: tempWs2 } = createFakeTempWorkspace(root);
    const child2 = new FakeAgyChild();
    attachScriptedAcp(child2, ({ frameId }) => {
      setTimeout(() => child2.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 15);
    });
    const finalRes = await runAgyDelegatedTask(
      { task: "Allowed after second reset", workspace: wsActive },
      { config: cfg, configDir },
      createRunnerDeps(root, child2),
    );
    expect(finalRes.status).toBe("completed");
  });

  test("distinguishes unavailable HEAD from confirmed unborn HEAD and scopes literal :api pathspecs", async () => {
    const root = makeTempDir("agy-git-head-pathspec-");
    const repo = join(root, "repo");
    const normalApi = join(repo, "api");
    mkdirSync(normalApi, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });

    // 1. Unavailable / timed-out HEAD (`rev-parse` and `symbolic-ref` both fail) -> incomplete, headChanged = false
    const unavailBefore = await captureGitWorkspaceSnapshot(normalApi, async (_dir, args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${repo}\n`;
      if (args[0] === "rev-parse" && args[1] === "--verify") return null;
      if (args[0] === "symbolic-ref") return null;
      return "";
    });
    expect(unavailBefore?.headState).toBe("unavailable");
    expect(unavailBefore?.incomplete).toBe(true);

    const commitAfter = await captureGitWorkspaceSnapshot(normalApi, async (_dir, args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${repo}\n`;
      if (args[0] === "rev-parse" && args[1] === "--verify") return "1111111111111111111111111111111111111111\n";
      return "";
    });
    expect(commitAfter?.headState).toBe("commit");
    const unavailDiff = await diffGitWorkspaceSnapshots(unavailBefore, commitAfter, async () => "");
    expect(unavailDiff.headChanged).toBe(false);
    expect(unavailDiff.changedFilesStatus).toBe("unavailable");
    expect(unavailDiff.snapshotTruncated).toBe(true);

    // 2. Real unborn branch -> headState = "unborn", incomplete = false, first commit diffed via --root
    const unbornSnap = await captureGitWorkspaceSnapshot(normalApi);
    expect(unbornSnap?.headState).toBe("unborn");
    expect(unbornSnap?.incomplete).toBe(false);

    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(normalApi, "first.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });

    const firstCommitSnap = await captureGitWorkspaceSnapshot(normalApi);
    expect(firstCommitSnap?.headState).toBe("commit");
    const unbornToCommitDiff = await diffGitWorkspaceSnapshots(unbornSnap, firstCommitSnap);
    expect(unbornToCommitDiff.headChanged).toBe(true);
    expect(unbornToCommitDiff.changedFilesStatus).toBe("observed");
    expect(unbornToCommitDiff.changedFiles).toEqual(["first.ts"]);

    // 3. Literal `:api` pathspec uses `:(literal):api` instead of unprefixed `:api` (and runs on real POSIX repo)
    const seenArgs: string[][] = [];
    await captureGitWorkspaceSnapshot(
      "/virtual/repo/:api",
      async (_dir, args) => {
        seenArgs.push([...args]);
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return "/virtual/repo\n";
        if (args[0] === "rev-parse" && args[1] === "--verify") return "abc123\n";
        return "";
      },
      { platform: "linux" },
    );
    const statusCall = seenArgs.find(a => a[0] === "status");
    expect(statusCall).toContain(":(literal):api");

    if (process.platform !== "win32") {
      const colonSub = join(repo, ":api");
      mkdirSync(colonSub, { recursive: true });
      writeFileSync(join(colonSub, "colon.ts"), "export const c = 1;\n");
      const colonBefore = await captureGitWorkspaceSnapshot(colonSub);
      writeFileSync(join(colonSub, "colon.ts"), "export const c = 2;\n");
      writeFileSync(join(normalApi, "first.ts"), "export const v = 2;\n");
      const colonAfter = await captureGitWorkspaceSnapshot(colonSub);
      const colonDiff = await diffGitWorkspaceSnapshots(colonBefore, colonAfter);
      expect(colonDiff.changedFiles).toEqual(["colon.ts"]);
    }
  });

  test("enforces unknown-epoch taint preservation, pending-release recovery, write-failure reconciliation, and post-launch deadline/abort checks", async () => {
    const root = makeTempDir("agy-lock-failure-injection-");
    const configDir = join(root, "config");
    const ws = join(root, "ws");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    const realWs = realpathSync.native(ws);
    const cfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws], executionMode: "auto" }, configDir);
    const lockDir = join(configDir, "agy-delegation-locks");
    const lockStatePath = join(lockDir, "active.json");
    const mutexDbPath = join(lockDir, "lock.sqlite");

    // 1. Unknown-epoch taint: external reset runs mid-task, then SQLite mutex is held during cleanup failure.
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      let promptStarted!: () => void;
      const promptStartedPromise = new Promise<void>(resolve => { promptStarted = resolve; });
      let finishPrompt!: () => void;
      attachScriptedAcp(child, ({ frameId }) => {
        promptStarted();
        finishPrompt = () => child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } });
      });
      const taskPromise = runAgyDelegatedTask(
        { task: "Unknown epoch test", workspace: ws },
        { config: cfg, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          createTempWorkspace: async () => tempWs,
          reap: async () => { throw new AgyAcpCleanupError("Tree alive"); },
          spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
          runGit: async () => null,
        },
      );
      await promptStartedPromise;
      const runnerUrl = new URL("../../src/agy-delegation/runner.ts", import.meta.url).href;
      execFileSync(
        process.execPath,
        ["-e", `const { clearUnconfirmedDelegationLocks } = await import(process.env.RUNNER_PATH); clearUnconfirmedDelegationLocks(process.env.TEST_CONFIG_DIR);`],
        { cwd: root, env: { ...process.env, RUNNER_PATH: runnerUrl, TEST_CONFIG_DIR: configDir }, stdio: "pipe" },
      );

      // Hold SQLite BEGIN IMMEDIATE so markCleanupUnconfirmed cannot acquire lock or read resetEpoch.
      const holder = new Database(mutexDbPath);
      holder.exec("BEGIN IMMEDIATE");
      finishPrompt();
      const res = await taskPromise;
      holder.exec("COMMIT");
      holder.close();
      expect(res.status).toBe("failed");
      expect(res.diagnostics.cleanupUnconfirmed).toBe(true);
      expect(res.diagnostics.message).toContain("shared lock persistence failed");

      let spawnCount = 0;
      const blocked = await runAgyDelegatedTask(
        { task: "Must be blocked by unknown-epoch taint", workspace: ws },
        { config: cfg, configDir },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.28" }),
          spawn: (() => { spawnCount++; return new FakeAgyChild() as unknown as AgyAcpChild; }) as AgyAcpSpawn,
        },
      );
      expect(blocked.status).toBe("busy");
      expect(blocked.diagnostics.code).toBe("workspace_busy");
      expect(spawnCount).toBe(0);
      const stateAfterBlock = JSON.parse(readFileSync(lockStatePath, "utf8")) as {
        entries: Array<{ id: string; workspacePath: string; status: CrossProcessLockStatus }>;
      };
      expect(stateAfterBlock.entries.some(e => e.workspacePath === realWs && e.status === "unconfirmed_cleanup")).toBe(true);

      // Targeted reset clears only expectedEntries and preserves newly added unconfirmed_cleanup entries.
      const newEntry = { id: "new-unverified", pid: 99999999, startedAt: Date.now(), workspacePath: join(root, "ws-new"), status: "unconfirmed_cleanup" };
      writeFileSync(lockStatePath, JSON.stringify({ resetEpoch: 1, entries: [...stateAfterBlock.entries, newEntry] }), "utf8");
      const targetedReset = clearUnconfirmedDelegationLocks(configDir, { expectedEntries: stateAfterBlock.entries });
      expect(targetedReset.clearedCount).toBeGreaterThanOrEqual(1);
      const afterTargeted = JSON.parse(readFileSync(lockStatePath, "utf8")) as { entries: Array<{ id: string }> };
      expect(afterTargeted.entries.map(e => e.id)).toEqual(["new-unverified"]);
      clearUnconfirmedDelegationLocks(configDir);
    }

    // 2. Write failure after reading epoch during markCleanupUnconfirmed: external reset retains live PID row,
    //    and owning host reconciles to unconfirmed_cleanup so a subsequent external reset clears it.
    {
      const { workspace: tempWs } = createFakeTempWorkspace(root);
      const child = new FakeAgyChild();
      attachScriptedAcp(child, ({ frameId }) => {
        setTimeout(() => child.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 10);
      });
      const res = await runAgyDelegatedTask(
        { task: "Taint write failure", workspace: ws },
        { config: cfg, configDir },
        createRunnerDeps(root, child, {
          reap: async () => { throw new AgyAcpCleanupError("Tree still alive"); },
          lockHooks: { beforeWrite: op => { if (op === "taint") throw new Error("Injected taint write failure"); } },
        }),
      );
      expect(res.status).toBe("failed");
      expect(res.diagnostics.cleanupUnconfirmed).toBe(true);

      // External reset sees live owner child_launched and retains it.
      const runnerUrl = new URL("../../src/agy-delegation/runner.ts", import.meta.url).href;
      const extOut = execFileSync(
        process.execPath,
        ["-e", `const { clearUnconfirmedDelegationLocks } = await import(process.env.RUNNER_PATH); console.log(JSON.stringify(clearUnconfirmedDelegationLocks(process.env.TEST_CONFIG_DIR)));`],
        { cwd: root, env: { ...process.env, RUNNER_PATH: runnerUrl, TEST_CONFIG_DIR: configDir }, encoding: "utf8" },
      );
      const extReset = JSON.parse(extOut.trim()) as { clearedCount: number; retainedActiveCount: number };
      expect(extReset.retainedActiveCount).toBe(1);

      // Next call in owning host reconciles and stays blocked (and promotes to unconfirmed_cleanup when epoch >= recorded).
      const blocked = await runAgyDelegatedTask({ task: "Blocked after write fail", workspace: ws }, { config: cfg, configDir });
      expect(blocked.status).toBe("busy");
      clearUnconfirmedDelegationLocks(configDir);
    }

    // 3. Pending-release recovery after confirmed cleanup: release write fails -> lockReleaseFailed: true,
    //    next call in same host flushes pending release and completes cleanly.
    {
      const child1 = new FakeAgyChild();
      attachScriptedAcp(child1, ({ frameId }) => {
        setTimeout(() => child1.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 10);
      });
      const res1 = await runAgyDelegatedTask(
        { task: "Release write failure", workspace: ws },
        { config: cfg, configDir },
        createRunnerDeps(root, child1, { lockHooks: { beforeWrite: op => { if (op === "release") throw new Error("Injected release write failure"); } } }),
      );
      expect(res1.status).toBe("completed");
      expect(res1.diagnostics.cleanupUnconfirmed).toBeUndefined();
      expect(res1.diagnostics.lockReleaseFailed).toBe(true);
      expect((JSON.parse(readFileSync(lockStatePath, "utf8")) as { entries: unknown[] }).entries.length).toBe(1);

      // Next call in same host flushes pending release and succeeds without needing manual reset.
      const child2 = new FakeAgyChild();
      attachScriptedAcp(child2, ({ frameId }) => {
        setTimeout(() => child2.emitFrame({ jsonrpc: "2.0", id: frameId, result: { stopReason: "end_turn" } }), 10);
      });
      const res2 = await runAgyDelegatedTask({ task: "Recovers from pending release", workspace: ws }, { config: cfg, configDir }, createRunnerDeps(root, child2));
      expect(res2.status).toBe("completed");
      expect(res2.diagnostics.lockReleaseFailed).toBeUndefined();
      expect((JSON.parse(readFileSync(lockStatePath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    }

    // 4. Shared registry read failure on acquire -> fail-closed delegation_lock_unavailable.
    {
      writeFileSync(lockStatePath, "{corrupt-json", "utf8");
      const corruptRes = await runAgyDelegatedTask({ task: "Corrupt lock file", workspace: ws }, { config: cfg, configDir });
      expect(corruptRes.status).toBe("unavailable");
      expect(corruptRes.diagnostics.code).toBe("delegation_lock_unavailable");
      writeFileSync(lockStatePath, JSON.stringify({ resetEpoch: 0, entries: [] }), "utf8");
    }

    // 5. Post-markChildLaunched abort recheck prevents spawn and releases slot cleanly.
    {
      const controller = new AbortController();
      let spawnCount = 0;
      const abortedRes = await runAgyDelegatedTask(
        { task: "Abort right after markChildLaunched", workspace: ws },
        { config: cfg, configDir, signal: controller.signal },
        createRunnerDeps(root, new FakeAgyChild(), {
          spawn: (() => { spawnCount++; return new FakeAgyChild() as unknown as AgyAcpChild; }) as AgyAcpSpawn,
          lockHooks: { beforeWrite: op => { if (op === "launch") controller.abort(); } },
        }),
      );
      expect(abortedRes.status).toBe("cancelled");
      expect(spawnCount).toBe(0);
      expect((JSON.parse(readFileSync(lockStatePath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    }
  });

  if (process.platform === "win32") {
    test("reaps real Windows process trees and locks workspace when leader exits leaving a surviving descendant", async () => {
      const root = makeTempDir("agy-win-tree-");
      const configDir = join(root, "config");
      const ws = join(root, "ws");
      mkdirSync(configDir, { recursive: true });
      mkdirSync(ws, { recursive: true });
      const cfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws], executionMode: "auto" }, configDir);

      const spawnLeaderWithGrandchild = async (leaderExitsEarly: boolean): Promise<{
        child: AgyAcpChild;
        grandchildPid: number;
      }> => {
        const pidFile = join(root, `gc-${leaderExitsEarly ? "early" : "live"}.pid`);
        const { defaultAgyAcpSpawn } = await import("../../src/adapters/agy-acp/process");
        const script = [
          `const { spawn } = require("node:child_process");`,
          `const fs = require("node:fs");`,
          `const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });`,
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
          `gc.unref();`,
          leaderExitsEarly
            ? `setTimeout(() => process.exit(0), 30);`
            : `setTimeout(() => {}, 30000);`,
        ].join(" ");
        const child = defaultAgyAcpSpawn(process.execPath, ["-e", script], { cwd: ws, env: { ...process.env } });
        child.stdout?.resume();
        child.stderr?.resume();
        const deadline = Date.now() + 5_000;
        let grandchildPid: number | undefined;
        while (Date.now() < deadline) {
          try {
            const raw = readFileSync(pidFile, "utf8").trim();
            if (/^\d+$/.test(raw)) {
              grandchildPid = Number(raw);
              break;
            }
          } catch { /* wait for pidFile */ }
          await new Promise(r => setTimeout(r, 25));
        }
        if (!grandchildPid) throw new Error("Grandchild PID was not written in time");
        if (leaderExitsEarly) {
          await new Promise<void>(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("close", () => resolve());
          });
        }
        return { child, grandchildPid };
      };

      const isPidRunning = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return (err as NodeJS.ErrnoException | null)?.code !== "ESRCH";
        }
      };

      // Case 1: Live leader -> real taskkill /T /F kills both leader and grandchild; workspace unlocked.
      const { child: liveChild, grandchildPid: liveGcPid } = await spawnLeaderWithGrandchild(false);
      try {
        const { reapProcessTree } = await import("../../src/adapters/agy-acp/process");
        await reapProcessTree(liveChild, { graceMs: 0, reapTimeoutMs: 5_000, platform: "win32" });
        expect(isPidRunning(liveGcPid)).toBe(false);
      } finally {
        try { process.kill(liveGcPid, "SIGKILL"); } catch { /* ignore */ }
      }

      // Case 2: Leader exits while grandchild survives -> reapProcessTree rejects, workspace stays locked.
      const pidFile2 = join(root, "gc-early.pid");
      let earlyGcPid: number | undefined;
      try {
        const { defaultAgyAcpSpawn } = await import("../../src/adapters/agy-acp/process");
        const { workspace: tempWs } = createFakeTempWorkspace(root);
        const earlyScript = [
          `const { spawn } = require("node:child_process");`,
          `const fs = require("node:fs");`,
          `const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });`,
          `fs.writeFileSync(${JSON.stringify(pidFile2)}, String(gc.pid), "utf8");`,
          `gc.unref();`,
          `process.stdin.once("data", () => { setTimeout(() => process.exit(0), 30); });`,
        ].join(" ");
        const res = await runAgyDelegatedTask(
          { task: "Windows early-exit surviving grandchild", workspace: ws },
          { config: cfg, configDir },
          {
            resolveBinary: () => process.execPath,
            probeVersion: async () => ({ ok: true, version: "1.5.28" }),
            createTempWorkspace: async () => tempWs,
            spawn: (() => defaultAgyAcpSpawn(process.execPath, ["-e", earlyScript], { cwd: ws, env: { ...process.env } })) as AgyAcpSpawn,
            runGit: async () => null,
          },
        );
        try {
          const raw = readFileSync(pidFile2, "utf8").trim();
          if (/^\d+$/.test(raw)) earlyGcPid = Number(raw);
        } catch { /* ignore */ }
        expect(res.status).toBe("failed");
        expect(res.diagnostics.cleanupUnconfirmed).toBe(true);
        const blocked = await runAgyDelegatedTask(
          { task: "Blocked after Windows unverified exit", workspace: ws },
          { config: cfg, configDir },
        );
        expect(blocked.status).toBe("busy");
        expect(blocked.diagnostics.code).toBe("workspace_busy");
      } finally {
        if (earlyGcPid) {
          try { process.kill(earlyGcPid, "SIGKILL"); } catch { /* ignore */ }
        }
        clearUnconfirmedDelegationLocks(configDir);
      }
    }, 20_000);
  }

  test("handles exact HEAD ref checks, unborn-to-multi-commit, commit-to-unborn, and SHA-256 repositories", async () => {
    const root = makeTempDir("agy-git-transitions-");

    // 1. Descendant ref refs/heads/demo/nested must NOT mark unborn refs/heads/demo as unavailable
    const nestedSnap = await captureGitWorkspaceSnapshot(
      "/virtual/repo",
      async (_dir, args) => {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return "/virtual/repo\n";
        if (args[0] === "rev-parse" && args[1] === "--verify") return null;
        if (args[0] === "symbolic-ref") return "refs/heads/demo\n";
        if (args[0] === "for-each-ref") return "refs/heads/demo/nested\n";
        return "";
      },
      { platform: "linux" },
    );
    expect(nestedSnap?.headState).toBe("unborn");
    expect(nestedSnap?.incomplete).toBe(false);

    // 2. Unborn -> 2 commits + Commit -> unborn in both SHA-1 and SHA-256 repositories
    for (const objectFormat of ["sha1", "sha256"] as const) {
      const repo = join(root, `repo-${objectFormat}`);
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", `--object-format=${objectFormat}`], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });

      const unbornBefore = await captureGitWorkspaceSnapshot(repo);
      expect(unbornBefore?.headState).toBe("unborn");

      writeFileSync(join(repo, "first.ts"), "export const first = 1;\n");
      execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "c1"], { cwd: repo, stdio: "ignore" });

      writeFileSync(join(repo, "second.ts"), "export const second = 2;\n");
      execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "c2"], { cwd: repo, stdio: "ignore" });

      const twoCommitsAfter = await captureGitWorkspaceSnapshot(repo);
      expect(twoCommitsAfter?.headState).toBe("commit");
      const multiCommitDiff = await diffGitWorkspaceSnapshots(unbornBefore, twoCommitsAfter);
      expect(multiCommitDiff.headChanged).toBe(true);
      expect(multiCommitDiff.changedFilesStatus).toBe("observed");
      expect(multiCommitDiff.snapshotTruncated).toBe(false);
      expect(multiCommitDiff.changedFiles).toEqual(["first.ts", "second.ts"]);

      // Commit -> unborn (switch --orphan clears index & tracked files)
      execFileSync("git", ["switch", "--orphan", "empty-branch"], { cwd: repo, stdio: "ignore" });
      const unbornAfter = await captureGitWorkspaceSnapshot(repo);
      expect(unbornAfter?.headState).toBe("unborn");
      const commitToUnbornDiff = await diffGitWorkspaceSnapshots(twoCommitsAfter, unbornAfter);
      expect(commitToUnbornDiff.headChanged).toBe(true);
      expect(commitToUnbornDiff.changedFilesStatus).toBe("observed");
      expect(commitToUnbornDiff.changedFiles).toEqual(["first.ts", "second.ts"]);
    }

    // 3. Index-only executable bit change (core.filemode=false + staged file + update-index --chmod=+x)
    const modeRepo = join(root, "repo-index-mode");
    mkdirSync(modeRepo, { recursive: true });
    for (const args of [["init"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"], ["config", "core.filemode", "false"]]) {
      execFileSync("git", args, { cwd: modeRepo, stdio: "ignore" });
    }
    writeFileSync(join(modeRepo, "script.sh"), "#!/bin/sh\necho 1\n");
    execFileSync("git", ["add", "script.sh"], { cwd: modeRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: modeRepo, stdio: "ignore" });
    writeFileSync(join(modeRepo, "script.sh"), "#!/bin/sh\necho 2\n");
    execFileSync("git", ["add", "script.sh"], { cwd: modeRepo, stdio: "ignore" });
    const modeBefore = await captureGitWorkspaceSnapshot(modeRepo);
    execFileSync("git", ["update-index", "--chmod=+x", "script.sh"], { cwd: modeRepo, stdio: "ignore" });
    const modeDiff = await diffGitWorkspaceSnapshots(modeBefore, await captureGitWorkspaceSnapshot(modeRepo));
    expect(modeDiff.changedFilesStatus).toBe("observed");
    expect(modeDiff.changedFiles).toContain("script.sh");

    // 4. Dirty DIR/submodule entry marks snapshot incomplete so diff does not report observed complete.
    const dirSnap = join(root, "dir-snap");
    mkdirSync(join(dirSnap, "sub"), { recursive: true });
    const stubDirGit = (statusLine: string) => async (_d: string, args: readonly string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${dirSnap}\n`;
      if (args[0] === "rev-parse" && args[1] === "--verify") return "1111111111111111111111111111111111111111\n";
      return args[0] === "status" ? statusLine : "";
    };
    const dirBefore = await captureGitWorkspaceSnapshot(dirSnap, stubDirGit(" M sub/\0"));
    expect(dirBefore?.incomplete).toBe(true);
    const dirDiff = await diffGitWorkspaceSnapshots(dirBefore, dirBefore);
    expect(dirDiff.snapshotTruncated).toBe(true);
    expect(dirDiff.changedFilesStatus).toBe("unavailable");
    const [dirKey, dirEntry] = [...dirBefore!.entries.entries()][0]!;
    const dirUnhashed = await diffGitWorkspaceSnapshots(dirBefore, { ...dirBefore!, truncated: true, entries: new Map([[dirKey, { ...dirEntry, worktreeDigest: "UNHASHED" }]]) });
    expect(dirUnhashed.changedFiles).toEqual([]);
    rmSync(join(dirSnap, "sub"), { recursive: true, force: true });
    writeFileSync(join(dirSnap, "sub"), "file\n", "utf8");
    const dirToFile = await diffGitWorkspaceSnapshots(dirBefore, await captureGitWorkspaceSnapshot(dirSnap, stubDirGit(" M sub\0")));
    expect(dirToFile.snapshotTruncated).toBe(true);
    expect(dirToFile.changedFiles).toContain("sub");

    // 5. Multibyte UTF-8 prompt > MAX_ACP_PROMPT_BYTES and model drift on set_thought are both rejected.
    const cfgDir = join(root, "acp-guards-cfg");
    const guardWs = join(root, "acp-guards-ws");
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(guardWs, { recursive: true });
    const guardCfg = resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [guardWs], executionMode: "auto" }, cfgDir);
    const bigChild = new FakeAgyChild();
    attachScriptedAcp(bigChild, () => {});
    const bigRes = await runAgyDelegatedTask({ task: "한".repeat(61_000), workspace: guardWs }, { config: guardCfg, configDir: cfgDir }, createRunnerDeps(root, bigChild));
    expect(bigRes.status).toBe("invalid_request");
    expect(bigRes.diagnostics.code).toBe("agy_prompt_too_large");

    const driftChild = new FakeAgyChild();
    driftChild.stdin.setEncoding("utf8");
    driftChild.stdin.on("data", chunk => {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const f = JSON.parse(line) as { id?: number; method?: string; params?: { configId?: string; value?: string } };
        if (f.method === "initialize") driftChild.emitFrame({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1 } });
        else if (f.method === "session/new") driftChild.emitFrame({ jsonrpc: "2.0", id: f.id, result: { sessionId: "s-drift", configOptions: DEFAULT_CONFIG_OPTIONS } });
        else if (f.method === "session/set_config_option" && f.params?.configId === "mode") {
          const opts = structuredClone(DEFAULT_CONFIG_OPTIONS);
          opts[2]!.currentValue = f.params.value!;
          driftChild.emitFrame({ jsonrpc: "2.0", id: f.id, result: { configOptions: opts } });
        } else if (f.method === "session/set_config_option" && f.params?.configId === "thought_level") {
          const opts = structuredClone(DEFAULT_CONFIG_OPTIONS);
          opts[2]!.currentValue = "auto";
          opts[1]!.currentValue = f.params.value!;
          opts[0]!.currentValue = "gemini-3.8-flash"; // silently drifted away from requested gemini-4-neon
          driftChild.emitFrame({ jsonrpc: "2.0", id: f.id, result: { configOptions: opts } });
        }
      }
    });
    const driftRes = await runAgyDelegatedTask({ task: "Model drift check", workspace: guardWs, model: "gemini-4-neon", reasoningEffort: "high" }, { config: guardCfg, configDir: cfgDir }, createRunnerDeps(root, driftChild));
    expect(driftRes.status).toBe("failed");
    expect(driftRes.diagnostics.code).toBe("agy_model_unconfirmed");
  });
});
