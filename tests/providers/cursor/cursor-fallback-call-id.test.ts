import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import { decodeCursorCallId, encodeCursorCallId } from "../../../src/adapters/cursor/call-id";
import {
  AgentServerMessageSchema,
  InteractionUpdateSchema,
  McpArgsSchema,
  McpToolCallSchema,
  TextDeltaUpdateSchema,
  ToolCallCompletedUpdateSchema,
  ToolCallSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import { mapCursorServerMessage, type CursorMessageMapperState } from "../../../src/adapters/cursor/message-mapper";
import type { CursorServerMessage } from "../../../src/adapters/cursor/types";
import {
  createCursorProtobufEventState,
  finalizeTurnEvents,
  mapCursorProtobufServerMessage,
  mapSyntheticMcpExecToToolEvents,
} from "../../../src/adapters/cursor/protobuf-events";
import { bridgeToResponsesSSE } from "../../../src/bridge";
import { parseRequest } from "../../../src/responses/parser";

const encoder = new TextEncoder();

function textDelta(text: string) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, {
        message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
      }),
    },
  });
}

function completedMcpToolCall(callId: string, toolName: string, args: Record<string, string>) {
  const encodedArgs: Record<string, Uint8Array> = {};
  for (const [key, value] of Object.entries(args)) encodedArgs[key] = encoder.encode(JSON.stringify(value));
  const toolCall = create(ToolCallSchema, {
    tool: {
      case: "mcpToolCall",
      value: create(McpToolCallSchema, {
        args: create(McpArgsSchema, {
          name: toolName,
          toolName,
          toolCallId: callId,
          providerIdentifier: "opencodex-responses",
          args: encodedArgs,
        }),
      }),
    },
  });
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, {
        message: {
          case: "toolCallCompleted",
          value: create(ToolCallCompletedUpdateSchema, { callId, modelCallId: "model_1", toolCall }),
        },
      }),
    },
  });
}

function startIds(messages: CursorServerMessage[]): string[] {
  return messages.flatMap(message => message.type === "tool_call_start" ? [message.id] : []);
}

function promoteTextFallback(marker: string): string[] {
  const state = createCursorProtobufEventState({ clientToolNames: ["grep"] });
  mapCursorProtobufServerMessage(textDelta(marker), state);
  return startIds(finalizeTurnEvents(state));
}

describe("cursor fallback tool-call IDs", () => {
  test("mints distinct client-facing IDs for consecutive fresh event states", () => {
    const first = promoteTextFallback('[TOOL_CALL]grep[ARGS]{"pattern":"one"}');
    const second = promoteTextFallback('[TOOL_CALL]grep[ARGS]{"pattern":"two"}');

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    const firstId = first[0]!;
    const secondId = second[0]!;
    expect(firstId).not.toBe(secondId);
    for (const id of [firstId, secondId]) {
      expect(id).toMatch(/^textcall_[0-9a-f]{32}$/u);
      expect(id).not.toContain("\n");
      expect(id).not.toContain("\r");
      expect(encodeCursorCallId(id)).toBe(id);
      expect(decodeCursorCallId(id)).toBe(id);
    }
  });

  test("keeps multiple buffered fallback calls in one turn distinct", () => {
    const ids = promoteTextFallback(
      '[TOOL_CALL]grep[ARGS]{"pattern":"one"} [TOOL_CALL]grep[ARGS]{"pattern":"two"}',
    );
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  test("mints distinct IDs when fresh states promote before either finalizes", () => {
    const stateA = createCursorProtobufEventState({ clientToolNames: ["grep"] });
    const stateB = createCursorProtobufEventState({ clientToolNames: ["grep"] });
    mapCursorProtobufServerMessage(textDelta('[TOOL_CALL]grep[ARGS]{"pattern":"a"}'), stateA);
    mapCursorProtobufServerMessage(textDelta('[TOOL_CALL]grep[ARGS]{"pattern":"b"}'), stateB);

    const idA = startIds(finalizeTurnEvents(stateA))[0];
    const idB = startIds(finalizeTurnEvents(stateB))[0];
    expect(idA).toBeDefined();
    expect(idB).toBeDefined();
    expect(idA).not.toBe(idB);
  });

  test("preserves protocol frame IDs and explicit server tool-call IDs", () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["grep"] });
    expect(mapCursorProtobufServerMessage(
      completedMcpToolCall("call_protocol_1", "grep", { pattern: "needle" }),
      state,
    )).toEqual([
      { type: "tool_call_start", id: "call_protocol_1", name: "grep" },
      { type: "tool_call_delta", arguments: '{"pattern":"needle"}' },
      { type: "tool_call_end", id: "call_protocol_1" },
    ]);

    const explicit = create(McpArgsSchema, {
      name: "grep",
      toolName: "grep",
      toolCallId: "toolu_explicit",
      providerIdentifier: "opencodex-responses",
      args: { pattern: encoder.encode(JSON.stringify("x")) },
    });
    expect(mapSyntheticMcpExecToToolEvents(explicit, "exec_7")).toEqual([
      { type: "tool_call_start", id: "toolu_explicit", name: "grep" },
      { type: "tool_call_delta", arguments: '{"pattern":"x"}' },
      { type: "tool_call_end", id: "toolu_explicit" },
    ]);

    const protocolFallback = create(McpArgsSchema, {
      name: "grep",
      toolName: "grep",
      toolCallId: "",
      providerIdentifier: "opencodex-responses",
      args: { pattern: encoder.encode(JSON.stringify("x")) },
    });
    expect(mapSyntheticMcpExecToToolEvents(protocolFallback, "exec_7")).toEqual([
      { type: "tool_call_start", id: "exec_7", name: "grep" },
      { type: "tool_call_delta", arguments: '{"pattern":"x"}' },
      { type: "tool_call_end", id: "exec_7" },
    ]);
  });

  test("mints distinct default fallback IDs when no server or protocol identity exists", () => {
    const args = create(McpArgsSchema, {
      name: "grep",
      toolName: "grep",
      toolCallId: "",
      providerIdentifier: "opencodex-responses",
      args: { pattern: encoder.encode(JSON.stringify("x")) },
    });
    const first = startIds(mapSyntheticMcpExecToToolEvents(args))[0]!;
    const second = startIds(mapSyntheticMcpExecToToolEvents(args))[0]!;
    expect(first).toMatch(/^cursor_mcp_exec_[0-9a-f]{32}$/u);
    expect(first).not.toBe(second);
    expect(encodeCursorCallId(first)).toBe(first);
    expect(decodeCursorCallId(first)).toBe(first);
  });

  test("relays a generated fallback ID through Responses SSE and request parsing unchanged", async () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["grep"] });
    mapCursorProtobufServerMessage(textDelta('[TOOL_CALL]grep[ARGS]{"pattern":"needle"}'), state);
    const serverMessages = finalizeTurnEvents(state);
    const generatedId = startIds(serverMessages)[0]!;
    expect(generatedId).toBeDefined();

    const mapperState: CursorMessageMapperState = {
      kv: { get: () => undefined, set: () => {} },
      writeClient: () => {},
    };
    const adapterEvents = serverMessages.flatMap(message => mapCursorServerMessage(message, mapperState));
    const sse = await new Response(bridgeToResponsesSSE(
      (async function* () { yield* adapterEvents; })(),
      "cursor/gemini-4-argon",
    )).text();
    const frames = sse.split("\n\n").filter(Boolean).map(block => {
      const lines = block.split("\n");
      const event = lines.find(line => line.startsWith("event: "))?.slice("event: ".length);
      const dataLine = lines.find(line => line.startsWith("data: "));
      const payload = dataLine?.slice("data: ".length);
      const data = payload?.startsWith("{") ? JSON.parse(payload) as { item?: { call_id?: string } } : undefined;
      return { event, data };
    });
    const added = frames.find(frame => frame.event === "response.output_item.added");
    const done = frames.find(frame => frame.event === "response.output_item.done");
    expect(added?.data?.item?.call_id).toBe(generatedId);
    expect(done?.data?.item?.call_id).toBe(generatedId);

    const parsed = parseRequest({
      model: "cursor/gemini-4-argon",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Run grep" }] },
        { type: "function_call", call_id: generatedId, name: "grep", arguments: '{"pattern":"needle"}' },
        { type: "function_call_output", call_id: generatedId, output: "match" },
      ],
      tools: [
        {
          type: "function",
          name: "grep",
          description: "Search",
          parameters: { type: "object", properties: { pattern: { type: "string" } } },
        },
      ],
    });
    const result = parsed.context.messages.find(message => message.role === "toolResult");
    expect(result?.role).toBe("toolResult");
    if (result?.role === "toolResult") expect(result.toolCallId).toBe(generatedId);
    expect(decodeCursorCallId(generatedId)).toBe(generatedId);
  });
});
