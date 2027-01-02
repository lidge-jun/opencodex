import { expect } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgyAcpChild, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { createAgyDelegationLimiter } from "../../src/agy-delegation/runner";
import { agySubagentDelegationGuidance, invokeAgySubagentTask, transformManagedAgyTaskMcpServer } from "../../src/agy-delegation/subagent-bridge";
import type { OcxParsedRequest } from "../../src/types";

class FakeAgyChild extends EventEmitter {
stdin = new PassThrough();
stdout = new PassThrough();
stderr = new PassThrough();
pid = 6161;
exitCode: number | null = null;
signalCode: NodeJS.Signals | null = null;
kill(): boolean { return true; }
emitFrame(frame: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(frame)}\n`); }
finishExit(code = 0): void {
  this.exitCode = code;
  this.stdout.end();
  this.emit("exit", code, null);
  this.emit("close", code, null);
}
}

const tempRoots: string[] = [];

const AGY_TASK_MCP_MARKER_LINE = "# Managed by opencodex (agy-task MCP)";
const AGY_TASK_MCP_TABLE_HEADER = "[mcp_servers.opencodex_agy_task]";

function restoreFixture() {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
}

async function assertEmitsGuidanceOnlyWhenAgyDelegationIsEnabledOnACollab() {
  try {
    const collabParsed = {
      modelId: "gpt-6.1-sol",
      context: {
        messages: [],
        tools: [{ name: "spawn_agent", parameters: {} }],
      },
      options: {},
    } as unknown as OcxParsedRequest;
    const plainParsed = {
      modelId: "gpt-6.1-sol",
      context: { messages: [], tools: [] },
      options: {},
    } as unknown as OcxParsedRequest;
    const mcpParsed = {
      modelId: "gpt-6.1-sol",
      context: {
        messages: [],
        tools: [{ name: "delegate_antigravity_task", parameters: {} }],
      },
      options: {},
    } as unknown as OcxParsedRequest;

    expect(await agySubagentDelegationGuidance(collabParsed, { agyDelegation: { enabled: false } })).toBeNull();
    expect(await agySubagentDelegationGuidance(plainParsed, { agyDelegation: { enabled: true } })).toBeNull();

    const collabHint = await agySubagentDelegationGuidance(collabParsed, { agyDelegation: { enabled: true } });
    expect(collabHint).toBeNull();

    const comboHint = await agySubagentDelegationGuidance(mcpParsed, {
      agyDelegation: { enabled: true },
      taskDelegationCombos: {
        default: {
          gptTargets: [{ provider: "openai", model: "gpt-6-luna" }],
          agyTargets: [{ model: "gemini-3.8-flash" }],
        },
      },
    });
    expect(comboHint).not.toContain("delegate_task_combo");
    expect(comboHint).toContain("delegate_antigravity_task");
    const comboOnly = await agySubagentDelegationGuidance({
      ...mcpParsed, context: { ...mcpParsed.context, tools: [{ name: "delegate_task_combo", parameters: {} }] },
    }, { agyDelegation: { enabled: true } });
    expect(comboOnly).toContain("delegate_task_combo");
    expect(comboOnly).not.toContain("delegate_antigravity_task");
    const qualified = "mcp__opencodex_agy_task__delegate_task_combo";
    const hint = await agySubagentDelegationGuidance({
      ...mcpParsed, context: { ...mcpParsed.context, tools: [
        { name: qualified, parameters: {} }, { name: "mcp__other__delegate_antigravity_task", parameters: {} },
      ] },
    }, { agyDelegation: { enabled: true } });
    expect(hint).toContain(qualified);
    expect(hint).not.toContain("delegate_antigravity_task");
    expect(comboHint).toContain("sessionId");
  } finally {
    restoreFixture();
  }
}

function assertManagesMarkerOwnedMcpServersOpencodexAgyTaskIdempotentlyWithout() {
  try {
    const baseToml = 'model = "gpt-6.1-sol"\n';
    expect(transformManagedAgyTaskMcpServer(baseToml, false)).toBe(baseToml);

    const injected = transformManagedAgyTaskMcpServer(baseToml, true);
    expect(injected).toContain(AGY_TASK_MCP_MARKER_LINE);
    expect(injected).toContain(AGY_TASK_MCP_TABLE_HEADER);
    expect(injected).toContain('command = "ocx"');
    expect(injected).toContain('args = ["agy-task", "mcp"]');
    expect(injected).toContain("tool_timeout_sec = 1800");

    // Idempotent second pass
    expect(transformManagedAgyTaskMcpServer(injected, true)).toBe(injected);

    // Clean removal when disabled
    expect(transformManagedAgyTaskMcpServer(injected, false)).toBe(baseToml);

    const customizedChildTable = `${injected}[mcp_servers.opencodex_agy_task.env]\nTOKEN = "operator-value"\n`;
    expect(transformManagedAgyTaskMcpServer(customizedChildTable, false, true)).toBe(customizedChildTable);

    // Preserves user-owned table
    const userOwned = `${baseToml}\n[mcp_servers.opencodex_agy_task]\ncommand = "custom-ocx"\nargs = ["agy-task", "mcp"]\n`;
    expect(transformManagedAgyTaskMcpServer(userOwned, true)).toBe(userOwned);
    expect(transformManagedAgyTaskMcpServer(userOwned, false)).toBe(userOwned);
  } finally {
    restoreFixture();
  }
}

function assertUpgradesThePreviousGeneratedMCPBlockAndStillRemovesIt() {
  try {
    const base = 'model = "native"\n\n';
    const legacy = `${base}${AGY_TASK_MCP_MARKER_LINE}\n${AGY_TASK_MCP_TABLE_HEADER}\ncommand = "ocx"\nargs = ["agy-task", "mcp"]\n`;
    const upgraded = transformManagedAgyTaskMcpServer(legacy, true);
    expect(upgraded).toContain("tool_timeout_sec = 1800");
    expect(upgraded).not.toContain("tool_timeout_sec = 60");
    expect(transformManagedAgyTaskMcpServer(legacy, false)).toBe(base);

    const journalOwnedLegacy = legacy.replace(`${AGY_TASK_MCP_MARKER_LINE}\n`, "");
    expect(transformManagedAgyTaskMcpServer(journalOwnedLegacy, true, true)).toContain("tool_timeout_sec = 1800");
    expect(transformManagedAgyTaskMcpServer(journalOwnedLegacy, false, true)).toBe(base);
  } finally {
    restoreFixture();
  }
}

function assertUpgradesUnterminatedLegacyAssignmentsWithoutConcatenatingLinesOrAddingA() {
  try {
    const legacy = [
      'model = "native"',
      "",
      AGY_TASK_MCP_MARKER_LINE,
      AGY_TASK_MCP_TABLE_HEADER,
      'command = "ocx"',
      'args = ["agy-task", "mcp"]',
    ].join("\n");
    const upgraded = transformManagedAgyTaskMcpServer(legacy, true);
    expect(upgraded).toBe(`${legacy.slice(0, legacy.lastIndexOf('args ='))}args = ["agy-task", "mcp"]\ntool_timeout_sec = 1800`);
  } finally {
    restoreFixture();
  }
}

function assertPreservesAnExtendedLegacyMCPTableDuringUpgradeAndRemoval() {
  try {
    const legacy = [
      'model = "native"',
      "",
      AGY_TASK_MCP_MARKER_LINE,
      AGY_TASK_MCP_TABLE_HEADER,
      'command = "ocx"',
      'args = ["agy-task", "mcp"]',
      "[mcp_servers.opencodex_agy_task.env]",
      'MODE = "custom"',
      "",
    ].join("\n");

    expect(transformManagedAgyTaskMcpServer(legacy, true)).toBe(legacy);
    expect(transformManagedAgyTaskMcpServer(legacy, false)).toBe(legacy);
    const userEdited = legacy.replace('command = "ocx"', 'command = "custom-ocx"');
    expect(transformManagedAgyTaskMcpServer(userEdited, true)).toBe(userEdited);
    expect(transformManagedAgyTaskMcpServer(userEdited, false, true)).toBe(userEdited);
  } finally {
    restoreFixture();
  }
}

function assertPreservesEditedOrExtendedAGYTablesEvenWhenTheOriginal() {
  try {
    const managed = transformManagedAgyTaskMcpServer('model = "native"\r\n', true);
    for (const custom of [
      managed.replace('"ocx"', '"custom-ocx"'),
      managed.replace('"mcp"', '"different"'),
      managed.replace('command = "ocx"\r\n', ""),
      managed + 'env = { MODE = "custom" }\r\n',
      managed + 'note = """\r\n[other]\r\n\r\n"""\r\n',
      managed + '[other]\r\n[mcp_servers."opencodex_agy_task".env]\r\nMODE = "custom"\r\n',
    ]) {
      expect(transformManagedAgyTaskMcpServer(custom, false)).toBe(custom);
      expect(transformManagedAgyTaskMcpServer(custom, true)).toBe(custom);
    }
  } finally {
    restoreFixture();
  }
}

function assertRemovesOnlyGeneratedLinesPreservingBOMCRLFTrailingCommentsAnd() {
  try {
    const base = '\uFEFFmodel = "native"\r\n\r\n';
    const suffix = '# keep this note\r\n\r\n[mcp_servers.other]\r\ncommand = "mine"';
    const current = transformManagedAgyTaskMcpServer(base, true) + suffix;
    expect(transformManagedAgyTaskMcpServer(current, true)).toBe(current);
    const restored = transformManagedAgyTaskMcpServer(current, false);
    expect(restored).toBe(base + suffix);
    expect(transformManagedAgyTaskMcpServer(restored, false)).toBe(restored);
  } finally {
    restoreFixture();
  }
}

function assertRecognizesTOMLHeaderVariantsAndIgnoresMarkersHeadersInsideMultiline() {
  try {
    const baseToml = 'model = "gpt-6.1-sol"\n';
    const variants = [
      `${baseToml}\n[ mcp_servers . "opencodex_agy_task" ] # comment\ncommand = "custom"\n`,
      `${baseToml}\n['mcp_servers'.'opencodex_agy_task']\ncommand = "custom"\n`,
      `${baseToml}\n[mcp_servers.opencodex_agy_task.env]\nFOO = "1"\n`,
      `${baseToml}\n[mcp_servers]\nopencodex_agy_task = { command = "custom" }\n`,
      `${baseToml}mcp_servers = { opencodex_agy_task = { command = "custom" } }\n`,
      `${baseToml}mcp_servers."opencodex_agy_task".command = "custom"\n`,
      `${baseToml}[mcp_servers]\nopencodex_agy_task.command = "custom"\n`,
    ];
    for (const variant of variants) {
      expect(transformManagedAgyTaskMcpServer(variant, true)).toBe(variant);
      expect(transformManagedAgyTaskMcpServer(variant, false)).toBe(variant);
    }

    const withMultiline = [
      'model = "gpt-6.1-sol"',
      'note = """',
      AGY_TASK_MCP_MARKER_LINE,
      AGY_TASK_MCP_TABLE_HEADER,
      'command = "not-real"',
      '"""',
      '',
    ].join("\n");
    expect(transformManagedAgyTaskMcpServer(withMultiline, false)).toBe(withMultiline);

    const enabled = transformManagedAgyTaskMcpServer(withMultiline, true);
    expect(enabled).toContain(withMultiline.trimEnd());
    expect(enabled.split(AGY_TASK_MCP_MARKER_LINE)).toHaveLength(3);
    expect(transformManagedAgyTaskMcpServer(enabled, false)).toBe(withMultiline);
  } finally {
    restoreFixture();
  }
}

async function assertInvokeAgySubagentTaskDelegatesWholeTaskDirectlyToAgyAcpSandbox() {
  try {
    const root = mkdtempSync(join(tmpdir(), "ocx-subagent-bridge-"));
    tempRoots.push(root);
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    const tempDir = join(root, "temp-ws");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(tempDir, ".tmp"), { recursive: true });

    const child = new FakeAgyChild();
    let buf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: string };
        if (msg.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          child.emitFrame({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "sess-bridge-1",
              configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }],
            },
          });
        } else if (msg.method === "session/prompt") {
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-bridge-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "Completed via agy subagent bridge." } } },
          });
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const tempWorkspace: TurnWorkspace = {
      dir: tempDir,
      tmp: join(tempDir, ".tmp"),
      remove: async () => { rmSync(tempDir, { recursive: true, force: true }); },
    };

    const launches: string[][] = [];
    const result = await invokeAgySubagentTask(
      { task: "Complete task", workspace },
      {
        config: {
          enabled: true,
          allowedWorkspaces: [workspace],
          defaultTimeoutMs: 30_000,
          maxConcurrentTasks: 2,
          executionMode: "default",
        },
        configDir,
      },
      {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.28" }),
        createTempWorkspace: async () => tempWorkspace,
        reap: async () => child.finishExit(0),
        spawn: (_binary, args) => {
          launches.push(args);
          return child as unknown as AgyAcpChild;
        },
        runGit: async () => null,
        limiter: createAgyDelegationLimiter(),
      },
    );

    expect(result.status).toBe("completed");
    expect(launches).toEqual([["acp", "--sandbox"]]);
    expect(result.summary).toContain("Completed via agy subagent bridge.");
  } finally {
    restoreFixture();
  }
}

export async function assertAgyManagedServer() {
  await assertEmitsGuidanceOnlyWhenAgyDelegationIsEnabledOnACollab();
  assertManagesMarkerOwnedMcpServersOpencodexAgyTaskIdempotentlyWithout();
  assertUpgradesThePreviousGeneratedMCPBlockAndStillRemovesIt();
  assertUpgradesUnterminatedLegacyAssignmentsWithoutConcatenatingLinesOrAddingA();
  assertPreservesAnExtendedLegacyMCPTableDuringUpgradeAndRemoval();
  assertPreservesEditedOrExtendedAGYTablesEvenWhenTheOriginal();
  assertRemovesOnlyGeneratedLinesPreservingBOMCRLFTrailingCommentsAnd();
  assertRecognizesTOMLHeaderVariantsAndIgnoresMarkersHeadersInsideMultiline();
  await assertInvokeAgySubagentTaskDelegatesWholeTaskDirectlyToAgyAcpSandbox();
}
