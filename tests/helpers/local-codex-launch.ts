import { expect } from "bun:test";
import { runCodexProcess } from "../../src/task-delegation-combo/codex-process";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { taskDelegationCombosConfigError } from "../../src/task-delegation-combo/config";
import { makeTempDir, makeConfig, fixture, restoreFixture } from "./local-codex-fixture";

function assertGPTValidationPrefersAnExactProviderKeyOverAnACP() {
  try {
    const cfg = makeConfig("C:\\workspace");
    cfg.providers["antigravity-acp"]!.alias = "openai";
    expect(taskDelegationCombosConfigError(cfg)).toBeNull();
    cfg.providers["antigravity-acp"]!.alias = "custom-agy";
    cfg.taskDelegationCombos!.default!.gptTargets[0]!.provider = "custom-agy";
    expect(taskDelegationCombosConfigError(cfg)).toContain("cannot use an Antigravity");
  } finally {
    restoreFixture();
  }
}

async function assertMissingCodexExecutableReportsFailureAndReleasesTheWorkspace() {
  try {
    const { run } = fixture("", true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run();
      expect(result.status).toBe("failed");
      expect(result.diagnostics.code).toBe("codex_exec_unavailable");
    }
  } finally {
    restoreFixture();
  }
}

async function assertTheDefaultExecutorRefusesADifferentProxyHomeBeforeLaunch() {
  try {
    const { run, config } = fixture("process.exit(0)");
    const result = await run(undefined, undefined, makeTempDir("ocx-other-home-"));
    expect(result.diagnostics).toMatchObject({ code: "invalid_codex_routing_target", localError: true });
    config.runtimeRole = "client";
    expect((await run()).diagnostics).toMatchObject({ code: "invalid_codex_routing_target", localError: true });
  } finally {
    restoreFixture();
  }
}

async function assertTheDefaultExecutorOverridesSavedRoutingWithTheAdmittedProxy() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertBlocksGPTAndJEVWhenInheritedRecursionMarkersArePresent() {
  try {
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
            OCX_AGY_DELEGATION_ACTIVE: "1",
            OCX_AGY_DELEGATION_DEPTH: "3",
          },
        },
        runGptTask: async () => { gptCalls++; return { status: "completed", summary: "unexpected", durationMs: 1 }; },
        resolveJevDecision: async () => { jevCalls++; throw new Error("unexpected JEV"); },
      },
    );

    expect(result).toMatchObject({ status: "invalid_request", diagnostics: { code: "agy_recursive_delegation_blocked", doNotRetry: true } });
    expect(gptCalls).toBe(0);
    expect(jevCalls).toBe(0);
  } finally {
    restoreFixture();
  }
}

async function assertPreservesCodexsGitTrustCheckAndClassifiesANonGit() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertRemovesTheAbortListenerAfterEachCodexProcessCompletes() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertRetainsTheWorkspaceLockWhenALaunchedCodexChildHas() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertReturnsACleanupResultWhenALaunchedCodexProcessExceeds() {
  try {
    const result = await runCodexProcess(
      [process.execPath, "-e", "process.stdout.write('x'.repeat(9 * 1024 * 1024))"],
      process.cwd(),
      new AbortController().signal,
    );
    expect(result).toMatchObject({ failed: true, cleanupConfirmed: true });
  } finally {
    restoreFixture();
  }
}

export async function assertLocalCodexLaunch() {
  assertGPTValidationPrefersAnExactProviderKeyOverAnACP();
  await assertMissingCodexExecutableReportsFailureAndReleasesTheWorkspace();
  await assertTheDefaultExecutorRefusesADifferentProxyHomeBeforeLaunch();
  await assertTheDefaultExecutorOverridesSavedRoutingWithTheAdmittedProxy();
  await assertBlocksGPTAndJEVWhenInheritedRecursionMarkersArePresent();
  await assertPreservesCodexsGitTrustCheckAndClassifiesANonGit();
  await assertRemovesTheAbortListenerAfterEachCodexProcessCompletes();
  await assertRetainsTheWorkspaceLockWhenALaunchedCodexChildHas();
  await assertReturnsACleanupResultWhenALaunchedCodexProcessExceeds();
}
