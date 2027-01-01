import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { makeTempDir, isRunningProcess, makeConfig, fixture, refusal, restoreFixture } from "./local-codex-fixture";

async function assertPreservesPartialExecutionAfterAStartedGPTTaskIsStatus() {
  for (const status of ["cancelled", "timed_out"] as const) {
    try {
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
    } finally {
      restoreFixture();
    }
  }
}

async function assertKeepsPreLaunchTimeoutFreeOfPartialExecutionWarnings() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertReportsPartialExecutionAfterAnEditCapableFailureFailure() {
  for (const [failure, gptResult] of [
      ["quota", { status: "quota_exhausted", message: "quota exhausted", durationMs: 1, executionStarted: true, cleanupConfirmed: true }],
      ["local", { status: "failed", message: "local failure", durationMs: 1, executionStarted: true, cleanupConfirmed: true, localError: true }],
      ["general", { status: "failed", message: "upstream failure", durationMs: 1, executionStarted: true, cleanupConfirmed: true }],
    ] as const) {
    try {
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
    } finally {
      restoreFixture();
    }
  }
}

async function assertKeepsAFailedPreLaunchRefusalNonPartialInEdit() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotRetryAPossibleMCPSideEffectWithExecutionStarted() {
  for (const executionStarted of [true, undefined] as const) {
    try {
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
    } finally {
      restoreFixture();
    }
  }
}

async function assertQuotaAfterNameThroughTheDefaultExecutor() {
  for (const [name, output, retry] of [
      ["initial refusal", 'console.error("429");', true],
      ["initial turn failure", 'console.log(\'{"type":"turn.started"}\');' + refusal, true],
      ["initial refusal with a warning", 'console.error("retrying after rate-limit notice");' + refusal, true],
      ["partial task", 'console.log(\'{"type":"item.started","item":{"type":"command_execution"}}\');' + refusal, false],
      ["unknown output", 'console.log("unparseable"); console.error("429");', false],
      ["ambiguous stderr", 'console.error("edited files\\n429");', false],
    ] as const) {
    try {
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
    } finally {
      restoreFixture();
    }
  }
}

async function assertFallsBackAfterAnInitialNonQuotaTurnFailureWith() {
  try {
    const { run } = fixture(`
      if (process.argv.includes("openai/gpt-6.1-sol")) {
        console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_test" }));
        console.log(JSON.stringify({ type: "turn.started", turn: { id: "turn_test" } }));
        console.log(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable" } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done (Bearer syntheticvalue123)" } }));
    `);
    const result = await run();
    expect(result).toMatchObject({ status: "completed", selectedModel: "gpt-6-luna", summary: "done (Bearer [REDACTED])" });
  } finally {
    restoreFixture();
  }
}

async function assertFallsBackWhenAnInitialProviderErrorIsImmediatelyFollowed() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotReplayAfterAnInitialProviderErrorFollowedBy() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotRetryANonQuotaTurnFailureAfterAn() {
  try {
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
      diagnostics: { doNotRetry: true, message: "HTTP 503 Service Unavailable" },
    });
  } finally {
    restoreFixture();
  }
}

async function assertReapsADescendantWithClosedStdioBeforeReleasingAStatus() {
  for (const status of ["completed", "failed", "cancelled", "timed_out"] as const) {
    try {
      const { run, workspace, stub } = fixture(`
        const { renameSync, appendFileSync } = require("node:fs");
        appendFileSync("launches", "1");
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
        const deadline = performance.now() + 2000;
        while (!existsSync(pidFile) && performance.now() < deadline) await new Promise<void>(resolve => setImmediate(resolve));
        controller.abort();
      }
      const result = await pending;
      expect(result.status).toBe(status);
      expect(readFileSync(join(workspace, "launches"), "utf8")).toBe("1");
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(isRunningProcess(pid)).toBe(false);
      expect(result.diagnostics.cleanupUnconfirmed).toBeUndefined();
      writeFileSync(stub, "process.exit(0);");
      expect((await run()).status).toBe("completed");
    } finally {
      restoreFixture();
    }
  }
}

export async function assertGptExecutionBoundaries() {
  await assertPreservesPartialExecutionAfterAStartedGPTTaskIsStatus();
  await assertKeepsPreLaunchTimeoutFreeOfPartialExecutionWarnings();
  await assertReportsPartialExecutionAfterAnEditCapableFailureFailure();
  await assertKeepsAFailedPreLaunchRefusalNonPartialInEdit();
  await assertDoesNotRetryAPossibleMCPSideEffectWithExecutionStarted();
  await assertQuotaAfterNameThroughTheDefaultExecutor();
  await assertFallsBackAfterAnInitialNonQuotaTurnFailureWith();
  await assertFallsBackWhenAnInitialProviderErrorIsImmediatelyFollowed();
  await assertDoesNotReplayAfterAnInitialProviderErrorFollowedBy();
  await assertDoesNotRetryANonQuotaTurnFailureAfterAn();
  await assertReapsADescendantWithClosedStdioBeforeReleasingAStatus();
}
