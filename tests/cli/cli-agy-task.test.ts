import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { parseAgyTaskArgs, runAgyTaskCommand } from "../../src/cli/agy-task-command";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { registerTaskDelegationComboMcpTool } from "../../src/task-delegation-combo/mcp-tool";
import { selectAgyTargetWithJev } from "../../src/task-delegation-combo/jev-selector";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ocx agy-task CLI and MCP server", () => {
  test("MCP closeSession skips a busy turn and closes the requested retained session afterward", async () => {
    const workspace = makeTempDir("ocx-busy-mcp-");
    const config = {
      ...getDefaultConfig(),
      agyDelegation: { enabled: true, allowedWorkspaces: [workspace] },
      taskDelegationCombos: { default: {
        gptTargets: [{ provider: "openai", model: "gpt-6-luna" }],
        agyTargets: [{ model: "gemini-3.8-flash" }],
      } },
    };
    const closed: string[] = [];
    let invoke!: (input: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<{ isError: boolean }>;
    let status: "busy" | "completed" | "failed" = "busy";
    registerTaskDelegationComboMcpTool({
      server: { registerTool: (_name: string, _opts: unknown, call: typeof invoke) => { invoke = call; } } as never,
      sessionPool: {
        hasSession: () => true,
        runTurn: async () => ({ ...(status === "busy" ? { sessionId: "same" } : { sessionReused: true }), status, diagnostics: {} }),
        closeSession: async (id: string) => closed.push(id),
      } as never,
      controller: new AbortController(), pending: new Set(), readFullConfig: () => ({ ok: true, config }),
    });
    const input = { task: "Continue", workspace, sessionId: "same", closeSession: true };
    const extra = { signal: new AbortController().signal };
    expect((await invoke(input, extra)).isError).toBe(true);
    expect(closed).toEqual([]);
    status = "completed";
    expect((await invoke(input, extra)).isError).toBe(false);
    expect(closed).toEqual(["same"]);
    status = "failed";
    expect((await invoke(input, extra)).isError).toBe(true);
    expect(closed).toEqual(["same", "same"]);
  });

  test.each(["unknown", "antigravity-acp/gemini-3.8-flash"])("JEV cannot escape the chosen effort ladder for %s", async targetKey => {
    const selected = await selectAgyTargetWithJev({
      config: getDefaultConfig(),
      combo: { decisionQuotaSignals: false, gptTargets: [], agyTargets: [{ model: "gemini-3.8-flash", reasoningEfforts: ["low"] }] },
      request: { workspace: "workspace", task: "inspect" },
      resolveDecision: async () => ({ targetKey, effort: "high", gate: "apply", latencyMs: 1, backend: "typesafe" }),
    });
    expect(selected.reasoningEffort).toBe("low");
    expect(selected.decision).toMatchObject({ targetKey: "antigravity-acp/gemini-3.8-flash", effort: "low" });
  });

  test("JEV can distinguish two rows with the same model and different effort ladders", async () => {
    let duplicateKeys: string[] = [];
    const selected = await selectAgyTargetWithJev({
      config: getDefaultConfig(),
      combo: { decisionQuotaSignals: false, gptTargets: [], agyTargets: [
        { model: "claude-example", reasoningEfforts: ["low"] },
        { model: "claude-example", reasoningEfforts: ["high"] },
      ] },
      request: { task: "Choose the high-effort row", workspace: "workspace" },
      resolveDecision: async options => {
        duplicateKeys = options.candidates.map(candidate => candidate.key);
        return { ...options.fallback, targetKey: options.candidates[1]!.key, effort: "high", gate: "apply", latencyMs: 1, backend: "typesafe" };
      },
    });
    expect(new Set(duplicateKeys).size).toBe(2);
    expect(selected).toMatchObject({ model: "claude-example", reasoningEffort: "high" });
  });

  test("the one-shot JEV default is bounded by the remaining task budget", async () => {
    const budgets: Array<number | undefined> = [];
    for (const timeoutMs of [120_000, 900]) {
      await selectAgyTargetWithJev({
        config: getDefaultConfig(),
        combo: { decisionQuotaSignals: false, gptTargets: [], agyTargets: [{ model: "gemini-3.8-flash" }] },
        request: { workspace: "workspace", task: "inspect" },
        timeoutMs,
        resolveDecision: async options => {
          budgets.push(options.timeoutMs);
          return { ...options.fallback, gate: "apply", latencyMs: 1, backend: "typesafe" };
        },
      });
    }
    expect(budgets).toEqual([4_000, 900]);
  });

  test("SIGHUP cancels the task and awaits cleanup before returning", async () => {
    const root = makeTempDir("ocx-hangup-");
    const previous = process.listeners("SIGHUP");
    const cleanup = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    const command = runAgyTaskCommand(["run", "--json", "--workspace", root, "--task", "Check"], {
      configDir: root,
      readConfig: () => ({ config: { agyDelegation: { enabled: true, allowedWorkspaces: [root] } }, source: "file" }) as never,
      runTask: async (_req, opts) => {
        const hangup = process.listeners("SIGHUP").find(listener => !previous.includes(listener));
        expect(hangup).toBeDefined();
        hangup!.call(process, "SIGHUP");
        expect(opts.signal?.aborted).toBe(true);
        interrupted.resolve();
        await cleanup.promise;
        return { status: "cancelled" } as never;
      },
      stdout: () => {},
    });
    await interrupted.promise;
    try {
      expect(await Promise.race([command, Bun.sleep(0).then(() => "pending")])).toBe("pending");
    } finally {
      cleanup.resolve();
    }
    expect(await command).toBe(129);
    expect(process.listeners("SIGHUP")).toEqual(previous);
  });

  test("parses subcommands strictly and rejects --agy-bin on run", () => {
    expect(parseAgyTaskArgs(["status", "--json"])).toEqual({ subcommand: "status", json: true });
    expect(parseAgyTaskArgs(["enable", "--workspace", "/tmp/repo", "--mode", "accept-edits"])).toEqual({
      subcommand: "enable",
      workspaces: ["/tmp/repo"],
      executionMode: "accept-edits",
      json: false,
    });
    expect(parseAgyTaskArgs(["enable", "--workspace", "/tmp/repo", "--mode", "bogus"])).toBeNull();
    expect(parseAgyTaskArgs(["run", "--workspace", "/tmp/repo", "--task", "fix", "--agy-bin", "/tmp/agy"])).toBeNull();
    expect(parseAgyTaskArgs(["run", "--workspace", "relative/dir", "--task", "fix"])).toBeNull();
    expect(parseAgyTaskArgs(["mcp", "--allow-workspace", "relative/dir"])).toBeNull();
  });

  test("rejects model and effort overrides when a task delegation combo is selected", () => {
    const base = ["run", "--workspace", "/tmp/repo", "--task", "fix"];
    expect(parseAgyTaskArgs([...base, "--combo", "default"])?.subcommand).toBe("run");
    for (const overrides of [
      ["--model", "gpt-6"],
      ["--effort", "high"],
      ["--model", "gpt-6", "--effort", "high"],
    ]) {
      expect(parseAgyTaskArgs([...base, "--combo", "default", ...overrides])).toBeNull();
      expect(parseAgyTaskArgs([...base, ...overrides, "--combo", "default"])).toBeNull();
    }
  });

  test("refuses enable/disable/config when agent-driven environment markers are set", async () => {
    const root = makeTempDir("ocx-agy-cli-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });

    let saved = false;
    const out: string[] = [];
    const code = await runAgyTaskCommand(
      ["enable", "--workspace", ws, "--json"],
      {
        env: { CODEX_THREAD_ID: "thread-123" },
        configDir: join(root, "home"),
        saveConfig: () => { saved = true; },
        stdout: text => out.push(text),
      },
    );

    expect(code).toBe(1);
    expect(saved).toBe(false);
    const payload = JSON.parse(out.join("\n")) as { ok: boolean; error: string; markers: string[] };
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("agent_consent_required");
    expect(payload.markers).toContain("CODEX_THREAD_ID");
  });

  test("declines overlapping workspace enrollment without saving a partial list", async () => {
    const root = makeTempDir("ocx-agy-scope-");
    const configDir = join(root, "state");
    const project = join(root, "project");
    mkdirSync(configDir);
    mkdirSync(project);
    let writes = 0;
    const output: string[] = [];
    const status = await runAgyTaskCommand(["enable", "--workspace", project, "--workspace", root, "--json"], {
      env: {}, configDir,
      readConfig: () => ({ config: { port: 10100, defaultProvider: "openai", providers: {} }, source: "file", error: null }),
      saveConfig: () => { writes++; }, stdout: line => output.push(line),
    });
    expect(status).toBe(1);
    expect(JSON.parse(output.join("\n"))).toMatchObject({ ok: false, error: "invalid_configuration" });
    expect(writes).toBe(0);
  });

  test("allows human terminal enable/config/disable and reports status with Codex MCP snippet", async () => {
    const root = makeTempDir("ocx-agy-human-");
    const configDir = join(root, "home");
    const ws = join(root, "repo");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ws, { recursive: true });

    let storedConfig: Record<string, unknown> = { port: 10100, defaultProvider: "openai", providers: {} };
    const readConfig = () => ({ config: storedConfig as never, source: "file" as const, error: null });
    const saveConfig = (next: unknown) => { storedConfig = next as Record<string, unknown>; };

    const enableOut: string[] = [];
    const enableCode = await runAgyTaskCommand(
      ["enable", "--workspace", ws, "--timeout-ms", "120000", "--max-concurrent", "2", "--mode", "accept-edits", "--json"],
      { env: {}, configDir, readConfig, saveConfig, stdout: t => enableOut.push(t) },
    );
    expect(enableCode).toBe(0);
    const enabledPayload = JSON.parse(enableOut.join("\n")) as { ok: boolean; agyDelegation: { enabled: boolean; allowedWorkspaces: string[]; executionMode: string } };
    expect(enabledPayload.ok).toBe(true);
    expect(enabledPayload.agyDelegation.enabled).toBe(true);
    expect(enabledPayload.agyDelegation.allowedWorkspaces.length).toBe(1);
    expect(enabledPayload.agyDelegation.executionMode).toBe("accept-edits");

    const statusOut: string[] = [];
    const statusCode = await runAgyTaskCommand(
      ["status", "--json"],
      { env: {}, configDir, readConfig, stdout: t => statusOut.push(t) },
    );
    expect(statusCode).toBe(0);
    const statusPayload = JSON.parse(statusOut.join("\n")) as { enabled: boolean; executionMode: string; codexMcpConfig: { command: string; args: string[] } };
    expect(statusPayload.enabled).toBe(true);
    expect(statusPayload.executionMode).toBe("accept-edits");
    expect(statusPayload.codexMcpConfig.command).toBe("ocx");
    expect(statusPayload.codexMcpConfig.args).toEqual(["agy-task", "mcp"]);

    const disableCode = await runAgyTaskCommand(
      ["disable", "--json"],
      { env: {}, configDir, readConfig, saveConfig, stdout: () => {} },
    );
    expect(disableCode).toBe(0);
    expect((storedConfig.agyDelegation as { enabled?: boolean }).enabled).toBe(false);
  });

  test("refuses to disable AGY delegation while ACP subagent fallback selectors remain", async () => {
    const ws = makeTempDir("ocx-agy-disable-fallback-");
    let storedConfig: Record<string, unknown> = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", models: ["gpt-6-luna"] },
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] },
      },
      agyDelegation: { enabled: true, allowedWorkspaces: [ws] },
      subagentModelFallback: ["antigravity-acp/gemini-3.8-flash"],
    };
    let saves = 0;
    const output: string[] = [];
    const code = await runAgyTaskCommand(["disable", "--json"], {
      env: {},
      configDir: ws,
      readConfig: () => ({ config: storedConfig as never, source: "file", error: null }),
      saveConfig: next => { saves++; storedConfig = next as Record<string, unknown>; },
      stdout: line => output.push(line),
    });
    expect(code).toBe(1);
    expect(JSON.parse(output.join("\n"))).toMatchObject({ ok: false, error: "invalid_configuration" });
    expect((storedConfig.agyDelegation as { enabled?: boolean }).enabled).toBe(true);
    expect(saves).toBe(0);
  });

  test("serves delegate_antigravity_task over MCP and returns structured results", async () => {
    const root = makeTempDir("ocx-agy-mcp-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });

    let called = 0;
    let receivedSession: { sessionId?: string; closeSession?: boolean } | undefined;
    const host = createAgyDelegationMcpServer(
      { configDir: join(root, "home") },
      {
        readConfig: () => resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] }),
        runTask: async req => {
          called++;
          receivedSession = { sessionId: req.sessionId, closeSession: req.closeSession };
          return {
            status: "completed",
            summary: `Completed: ${req.task}`,
            sessionId: "sess-mcp-result",
            changedFiles: ["src/index.ts"],
            observed: {
              gitRepo: true,
              changedFiles: ["src/index.ts"],
              changedFilesStatus: "observed",
              headChanged: false,
              snapshotTruncated: false,
              attribution: "workspace_delta_not_process_isolated",
              toolCallsObserved: 2,
              permissionRefusals: 0,
              verificationExecutedByOpenCodex: false,
            },
            completion: {
              protocolCompleted: true,
              stopReason: "end_turn",
              agentReportedOutcome: "claimed_complete",
              permissionRefused: false,
              partialExecution: false,
              independentlyVerified: false,
            },
            agentReported: {
              summary: `Completed: ${req.task}`,
              changedFiles: ["src/index.ts"],
              verificationClaims: ["bun test: 1 passed"],
            },
            diagnostics: { code: "ok", message: "Antigravity completed the delegated task.", outputTruncated: false },
            durationMs: 42,
          };
        },
      },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "codex-test", version: "1.0.0" });
    await Promise.all([
      host.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const tools = await client.listTools();
    expect(tools.tools.some(t => t.name === "delegate_antigravity_task")).toBe(true);
    expect(called).toBe(0);

    const callRes = await client.callTool({
      name: "delegate_antigravity_task",
      arguments: { task: "Fix parser bug", workspace: ws, sessionId: "sess-mcp-existing", closeSession: true },
    });
    expect(called).toBe(1);
    expect(receivedSession).toEqual({ sessionId: "sess-mcp-existing", closeSession: true });
    expect(callRes.isError).toBe(false);
    const content = callRes.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0]!.text) as { status: string; changedFiles: string[]; sessionId?: string };
    expect(parsed.status).toBe("completed");
    expect(parsed.changedFiles).toEqual(["src/index.ts"]);
    expect(parsed.sessionId).toBe("sess-mcp-result");

    await client.close();
    host.stop();
    await host.waitForPending();
    await host.server.close();
  });

  test("keeps injected MCP progress notifications when the runner only reports progress", async () => {
    const root = makeTempDir("ocx-agy-mcp-progress-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const host = createAgyDelegationMcpServer(
      { configDir: join(root, "home") },
      {
        readConfig: () => resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [ws] }),
        runTask: async (_req, opts) => {
          opts.onProgress?.({ phase: "running", toolCallsObserved: 2 });
          return {
            status: "completed",
            summary: "done",
            changedFiles: [],
            observed: { gitRepo: true, changedFiles: [], changedFilesStatus: "observed", headChanged: false, snapshotTruncated: false, attribution: "workspace_delta_not_process_isolated", toolCallsObserved: 2, permissionRefusals: 0, verificationExecutedByOpenCodex: false },
            completion: { protocolCompleted: true, agentReportedOutcome: "claimed_complete", permissionRefused: false, partialExecution: false, independentlyVerified: false },
            agentReported: { summary: "done", changedFiles: [], verificationClaims: [] },
            diagnostics: { code: "ok", message: "done", outputTruncated: false },
            durationMs: 1,
          };
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "progress-test-client", version: "1.0.0" });
    const progress: Array<{ progress: number; message?: string }> = [];
    client.setNotificationHandler(ProgressNotificationSchema, notification => {
      progress.push(notification.params);
    });
    await Promise.all([host.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({
        name: "delegate_antigravity_task",
        arguments: { task: "Check", workspace: ws },
        _meta: { progressToken: "injected-progress" },
      });
      expect(progress).toHaveLength(1);
      expect(progress[0]?.message).toContain("running");
    } finally {
      host.stop();
      await host.waitForPending();
      await client.close();
      await host.server.close();
    }
  });

  test("rejects fallback config on run/status, handles ConfigWritePublishedError, rejects oversized stdin, and wires signal/warnings", async () => {
    const root = makeTempDir("ocx-agy-cli-hardening-");
    const ws = join(root, "ws");
    const configDir = join(root, "home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const out: string[] = [];
    const err: string[] = [];
    const fallbackDiag = {
      config: { port: 10100, defaultProvider: "openai", providers: {}, agyDelegation: { enabled: true, allowedWorkspaces: [ws] } },
      source: "fallback" as const,
      path: join(root, "config.json"),
      error: "Invalid routing profile",
    };

    const statusCode = await runAgyTaskCommand(["status", "--json"], {
      configDir,
      readConfig: () => fallbackDiag as never,
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(statusCode).toBe(1);
    expect(JSON.parse(out[0]!) as { configUnavailable?: boolean; enabled: boolean }).toMatchObject({
      configUnavailable: true,
      enabled: false,
    });

    out.length = 0;
    const runFallbackCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task", "Check", "--json"], {
      configDir,
      readConfig: () => fallbackDiag as never,
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(runFallbackCode).toBe(1);
    expect((JSON.parse(out[0]!) as { diagnostics: { code: string } }).diagnostics.code).toBe("config_unavailable");

    const { ConfigWritePublishedError } = await import("../../src/config/persist-unlocked");
    out.length = 0;
    const pubErrCode = await runAgyTaskCommand(["enable", "--workspace", ws, "--json"], {
      configDir,
      env: {},
      readConfig: () => ({ config: { port: 10100, defaultProvider: "openai", providers: {} }, source: "file", path: join(root, "c.json"), error: null }) as never,
      saveConfig: () => { throw new ConfigWritePublishedError("Registry refresh failed"); },
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(pubErrCode).toBe(1);
    expect(JSON.parse(out[0]!) as { error: string; published?: boolean }).toMatchObject({
      error: "config_write_published_incomplete",
      published: true,
    });

    err.length = 0;
    const bigStdinCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task-stdin"], {
      configDir,
      readStdin: async () => "x".repeat(70_000),
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(bigStdinCode).toBe(64);
    expect(err.join("\n")).toContain("65536");

    out.length = 0;
    let sawSignal = false;
    const warnCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task", "Check"], {
      configDir,
      readConfig: () => ({ config: { port: 10100, defaultProvider: "openai", providers: {}, agyDelegation: { enabled: true, allowedWorkspaces: [ws] } }, source: "file", path: join(root, "c.json"), error: null }) as never,
      runTask: async (_req, opts) => {
        sawSignal = opts.signal instanceof AbortSignal;
        return {
          status: "completed",
          summary: "Done",
          changedFiles: [],
          observed: {
            gitRepo: false,
            changedFiles: [],
            changedFilesStatus: "unavailable",
            headChanged: false,
            snapshotTruncated: false,
            attribution: "workspace_delta_not_process_isolated",
            toolCallsObserved: 0,
            permissionRefusals: 0,
            verificationExecutedByOpenCodex: false,
          },
          completion: {
            protocolCompleted: true,
            stopReason: "end_turn",
            agentReportedOutcome: "claimed_complete",
            permissionRefused: false,
            partialExecution: false,
            independentlyVerified: false,
          },
          agentReported: { summary: "Done", changedFiles: [], verificationClaims: [] },
          diagnostics: { code: "acp_end_turn", message: "Done", outputTruncated: false },
          durationMs: 10,
        };
      },
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(warnCode).toBe(0);
    expect(sawSignal).toBe(true);
    expect(out.join("\n")).toContain("Observed changed files: unavailable");

    // status skips binary discovery and config refuses unrelated edits when invalidBinaryPath is present
    out.length = 0;
    const badBinDiag = {
      config: { port: 10100, defaultProvider: "openai", providers: {}, agyDelegation: { enabled: true, binaryPath: "relative/agy", allowedWorkspaces: [ws] } },
      source: "file" as const,
      path: join(root, "c.json"),
      error: null,
    };
    const badBinStatus = await runAgyTaskCommand(["status", "--json"], {
      configDir,
      env: { OPENCODEX_AGY_BIN: process.execPath },
      readConfig: () => badBinDiag as never,
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(badBinStatus).toBe(0);
    expect(JSON.parse(out[0]!) as { invalidBinaryPath?: boolean; resolvedBinary: string | null }).toMatchObject({
      invalidBinaryPath: true,
      resolvedBinary: null,
    });

    out.length = 0;
    let saveCalls = 0;
    const unrelatedEditCode = await runAgyTaskCommand(["config", "--timeout-ms", "120000", "--json"], {
      configDir,
      env: {},
      readConfig: () => badBinDiag as never,
      saveConfig: () => {
        saveCalls++;
        throw new Error("should not save");
      },
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(unrelatedEditCode).toBe(1);
    expect(saveCalls).toBe(0);
    expect((JSON.parse(out[0]!) as { error: string }).error).toBe("invalid_configuration");

    out.length = 0;
    let savedCleared: unknown;
    const clearBinCode = await runAgyTaskCommand(["config", "--agy-bin", "-", "--json"], {
      configDir,
      env: {},
      readConfig: () => badBinDiag as never,
      saveConfig: cfg => { savedCleared = cfg.agyDelegation; },
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });
    expect(clearBinCode).toBe(0);
    expect((savedCleared as { binaryPath?: string }).binaryPath).toBeUndefined();
  });

  test("returns config_write_published_incomplete when delegation lock reset fails on enable", async () => {
    const root = makeTempDir("agy-task-cli-lockfail-");
    const configDir = join(root, "config");
    const ws = join(root, "ws");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ws, { recursive: true });

    const lockDir = join(configDir, "agy-delegation-locks");
    const lockStatePath = join(lockDir, "active.json");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(lockStatePath, "{corrupt-lock-json", "utf8");

    const out: string[] = [];
    const err: string[] = [];
    let savedEnabled = false;
    const code = await runAgyTaskCommand(["enable", "--workspace", ws, "--json"], {
      configDir,
      env: {},
      readConfig: () => ({
        config: { port: 10100, defaultProvider: "openai", providers: {} },
        source: "default",
        path: join(root, "opencodex.json"),
        error: null,
      }),
      saveConfig: cfg => {
        savedEnabled = cfg.agyDelegation?.enabled === true;
      },
      stdout: line => out.push(line),
      stderr: line => err.push(line),
    });

    expect(code).toBe(1);
    expect(savedEnabled).toBe(true);
    expect(readFileSync(lockStatePath, "utf8")).toBe("{corrupt-lock-json");
    const parsed = JSON.parse(out[0]!) as { ok: boolean; error: string; published: boolean; message: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("config_write_published_incomplete");
    expect(parsed.published).toBe(true);
    expect(parsed.message).toContain("delegation locks could not be reset");
  });

  test("reports lockReset retention when external live owner holds child_launched and clears dead/unconfirmed entries", async () => {
    const root = makeTempDir("agy-task-cli-lockreset-");
    const configDir = join(root, "config");
    const ws = join(root, "ws");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ws, { recursive: true });

    const lockDir = join(configDir, "agy-delegation-locks");
    const lockStatePath = join(lockDir, "active.json");
    mkdirSync(lockDir, { recursive: true });

    // Spawn a real live external process so isPidAlive returns true for its PID
    const { spawn } = await import("node:child_process");
    const extProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore", windowsHide: true });
    try {
      const extPid = extProc.pid!;
      writeFileSync(
        lockStatePath,
        JSON.stringify({
          resetEpoch: 0,
          entries: [
            { id: "live-ext", pid: extPid, startedAt: Date.now(), workspacePath: ws, status: "child_launched" },
            { id: "dead-ext", pid: 99999999, startedAt: Date.now() - 10_000, workspacePath: ws, status: "child_launched" },
            { id: "tainted", pid: 99999999, startedAt: Date.now() - 20_000, workspacePath: ws, status: "unconfirmed_cleanup" },
          ],
        }),
        "utf8",
      );

      const outText: string[] = [];
      const codeText = await runAgyTaskCommand(["enable", "--workspace", ws], {
        configDir,
        env: {},
        readConfig: () => ({
          config: { port: 10100, defaultProvider: "openai", providers: {} },
          source: "default",
          path: join(root, "opencodex.json"),
          error: null,
        }),
        saveConfig: () => {},
        stdout: line => outText.push(line),
      });
      expect(codeText).toBe(0);
      expect(outText.join("\n")).toContain("1 live owner delegation lock(s) were retained");

      const outJson: string[] = [];
      const codeJson = await runAgyTaskCommand(["disable", "--json"], {
        configDir,
        env: {},
        readConfig: () => ({
          config: { port: 10100, defaultProvider: "openai", providers: {}, agyDelegation: { enabled: true, allowedWorkspaces: [ws] } },
          source: "file",
          path: join(root, "opencodex.json"),
          error: null,
        }),
        saveConfig: () => {},
        stdout: line => outJson.push(line),
      });
      expect(codeJson).toBe(0);
      const parsed = JSON.parse(outJson[0]!) as {
        ok: boolean;
        lockReset: { clearedCount: number; retainedActiveCount: number; resetEpoch: number };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.lockReset.retainedActiveCount).toBe(1);
      expect(parsed.lockReset.clearedCount).toBe(0);
      expect(parsed.lockReset.resetEpoch).toBe(2);
    } finally {
      try { extProc.kill("SIGKILL"); } catch { /* ignore */ }
    }
  });

  test("blocks agyDelegation modification via ocx config set/unset and preserves persisted agyDelegation on import", async () => {
    const root = makeTempDir("agy-config-consent-guard-");
    const configDir = join(root, "home");
    const ws = join(root, "ws");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ws, { recursive: true });

    const { handleConfigCommand } = await import("../../src/cli/config-command");
    const { saveConfig } = await import("../../src/config");
    const prevHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = configDir;
    try {
      const validProviders = {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
      };
      saveConfig({
        port: 10100,
        defaultProvider: "openai",
        providers: validProviders as never,
        agyDelegation: { enabled: false, allowedWorkspaces: [ws], executionMode: "default" },
      });

      const setExit = await handleConfigCommand(["set", "agyDelegation.enabled", "true"]);
      expect(setExit).toBe(2);
      const unsetExit = await handleConfigCommand(["unset", "agyDelegation"]);
      expect(unsetExit).toBe(2);

      const importPath = join(root, "import.json");
      writeFileSync(
        importPath,
        JSON.stringify({
          port: 10100,
          defaultProvider: "openai",
          providers: validProviders,
          agyDelegation: { enabled: true, allowedWorkspaces: [ws], executionMode: "auto" },
        }),
        "utf8",
      );
      const importExit = await handleConfigCommand(["import", importPath, "--yes"]);
      expect(importExit).toBe(0);

      const { readConfigDiagnostics } = await import("../../src/config/diagnostics");
      const after = readConfigDiagnostics({ passive: true });
      expect(after.config.agyDelegation?.enabled).toBe(false);
      expect(after.config.agyDelegation?.executionMode).toBe("default");

      // Importing a config with agyDelegation when persisted config has none must not introduce agyDelegation.
      saveConfig({ port: 10100, defaultProvider: "openai", providers: validProviders as never });
      const importWithoutPersisted = await handleConfigCommand(["import", importPath, "--yes"]);
      expect(importWithoutPersisted).toBe(0);
      expect(readConfigDiagnostics({ passive: true }).config.agyDelegation).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
    }
  });

  test("rejects agent-driven mcp --allow-workspace and --agy-bin overrides while allowing plain mcp", async () => {
    const root = makeTempDir("agy-mcp-consent-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    let served = 0;
    const baseDeps = {
      configDir: root,
      env: { OPENCODEX_HOME: root, CODEX_THREAD_ID: "thread-1" },
      serveMcp: async () => { served += 1; },
      stdout: () => {},
      stderr: () => {},
    };
    expect(await runAgyTaskCommand(["mcp", "--allow-workspace", ws], baseDeps)).toBe(1);
    expect(await runAgyTaskCommand(["mcp", "--agy-bin", join(root, "agy")], baseDeps)).toBe(1);
    expect(served).toBe(0);
    expect(await runAgyTaskCommand(["mcp"], baseDeps)).toBe(0);
    expect(served).toBe(1);
  });

  test("an idle child must respect a reduced concurrency limit on resume", async () => {
    const root = makeTempDir("agy-resume-limit-");
    const { acquireCrossProcessSlot } = await import("../../src/agy-delegation/lock");
    const idle = acquireCrossProcessSlot(root, 2, join(root, "a"), process.platform);
    const active = acquireCrossProcessSlot(root, 2, join(root, "b"), process.platform);
    if (!idle.ok || !active.ok) throw new Error("expected both slots");
    try {
      expect(idle.markChildLaunched?.()).toBe(true);
      expect(idle.markChildIdle?.()).toBe(true);
      expect(active.markChildLaunched?.()).toBe(true);
      expect(idle.markChildLaunched?.(1)).toBe(false);
      expect(idle.getLaunchFailureReason?.()).toBe("concurrency_limit");
    } finally {
      active.release();
      idle.release();
    }
  });

  test("preserves persisted taint across targeted expectedEntries reset on another workspace until unfiltered reset", async () => {
    const root = makeTempDir("agy-targeted-taint-");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    const { acquireCrossProcessSlot, clearUnconfirmedDelegationLocks } = await import("../../src/agy-delegation/lock");
    const slotA = acquireCrossProcessSlot(root, 2, wsA, process.platform);
    const slotB = acquireCrossProcessSlot(root, 2, wsB, process.platform);
    expect(slotA.ok).toBe(true);
    expect(slotB.ok).toBe(true);
    if (!slotA.ok || !slotB.ok) throw new Error("expected both slots");
    slotA.markChildLaunched();
    slotB.markChildLaunched();
    slotA.markCleanupUnconfirmed();
    slotB.markCleanupUnconfirmed();

    const state = JSON.parse(readFileSync(join(root, "agy-delegation-locks", "active.json"), "utf8")) as {
      entries: Array<{ id: string; status: "admitted" | "child_launched" | "unconfirmed_cleanup"; workspacePath: string }>;
    };
    const entryA = state.entries.find(e => e.workspacePath.toLowerCase() === wsA.toLowerCase())!;

    // Targeted reset targeting only wsA must not clear wsB's persisted taint.
    const targeted = clearUnconfirmedDelegationLocks(root, { expectedEntries: [{ id: entryA.id, status: entryA.status }] });
    expect(targeted.clearedCount).toBe(1);
    expect(targeted.retainedActiveCount).toBe(1);
    expect(acquireCrossProcessSlot(root, 2, wsB, process.platform)).toEqual({ ok: false, reason: "workspace_busy", cleanupUnconfirmed: true });

    // Unfiltered reset removes wsB's entry and clears its taint so wsB can be acquired again.
    const full = clearUnconfirmedDelegationLocks(root);
    expect(full.clearedCount).toBe(1);
    const slotB2 = acquireCrossProcessSlot(root, 2, wsB, process.platform);
    expect(slotB2.ok).toBe(true);
    if (slotB2.ok) slotB2.release();
  });

  test("rejects --session on one-shot ocx agy-task run with exit 64", async () => {
    const root = makeTempDir("agy-task-cli-session-");
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });

    for (const extra of [[], ["--combo", "default"]]) {
      const out: string[] = [];
      const err: string[] = [];
      const jsonCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task", "Continue", "--session", "sess-1", ...extra, "--json"], {
        configDir: root,
        env: {},
        stdout: line => out.push(line),
        stderr: line => err.push(line),
      });
      expect(jsonCode).toBe(64);
      expect(JSON.parse(out[0]!)).toMatchObject({
        status: "invalid_request",
        diagnostics: { code: "session_not_supported_in_cli" },
      });

      const textOut: string[] = [];
      const textErr: string[] = [];
      const textCode = await runAgyTaskCommand(["run", "--workspace", ws, "--task", "Continue", "--session", "sess-1", ...extra], {
        configDir: root,
        env: {},
        stdout: line => textOut.push(line),
        stderr: line => textErr.push(line),
      });
      expect(textCode).toBe(64);
      expect(textErr.join("\n")).toContain("--session");
    }
  });
});
