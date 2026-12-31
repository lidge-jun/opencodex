import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { registerTaskDelegationComboMcpTool } from "../../src/task-delegation-combo/mcp-tool";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { quotaPoolAccountRef, quotaPoolIdentityPath } from "../../src/quota-pool/identity";
import { evaluateGptTargetQuota, loadExternalGptQuotaSnapshot } from "../../src/task-delegation-combo/gpt-quota";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { runCodexProcess } from "../../src/task-delegation-combo/codex-process";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { taskDelegationCombosConfigError } from "../../src/task-delegation-combo/config";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function isRunningProcess(pid: number): boolean {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat[stat.lastIndexOf(")") + 2] !== "Z";
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeConfig(workspace: string): OcxConfig {
  return {
    ...getDefaultConfig(),
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        models: ["gpt-6-luna", "gpt-6.1-sol"],
      },
      "antigravity-acp": {
        adapter: "agy-acp",
        baseUrl: "https://antigravity.google/docs/cli/acp",
        models: ["gemini-4-neon", "gemini-3.8-flash"],
      },
    },
    agyDelegation: {
      enabled: true,
      allowedWorkspaces: [workspace],
      executionMode: "default",
    },
    taskDelegationCombos: {
      default: {
        gptTargets: [{ provider: "openai", model: "gpt-6.1-sol", reasoningEffort: "medium" }],
        agyTargets: [
          { model: "gemini-3.8-flash", reasoningEfforts: ["low", "medium", "high"], costTier: "low" },
          { model: "gemini-4-neon", reasoningEfforts: ["medium", "high"], costTier: "high" },
        ],
      },
    },
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("local Codex executor", () => {
  test("GPT validation prefers an exact provider key over an ACP alias", () => {
    const cfg = makeConfig("C:\\workspace");
    cfg.providers["antigravity-acp"]!.alias = "openai";
    expect(taskDelegationCombosConfigError(cfg)).toBeNull();
    cfg.providers["antigravity-acp"]!.alias = "custom-agy";
    cfg.taskDelegationCombos!.default!.gptTargets[0]!.provider = "custom-agy";
    expect(taskDelegationCombosConfigError(cfg)).toContain("cannot use an Antigravity");
  });

  function fixture(script: string, missingExecutable = false) {
    const root = makeTempDir("ocx-local-gpt-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const stub = join(root, "codex.js");
    writeFileSync(stub, script);
    const config = makeConfig(workspace);
    config.agyDelegation!.executionMode = "accept-edits";
    const combo = config.taskDelegationCombos!.default!;
    combo.gptTargets.push({ provider: "openai", model: "gpt-6-luna" });
    const codexCommand = [missingExecutable ? join(root, "missing.exe") : process.execPath, stub] as const;
    const run = async (signal?: AbortSignal, timeoutMs?: number, home = configDir) => {
      const previous = {
        home: process.env.OPENCODEX_HOME,
        active: process.env.OCX_AGY_DELEGATION_ACTIVE,
        depth: process.env.OCX_AGY_DELEGATION_DEPTH,
      };
      process.env.OPENCODEX_HOME = home;
      delete process.env.OCX_AGY_DELEGATION_ACTIVE;
      delete process.env.OCX_AGY_DELEGATION_DEPTH;
      try {
        return await runTaskDelegationCombo(
          { task: "edit", workspace, mode: "accept-edits", timeoutMs },
          { config, configDir, signal },
          {
            codexCommand,
            quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
            resolveJevDecision: async () => { throw new Error("unexpected JEV"); },
          },
        );
      } finally {
        if (previous.home === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previous.home;
        if (previous.active === undefined) delete process.env.OCX_AGY_DELEGATION_ACTIVE;
        else process.env.OCX_AGY_DELEGATION_ACTIVE = previous.active;
        if (previous.depth === undefined) delete process.env.OCX_AGY_DELEGATION_DEPTH;
        else process.env.OCX_AGY_DELEGATION_DEPTH = previous.depth;
      }
    };
    return { run, workspace, stub, config };
  }

  test("missing Codex executable reports failure and releases the workspace", async () => {
    const { run } = fixture("", true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run();
      expect(result.status).toBe("failed");
      expect(result.diagnostics.code).toBe("codex_exec_unavailable");
    }
  });

  test("the default executor refuses a different proxy home before launch", async () => {
    const { run } = fixture("process.exit(0)");
    const result = await run(undefined, undefined, makeTempDir("ocx-other-home-"));
    expect(result.diagnostics).toMatchObject({ code: "invalid_codex_routing_target", localError: true });
  });

  test("the default executor overrides saved routing with the admitted proxy and qualified target", async () => {
    const { run, config } = fixture(`
      console.log(JSON.stringify({ type: "item.completed", item: {
        type: "agent_message", text: JSON.stringify({
          args: process.argv.slice(2),
          recursive: process.env.OCX_AGY_DELEGATION_ACTIVE,
          recursiveDepth: process.env.OCX_AGY_DELEGATION_DEPTH,
        })
      }}));
    `);
    config.port = 21347;
    config.hostname = "127.0.0.1";
    const result = await run();
    expect(result.status).toBe("completed");
    const output = JSON.parse(result.summary);
    const args = output.args;
    expect(output.recursive).toBe("1");
    expect(output.recursiveDepth).toBe("1");
    expect(args).toContain('model_provider="openai"');
    expect(args).toContain('openai_base_url="http://127.0.0.1:21347/v1"');
    expect(args).toContain("openai/gpt-6.1-sol");
    expect(args).not.toContain("--skip-git-repo-check");
  });

  test("blocks GPT and JEV when inherited recursion markers are present", async () => {
    const workspace = makeTempDir("ocx-gpt-recursive-markers-");
    const config = makeConfig(workspace);
    let gptCalls = 0;
    let jevCalls = 0;
    const result = await runTaskDelegationCombo(
      { task: "Nested task", workspace },
      { config, configDir: makeTempDir("ocx-gpt-recursive-home-") },
      {
        agyRunnerDeps: {
          env: {
            ...process.env,
            OCX_AGY_DELEGATION_ACTIVE: process.env.OCX_AGY_DELEGATION_ACTIVE ?? "1",
            OCX_AGY_DELEGATION_DEPTH: process.env.OCX_AGY_DELEGATION_DEPTH ?? "3",
          },
        },
        runGptTask: async () => { gptCalls++; return { status: "completed", summary: "unexpected", durationMs: 1 }; },
        resolveJevDecision: async () => { jevCalls++; throw new Error("unexpected JEV"); },
      },
    );

    expect(result).toMatchObject({ status: "invalid_request", diagnostics: { code: "agy_recursive_delegation_blocked", doNotRetry: true } });
    expect(gptCalls).toBe(0);
    expect(jevCalls).toBe(0);
  });

  test("preserves Codex's Git trust check and classifies a non-Git workspace refusal locally", async () => {
    const { run } = fixture(`
      console.error("Not inside a trusted directory and --skip-git-repo-check was not specified.");
      process.exit(1);
    `);
    const result = await run();
    expect(result).toMatchObject({
      status: "failed",
      diagnostics: { localError: true },
      completion: { partialExecution: false },
    });
  });

  test.skipIf(process.platform === "win32")("returns uncertain when a detached descendant keeps Codex pipes open", async () => {
    const root = makeTempDir("ocx-codex-open-pipe-");
    const marker = join(root, "descendant.pid");
    const script = join(root, "codex.js");
    writeFileSync(script, `
      import { writeFileSync } from "node:fs";
      const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10000)"], {
        stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true,
      });
      child.unref();
      writeFileSync(${JSON.stringify(marker)}, String(child.pid));
    `);
    try {
      const result = await runCodexProcess([process.execPath, script], root, new AbortController().signal);
      expect(result).toMatchObject({ cleanupConfirmed: false, failed: true });
    } finally {
      if (existsSync(marker)) {
        const pid = Number(readFileSync(marker, "utf8"));
        if (pid > 0) process.kill(pid, "SIGKILL");
      }
    }
  }, 5_000);

  test("removes the abort listener after each Codex process completes", async () => {
    const signal = new AbortController().signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    let abortListeners = 0;
    Object.defineProperty(signal, "addEventListener", {
      value: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
        if (type === "abort") abortListeners++;
        add(type, listener, options);
      },
    });
    Object.defineProperty(signal, "removeEventListener", {
      value: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
        if (type === "abort") abortListeners--;
        remove(type, listener, options);
      },
    });

    for (let i = 0; i < 3; i++) {
      const result = await runCodexProcess([process.execPath, "-e", "process.exit(0)"], process.cwd(), signal);
      expect(result.cleanupConfirmed).toBe(true);
      expect(abortListeners).toBe(0);
    }
  });

  test.skipIf(process.platform === "win32")("rejects a failed spawn without a child PID as pre-launch", async () => {
    const root = makeTempDir("ocx-codex-no-launch-");
    await expect(runCodexProcess([join(root, "missing")], root, new AbortController().signal)).rejects.toThrow();
  });

  test.skipIf(process.platform === "win32")("returns uncertain when post-launch cleanup throws", async () => {
    const root = makeTempDir("ocx-codex-post-launch-cleanup-");
    const marker = join(root, "launched");
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "removeEventListener", { value: () => { throw new Error("cleanup failed"); } });

    const result = await runCodexProcess(
      [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
      root,
      signal,
    );

    expect(existsSync(marker)).toBe(true);
    expect(result).toMatchObject({ cleanupConfirmed: false, failed: true });
  });

  test("retains the workspace lock when a launched Codex child has uncertain cleanup", async () => {
    const workspace = makeTempDir("ocx-gpt-uncertain-cleanup-");
    const configDir = makeTempDir("ocx-gpt-uncertain-home-");
    const config = makeConfig(workspace);
    const first = await runTaskDelegationCombo(
      { task: "May have launched", workspace },
      { config, configDir },
      {
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        runGptTask: async () => ({
          status: "failed", message: "cleanup uncertain", durationMs: 1, executionStarted: true, cleanupConfirmed: false,
        }),
      },
    );
    expect(first.diagnostics).toMatchObject({ cleanupUnconfirmed: true, doNotRetry: true });

    const second = await runTaskDelegationCombo(
      { task: "Must remain blocked", workspace },
      { config, configDir },
      {
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        runGptTask: async () => { throw new Error("unexpected executor"); },
      },
    );
    expect(second.status).toBe("busy");
    expect(second.diagnostics.code).toBe("workspace_busy");
  });

  test("returns a cleanup result when a launched Codex process exceeds the output limit", async () => {
    const result = await runCodexProcess(
      [process.execPath, "-e", "process.stdout.write('x'.repeat(9 * 1024 * 1024))"],
      process.cwd(),
      new AbortController().signal,
    );
    expect(result).toMatchObject({ failed: true, cleanupConfirmed: true });
  });

  for (const status of ["cancelled", "timed_out"] as const) {
    test(`preserves partial execution after a started GPT task is ${status}`, async () => {
      const root = makeTempDir("ocx-gpt-partial-");
      const workspace = join(root, "workspace");
      const configDir = join(root, "config");
      mkdirSync(workspace);
      mkdirSync(configDir);
      const config = makeConfig(workspace);
      config.agyDelegation!.executionMode = "accept-edits";
      const result = await runTaskDelegationCombo(
        { task: "edit", workspace, mode: "accept-edits" },
        { config, configDir },
        {
          runGptTask: async () => ({ status, message: status, durationMs: 1, executionStarted: true, cleanupConfirmed: true }),
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        },
      );

      expect(result).toMatchObject({
        status,
        completion: { partialExecution: true },
        diagnostics: { doNotRetry: true },
      });
      expect(result.diagnostics.cleanupUnconfirmed).toBeUndefined();
    });
  }

  test("keeps pre-launch timeout free of partial-execution warnings", async () => {
    const root = makeTempDir("ocx-gpt-prelaunch-timeout-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const config = makeConfig(workspace);
    config.agyDelegation!.executionMode = "accept-edits";
    const result = await runTaskDelegationCombo(
      { task: "edit", workspace, mode: "accept-edits" },
      { config, configDir },
      {
        runGptTask: async () => ({ status: "timed_out", message: "before launch", durationMs: 0, executionStarted: false, cleanupConfirmed: true }),
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
      },
    );

    expect(result).toMatchObject({ status: "timed_out", completion: { partialExecution: false } });
    expect(result.diagnostics.doNotRetry).toBeUndefined();
  });

  for (const [failure, gptResult] of [
    ["quota", { status: "quota_exhausted", message: "quota exhausted", durationMs: 1, executionStarted: true, cleanupConfirmed: true }],
    ["local", { status: "failed", message: "local failure", durationMs: 1, executionStarted: true, cleanupConfirmed: true, localError: true }],
    ["general", { status: "failed", message: "upstream failure", durationMs: 1, executionStarted: true, cleanupConfirmed: true }],
  ] as const) {
    test(`reports partial execution after an edit-capable ${failure} failure`, async () => {
      const root = makeTempDir("ocx-gpt-partial-failure-");
      const workspace = join(root, "workspace");
      const configDir = join(root, "config");
      mkdirSync(workspace);
      mkdirSync(configDir);
      const config = makeConfig(workspace);
      config.agyDelegation!.executionMode = "accept-edits";
      const result = await runTaskDelegationCombo(
        { task: "edit", workspace, mode: "accept-edits" },
        { config, configDir },
        {
          runGptTask: async () => {
            writeFileSync(join(workspace, "partial.txt"), "changed before failure");
            return gptResult;
          },
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        },
      );
      expect(result.completion.partialExecution).toBe(true);
      expect(result.diagnostics.doNotRetry).toBe(true);
    });
  }

  test("keeps a failed pre-launch refusal non-partial in edit-capable mode", async () => {
    const root = makeTempDir("ocx-gpt-prelaunch-refusal-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const config = makeConfig(workspace);
    config.agyDelegation!.executionMode = "accept-edits";
    config.taskDelegationCombos!.default!.fallbackOnGptError = false;
    const result = await runTaskDelegationCombo(
      { task: "edit", workspace, mode: "accept-edits" },
      { config, configDir },
      {
        runGptTask: async () => ({
          status: "failed", message: "refused before execution", durationMs: 1, executionStarted: false, cleanupConfirmed: true,
        }),
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
      },
    );
    expect(result).toMatchObject({ status: "failed", completion: { partialExecution: false } });
  });

  test.each([true, undefined])("does not retry a possible MCP side effect with executionStarted=%s", async executionStarted => {
    const root = makeTempDir("ocx-gpt-mcp-fallback-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const config = makeConfig(workspace);
    config.taskDelegationCombos!.default!.gptTargets.push({ provider: "openai", model: "gpt-6-luna" });
    let gptCalls = 0;
    const result = await runTaskDelegationCombo(
      { task: "create an issue", workspace, mode: "default" },
      { config, configDir },
      {
        runGptTask: async () => {
          gptCalls++;
          return { status: "failed", message: "upstream turn failed", durationMs: 1, executionStarted, cleanupConfirmed: true };
        },
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
      },
    );

    expect(result).toMatchObject({ backend: "gpt", status: "failed", jevInvoked: false, diagnostics: { doNotRetry: true } });
    expect(gptCalls).toBe(1);
  });

  const refusal = 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "429" } }));';
  for (const [name, output, retry] of [
    ["initial refusal", 'console.error("429");', true],
    ["initial turn failure", 'console.log(\'{"type":"turn.started"}\');' + refusal, true],
    ["initial refusal with a warning", 'console.error("retrying after rate-limit notice");' + refusal, true],
    ["partial task", 'console.log(\'{"type":"item.started","item":{"type":"command_execution"}}\');' + refusal, false],
    ["unknown output", 'console.log("unparseable"); console.error("429");', false],
    ["ambiguous stderr", 'console.error("edited files\\n429");', false],
  ] as const) {
    test(`quota after ${name} through the default executor`, async () => {
      const { run } = fixture(`
        if (process.argv.includes("openai/gpt-6.1-sol")) { ${output} process.exit(1); }
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
      `);
      const result = await run();
      if (retry) {
        expect(result).toMatchObject({ status: "completed", selectedModel: "gpt-6-luna", summary: "done" });
      } else {
        expect(result.selectedModel).toBe("gpt-6.1-sol");
        expect(result.diagnostics.doNotRetry).toBe(true);
      }
    });
  }

  test("falls back after an initial non-quota turn failure with no item events", async () => {
    const { run } = fixture(`
      if (process.argv.includes("openai/gpt-6.1-sol")) {
        console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_test" }));
        console.log(JSON.stringify({ type: "turn.started", turn: { id: "turn_test" } }));
        console.log(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable" } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
    `);
    const result = await run();
    expect(result).toMatchObject({ status: "completed", selectedModel: "gpt-6-luna", summary: "done" });
  });

  test("falls back when an initial provider error is immediately followed by turn.failed", async () => {
    const { run } = fixture(`
      if (process.argv.includes("openai/gpt-6.1-sol")) {
        console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_test" }));
        console.log(JSON.stringify({ type: "turn.started", turn: { id: "turn_test" } }));
        console.log(JSON.stringify({ type: "error", error: { message: "HTTP 503 Service Unavailable" } }));
        console.log(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable" } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
    `);
    const result = await run();
    expect(result).toMatchObject({ status: "completed", selectedModel: "gpt-6-luna", summary: "done" });
  });

  test("does not replay after an initial provider error followed by an unknown event", async () => {
    const { run } = fixture(`
      if (process.argv.includes("openai/gpt-6.1-sol")) {
        console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_test" }));
        console.log(JSON.stringify({ type: "turn.started", turn: { id: "turn_test" } }));
        console.log(JSON.stringify({ type: "error", error: { message: "HTTP 503 Service Unavailable" } }));
        console.log(JSON.stringify({ type: "mystery.event" }));
        console.log(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable" } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "unsafe retry" } }));
    `);
    const result = await run();
    expect(result).toMatchObject({ status: "failed", selectedModel: "gpt-6.1-sol", diagnostics: { doNotRetry: true } });
  });

  test("does not retry a non-quota turn failure after an item starts", async () => {
    const { run } = fixture(`
      if (process.argv.includes("openai/gpt-6.1-sol")) {
        console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution" } }));
        console.log(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable" } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "unsafe retry" } }));
    `);
    const result = await run();
    expect(result).toMatchObject({
      status: "failed",
      selectedModel: "gpt-6.1-sol",
      diagnostics: { doNotRetry: true },
    });
  });

  for (const status of ["completed", "failed", "cancelled", "timed_out"] as const) {
    test(`reaps a descendant with closed stdio before releasing a ${status} task`, async () => {
      const { run, workspace, stub } = fixture(`
        const { renameSync } = require("node:fs");
        const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10000)"],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        await Bun.write("child.pid.tmp", String(child.pid));
        renameSync("child.pid.tmp", "child.pid");
        ${status === "completed" ? "process.exit(0);" : status === "failed" ? "process.exit(1);" : "await child.exited;"}
      `);
      const pidFile = join(workspace, "child.pid");
      const controller = new AbortController();
      const pending = run(controller.signal, 5000);
      if (status === "cancelled") {
        for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(10);
        controller.abort();
      }
      const result = await pending;
      expect(result.status).toBe(status);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(isRunningProcess(pid)).toBe(false);
      expect(result.diagnostics.cleanupUnconfirmed).toBeUndefined();
      writeFileSync(stub, "process.exit(0);");
      expect((await run()).status).toBe("completed");
    }, 15_000);
  }

  for (const termination of ["exit", "SIGHUP"] as const) {
    test.skipIf(process.platform === "win32")(`kills a detached writer group on host ${termination}`, async () => {
      const root = makeTempDir("ocx-local-gpt-host-exit-");
      const marker = join(root, "processes.json");
      const codexStub = join(root, "codex.js");
      writeFileSync(codexStub, `
        import { renameSync, writeFileSync } from "node:fs";
        const descendant = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 20000)"],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        const marker = ${JSON.stringify(marker)};
        writeFileSync(marker + ".tmp", JSON.stringify([process.pid, descendant.pid]));
        renameSync(marker + ".tmp", marker);
        setTimeout(() => {}, 20000);
      `);
      const hostScript = join(root, "host.js");
      const moduleUrl = (...path: string[]) => JSON.stringify(pathToFileURL(repoPath("src", ...path)).href);
      writeFileSync(hostScript, `
        import { runCodexProcess } from ${moduleUrl("task-delegation-combo", "codex-process.ts")};
        import { runAgyTaskCommand } from ${moduleUrl("cli", "agy-task-command.ts")};
        const root = ${JSON.stringify(root)};
        const code = await runAgyTaskCommand(["run", "--json", "--workspace", root, "--task", "Check"], {
          configDir: root,
          readConfig: () => ({ config: { agyDelegation: { enabled: true, allowedWorkspaces: [root] } }, source: "file" }),
          runTask: async (_, { signal }) => {
            const pending = runCodexProcess([process.execPath, ${JSON.stringify(codexStub)}], root, signal);
            while (!await Bun.file(${JSON.stringify(marker)}).exists()) await Bun.sleep(10);
            if (${termination === "exit"}) process.exit(0);
            process.kill(process.pid, "SIGHUP");
            const result = await pending;
            return { status: signal.aborted && result.cleanupConfirmed ? "cancelled" : "failed" };
          },
        });
        process.exit(code);
      `);

      const host = spawn(process.execPath, [hostScript], { stdio: ["ignore", "ignore", "inherit"] });
      const deadline = setTimeout(() => host.kill("SIGKILL"), 10_000);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          host.once("error", reject);
          host.once("exit", resolve);
        });
        expect(code).toBe(termination === "exit" ? 0 : 129);
        const pids = JSON.parse(readFileSync(marker, "utf8")) as number[];
        for (const pid of pids) {
          for (let i = 0; i < 150; i++) {
            if (!isRunningProcess(pid)) break;
            await Bun.sleep(10);
          }
          expect(isRunningProcess(pid)).toBe(false);
        }
      } finally {
        clearTimeout(deadline);
      }
    }, 15_000);
  }
});

describe("GPT quota and timeout defaults", () => {
  test("does not apply provider-level proxy exhaustion without a fixed account sample", () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "team-account": "account-1" };
    let fixedAccountId: string | undefined;
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: (_config, _provider, _model, _now, accountId) => {
          fixedAccountId = accountId;
          return { tier: "unknown" };
        },
        externalSnapshot: {
          openai: { exhausted: true, source: "proxy_api" },
        },
      },
    );

    expect(fixedAccountId).toBe("account-1");
    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  });

  test("matches a fixed namespace to quota-pool accountRef only for the same homeId", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "team-account": "account-1" };
    const root = makeTempDir("ocx-gpt-quota-identity-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const pool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "test", role: "standalone", homeId: identity.homeId },
      generatedAt: new Date(now).toISOString(),
      providers: [{
        provider: "openai",
        accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "account-1"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 90, source: "measured", observedAt: new Date(now).toISOString() }] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "account-2"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 10, source: "measured", observedAt: new Date(now).toISOString() }] },
        ],
        pooled: { windows: [] },
      }],
    } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => pool, readDiskFile: () => null },
    );

    expect(snapshot?.["codexAccount:account-1"]).toMatchObject({ usedPercent: 90, source: "proxy_api" });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      now,
      80,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 90 });

    const foreignPool = { ...pool, producer: { ...pool.producer, homeId: `home_${"c".repeat(32)}` } };
    const foreignSnapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => foreignPool, readDiskFile: () => null },
    );
    expect(foreignSnapshot?.["codexAccount:account-1"]).toBeUndefined();
  });

  test("matches the proxy main-account quota without a configured main namespace", async () => {
    const config = makeConfig("C:\\workspace");
    const root = makeTempDir("ocx-gpt-main-quota-no-namespace-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "test", role: "standalone", homeId: identity.homeId },
          generatedAt: new Date(now).toISOString(),
          providers: [{
            provider: "openai",
            accounts: [{ provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "__main__"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 97, source: "measured", observedAt: new Date(now).toISOString() }] }],
            pooled: { windows: [] },
          }],
        }),
        readDiskFile: () => null,
      },
    );

    expect(config.codexAccountNamespaces).toBeUndefined();
    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 97, source: "proxy_api" });
    expect(evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    )).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 97 });
  });

  test("pool-only proxy aggregate excludes main but retains explicit main-account quota", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexPool = { poolOnly: true };
    config.codexAccounts = [{ id: "pool-1", label: "Pool 1", authPath: "C:\\pool-1-auth.json" } as never];
    config.codexAccountNamespaces = { "main-account": "@main" };
    const root = makeTempDir("ocx-gpt-pool-only-proxy-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const pool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "test", role: "standalone", homeId: identity.homeId },
      generatedAt: observedAt,
      providers: [{
        provider: "openai",
        accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "__main__"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 0, source: "measured", observedAt }] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "pool-1"), state: "exhausted", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 100, source: "measured", observedAt }] },
        ],
        pooled: { windows: [] },
      }],
    } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => pool, readDiskFile: () => null },
    );

    expect(snapshot?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });
    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 0, exhausted: false });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted" });
    const fixedMainEvaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(fixedMainEvaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 0 });
  });

  test("applies proxy quota to an explicitly selected main-account namespace", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    config.codexAccountNamespaces = { "main-account": "@main" };
    const root = makeTempDir("ocx-gpt-main-quota-identity-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const pool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "test", role: "standalone", homeId: identity.homeId },
      generatedAt: new Date(now).toISOString(),
      providers: [{
        provider: "openai",
        accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "__main__"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 96, source: "measured", observedAt: new Date(now).toISOString() }] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "other"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 20, source: "measured", observedAt: new Date(now).toISOString() }] },
        ],
        pooled: { windows: [] },
      }],
    } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => pool, readDiskFile: () => null },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 96, source: "proxy_api" });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      95,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 96 });
  });

  test("ignores cached Codex accounts absent from the configured account list", async () => {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { "removed-account": { updatedAt: now, weeklyPercent: 100 } },
          })
          : null,
      },
    );

    expect(snapshot).toBeNull();
  });

  test("provider disk quota uses only current unpaused OAuth accounts", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, adapter: "anthropic", authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const quotaCache = JSON.stringify({
      version: 1,
      rows: {
        "anthropic\0live": { updatedAt: now, fiveHourPercent: 30 },
        "anthropic\0paused": { updatedAt: now, fiveHourPercent: 100 },
        "anthropic\0removed": { updatedAt: now, fiveHourPercent: 100 },
      },
    });
    const authStore = JSON.stringify({
      anthropic: { accounts: [{ id: "live" }, { id: "paused", paused: true }] },
    });
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
          ? quotaCache
          : path.endsWith("auth.json") ? authStore : null,
      },
    );

    expect(snapshot).toEqual({
      anthropic: { usedPercent: 30, exhausted: false, source: "disk_cache" },
    });
  });

  test("keeps the short-window observation freshness separate from weekly quota", async () => {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("codex-quota-cache.json")
        ? JSON.stringify({ version: 1, quotas: { __main__: {
          updatedAt: now, shortPercent: 98, shortObservedAt: now - 7 * 60 * 60_000, weeklyPercent: 20,
        } } })
        : null,
    });

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 20, exhausted: false });
  });

  test("does not apply OAuth disk quota to a key-auth provider", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "key", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "anthropic\0oauth-account": { updatedAt: now, fiveHourPercent: 100 } } })
        : path.endsWith("auth.json") ? JSON.stringify({ anthropic: { accounts: [{ id: "oauth-account" }] } }) : null,
    });

    expect(snapshot).toBeNull();
  });

  test("excludes plan-ineligible Codex accounts from proxy aggregate quota", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [
      { id: "included", plan: "pro", authPath: "C:\\included.json" },
      { id: "excluded", plan: "free", authPath: "C:\\excluded.json" },
    ] as never;
    config.codexPool = { excludedPlans: ["free"] };
    const root = makeTempDir("ocx-gpt-plan-excluded-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const window = (usedPercent: number) => ({ id: "weekly", kind: "weekly", label: "weekly", usedPercent, exhausted: usedPercent >= 100, source: "measured", observedAt });
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir, now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: observedAt,
        producer: { version: "test", role: "standalone", homeId: identity.homeId },
        providers: [{ provider: "openai", accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "included"), state: "exhausted", windows: [window(100)] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "excluded"), state: "available", windows: [window(10)] },
        ], pooled: { windows: [] } }],
      }),
      readDiskFile: () => null,
    });

    expect(snapshot?.openai).toMatchObject({ exhausted: true });
    expect(snapshot?.["codexAccount:excluded"]).toMatchObject({ usedPercent: 10, exhausted: false });
  });

  test("preserves proxy exhaustion when OpenAI account windows are omitted", async () => {
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(makeConfig("C:\\workspace"), { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => JSON.parse(JSON.stringify({
        schema: "ocx.quota-pool/1", generatedAt: new Date(now).toISOString(),
        producer: { version: "test", role: "standalone", homeId: "home_" + "a".repeat(32) },
        providers: [{ provider: "openai", accounts: [{ provider: "openai", accountRef: "old", state: "exhausted" }], pooled: { windows: [] } }],
      })),
      readDiskFile: () => null,
    });
    expect(snapshot?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });
  });

  test("ignores stale OpenAI exhaustion when a newer disk quota is available", async () => {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: new Date(now).toISOString(),
        producer: { version: "test", role: "standalone", homeId: "home_" + "a".repeat(32) },
        providers: [{ provider: "openai", accounts: [{ provider: "openai", accountRef: "old", state: "exhausted", windows: [
          { id: "weekly", kind: "weekly", label: "weekly", usedPercent: 100, exhausted: true, source: "measured", observedAt: new Date(now - 7 * 60 * 60_000).toISOString() },
        ] }], pooled: { windows: [] } }],
      }),
      readDiskFile: path => path.endsWith("codex-quota-cache.json")
        ? JSON.stringify({ version: 1, quotas: { __main__: { updatedAt: now, weeklyPercent: 20 } } }) : null,
    });
    expect(snapshot?.openai).toMatchObject({ usedPercent: 20, exhausted: false, source: "disk_cache" });
  });

  test("ignores stale exhausted account state and falls back to fresh disk quota", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: new Date(now).toISOString(),
        producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
        providers: [{ provider: "anthropic", accounts: [{ provider: "anthropic", accountRef: "stale", state: "exhausted", windows: [
          { id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 100, exhausted: true, source: "measured", observedAt: new Date(now - 7 * 60 * 60_000).toISOString() },
        ] }], pooled: { windows: [] } }],
      }),
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "anthropic\0live": { updatedAt: now, fiveHourPercent: 20 } } })
        : path.endsWith("auth.json") ? JSON.stringify({ anthropic: { accounts: [{ id: "live" }] } }) : null,
    });

    expect(snapshot?.anthropic).toMatchObject({ usedPercent: 20, exhausted: false, source: "disk_cache" });
  });

  test("normalizes seconds-based provider reset timestamps before comparing them", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "anthropic\0live": {
          updatedAt: now, fiveHourPercent: 100, fiveHourResetAt: Math.floor((now + 3_600_000) / 1000),
        } } })
        : path.endsWith("auth.json") ? JSON.stringify({ anthropic: { accounts: [{ id: "live" }] } }) : null,
    });
    const evaluation = evaluateGptTargetQuota(config, { provider: "anthropic", model: "claude-sonnet-4" }, now, undefined, {
      isDestinationQuotaExhausted: () => false,
      readQuotaSignal: () => ({ tier: "unknown" }),
      externalSnapshot: snapshot ?? undefined,
    });

    expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted", usedPercent: 100 });
  });

  test("keeps the main-policy quota for a fixed main-account namespace", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    config.codexAccountNamespaces = { "main-account": "@main" };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { other: { updatedAt: now, weeklyPercent: 20 } },
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 100 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 100, exhausted: true });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted", usedPercent: 100 });
  });

  test("uses the newer main-policy quota in both account and provider aggregates", async () => {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { __main__: { updatedAt: now - 60_000, weeklyPercent: 100 } },
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 10 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 10, exhausted: false });
    expect(snapshot?.openai).toMatchObject({ usedPercent: 10, exhausted: false });
  });

  test("keeps a newer main-account quota ahead of an older policy snapshot", async () => {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { __main__: { updatedAt: now - 60_000, weeklyPercent: 99 } },
            mainPolicyQuota: { quota: { updatedAt: now - 300_000, weeklyPercent: 40 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 99, exhausted: false });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 99 });
  });

  test("includes main-policy headroom in aggregate alongside exhausted pool accounts", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { other: { updatedAt: now, weeklyPercent: 100 } },
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 10 } },
          })
          : null,
      },
    );

    expect(snapshot?.openai).toMatchObject({ usedPercent: 10, exhausted: false });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 10 });
  });

  test("pool-only Codex aggregate excludes main while preserving its explicit-account quota", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexPool = { poolOnly: true };
    config.codexAccounts = [{ id: "pool-1", label: "Pool 1", authPath: "C:\\pool-1-auth.json" } as never];
    const now = Date.now();
    for (const includeMain of [true, false]) {
      const snapshot = await loadExternalGptQuotaSnapshot(
        config,
        { configDir: "C:\\config", now },
        {
          fetchProxyQuotaPool: async () => null,
          readDiskFile: path => path.endsWith("codex-quota-cache.json")
            ? JSON.stringify({
              version: 1,
              quotas: {
                ...(includeMain ? { __main__: { updatedAt: now, weeklyPercent: 0 } } : {}),
                "pool-1": { updatedAt: now, weeklyPercent: 100 },
              },
            })
            : null,
        },
      );

      expect(snapshot?.openai).toMatchObject({ usedPercent: 100, exhausted: true });
      expect(snapshot?.["codexAccount:pool-1"]).toMatchObject({ usedPercent: 100, exhausted: true });
      if (includeMain) expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 0, exhausted: false });
      const evaluation = evaluateGptTargetQuota(
        config,
        { provider: "openai", model: "gpt-6.1-sol" },
        now,
        undefined,
        {
          isDestinationQuotaExhausted: () => false,
          readQuotaSignal: () => ({ tier: "unknown" }),
          externalSnapshot: snapshot ?? undefined,
        },
      );
      expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted" });
    }
  });

  test("Direct Codex quota uses main-account evidence instead of pooled headroom", () => {
    const config = makeConfig("C:\\workspace");
    config.providers.openai.codexAccountMode = "direct";
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: {
          openai: { usedPercent: 10, exhausted: false, source: "proxy_api" },
          "codexAccount:__main__": { usedPercent: 99, exhausted: false, source: "disk_cache" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 99 });
  });

  test("keeps the provider aggregate unknown when the unpaused main account has no quota sample", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { other: { updatedAt: now, weeklyPercent: 100 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:other"]).toMatchObject({ usedPercent: 100, exhausted: true });
    expect(snapshot?.openai).toBeUndefined();
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  });

  test("isolates Opus quota from Sonnet and ignores stored OAuth rows for an API key", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "key", models: ["claude-opus-4", "claude-sonnet-4"] };
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const general = { id: "weekly", kind: "weekly", label: "weekly", usedPercent: 20, source: "measured", observedAt } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(config, { now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: observedAt,
        producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
        providers: [{
          provider: "anthropic",
          accounts: [{ provider: "anthropic", accountRef: "unused", state: "exhausted", windows: [] }],
          pooled: { windows: [general, { ...general, id: "family:opus", scopeModel: "family:opus", usedPercent: 100, exhausted: true }] },
        }],
      }),
      readDiskFile: () => null,
    });
    const check = (model: string) => evaluateGptTargetQuota(config, { provider: "anthropic", model }, now, undefined, {
      externalSnapshot: snapshot ?? undefined, isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "unknown" }),
    });
    expect(check("claude-sonnet-4")).toMatchObject({ available: true, usedPercent: 20 });
    expect(check("claude-opus-4").available).toBe(false);
  });

  test("falls back to complete disk quota when proxy account coverage is incomplete", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, adapter: "anthropic", authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
          generatedAt: new Date(now).toISOString(),
          providers: [{
            provider: "anthropic",
            accounts: [{ provider: "anthropic", accountRef: "live", state: "available", windows: [] }],
            pooled: { windows: [] },
          }],
        }),
        readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
          ? JSON.stringify({ version: 1, rows: { ["anthropic\0live"]: { updatedAt: now, fiveHourPercent: 99 } } })
          : path.endsWith("auth.json")
            ? JSON.stringify({ anthropic: { accounts: [{ id: "live" }] } })
            : null,
      },
    );

    expect(snapshot?.anthropic).toMatchObject({ usedPercent: 99, exhausted: false, source: "disk_cache" });
  });

  test("does not infer provider exhaustion from incomplete OAuth quota coverage", async () => {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, models: ["claude-test"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
          ? JSON.stringify({ version: 1, rows: { "anthropic\0sampled": { updatedAt: now, fiveHourPercent: 100 } } })
          : path.endsWith("auth.json")
            ? JSON.stringify({ anthropic: { accounts: [{ id: "sampled" }, { id: "missing" }] } })
            : null,
      },
    );

    expect(snapshot).toBeNull();
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "anthropic", model: "claude-test" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  });

  test("uses a main-account sample instead of unrelated provider exhaustion", async () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "main-account": "@main" };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
          generatedAt: new Date(now).toISOString(),
          providers: [{
            provider: "openai",
            accounts: [{ provider: "openai", accountRef: "unmapped", state: "exhausted", windows: [] }],
            pooled: { windows: [] },
          }],
        }),
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 20 } },
          })
          : null,
      },
    );

    expect(snapshot?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });
    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 20, exhausted: false, source: "disk_cache" });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 20 });
  });

  test("ignores a provider percentage for a fixed account with unknown quota", () => {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "team-account": "account-1" };
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: {
          openai: { usedPercent: 99, exhausted: false, source: "proxy_api" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  });

  test("uses a healthy fixed-account snapshot despite exhausted pool accounts", () => {
    const config = makeConfig("C:\\workspace");
    config.codexPool = { poolOnly: true };
    config.codexAccountNamespaces = { "team-account": "@main" };
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: {
          "codexAccount:__main__": { usedPercent: 20, exhausted: false, source: "proxy_api" },
          openai: { exhausted: true, source: "proxy_api" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 20 });
  });

  test("passes the configured default timeout budget to GPT when request omits timeoutMs", async () => {
    const root = makeTempDir("ocx-tdc-default-timeout-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const config = makeConfig(workspace);
    config.agyDelegation!.defaultTimeoutMs = 45_000;
    let timeoutBudgetMs: number | undefined;

    const result = await runTaskDelegationCombo(
      { task: "check", workspace },
      { config, configDir },
      {
        now: () => 1_000,
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        runGptTask: async params => {
          timeoutBudgetMs = params.timeoutBudgetMs;
          return { status: "completed", summary: "done", durationMs: 1 };
        },
      },
    );

    expect(result.status).toBe("completed");
    expect(timeoutBudgetMs).toBe(45_000);
  });
});

describe("disabled task-delegation gate", () => {
  test("marks an all-model temporary exclusion as retryable", async () => {
    const root = makeTempDir("ocx-gpt-model-excluded-");
    const workspace = join(root, "workspace"), configDir = join(root, "config");
    mkdirSync(workspace); mkdirSync(configDir);
    const config = makeConfig(workspace);
    const guards = createAgyDelegationGuards();
    for (const target of config.taskDelegationCombos!.default!.agyTargets) guards.excludeModel(target.model);
    const sessionPool = createAgyDelegationSessionPool({ guards });
    const result = await runTaskDelegationCombo(
      { task: "check", workspace }, { config, configDir },
      { sessionPool, quotaDeps: { readQuotaSignal: () => ({ tier: "nearly_exhausted", usedPercent: 100 }) } },
    );
    expect(result).toMatchObject({ status: "unavailable", diagnostics: { code: "agy_no_eligible_models", retryable: true } });
  });

  test("refuses a custom config directory without its matching full-config reader", async () => {
    let registeredHandler: ((input: unknown, extra: unknown) => Promise<unknown>) | undefined;
    const server = {
      registerTool: (_name: string, _options: unknown, handler: typeof registeredHandler) => { registeredHandler = handler; },
    } as never;
    registerTaskDelegationComboMcpTool({
      server,
      sessionPool: {} as never,
      controller: new AbortController(),
      pending: new Set(),
      configDir: join(makeTempDir("ocx-mcp-config-mismatch-"), "alternate-home"),
    });

    const response = await registeredHandler!({ task: "check", workspace: "C:\\workspace" }, {
      signal: new AbortController().signal,
      _meta: {},
      sendNotification: async () => {},
    });
    expect(response).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('"code":"config_unavailable"') }],
    });
  });

  test("blocks GPT execution for a standalone CLI combo request", async () => {
    const root = makeTempDir("ocx-tdc-disabled-cli-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const cfg = makeConfig(ws);
    cfg.agyDelegation!.enabled = false;
    let gptCalls = 0;

    const result = await runTaskDelegationCombo(
      { task: "Run check", workspace: ws },
      { config: cfg, configDir },
      {
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 5 }) },
        runGptTask: async () => {
          gptCalls++;
          return { status: "completed", summary: "unexpected GPT execution", durationMs: 1 };
        },
      },
    );

    expect(result.status).toBe("invalid_request");
    expect(result.diagnostics.code).toBe("delegation_disabled");
    expect(gptCalls).toBe(0);
  });

  test("blocks GPT execution for a standalone MCP combo request", async () => {
    const root = makeTempDir("ocx-tdc-disabled-mcp-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const cfg = makeConfig(ws);
    cfg.agyDelegation!.enabled = false;
    let gptCalls = 0;
    const host = createAgyDelegationMcpServer(
      { configDir },
      {
        readConfig: () => resolveAgyDelegationConfig(cfg.agyDelegation),
        readFullConfig: () => ({ ok: true, config: cfg }),
        comboDeps: {
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy", usedPercent: 5 }) },
          runGptTask: async () => {
            gptCalls++;
            return { status: "completed", summary: "unexpected GPT execution", durationMs: 1 };
          },
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([host.server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const response = await client.callTool({
        name: "delegate_task_combo",
        arguments: { comboId: "default", task: "Run check", workspace: ws },
      });
      const result = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);

      expect(result.status).toBe("invalid_request");
      expect(result.diagnostics.code).toBe("delegation_disabled");
      expect(gptCalls).toBe(0);
    } finally {
      host.stop();
      await host.waitForPending();
      await client.close();
      await host.server.close();
    }
  });
});
