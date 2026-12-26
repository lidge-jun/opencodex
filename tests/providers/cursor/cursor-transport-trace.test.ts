import http2 from "node:http2";
import { afterEach, describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  AgentServerMessageSchema,
  ExecServerMessageSchema,
  InteractionUpdateSchema,
  McpArgsSchema,
  McpToolCallSchema,
  PartialToolCallUpdateSchema,
  ToolCallCompletedUpdateSchema,
  ToolCallSchema,
  ToolCallStartedUpdateSchema,
  TurnEndedUpdateSchema,
  type AgentServerMessage,
  type InteractionUpdate,
} from "../../../src/adapters/cursor/gen/agent_pb";
import { encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import { cursorHeldRunTransportFactory, heldCursorRunCountForTests, resetHeldCursorRunsForTests } from "../../../src/adapters/cursor/held-run";
import { createLiveCursorTransport } from "../../../src/adapters/cursor/live-transport";
import { createCursorRequest } from "../../../src/adapters/cursor/request-builder";
import {
  armCursorClientToolTrace,
  getCursorClientToolTraceView,
  resetCursorClientToolTraceForTests,
  snapshotCursorClientToolIngress,
} from "../../../src/adapters/cursor/client-tool-trace";
import { cursorToolWireName } from "../../../src/adapters/cursor/tool-naming";
import { runCursorTurnWithRetry } from "../../../src/adapters/cursor/transport-retry";
import type { CursorRunRequest, CursorServerMessage } from "../../../src/adapters/cursor/types";
import { parseRequest } from "../../../src/responses/parser";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

const PROVIDER_ID = "opencodex-responses";
const TOKEN = "test-token";
const encoder = new TextEncoder();
const READ_TOOL = {
  type: "function",
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: {} },
};
const WRITE_TOOL = {
  type: "function",
  name: "write",
  description: "Write a file",
  parameters: { type: "object", properties: {} },
};

afterEach(async () => {
  await resetHeldCursorRunsForTests();
  resetCursorClientToolTraceForTests();
});

function serverFrame(message: AgentServerMessage): Uint8Array {
  return encodeConnectFrame(toBinary(AgentServerMessageSchema, message));
}

function interaction(message: InteractionUpdate["message"]) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, { message }),
    },
  });
}

function mcpArgs(
  name: string,
  options: { callId?: string; toolName?: string; args?: Record<string, string> } = {},
) {
  const args: Record<string, Uint8Array> = {};
  for (const [key, value] of Object.entries(options.args ?? {})) {
    args[key] = encoder.encode(JSON.stringify(value));
  }
  const hasArgs = Object.keys(args).length > 0;
  return create(McpArgsSchema, {
    name,
    toolName: options.toolName ?? name,
    toolCallId: options.callId ?? "call_1",
    providerIdentifier: PROVIDER_ID,
    ...(hasArgs ? { args } : {}),
  });
}

function mcpToolCall(
  name: string,
  options: { callId?: string; toolName?: string; args?: Record<string, string> } = {},
) {
  return create(ToolCallSchema, {
    tool: {
      case: "mcpToolCall",
      value: create(McpToolCallSchema, { args: mcpArgs(name, options) }),
    },
  });
}

function toolCallStartedFrame(name: string, callId: string) {
  return serverFrame(interaction({
    case: "toolCallStarted",
    value: create(ToolCallStartedUpdateSchema, {
      callId,
      modelCallId: callId,
      toolCall: mcpToolCall(name, { callId }),
    }),
  }));
}

function partialToolCallFrame(name: string, callId: string, argsTextDelta: string) {
  return serverFrame(interaction({
    case: "partialToolCall",
    value: create(PartialToolCallUpdateSchema, {
      callId,
      modelCallId: callId,
      toolCall: mcpToolCall(name, { callId }),
      argsTextDelta,
    }),
  }));
}

function toolCallCompletedFrame(
  name: string,
  callId: string,
  options: { args?: Record<string, string> } = {},
) {
  return serverFrame(interaction({
    case: "toolCallCompleted",
    value: create(ToolCallCompletedUpdateSchema, {
      callId,
      modelCallId: callId,
      toolCall: mcpToolCall(name, { callId, ...options }),
    }),
  }));
}

function execMcpArgsFrame(name: string, callId: string, args?: Record<string, string>) {
  return serverFrame(create(AgentServerMessageSchema, {
    message: {
      case: "execServerMessage",
      value: create(ExecServerMessageSchema, {
        id: 7,
        execId: `exec-${callId}`,
        message: { case: "mcpArgs", value: mcpArgs(name, { callId, ...(args ? { args } : {}) }) },
      }),
    },
  }));
}

function turnEndedFrame(): Uint8Array {
  return serverFrame(interaction({
    case: "turnEnded",
    value: create(TurnEndedUpdateSchema, {}),
  }));
}

function cleanEndFrame(): Uint8Array {
  return encodeConnectFrame(encoder.encode("{}"), { endStream: true });
}

function requestFor(options: {
  input?: string;
  tools?: unknown[];
  toolChoice?: unknown;
} = {}): CursorRunRequest {
  return createCursorRequest(parseRequest({
    model: "cursor/gemini-4-argon",
    input: options.input ?? "read",
    tools: options.tools ?? [READ_TOOL],
    ...(options.toolChoice !== undefined ? { tool_choice: options.toolChoice } : {}),
  } as never));
}

async function startH2Fixture(handler: (stream: http2.ServerHttp2Stream) => void) {
  const sessions = new Set<http2.ServerHttp2Session>();
  let connections = 0;
  const server = http2.createServer();
  server.on("session", session => {
    connections += 1;
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", stream => {
    stream.on("error", () => {});
    handler(stream);
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP/2 fixture did not bind a TCP port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    connections: () => connections,
    async close() {
      for (const session of sessions) session.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function closedLocalBaseUrl(): Promise<string> {
  const server = http2.createServer();
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP/2 fixture did not bind a TCP port");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return baseUrl;
}

async function drainLiveTransport(request: CursorRunRequest, baseUrl: string): Promise<CursorServerMessage[]> {
  const transport = createLiveCursorTransport({
    provider: { adapter: "cursor", baseUrl, apiKey: TOKEN },
    translatorBudget: createTestTranslatorBudget(),
    headers: new Headers(),
    firstFrameTimeoutMs: 2_000,
  });
  const messages: CursorServerMessage[] = [];
  try {
    for await (const message of transport.run(request)) messages.push(message);
  } finally {
    await transport.close?.();
  }
  return messages;
}

describe("Cursor transport trace admission and frame attribution", () => {
  test("classifies a fresh beforePhysicalSend refusal as local and never dials", async () => {
    const fixture = await startH2Fixture(stream => {
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      stream.end(cleanEndFrame());
    });
    try {
      armCursorClientToolTrace({ targetTool: "read" });
      const request = requestFor();
      const refusal = new Error("fixture admission refused");
      let factories = 0;
      let physicalSends = 0;
      const failure = await runCursorTurnWithRetry(
        input => {
          factories += 1;
          return createLiveCursorTransport({ ...input, firstFrameTimeoutMs: 2_000 });
        },
        {
          provider: { adapter: "cursor", baseUrl: fixture.baseUrl, apiKey: TOKEN },
          translatorBudget: createTestTranslatorBudget(),
          headers: new Headers(),
        },
        request,
        undefined,
        () => {},
        {
          beforePhysicalSend: () => { throw refusal; },
          onPhysicalSend: () => { physicalSends += 1; },
        },
      ).then(() => undefined, (error: unknown) => error);

      expect(failure).toBe(refusal);
      expect(factories).toBe(1);
      expect(physicalSends).toBe(0);
      expect(fixture.connections()).toBe(0);
      const entry = getCursorClientToolTraceView().entries.at(-1)!;
      expect(entry).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "unobserved",
        relay: "adapter_error",
        reasonCode: "local_prepare_error",
        autoDisarmed: true,
        observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
      });
    } finally {
      await fixture.close();
    }
  });

  test("classifies an HTTP/1.1 beforePhysicalSend refusal as local before fetch", async () => {
    armCursorClientToolTrace({ targetTool: "read" });
    const request = requestFor();
    const refusal = new Error("fixture http1 admission refused");
    let fetchCalls = 0;
    let factories = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      throw new Error("fetch must not run");
    }) as typeof fetch;
    const failure = await runCursorTurnWithRetry(
      input => {
        factories += 1;
        return createLiveCursorTransport({ ...input, firstFrameTimeoutMs: 2_000 });
      },
      {
        provider: {
          adapter: "cursor",
          baseUrl: "https://api2.cursor.sh",
          apiKey: TOKEN,
          upstreamHttpVersion: "http1.1",
        },
        translatorBudget: createTestTranslatorBudget(),
        headers: new Headers(),
        fetch: fetchImpl,
      },
      request,
      undefined,
      () => {},
      { beforePhysicalSend: () => { throw refusal; } },
    ).then(() => undefined, (error: unknown) => error);

    expect(failure).toBe(refusal);
    expect(fetchCalls).toBe(0);
    expect(factories).toBe(1);
    const entry = getCursorClientToolTraceView().entries.at(-1)!;
    expect(entry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "unobserved",
      relay: "adapter_error",
      reasonCode: "local_prepare_error",
      autoDisarmed: true,
      observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
    });
  });

  test("keeps post-admission dial failures upstream", async () => {
    const baseUrl = await closedLocalBaseUrl();
    armCursorClientToolTrace({ targetTool: "read" });
    const request = requestFor();
    let dispatches = 0;
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", baseUrl, apiKey: TOKEN },
      translatorBudget: createTestTranslatorBudget(),
      headers: new Headers(),
      firstFrameTimeoutMs: 2_000,
      onRunDispatch: () => { dispatches += 1; },
    });
    let failure: unknown;
    try {
      for await (const _message of transport.run(request)) { /* drain */ }
    } catch (error) {
      failure = error;
    } finally {
      await transport.close?.();
    }
    expect(failure).toBeInstanceOf(Error);
    expect(dispatches).toBe(1);
    const entry = getCursorClientToolTraceView().entries.at(-1)!;
    expect(entry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "upstream_error",
      relay: "none",
      reasonCode: "upstream_error",
      autoDisarmed: true,
      observedFrames: { structuredTool: false, assistantText: false, upstreamError: true },
    });
  });

  test("classifies a held-resume beforePhysicalSend refusal as local without replay", async () => {
    const TOOL = { name: "lookup_notes", description: "Look up notes", parameters: { type: "object", properties: {} } };
    const WIRE = cursorToolWireName(TOOL, [TOOL]);
    const fixture = await startH2Fixture(stream => {
      stream.on("data", () => {});
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      stream.write(Buffer.from(execMcpArgsFrame(WIRE, "call_held_1", { text: "file.txt" })));
    });
    try {
      armCursorClientToolTrace({ targetTool: "lookup_notes" });
      const provider = { adapter: "cursor" as const, baseUrl: fixture.baseUrl, apiKey: TOKEN };
      const firstRequest = {
        modelId: "cursor-grok-4.6-high",
        conversationId: "c1",
        system: [],
        messages: [{ role: "user", content: "list files" }],
        tools: [TOOL],
        contextUsageStoreCheckpoints: false,
        _clientToolTraceIngress: snapshotCursorClientToolIngress([TOOL as never], undefined),
      } as unknown as CursorRunRequest;
      const continuation = {
        ...firstRequest,
        rawMessages: [
          { role: "user", content: [{ type: "text", text: "list files" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "toolCall", id: "call_held_1", name: WIRE, arguments: {} }], timestamp: 2 },
          { role: "toolResult", toolCallId: "call_held_1", toolName: WIRE, content: "file.txt", isError: false, timestamp: 3 },
        ],
      } as unknown as CursorRunRequest;
      const env = { OPENCODEX_CURSOR_HELD_RUN: "1" } as NodeJS.ProcessEnv;
      const firstFactory = cursorHeldRunTransportFactory(
        input => createLiveCursorTransport({ ...input, firstFrameTimeoutMs: 2_000 }),
        firstRequest,
        provider,
        TOKEN,
        env,
      );
      await runCursorTurnWithRetry(
        firstFactory,
        {
          provider,
          translatorBudget: createTestTranslatorBudget(),
          headers: new Headers(),
          clientToolFinalizeGraceMs: 1,
        },
        firstRequest,
        undefined,
        () => {},
      );
      expect(heldCursorRunCountForTests()).toBe(1);

      const refusal = new Error("fixture held-resume admission refused");
      let freshTransports = 0;
      const secondFactory = cursorHeldRunTransportFactory(
        input => {
          freshTransports += 1;
          return createLiveCursorTransport({ ...input, firstFrameTimeoutMs: 2_000 });
        },
        continuation,
        provider,
        TOKEN,
        env,
      );
      const failure = await runCursorTurnWithRetry(
        secondFactory,
        {
          provider,
          translatorBudget: createTestTranslatorBudget(),
          headers: new Headers(),
          clientToolFinalizeGraceMs: 1,
        },
        continuation,
        undefined,
        () => {},
        { beforePhysicalSend: () => { throw refusal; } },
      ).then(() => undefined, (error: unknown) => error);

      expect(failure).toBe(refusal);
      expect(freshTransports).toBe(0);
      expect(heldCursorRunCountForTests()).toBe(0);
      const view = getCursorClientToolTraceView();
      expect(view.entries).toHaveLength(2);
      expect(view.entries[0]).toMatchObject({
        stepOrdinal: 1,
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "tool",
        relay: "tool",
        reasonCode: "ok",
        autoDisarmed: false,
        observedFrames: { structuredTool: true, assistantText: false, upstreamError: false },
      });
      expect(view.entries[1]).toMatchObject({
        stepOrdinal: 2,
        declared: "direct",
        cursorWire: "unobserved",
        cursorReturn: "unobserved",
        relay: "adapter_error",
        reasonCode: "local_prepare_error",
        autoDisarmed: true,
        observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
      });
    } finally {
      await fixture.close();
    }
  });

  test("does not attribute post-turnEnded MCP or toolCallCompleted frames", async () => {
    const fixture = await startH2Fixture(stream => {
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      stream.write(Buffer.from(turnEndedFrame()));
      stream.write(Buffer.from(execMcpArgsFrame("ocx_client_read", "call_after_terminal", { path: "late.txt" })));
      stream.write(Buffer.from(toolCallCompletedFrame("ocx_client_read", "call_after_terminal")));
      stream.write(Buffer.from(cleanEndFrame()));
      stream.end();
    });
    try {
      armCursorClientToolTrace({ targetTool: "read" });
      const messages = await drainLiveTransport(requestFor(), fixture.baseUrl);
      expect(messages.map(message => message.type)).toContain("done");
      const entry = getCursorClientToolTraceView().entries.at(-1)!;
      expect(entry).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "unobserved",
        relay: "none",
        autoDisarmed: true,
        observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
      });
    } finally {
      await fixture.close();
    }
  });

  test("records a dropped plain toolCallCompleted for a selected unadvertised tool without progress or relay", async () => {
    const fixture = await startH2Fixture(stream => {
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      stream.write(Buffer.from(toolCallCompletedFrame("ocx_client_read", "call_unadvertised")));
      stream.write(Buffer.from(turnEndedFrame()));
      stream.write(Buffer.from(cleanEndFrame()));
      stream.end();
    });
    try {
      armCursorClientToolTrace({ targetTool: "read" });
      const request = requestFor({
        tools: [READ_TOOL, WRITE_TOOL],
        toolChoice: { type: "function", name: "write" },
      });
      const messages = await drainLiveTransport(request, fixture.baseUrl);
      expect(messages.map(message => message.type)).toEqual(["done"]);
      const entry = getCursorClientToolTraceView().entries.at(-1)!;
      expect(entry).toMatchObject({
        declared: "direct",
        cursorWire: "absent",
        cursorReturn: "tool",
        relay: "none",
        reasonCode: "filtered_from_wire",
        autoDisarmed: true,
        observedFrames: { structuredTool: true, assistantText: false, upstreamError: false },
      });
    } finally {
      await fixture.close();
    }
  });

  test("preserves in-turn structured frame recording across started, partial and completed frames", async () => {
    const fixture = await startH2Fixture(stream => {
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      stream.write(Buffer.from(toolCallStartedFrame("ocx_client_read", "call_read")));
      stream.write(Buffer.from(partialToolCallFrame("ocx_client_read", "call_read", '{"path":"a.txt"}')));
      stream.write(Buffer.from(toolCallCompletedFrame("ocx_client_read", "call_read")));
      stream.write(Buffer.from(turnEndedFrame()));
      stream.write(Buffer.from(cleanEndFrame()));
      stream.end();
    });
    try {
      armCursorClientToolTrace({ targetTool: "read" });
      const messages = await drainLiveTransport(requestFor(), fixture.baseUrl);
      expect(messages.some(message => message.type === "tool_call_start" && message.name === "read")).toBe(true);
      expect(messages.some(message => message.type === "tool_call_delta" && message.arguments === '{"path":"a.txt"}')).toBe(true);
      expect(messages.some(message => message.type === "tool_call_end")).toBe(true);
      const entry = getCursorClientToolTraceView().entries.at(-1)!;
      expect(entry).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "tool",
        relay: "tool",
        reasonCode: "ok",
        autoDisarmed: false,
        observedFrames: { structuredTool: true, assistantText: false, upstreamError: false },
      });
    } finally {
      await fixture.close();
    }
  });
});
