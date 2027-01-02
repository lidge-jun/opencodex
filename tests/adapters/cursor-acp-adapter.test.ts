import { afterEach, describe, expect, test } from "bun:test";
import { isProxyError } from "../../src/lib/client-error-body";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createCursorAcpAdapter, type CursorAcpDeps } from "../../src/adapters/cursor-acp/adapter";
import {
  CURSOR_ACP_DEFAULT_ARGS,
  GROK_REFUSAL_MESSAGE,
  clearCursorVersionCacheForTests,
} from "../../src/adapters/cursor-acp/binary";
import { CURSOR_SIGN_IN_HINT, discoverCursorAcpModels, testCursorAcpProvider } from "../../src/adapters/cursor-acp/probe";
import { reapCursorProcessTree, type CursorAcpChild, type CursorAcpSpawn } from "../../src/adapters/cursor-acp/process";
import {
  clearKeptCursorSessionsForTests,
  keptCursorSessionStats,
} from "../../src/adapters/cursor-acp/session-cache";
import { createCursorProcessRegistry, trackCursorChild } from "../../src/adapters/cursor-acp/shutdown";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";

const PROVIDER: OcxProviderConfig = {
  adapter: "cursor-acp",
  baseUrl: "https://cursor.com/cli",
  authMode: "key",
  defaultModel: "auto",
};

interface FakeCursorRecord {
  spawnCount: number;
  spawnArgs: string[][];
  spawnEnvs: Array<Record<string, string>>;
  framesBySpawn: Array<Array<Record<string, unknown>>>;
}

interface FakeCursorOptions {
  scenario?:
    | "normal"
    | "grok-init"
    | "grok-version"
    | "auth-401"
    | "extensions"
    | "mcp-tool"
    | "mcp-tool-failed-sibling"
    | "mcp-permission"
    | "subagent"
    | "midturn-switch"
    | "no-model-selector";
  supportsResume?: boolean;
  loadSession?: boolean;
  currentMode?: string;
  image?: boolean; audio?: boolean;
}

function createFakeCursorHarness(opts: FakeCursorOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ocx-fake-cursor-"));
  const fakeBin = join(dir, "cursor-agent");
  writeFileSync(fakeBin, "#!/bin/sh\necho fake\n");

  const record: FakeCursorRecord = {
    spawnCount: 0,
    spawnArgs: [],
    spawnEnvs: [],
    framesBySpawn: [],
  };

  let nextPid = 41_000;
  const liveChildren: Array<{ child: CursorAcpChild; killed: boolean }> = [];

  const spawn: CursorAcpSpawn = (_binary, args, options) => {
    const spawnIndex = record.spawnCount++;
    record.spawnArgs.push([...args]);
    record.spawnEnvs.push({ ...options.env });
    const receivedFrames: Array<Record<string, unknown>> = [];
    record.framesBySpawn.push(receivedFrames);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      pid: nextPid++,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(sig?: NodeJS.Signals | number) {
        if (child.exitCode !== null || child.signalCode !== null) return true;
        child.signalCode = typeof sig === "string" ? sig : "SIGTERM";
        entry.killed = true;
        stdout.end();
        stderr.end();
        queueMicrotask(() => {
          emitter.emit("exit", null, child.signalCode);
          emitter.emit("close", null, child.signalCode);
        });
        return true;
      },
    }) as unknown as CursorAcpChild;
    const entry = { child, killed: false };
    liveChildren.push(entry);

    const sendFrame = (obj: Record<string, unknown>) => {
      if (!stdout.writableEnded) stdout.write(`${JSON.stringify(obj)}\n`);
    };

    const closeNormal = (code = 0) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      (child as { exitCode: number | null }).exitCode = code;
      stdout.end();
      stderr.end();
      queueMicrotask(() => {
        emitter.emit("exit", code, null);
        emitter.emit("close", code, null);
      });
    };

    // Short probe subcommands
    if (args.includes("--version")) {
      queueMicrotask(() => {
        stdout.write(opts.scenario === "grok-version" ? "grok 2026.12.01\n" : "cursor-agent 2026.12.01\n");
        closeNormal(0);
      });
      return child;
    }
    if (args.includes("status")) {
      queueMicrotask(() => {
        stdout.write(opts.scenario === "auth-401" ? "Not logged in\n" : "Logged in as dev@cursor.test\n");
        closeNormal(0);
      });
      return child;
    }
    if (args.includes("--list-models")) {
      queueMicrotask(() => {
        stdout.write("Available models:\n\nclaude-4.5-sonnet - Claude 4.5 Sonnet (current) (default)\ngpt-5 - GPT 5\n");
        closeNormal(0);
      });
      return child;
    }

    // Long-lived ACP JSON-RPC server
    let pendingPromptId: unknown;
    let promptCount = 0;
    let buf = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        receivedFrames.push(msg);
        const method = typeof msg.method === "string" ? msg.method : "";
        const id = msg.id;

        if (method === "initialize") {
          sendFrame({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: 1,
              agentInfo: {
                name: opts.scenario === "grok-init" ? "grok-build" : "cursor-agent",
                version: "2026.12.01",
              },
              agentCapabilities: {
                loadSession: opts.loadSession ?? true,
                promptCapabilities: { image: opts.image ?? true, audio: opts.audio ?? true },
                sessionCapabilities: {
                  systemPrompt: {},
                  ...(opts.supportsResume !== false ? { resume: {} } : {}),
                },
              },
            },
          });
          continue;
        }

        if (method === "session/new" || method === "session/resume" || method === "session/load") {
          if (opts.scenario === "auth-401") {
            sendFrame({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "Authentication required (401)" },
            });
            continue;
          }
          const sessionId = method === "session/new"
            ? `cur-sess-${spawnIndex}`
            : String((msg.params as Record<string, unknown>)?.sessionId ?? `cur-sess-${spawnIndex}`);
          sendFrame({
            jsonrpc: "2.0",
            id,
            result: {
              sessionId,
              modes: {
                currentModeId: opts.currentMode ?? "agent",
                availableModes: [
                  { id: "agent", name: "Agent" },
                  { id: "ask", name: "Ask" },
                  { id: "plan", name: "Plan" },
                ],
              },
              ...(opts.scenario === "no-model-selector"
                ? { configOptions: [] }
                : {
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "claude-4.5-sonnet",
                      options: [
                        { value: "auto", name: "Auto" },
                        { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
                        { value: "gpt-5", name: "GPT 5" },
                      ],
                    },
                  ],
                }),
            },
          });
          continue;
        }

        if (method === "session/set_mode" || method === "session/set_config_option") {
          sendFrame({ jsonrpc: "2.0", id, result: {} });
          continue;
        }

        if (method === "session/cancel") {
          if (pendingPromptId !== undefined) {
            const replyId = pendingPromptId;
            pendingPromptId = undefined;
            sendFrame({ jsonrpc: "2.0", id: replyId, result: {
              stopReason: "cancelled", usage: { inputTokens: 80, outputTokens: 20, cachedRead: 200 },
            } });
            if (opts.scenario === "mcp-tool-failed-sibling") {
              for (const status of ["failed", "cancelled"]) {
                sendFrame({
                  jsonrpc: "2.0", method: "session/update",
                  params: { sessionId: `cur-sess-${spawnIndex}`, update: {
                    sessionUpdate: "tool_call", toolCallId: `cursor-mcp-${status}-sib`, status,
                    kind: "other", title: "opencodex: read_file",
                    rawInput: { providerIdentifier: "opencodex", toolName: "read_file", args: { path: status + ".ts" } },
                  } },
                });
              }
            }
          }
          continue;
        }

        if (method === "session/prompt") {
          promptCount++;
          const sessionId = String((msg.params as Record<string, unknown>)?.sessionId ?? "cur-sess-0");
          if (opts.scenario === "extensions") {
            pendingPromptId = id;
            sendFrame({
              jsonrpc: "2.0", id: 901, method: "cursor/update_todos",
              params: { toolCallId: "todo-1", merge: false, todos: [{ id: "1", content: "Inspect", status: "in_progress" }] },
            });
            sendFrame({
              jsonrpc: "2.0", id: 902, method: "cursor/ask_question",
              params: { sessionId, questions: [{ id: "q1", question: "Proceed?", options: [{ id: "y", label: "Yes" }] }] },
            });
            sendFrame({
              jsonrpc: "2.0", id: 903, method: "cursor/create_plan",
              params: { sessionId, plan: "# Plan\n1. Ship" },
            });
            continue;
          }

          if ((opts.scenario === "mcp-tool" || opts.scenario === "mcp-tool-failed-sibling") && promptCount === 1) {
            pendingPromptId = id;
            sendFrame({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "cursor-mcp-1",
                  kind: "other",
                  title: "opencodex: read_file",
                  status: "in_progress",
                  rawInput: {
                    providerIdentifier: "opencodex",
                    toolName: "read_file",
                    args: { path: "src/index.ts" },
                  },
                },
              },
            });
            continue;
          }

          if (opts.scenario === "mcp-permission" && promptCount === 1) {
            pendingPromptId = id;
            sendFrame({
              jsonrpc: "2.0",
              id: 950,
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: {
                  toolCallId: "cursor-perm-1",
                  kind: "other",
                  title: "opencodex: read_file",
                  status: "pending",
                  content: [{ type: "content", content: { type: "text", text: '```json\n{"path":"package.json"}\n```' } }],
                },
                options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
              },
            });
            continue;
          }

          if (opts.scenario === "midturn-switch") {
            sendFrame({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gpt-5",
                      options: [
                        { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
                        { value: "gpt-5", name: "GPT 5" },
                      ],
                    },
                  ],
                },
              },
            });
            pendingPromptId = id;
            continue;
          }

          if (opts.scenario === "subagent") {
            // Child session chatter must not leak into root output text.
            sendFrame({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "child-subagent-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child-secret-noise" } },
              },
            });
          }

          sendFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning..." } },
            },
          });
          sendFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply #${promptCount}` } },
            },
          });
          sendFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 500, size: 200_000 } },
          });
          sendFrame({
            jsonrpc: "2.0",
            id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 120, outputTokens: 30, cachedRead: 350, cachedWrite: 20 },
            },
          });
          continue;
        }

        // Response from client to extension request 903 -> finish extensions turn
        if (!method && id === 903 && pendingPromptId !== undefined) {
          const replyId = pendingPromptId;
          pendingPromptId = undefined;
          sendFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: `cur-sess-${spawnIndex}`,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "extensions-ok" } },
            },
          });
          sendFrame({ jsonrpc: "2.0", id: replyId, result: { stopReason: "end_turn" } });
        }
      }
    });

    return child;
  };

  const reap = async (child: CursorAcpChild) => {
    child.kill("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 5));
  };

  const deps: CursorAcpDeps = {
    spawn,
    reap,
    resolveBinary: () => fakeBin,
    hostEnv: {},
    clientVersion: "2.100.0",
  };

  return {
    deps,
    fakeBin,
    record,
    liveChildren,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeParsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "cursor-acp/claude-4.5-sonnet",
    stream: true,
    options: {},
    context: {
      systemPrompt: ["You are helpful."],
      messages: [{ role: "user", content: "hello", timestamp: 0 }],
    },
    ...overrides,
  };
}

afterEach(async () => {
  await clearKeptCursorSessionsForTests();
  clearCursorVersionCacheForTests();
  resetOptionalShutdownHooksForTests();
});

describe("cursor-acp adapter end-to-end", () => {
  test("completes handshake with --disable-auto-update acp, _meta capabilities, mode, model, thinking, text, and cached usage", async () => {
    const h = createFakeCursorHarness({ currentMode: "ask" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const events: AdapterEvent[] = [];
      const request = makeParsed();
      request.context.messages = [{ role: "user", timestamp: 0, content: [
        { type: "audio", format: "wav", data: "AQID", text: "sound" }, { type: "text", text: "a".repeat(190_000) },
      ] }];
      await adapter.runTurn!(request, {}, e => events.push(e));
      const prompt = JSON.stringify(h.record.framesBySpawn[1]!.find(f => f.method === "session/prompt")?.params);
      expect(prompt.includes('"type":"audio"')).toBe(true);
      expect(prompt.length).toBeGreaterThan(190_000);
      expect(h.record.spawnArgs[1]).toEqual([...CURSOR_ACP_DEFAULT_ARGS]);
      const init = h.record.framesBySpawn[1]!.find(f => f.method === "initialize") as { params: { clientCapabilities: unknown } };
      expect(init.params.clientCapabilities).toEqual({ _meta: { parameterizedModelPicker: true, subagents: {} } });
      expect(h.record.framesBySpawn[1]!.some(f => f.method === "session/set_mode")).toBe(true);

      expect(events.some(e => e.type === "thinking_delta" && e.thinking === "reasoning...")).toBe(true);
      expect(events.some(e => e.type === "text_delta" && e.text === "reply #1")).toBe(true);
      const done = events.find(e => e.type === "done");
      expect(done).toMatchObject({
        type: "done",
        usage: {
          inputTokens: 490,
          outputTokens: 30,
          cachedInputTokens: 350,
          cacheReadInputTokens: 350,
          cacheCreationInputTokens: 20,
          contextTotalTokens: 500,
        },
      });
    } finally {
      h.cleanup();
    }
  });

  test("refuses Grok Build on both --version probe and ACP initialize agentInfo", async () => {
    const grokVersion = createFakeCursorHarness({ scenario: "grok-version" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, grokVersion.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), {}, e => events.push(e));
      expect(events[0]).toMatchObject({ type: "error", status: 503, code: "cursor_acp_grok_binary" });
      expect(grokVersion.record.spawnCount).toBe(1); // Only --version ran; ACP never spawned
    } finally {
      grokVersion.cleanup();
    }

    clearCursorVersionCacheForTests();
    const grokInit = createFakeCursorHarness({ scenario: "grok-init" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, grokInit.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), {}, e => events.push(e));
      expect(events[0]).toMatchObject({
        type: "error",
        status: 503,
        code: "cursor_acp_grok_binary",
        message: GROK_REFUSAL_MESSAGE,
      });
    } finally {
      grokInit.cleanup();
    }
  });

  test("maps auth 401 / -32000 into HTTP 401 authentication_error with actionable sign-in hint", async () => {
    const h = createFakeCursorHarness({ scenario: "auth-401" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), {}, e => events.push(e));
      expect(events[0]).toMatchObject({
        type: "error",
        status: 401,
        errorType: "authentication_error",
        code: "cursor_acp_auth_required",
        message: CURSOR_SIGN_IN_HINT,
      });
    } finally {
      h.cleanup();
    }
  });

  test("handles cursor/update_todos, cursor/ask_question, and cursor/create_plan without hanging", async () => {
    const h = createFakeCursorHarness({ scenario: "extensions" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), {}, e => events.push(e));
      expect(events.some(e => e.type === "text_delta" && e.text === "extensions-ok")).toBe(true);
      expect(events.some(e => e.type === "done")).toBe(true);
      const replies = h.record.framesBySpawn[1]!.filter(f => !f.method && typeof f.id === "number");
      expect(replies).toContainEqual({ jsonrpc: "2.0", id: 901, result: {} });
      expect(replies).toContainEqual({ jsonrpc: "2.0", id: 902, result: { outcome: { outcome: "cancelled" } } });
      expect(replies).toContainEqual({ jsonrpc: "2.0", id: 903, result: { outcome: { outcome: "cancelled" } } });
    } finally {
      h.cleanup();
    }
  });

  test("isolates child subagent updates from root output text", async () => {
    const h = createFakeCursorHarness({ scenario: "subagent" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), {}, e => events.push(e));
      const allText = events.filter(e => e.type === "text_delta").map(e => e.text).join("");
      expect(allText).toBe("reply #1");
      expect(allText).not.toContain("child-secret-noise");
    } finally {
      h.cleanup();
    }
  });

  test("captures Cursor mcp_identity tool calls with 37-char call IDs and reuses live child on toolResult continuation", async () => {
    const h = createFakeCursorHarness({ scenario: "mcp-tool" });
    const owner = { key: "owner-tool-1", signal: new AbortController().signal };
    const tools = [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }];
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const turn1Events: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          context: { systemPrompt: ["sys"], tools, messages: [{ role: "user", content: "read index", timestamp: 0 }] },
        }),
        {},
        e => turn1Events.push(e),
      );

      const start = turn1Events.find(e => e.type === "tool_call_start");
      const delta = turn1Events.find(e => e.type === "tool_call_delta");
      const done1 = turn1Events.find(e => e.type === "done");
      expect(start?.type).toBe("tool_call_start");
      if (start?.type !== "tool_call_start") throw new Error("expected tool_call_start");
      expect(start.id).toMatch(/^call_[0-9a-f]{32}$/);
      expect(start.id.length).toBe(37);
      expect(start.name).toBe("read_file");
      expect(delta).toEqual({ type: "tool_call_delta", arguments: JSON.stringify({ path: "src/index.ts" }) });
      expect(done1).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
      expect(keptCursorSessionStats()).toEqual({ kept: 1, live: 1 });

      // Turn 2: deliver toolResult with exact 37-char call ID -> must reuse live child (no new spawn!)
      const turn2Events: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          context: {
            systemPrompt: ["sys"],
            tools,
            messages: [
              { role: "user", content: "read index", timestamp: 0 },
              { role: "assistant", content: [{ type: "toolCall", id: start.id, name: "read_file", arguments: { path: "src/index.ts" } }], timestamp: 0 },
              { role: "toolResult", toolCallId: start.id, content: "export const x = 1;", isError: false, timestamp: 0 },
            ],
          },
        }),
        {},
        e => turn2Events.push(e),
      );

      expect(h.record.spawnCount).toBe(2);
      const acpPrompts = h.record.framesBySpawn[1]!.filter(f => f.method === "session/prompt");
      expect(acpPrompts).toHaveLength(2);
      const secondPromptText = JSON.stringify(acpPrompts[1]!.params);
      expect(secondPromptText).toContain(`[call read_file id=${start.id}]`);
      expect(secondPromptText).toContain("export const x = 1;");
      expect(secondPromptText).not.toContain("read index");
      expect(turn2Events.some(e => e.type === "text_delta" && e.text === "reply #2")).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("captures client MCP tool call from session/request_permission fenced JSON and cancels permission", async () => {
    const h = createFakeCursorHarness({ scenario: "mcp-permission" });
    const tools = [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }];
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({ context: { tools, messages: [{ role: "user", content: "read pkg", timestamp: 0 }] } }),
        {},
        e => events.push(e),
      );
      expect(h.record.framesBySpawn[1]!.some(frame => frame.method === "session/cancel")).toBe(true);
      const start = events.find(e => e.type === "tool_call_start");
      const delta = events.find(e => e.type === "tool_call_delta");
      expect(start).toMatchObject({ type: "tool_call_start", name: "read_file" });
      expect(delta).toEqual({ type: "tool_call_delta", arguments: JSON.stringify({ path: "package.json" }) });
      expect(h.record.framesBySpawn[1]!).toContainEqual({
        jsonrpc: "2.0",
        id: 950,
        result: { outcome: { outcome: "cancelled" } },
      });
    } finally {
      h.cleanup();
    }
  });

  test("zero prompt-cache breakage: live reuse on end_turn, cold session/resume after live TTL, and fresh session/new on compacted prefix", async () => {
    const h = createFakeCursorHarness({ scenario: "normal", supportsResume: true });
    const owner = { key: "owner-cache-1", signal: new AbortController().signal };
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, { ...h.deps, liveTtlMs: 40, resumeTtlMs: 5_000 });

      // Turn 1: fresh session/new
      const t1: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({ _acpResumeOwner: owner, context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "turn one", timestamp: 0 }] } }),
        {},
        e => t1.push(e),
      );
      expect(t1.some(e => e.type === "text_delta" && e.text === "reply #1")).toBe(true);
      expect(h.record.spawnCount).toBe(2); // --version + ACP #1

      // Turn 2 (immediate): reuses LIVE child — zero new spawns, only delta sent!
      const t2: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          context: {
            systemPrompt: ["sys"],
            messages: [
              { role: "user", content: "turn one", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #1" }], timestamp: 0 },
              { role: "user", content: "turn two", timestamp: 0 },
            ],
          },
        }),
        {},
        e => t2.push(e),
      );
      expect(h.record.spawnCount).toBe(2); // Still same live process!
      expect(t2.some(e => e.type === "text_delta" && e.text === "reply #2")).toBe(true);
      const livePrompts = h.record.framesBySpawn[1]!.filter(f => f.method === "session/prompt");
      expect(livePrompts).toHaveLength(2);
      expect(JSON.stringify(livePrompts[1]!.params)).toContain("turn two");
      expect(JSON.stringify(livePrompts[1]!.params)).not.toContain("turn one");

      // Wait for live TTL (40ms) to expire while resume TTL (5s) remains active
      await new Promise(resolve => setTimeout(resolve, 75));
      expect(keptCursorSessionStats()).toEqual({ kept: 1, live: 0 });

      // Turn 3 (cold resume): spawns new child and sends session/resume (NOT session/new) with ONLY delta!
      const t3: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          context: {
            systemPrompt: ["sys"],
            messages: [
              { role: "user", content: "turn one", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #1" }], timestamp: 0 },
              { role: "user", content: "turn two", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #2" }], timestamp: 0 },
              { role: "user", content: "turn three", timestamp: 0 },
            ],
          },
        }),
        {},
        e => t3.push(e),
      );
      expect(h.record.spawnCount).toBe(3);
      const spawn2Frames = h.record.framesBySpawn[2]!;
      expect(spawn2Frames.some(f => f.method === "session/resume")).toBe(true);
      expect(spawn2Frames.some(f => f.method === "session/new")).toBe(false);
      const resumePrompt = spawn2Frames.find(f => f.method === "session/prompt")!;
      expect(JSON.stringify(resumePrompt.params)).toContain("turn three");
      expect(JSON.stringify(resumePrompt.params)).not.toContain("turn one");

      // Turn 4 (compacted/edited history prefix): retires old session & starts clean session/new!
      const t4: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          context: {
            systemPrompt: ["sys"],
            messages: [
              { role: "user", content: "COMPACTED SUMMARY OF TURNS 1-3", timestamp: 0 },
              { role: "user", content: "turn four", timestamp: 0 },
            ],
          },
        }),
        {},
        e => t4.push(e),
      );
      expect(h.record.spawnCount).toBe(4);
      const spawn3Frames = h.record.framesBySpawn[3]!;
      expect(spawn3Frames.some(f => f.method === "session/new")).toBe(true);
      expect(spawn3Frames.some(f => f.method === "session/resume")).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("optional-shutdown-hooks reaps live kept sessions cleanly", async () => {
    const h = createFakeCursorHarness({ scenario: "normal" });
    const owner = { key: "owner-shutdown", signal: new AbortController().signal };
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      await adapter.runTurn!(makeParsed({ _acpResumeOwner: owner }), {}, () => {});
      expect(keptCursorSessionStats()).toEqual({ kept: 1, live: 1 });
      const ok = await runOptionalShutdownHooks();
      expect(ok).toBe(true);
      expect(keptCursorSessionStats()).toEqual({ kept: 0, live: 0 });
      expect(h.liveChildren[1]!.killed).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("live discovery probe parses --list-models, status, and rejects Grok Build or unauthenticated sessions", async () => {
    const okHarness = createFakeCursorHarness({ scenario: "normal" });
    try {
      const discovered = await discoverCursorAcpModels(PROVIDER, okHarness.deps);
      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(discovered.models.map(m => m.inputModalities)).toEqual([["text", "image", "audio"], ["text", "image", "audio"]]);
        expect(okHarness.record.framesBySpawn.at(-1)!.map(frame => frame.method)).toEqual(["initialize"]);
        expect(discovered.version).toBe("2026.12.01");
        expect(discovered.models.map(m => m.id)).toEqual(["claude-4.5-sonnet", "gpt-5"]);
        expect(discovered.auth).toEqual({ status: "authenticated", email: "dev@cursor.test" });
      }
      const tested = await testCursorAcpProvider(PROVIDER, okHarness.deps);
      expect(tested).toMatchObject({ ok: true, models: 2 });
    } finally {
      okHarness.cleanup();
    }

    clearCursorVersionCacheForTests();
    const authHarness = createFakeCursorHarness({ scenario: "auth-401" });
    try {
      const unauth = await discoverCursorAcpModels(PROVIDER, { ...authHarness.deps, hostEnv: {} });
      expect(unauth).toEqual({ ok: false, reason: "provider", error: CURSOR_SIGN_IN_HINT });
    } finally {
      authHarness.cleanup();
    }

    clearCursorVersionCacheForTests();
    const grokHarness = createFakeCursorHarness({ scenario: "grok-version" });
    try {
      const grokRes = await discoverCursorAcpModels(PROVIDER, grokHarness.deps);
      expect(grokRes).toEqual({ ok: false, reason: "provider", error: GROK_REFUSAL_MESSAGE });
      expect(grokHarness.record.spawnArgs).toEqual([["--version"]]);
    } finally {
      grokHarness.cleanup();
    }

    clearCursorVersionCacheForTests();
    const wsFailHarness = createFakeCursorHarness({ scenario: "normal", image: false, audio: false });
    try {
      const textOnly = await discoverCursorAcpModels(PROVIDER, wsFailHarness.deps);
      expect(textOnly.ok && textOnly.models[0]!.inputModalities).toEqual(["text"]);
      const wsFail = await discoverCursorAcpModels(PROVIDER, {
        ...wsFailHarness.deps,
        createWorkspace: async () => { throw new Error("ENOENT tmpdir"); },
      });
      expect(wsFail.ok).toBe(false);
      if (!wsFail.ok) expect(wsFail.reason).toBe("provider");
    } finally {
      wsFailHarness.cleanup();
    }
  });

  test("reaps POSIX PGID and Windows process tree and tracks synchronous shutdown fallback", async () => {
    const signalled: Array<[number, NodeJS.Signals | 0]> = [];
    const emitter = new EventEmitter();
    const posixChild = Object.assign(emitter, {
      stdin: null, stdout: null, stderr: null, pid: 55555, exitCode: null, signalCode: null,
      kill: () => true,
    }) as unknown as CursorAcpChild;
    let groupAlive = true;
    const reapPromise = reapCursorProcessTree(posixChild, {
      graceMs: 10,
      reapTimeoutMs: 500,
      platform: "linux",
      signalGroup: (pid, sig) => {
        signalled.push([pid, sig]);
        if (sig === "SIGTERM") {
          queueMicrotask(() => emitter.emit("exit", 0, null));
        } else if (sig === "SIGKILL") {
          groupAlive = false;
        } else if (sig === 0 && !groupAlive) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
      },
    });
    await reapPromise;
    expect(signalled.some(([pid, sig]) => pid === 55555 && sig === "SIGTERM")).toBe(true);
    expect(signalled.some(([pid, sig]) => pid === 55555 && sig === "SIGKILL")).toBe(true);

    const killedPids: number[] = [];
    const reg = createCursorProcessRegistry(pid => killedPids.push(pid));
    const trackedEmitter = new EventEmitter();
    const release = trackCursorChild(Object.assign(trackedEmitter, { pid: 77777 }), reg);
    expect(reg.size()).toBe(1);
    reg.killAll();
    expect(killedPids).toEqual([77777]);
    release();
    expect(reg.size()).toBe(0);

    // Windows tree cleanup must not resolve until BOTH killWindowsTree succeeds AND child emits close.
    const winEmitter = new EventEmitter();
    const winChild = Object.assign(winEmitter, {
      stdin: null, stdout: null, stderr: null, pid: 88888, exitCode: null, signalCode: null,
      kill: () => true,
    }) as unknown as CursorAcpChild;
    let winResolved = false;
    const winPromise = reapCursorProcessTree(winChild, {
      graceMs: 10,
      reapTimeoutMs: 500,
      platform: "win32",
      killWindowsTree: (_pid, done) => done(true),
    }).then(() => { winResolved = true; });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(winResolved).toBe(false);
    winEmitter.emit("close", 0, null);
    await winPromise;
    expect(winResolved).toBe(true);
  });

  test("registers cursor-acp preset while leaving legacy cursor preset intact", () => {
    const acp = getProviderRegistryEntry("cursor-acp");
    const legacy = getProviderRegistryEntry("cursor");
    expect(acp).toMatchObject({
      id: "cursor-acp",
      adapter: "cursor-acp",
      authKind: "key",
      keyOptional: true,
      liveModels: true,
      defaultModel: "auto",
    });
    expect(legacy).toMatchObject({
      id: "cursor",
      adapter: "cursor",
      authKind: "oauth",
    });
  });

  test("cancels and fails with cursor_acp_model_switched on mid-turn config_option_update drift", async () => {
    const h = createFakeCursorHarness({ scenario: "midturn-switch" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, h.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed({ modelId: "cursor-acp/claude-4.5-sonnet" }), {}, e => events.push(e));
      expect(events.some(e => e.type === "error" && e.code === "cursor_acp_model_switched")).toBe(true);
      expect(h.record.framesBySpawn[1]!.some(f => f.method === "session/cancel")).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("preserves selected non-default model across live turns and retires live child on apiKey rotation", async () => {
    const h = createFakeCursorHarness({ scenario: "normal" });
    const owner = { key: "owner-model-key", signal: new AbortController().signal };
    try {
      const adapterA = createCursorAcpAdapter({ ...PROVIDER, apiKey: "key-a" }, h.deps);
      await adapterA.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          modelId: "cursor-acp/gpt-5",
          context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "m1", timestamp: 0 }] },
        }),
        {},
        () => {},
      );
      expect(h.record.framesBySpawn[1]!.filter(f => f.method === "session/set_config_option")).toHaveLength(1);

      // Turn 2 with same key + non-default gpt-5: reuses live child with ZERO redundant set_config_option RPC!
      await adapterA.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          modelId: "cursor-acp/gpt-5",
          context: {
            systemPrompt: ["sys"],
            messages: [
              { role: "user", content: "m1", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #1" }], timestamp: 0 },
              { role: "user", content: "m2", timestamp: 0 },
            ],
          },
        }),
        {},
        () => {},
      );
      expect(h.record.spawnCount).toBe(2);
      expect(h.liveChildren[1]!.killed).toBe(false);
      expect(h.record.framesBySpawn[1]!.filter(f => f.method === "session/set_config_option")).toHaveLength(1);

      // Turn 3 with rotated provider.apiKey: retires & kills stale child and spawns fresh ACP child with new key!
      const adapterB = createCursorAcpAdapter({ ...PROVIDER, apiKey: "key-b" }, h.deps);
      await adapterB.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          modelId: "cursor-acp/gpt-5",
          context: {
            systemPrompt: ["sys"],
            messages: [
              { role: "user", content: "m1", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #1" }], timestamp: 0 },
              { role: "user", content: "m2", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #2" }], timestamp: 0 },
              { role: "user", content: "m3", timestamp: 0 },
            ],
          },
        }),
        {},
        () => {},
      );
      expect(h.record.spawnCount).toBe(3);
      expect(h.liveChildren[1]!.killed).toBe(true);
      expect(h.record.spawnEnvs[2]!.CURSOR_API_KEY).toBe("key-b");
    } finally {
      h.cleanup();
    }
  });

  test("review regressions: whitespace prefix edit resets session, toolChoice none disables MCP, failed cancel-wait sibling dropped, cold workspace failure handled, explicit model requires selector", async () => {
    // 1. Whitespace-only edit to prior user message retires cached session and starts session/new (Codex P2)
    const hWs = createFakeCursorHarness({ scenario: "normal" });
    const owner = { key: "owner-ws-edit", signal: new AbortController().signal };
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, hWs.deps);
      await adapter.runTurn!(
        makeParsed({ _acpResumeOwner: owner, context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "  indent", timestamp: 0 }] } }),
        {},
        () => {},
      );
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: owner,
          context: {
            systemPrompt: ["sys"],
            messages: [
              { role: "user", content: "indent", timestamp: 0 },
              { role: "assistant", content: [{ type: "text", text: "reply #1" }], timestamp: 0 },
              { role: "user", content: "next", timestamp: 0 },
            ],
          },
        }),
        {},
        () => {},
      );
      expect(hWs.record.spawnCount).toBe(3);
      expect(hWs.record.framesBySpawn[2]!.some(f => f.method === "session/new")).toBe(true);
    } finally {
      hWs.cleanup();
    }

    // 2. toolChoice: "none" advertises no MCP servers and emits no tool calls
    clearCursorVersionCacheForTests();
    const hNone = createFakeCursorHarness({ scenario: "normal" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, hNone.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          options: { toolChoice: "none" },
          context: {
            tools: [{ name: "read_file", description: "Read", parameters: { type: "object" } }],
            messages: [{ role: "user", content: "no tools", timestamp: 0 }],
          },
        }),
        {},
        e => events.push(e),
      );
      const sessionNew = hNone.record.framesBySpawn[1]!.find(f => f.method === "session/new") as { params: { mcpServers: unknown[] } };
      expect(sessionNew.params.mcpServers).toEqual([]);
      expect(events.some(e => e.type === "tool_call_start")).toBe(false);
      const forced = makeParsed({ options: { toolChoice: "required" } });
      forced.context.tools = [{ name: "read_file", description: "Read", parameters: { type: "object" } }];
      await adapter.runTurn!(forced, {}, e => events.push(e));
      expect(events.at(-1)).toMatchObject({ type: "error", code: "required_tool_contract_unsatisfied" });
      expect(isProxyError(events.at(-1)!)).toBe(true);
    } finally {
      hNone.cleanup();
    }

    // 3. Failed sibling arriving during cancel-wait is ignored
    clearCursorVersionCacheForTests();
    const hSib = createFakeCursorHarness({ scenario: "mcp-tool-failed-sibling" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, hSib.deps);
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(
        makeParsed({
          _acpResumeOwner: { key: "owner-sib", signal: new AbortController().signal },
          context: {
            tools: [{ name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } }],
            messages: [{ role: "user", content: "read", timestamp: 0 }],
          },
        }),
        {},
        e => events.push(e),
      );
      const starts = events.filter(e => e.type === "tool_call_start");
      expect(starts).toHaveLength(2);
      expect(events.filter(e => e.type === "tool_call_delta").map(e => JSON.parse(e.arguments).path))
        .toEqual(["src/index.ts", "cancelled.ts"]);
    } finally {
      hSib.cleanup();
    }

    // 4. Cold workspace failure during runVersion emits cursor_acp_unavailable instead of rejecting
    clearCursorVersionCacheForTests();
    const hCold = createFakeCursorHarness({ scenario: "normal" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, {
        ...hCold.deps,
        createWorkspace: async () => { throw new Error("ENOENT tmp"); },
      });
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed(), {}, e => events.push(e));
      expect(events[0]).toMatchObject({ type: "error", status: 503, code: "cursor_acp_unavailable" });
    } finally {
      hCold.cleanup();
    }

    // 5. Explicit model fails closed when session/new omits model selector, while auto succeeds
    clearCursorVersionCacheForTests();
    const hNoSel = createFakeCursorHarness({ scenario: "no-model-selector" });
    try {
      const adapter = createCursorAcpAdapter(PROVIDER, hNoSel.deps);
      const explicitEvents: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed({ modelId: "cursor-acp/gpt-5" }), {}, e => explicitEvents.push(e));
      expect(explicitEvents.some(e => e.type === "error" && e.code === "cursor_acp_model_unproven")).toBe(true);

      const autoEvents: AdapterEvent[] = [];
      await adapter.runTurn!(makeParsed({ modelId: "cursor-acp/auto" }), {}, e => autoEvents.push(e));
      expect(autoEvents.some(e => e.type === "done")).toBe(true);
    } finally {
      hNoSel.cleanup();
    }
  });
});
