import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { evaluateGptTargetQuota } from "../../src/task-delegation-combo/gpt-quota";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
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
  function fixture(script: string) {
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
    const codexCommand = [process.execPath, stub] as const;
    const run = (signal?: AbortSignal, timeoutMs?: number) => runTaskDelegationCombo(
      { task: "edit", workspace, mode: "accept-edits", timeoutMs },
      { config, configDir, signal },
      {
        codexCommand,
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        resolveJevDecision: async () => { throw new Error("unexpected JEV"); },
      },
    );
    return { run, workspace, stub };
  }

  const refusal = 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "429" } }));';
  for (const [name, output, retry] of [
    ["initial refusal", 'console.error("429");', true],
    ["initial turn failure", 'console.log(\'{"type":"turn.started"}\');' + refusal, true],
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

  for (const status of ["completed", "failed", "cancelled", "timed_out"] as const) {
    test(`reaps a descendant with closed stdio before releasing a ${status} task`, async () => {
      const { run, workspace, stub } = fixture(`
        const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10000)"],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        await Bun.write("child.pid", String(child.pid));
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
      expect(() => process.kill(pid, 0)).toThrow();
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
            try { process.kill(pid, 0); } catch { break; }
            await Bun.sleep(10);
          }
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH|no such process/i);
        }
      } finally {
        clearTimeout(deadline);
      }
    }, 15_000);
  }
});

describe("GPT quota and timeout defaults", () => {
  test("applies provider-level proxy exhaustion to a fixed Codex account target", () => {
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
          openai: { exhausted: true, source: "proxy_api" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted" });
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

  test("uses a specific account snapshot ahead of provider-wide exhaustion", () => {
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
          "codexAccount:account-1": { usedPercent: 20, exhausted: false, source: "proxy_api" },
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
