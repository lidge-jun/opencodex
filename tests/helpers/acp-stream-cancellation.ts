import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "../../src/adapters/agy-acp/process";
import { resolveAgyDelegationConfig } from "../../src/agy-delegation/config";
import { createAgyDelegationMcpServer } from "../../src/agy-delegation/mcp-server";
import { createAgyDelegationLimiter, runAgyDelegatedTask, type AgyDelegationDeps } from "../../src/agy-delegation/runner";
import { createSafeEventDispatcher, createSafeProgressDispatcher, formatStreamEventProgressMessage, type AgyDelegationStreamEvent } from "../../src/agy-delegation/stream-events";

class FakeAgyChild extends EventEmitter {
stdin = new PassThrough();
stdout = new PassThrough();
stderr = new PassThrough();
pid = 5151;
exitCode: number | null = null;
signalCode: NodeJS.Signals | null = null;

kill(): boolean {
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

const DEFAULT_OPTIONS = [
{
  id: "model",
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
  category: "mode",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default" },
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

function makeTempWorkspace(root: string): TurnWorkspace {
const dir = join(root, "temp-ws");
const tmp = join(dir, ".tmp");
mkdirSync(tmp, { recursive: true });
return {
  dir,
  tmp,
  remove: async () => { rmSync(dir, { recursive: true, force: true }); },
};
}

function makeDeps(root: string, child: FakeAgyChild): AgyDelegationDeps {
return {
  resolveBinary: () => process.execPath,
  probeVersion: async () => ({ ok: true, version: "1.5.28" }),
  createTempWorkspace: async () => makeTempWorkspace(root),
  reap: async () => child.finishExit(0),
  spawn: (() => child as unknown as AgyAcpChild) as AgyAcpSpawn,
  runGit: async () => null,
  limiter: createAgyDelegationLimiter(),
};
}

function restoreFixture() {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
}

function assertMCPProgressNeverIncludesCompleteOrFragmentedCredentials() {
  try {
    for (const text of ["sk-" + "x".repeat(22), "ghp_ab", "cdefghij"]) {
      expect(formatStreamEventProgressMessage({ type: "text_delta", text })).toBe("Antigravity output streaming");
    }
  } finally {
    restoreFixture();
  }
}

async function assertSafeDispatchersAbsorbRejectedAsyncObservers() {
  try {
    const eventDispatcher = createSafeEventDispatcher(async () => {
      throw new Error("async event observer failed");
    });
    const progressDispatcher = createSafeProgressDispatcher(async () => {
      throw new Error("async progress observer failed");
    });

    expect(() => eventDispatcher({ type: "text_delta", text: "output" })).not.toThrow();
    expect(() => progressDispatcher({ phase: "running", toolCallsObserved: 0 })).not.toThrow();
    await Promise.resolve();
  } finally {
    restoreFixture();
  }
}

async function assertStreamsPhaseRedactedThoughtTextDeltasToolCallsAndUsage() {
  try {
    const root = makeTempDir("ocx-agy-stream-");
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const fakeSecret = ["sk-", "secret1234567890abcdef"].join("");
    const child = new FakeAgyChild();
    const receivedFrames: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    let buf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        receivedFrames.push(msg);
        if (msg.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-stream", configOptions: DEFAULT_OPTIONS } });
        } else if (msg.method === "session/prompt") {
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "agent_thought_chunk", content: { text: "Checking thought before s" } } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "agent_thought_chunk", content: { text: "k" } } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "agent_thought_chunk", content: { text: `-secret1234567890abcdef thought after` } } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read file", kind: "read", status: "pending" } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", title: "Read file", status: "completed" } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "usage_update", used: 1200, size: 128000 } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "agent_message_chunk", content: { text: "Done! Token s" } } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "agent_message_chunk", content: { text: "k-" } } },
          });
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-stream", update: { sessionUpdate: "agent_message_chunk", content: { text: "secret1234567890abcdef omitted." } } },
          });
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
        }
      }
    });

    const events: AgyDelegationStreamEvent[] = [];
    const result = await runAgyDelegatedTask(
      { task: "Inspect repo", workspace },
      {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
        configDir,
        onEvent: event => events.push(event),
      },
      makeDeps(root, child),
    );

    expect(result.status).toBe("completed");
    expect(result.observed.toolCallsObserved).toBe(1);
    const sessionNew = receivedFrames.find(f => f.method === "session/new");
    const disabled = ((sessionNew?.params?._meta as { antigravity?: { disabledTools?: string[] } } | undefined)?.antigravity?.disabledTools) ?? [];
    expect(disabled).not.toContain("run_command");
    expect(disabled).not.toContain("read_file");

    expect(events.map(e => e.type)).toContain("phase");
    expect(events.map(e => e.type)).toContain("thought_delta");
    expect(events.map(e => e.type)).toContain("tool_call");
    expect(events.map(e => e.type)).toContain("tool_call_update");
    expect(events.map(e => e.type)).toContain("text_delta");
    const finalTextIndex = events.reduce((last, event, index) => event.type === "text_delta" ? index : last, -1);
    const completedIndex = events.findIndex(event => event.type === "phase" && event.phase === "completed");
    expect(completedIndex).toBeGreaterThan(finalTextIndex);
    expect(events.find(e => e.type === "usage_update")).toEqual({
      type: "usage_update",
      usage: { inputTokens: 1200, outputTokens: 0, contextTotalTokens: 1200 },
    });

    const thoughtText = events.filter(e => e.type === "thought_delta").map(e => e.text).join("");
    const outputText = events.filter(e => e.type === "text_delta").map(e => e.text).join("");
    expect(thoughtText).not.toContain(fakeSecret);
    expect(outputText).not.toContain(fakeSecret);
    const credentialBody = fakeSecret.slice("sk-".length);
    expect(thoughtText).not.toContain(credentialBody);
    expect(outputText).not.toContain(credentialBody);
    expect(thoughtText).toContain("Checking thought before");
    expect(thoughtText).toContain("thought after");
    expect(outputText).toContain("Done! Token");
    expect(outputText).toContain("omitted.");
    expect(result.summary).not.toContain(fakeSecret);
    expect(result.summary).not.toContain(credentialBody);
  } finally {
    restoreFixture();
  }
}

async function assertAbortMidPromptPreservesPartialOutputClosedStdin() {
  for (const closed of [false, true] as const) {
    try {
      const root = makeTempDir("ocx-agy-cancel-");
      const workspace = join(root, "repo");
      const configDir = join(root, "ocx-home");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(configDir, { recursive: true });

      const child = new FakeAgyChild();
      const controller = new AbortController();
      const cancelFrames: Array<Record<string, unknown>> = [];
      let buf = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", chunk => {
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
            child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cancel-1", configOptions: DEFAULT_OPTIONS } });
          } else if (msg.method === "session/prompt") {
            child.emitFrame({ jsonrpc: "2.0", method: "session/update",
              params: { sessionId: "sess-cancel-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "INVALID_ARG" } } } });
            if (closed) child.stdin.end();
            setImmediate(() => controller.abort());
          } else if (msg.method === "session/cancel") {
            cancelFrames.push(msg);
            child.emitFrame({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });
          }
        }
      });

      const events: AgyDelegationStreamEvent[] = [];
      const result = await runAgyDelegatedTask(
        { task: "Long task", workspace },
        {
          config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
          configDir,
          signal: controller.signal,
          onEvent: event => events.push(event),
        },
        makeDeps(root, child),
      );

      expect(result.status).toBe("cancelled");
      expect(events.filter(e => e.type === "text_delta").map(e => e.text).join("")).toContain("INVALID_ARG");
      if (closed) {
        expect(cancelFrames).toHaveLength(0);
        return;
      }
      expect(cancelFrames).toHaveLength(1);
      expect(cancelFrames[0]).toMatchObject({ method: "session/cancel", params: { sessionId: "sess-cancel-1" } });
      expect(events.some(e => e.type === "phase" && e.phase === "cancelling")).toBe(true);
    } finally {
      restoreFixture();
    }
  }
}

async function assertAbortInsideSynchronousOnEventCallbackCancelsWithoutSendingStrayPrompt() {
  try {
    const root = makeTempDir("ocx-agy-sync-abort-");
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const child = new FakeAgyChild();
    const controller = new AbortController();
    const sawMethods: string[] = [];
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
        if (msg.method) sawMethods.push(msg.method);
        if (msg.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-abort-init", configOptions: DEFAULT_OPTIONS } });
        } else if (msg.method === "session/cancel") {
          child.emitFrame({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });
        }
      }
    });

    const result = await runAgyDelegatedTask(
      { task: "Abort early", workspace },
      {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
        configDir,
        signal: controller.signal,
        onEvent: event => {
          if (event.type === "phase" && event.phase === "initializing") controller.abort();
        },
      },
      makeDeps(root, child),
    );

    expect(result.status).toBe("cancelled");
    expect(sawMethods).not.toContain("session/prompt");
  } finally {
    restoreFixture();
  }
}

async function assertMCPDelegateAntigravityTaskForwardsStreamingProgressEvents() {
  try {
    const root = makeTempDir("ocx-agy-mcp-stream-");
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const progressMessages: string[] = [];
    const host = createAgyDelegationMcpServer(
      { configDir },
      {
        readConfig: () => resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
        runTask: async (_req, opts) => {
          opts.onEvent?.({ type: "phase", phase: "running", sessionId: "sess-mcp-1", toolCallsObserved: 0 });
          opts.onEvent?.({ type: "tool_call", toolCallId: "tc-1", title: "Edit file", toolCallsObserved: 1 });
          for (let i = 0; i < 1000; i++) {
            opts.onEvent?.({ type: "text_delta", text: "Applied fix" });
            opts.onEvent?.({ type: "thought_delta", text: "Thinking" });
          }
          opts.onEvent?.({ type: "phase", phase: "completed", sessionId: "sess-mcp-1", toolCallsObserved: 1 });
          return {
            status: "completed",
            summary: "Applied fix",
            changedFiles: [],
            observed: {
              gitRepo: false,
              changedFiles: [],
              changedFilesStatus: "unavailable",
              headChanged: false,
              snapshotTruncated: false,
              attribution: "workspace_delta_not_process_isolated",
              toolCallsObserved: 1,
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
            agentReported: { summary: "Applied fix", changedFiles: [], verificationClaims: [] },
            diagnostics: { code: "acp_end_turn", message: "done", outputTruncated: false },
            durationMs: 10,
          };
        },
      },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([host.server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const callResult = await client.callTool(
        {
          name: "delegate_antigravity_task",
          arguments: { task: "Fix bug", workspace },
          _meta: { progressToken: "tok-1" },
        },
        undefined,
        {
          onprogress: p => {
            if (typeof p.message === "string") progressMessages.push(p.message);
          },
        },
      );
      expect(callResult.isError).toBe(false);
      expect(progressMessages.some(m => m.includes("running"))).toBe(true);
      expect(progressMessages.some(m => m.includes("Edit file"))).toBe(true);
      expect(progressMessages).toContain("Antigravity output streaming");
      expect(progressMessages.filter(m => m === "Antigravity output streaming")).toHaveLength(1);
      expect(progressMessages.filter(m => m === "Antigravity reasoning streaming")).toHaveLength(1);
      expect(progressMessages.some(m => m.includes("Applied fix"))).toBe(false);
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

async function assertMCPDirectDelegationReturnsASessionIdThatContinuesInThe() {
  try {
    const root = makeTempDir("ocx-agy-mcp-session-");
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const child = new FakeAgyChild();
    const methods: string[] = [];
    let promptCount = 0;
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", chunk => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const frame = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        if (frame.method) methods.push(frame.method);
        if (frame.method === "initialize") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (frame.method === "session/new") {
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "sess-mcp-retained", configOptions: DEFAULT_OPTIONS } });
        } else if (frame.method === "session/prompt") {
          promptCount += 1;
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-mcp-retained", update: { sessionUpdate: "agent_message_chunk", content: { text: `Turn ${promptCount} done` } } },
          });
          child.emitFrame({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const host = createAgyDelegationMcpServer(
      { configDir },
      {
        readConfig: () => resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
        runnerDeps: makeDeps(root, child),
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([host.server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const first = await client.callTool({ name: "delegate_antigravity_task", arguments: { task: "First turn", workspace } });
      const firstResult = JSON.parse(first.content[0]!.type === "text" ? first.content[0].text : "{}") as { sessionId?: string };
      expect(firstResult.sessionId).toBeTruthy();

      const second = await client.callTool({ name: "delegate_antigravity_task", arguments: { task: "Follow up", workspace, sessionId: firstResult.sessionId } });
      expect(second.isError).toBe(false);
      expect(promptCount).toBe(2);
      expect(methods.filter(method => method === "session/new")).toHaveLength(1);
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

async function assertSkipsThoughtLevelConfigOptionWhenOrchestratorModelIsSelected() {
  try {
    const root = makeTempDir("ocx-agy-orch-");
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const child = new FakeAgyChild();
    const setConfigCalls: Array<Record<string, unknown>> = [];
    let currentOptions = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      },
    ];
    let buf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", chunk => {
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
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-orch", configOptions: currentOptions } });
        } else if (msg.method === "session/set_config_option") {
          setConfigCalls.push(msg.params ?? {});
          if (msg.params?.configId === "model") {
            // Live agy 1.6.4 drops thought_level when switching to Orchestrator.
            currentOptions = currentOptions
              .filter(opt => opt.id !== "thought_level")
              .map(opt => opt.id === "model" ? { ...opt, currentValue: String(msg.params?.value) } : opt);
          }
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { configOptions: currentOptions } });
        } else if (msg.method === "session/prompt") {
          child.emitFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-orch", update: { sessionUpdate: "agent_message_chunk", content: { text: "Orchestrator OK" } } },
          });
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });

    const result = await runAgyDelegatedTask(
      { task: "Plan and execute", workspace, model: "gemini-pro-orchestrator", reasoningEffort: "high" },
      {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
        configDir,
      },
      makeDeps(root, child),
    );

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Orchestrator OK");
    expect(setConfigCalls.map(c => c.configId)).toEqual(["model"]);
  } finally {
    restoreFixture();
  }
}

async function assertThrowingOnEventCallbackDoesNotBreakSessionCancelOrCleanup() {
  try {
    const root = makeTempDir("ocx-agy-throwing-event-");
    const workspace = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const child = new FakeAgyChild();
    const controller = new AbortController();
    const cancelFrames: Array<Record<string, unknown>> = [];
    let reaped = false;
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
          child.emitFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-throw-1", configOptions: DEFAULT_OPTIONS } });
        } else if (msg.method === "session/prompt") {
          setImmediate(() => controller.abort());
        } else if (msg.method === "session/cancel") {
          cancelFrames.push(msg);
          child.emitFrame({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });
        }
      }
    });

    const result = await runAgyDelegatedTask(
      { task: "Throw in callback", workspace },
      {
        config: resolveAgyDelegationConfig({ enabled: true, allowedWorkspaces: [workspace], executionMode: "default" }),
        configDir,
        signal: controller.signal,
        onEvent: () => { throw new Error("observer boom"); },
      },
      {
        ...makeDeps(root, child),
        reap: async () => {
          reaped = true;
          child.finishExit(0);
        },
      },
    );

    expect(result.status).toBe("cancelled");
    expect(cancelFrames).toHaveLength(1);
    expect(reaped).toBe(true);
  } finally {
    restoreFixture();
  }
}

export async function assertAcpStreamCancellation() {
  assertMCPProgressNeverIncludesCompleteOrFragmentedCredentials();
  await assertSafeDispatchersAbsorbRejectedAsyncObservers();
  await assertStreamsPhaseRedactedThoughtTextDeltasToolCallsAndUsage();
  await assertAbortMidPromptPreservesPartialOutputClosedStdin();
  await assertAbortInsideSynchronousOnEventCallbackCancelsWithoutSendingStrayPrompt();
  await assertMCPDelegateAntigravityTaskForwardsStreamingProgressEvents();
  await assertMCPDirectDelegationReturnsASessionIdThatContinuesInThe();
  await assertSkipsThoughtLevelConfigOptionWhenOrchestratorModelIsSelected();
  await assertThrowingOnEventCallbackDoesNotBreakSessionCancelOrCleanup();
}
