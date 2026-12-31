import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { registerTaskDelegationComboMcpTool } from "../../src/task-delegation-combo/mcp-tool";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationGuards } from "../../src/task-delegation-combo/agy-guards";
import { createAgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { makeTempDir, makeConfig, restoreFixture } from "./local-codex-fixture";

async function assertMarksAnAllModelTemporaryExclusionAsRetryable() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertRefusesACustomConfigDirectoryWithoutItsMatchingFullConfig() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertBlocksGPTExecutionForAStandaloneCLIComboRequest() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertBlocksGPTExecutionForAStandaloneMCPComboRequest() {
  try {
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
  } finally {
    restoreFixture();
  }
}

export async function assertTaskDelegationGates() {
  await assertMarksAnAllModelTemporaryExclusionAsRetryable();
  await assertRefusesACustomConfigDirectoryWithoutItsMatchingFullConfig();
  await assertBlocksGPTExecutionForAStandaloneCLIComboRequest();
  await assertBlocksGPTExecutionForAStandaloneMCPComboRequest();
}
