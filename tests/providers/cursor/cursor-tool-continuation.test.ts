import { describe, expect, spyOn, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { handleCursorNativeKv, releaseCursorBlobRequestScope } from "../../../src/adapters/cursor/native-exec";
import { CURSOR_GROK_CODE_MODE_CONTINUATION_GUIDANCE, encodeCursorRunRequest } from "../../../src/adapters/cursor/protobuf-request";
import {
  AgentClientMessageSchema,
  GetBlobArgsSchema,
  KvServerMessageSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../../src/types";
import type { CursorServerMessage } from "../../../src/adapters/cursor/types";

function blobData(blobId: Uint8Array): Uint8Array {
  const reply = fromBinary(AgentClientMessageSchema, handleCursorNativeKv(create(KvServerMessageSchema, {
    id: 1,
    message: { case: "getBlobArgs", value: create(GetBlobArgsSchema, { blobId }) },
  })));
  if (reply.message.case !== "kvClientMessage") throw new Error("not kv");
  const kv = reply.message.value;
  if (kv.message.case !== "getBlobResult") throw new Error("not blob result");
  return kv.message.value.blobData;
}

function decodeRoots(bytes: Uint8Array): unknown[] {
  const msg = fromBinary(AgentClientMessageSchema, bytes);
  const run = msg.message.case === "runRequest" ? msg.message.value : undefined;
  const roots = run?.conversationState?.rootPromptMessagesJson ?? [];
  return roots.map(id => JSON.parse(new TextDecoder().decode(blobData(id))));
}

describe("363-B: tool result reaches the model via rootPromptMessagesJson", () => {
  const rawMessages: OcxMessage[] = [
    { role: "user", content: "read a file", timestamp: 1 },
    {
      role: "assistant",
      model: "cursor/auto",
      timestamp: 2,
      content: [{ type: "toolCall", id: "call_1", name: "read_file", namespace: "mcp__fs", arguments: { path: "a.txt" } }],
    },
    { role: "toolResult", toolCallId: "call_1", toolName: "read_file", toolNamespace: "mcp__fs", content: "FILE CONTENTS HERE", isError: false, timestamp: 3 },
  ];

  test("external-continuation tool result text is present in rootPromptMessagesJson, not only in turns[]", () => {
    const bytes = encodeCursorRunRequest({
      modelId: "composer-2.5",
      conversationId: "c1",
      system: ["You are helpful."],
      messages: [{ role: "tool", content: "[tool_result]\ncall_id: call_1\nname: mcp__fs__read_file\nis_error: false\noutput:\nFILE CONTENTS HERE" }],
      rawMessages,
    });
    const roots = decodeRoots(bytes);
    const serialized = JSON.stringify(roots);
    // composer-2.5 still continues as userMessageAction, so the model prompt must carry the
    // tool result. Reference: danger-pi buildRootPromptMessagesJson.
    expect(serialized).toContain("FILE CONTENTS HERE");
    expect(serialized).toContain("call_1");
    // The prior user turn must also be replayed (not system-only).
    expect(serialized).toContain("read a file");
  });

  // The Auto router replays the result as root text since #8538 (cursor-auto-tool-result-replay.test.ts);
  // other native resume models still rely on turns[] alone.
  test("native resume models keep tool results on turns[], not as assistant-role root text", () => {
    const bytes = encodeCursorRunRequest({
      modelId: "composer-2",
      conversationId: "c-composer-2",
      system: ["You are helpful."],
      messages: [{ role: "tool", content: "[tool_result]\ncall_id: call_1\nname: mcp__fs__read_file\nis_error: false\noutput:\nFILE CONTENTS HERE" }],
      rawMessages,
    });
    const serialized = JSON.stringify(decodeRoots(bytes));
    expect(serialized).toContain("read a file");
    expect(serialized).not.toContain("[Tool Result]");
    expect(serialized).not.toContain("[tool_result]");
    expect(serialized).not.toContain("FILE CONTENTS HERE");
  });

  test("rootPromptMessagesJson still leads with the system prompt blob", () => {
    const bytes = encodeCursorRunRequest({
      modelId: "composer-2.5",
      conversationId: "c1",
      system: ["You are helpful."],
      messages: [{ role: "tool", content: "x" }],
      rawMessages,
    });
    const roots = decodeRoots(bytes) as Array<{ role: string }>;
    expect(roots[0]?.role).toBe("system");
  });

  test("assistant tool CALL is NOT replayed as [Tool Call] text (model-prompt leak guard)", () => {
    const bytes = encodeCursorRunRequest({
      modelId: "composer-2.5",
      conversationId: "c1",
      system: ["You are helpful."],
      messages: [{ role: "tool", content: "[tool_result]\ncall_id: call_1\nname: mcp__fs__read_file\nis_error: false\noutput:\nFILE CONTENTS HERE" }],
      rawMessages,
    });
    const serialized = JSON.stringify(decodeRoots(bytes));
    // Regression: a prior assistant tool call MUST NOT leak into the model-visible prompt as literal
    // "[Tool Call]" text. The model few-shot-mimics that marker and emits later parallel/mixed tool
    // calls as inert text instead of real tool frames (halting multi-tool continuations).
    expect(serialized).not.toContain("[Tool Call]");
    // composer-2.5 still needs the paired tool RESULT echo in the model-visible prompt.
    expect(serialized).toContain("FILE CONTENTS HERE");
    expect(serialized).toContain("call_1");
  });

  test("native resume models do not few-shot [Tool Result] as assistant chat", () => {
    const bytes = encodeCursorRunRequest({
      modelId: "composer-1",
      conversationId: "c1",
      system: ["You are helpful."],
      messages: [{ role: "tool", content: "[tool_result]\ncall_id: call_1\nname: mcp__fs__read_file\nis_error: false\noutput:\nFILE CONTENTS HERE" }],
      rawMessages,
    });
    const serialized = JSON.stringify(decodeRoots(bytes));
    expect(serialized).not.toContain("[Tool Call]");
    expect(serialized).not.toContain("[Tool Result]");
    expect(serialized).not.toContain("[tool_result]");
    expect(serialized).toContain("read a file");
  });

  test("an echoed tool-result envelope in assistant history is dropped from root replay", () => {
    // Wiring guard, not a unit test of the filter: grok-4.6 pastes the replayed envelope after
    // real prose, that text is stored as assistant output, and replaying it verbatim primes the
    // next turn to echo again. The strip has to be reached from the root-replay path to matter.
    const echoed: OcxMessage[] = [
      { role: "user", content: "write the script", timestamp: 1 },
      {
        role: "assistant",
        model: "cursor/grok-4.6",
        timestamp: 2,
        content: [{
          type: "text",
          text: "I wrote the import script.\n[Tool Result]\nname: Write\noutput: ECHOED BODY\n\nIt handles 41 rows.",
        }],
      },
      { role: "toolResult", toolCallId: "call_1", toolName: "read_file", toolNamespace: "mcp__fs", content: "GENUINE RESULT", isError: false, timestamp: 3 },
    ];
    const bytes = encodeCursorRunRequest({
      modelId: "composer-2.5",
      conversationId: "c-echo",
      system: ["You are helpful."],
      messages: [{ role: "tool", content: "[tool_result]\ncall_id: call_1\nname: mcp__fs__read_file\nis_error: false\noutput:\nGENUINE RESULT" }],
      rawMessages: echoed,
    });
    const serialized = JSON.stringify(decodeRoots(bytes));

    expect(serialized).not.toContain("ECHOED BODY");
    // The genuine replayed envelope is built from the toolResult message and must survive; only
    // the copy the model pasted into its own text is removed.
    expect(serialized).toContain("GENUINE RESULT");
    // The model's own prose on BOTH sides of the echo survives: bounding the strip at the blank
    // line is what keeps the answer that follows it.
    expect(serialized).toContain("I wrote the import script.");
    expect(serialized).toContain("It handles 41 rows.");
  });
});

import { create as createPb } from "@bufbuild/protobuf";
import { ExecServerMessageSchema, McpArgsSchema } from "../../../src/adapters/cursor/gen/agent_pb";
import { createCursorContextUsageTracker, createCursorProtobufEventState } from "../../../src/adapters/cursor/protobuf-events";
import { planMcpArgsHandling, finalizeAfterDrain } from "../../../src/adapters/cursor/live-transport";

function execMcpArgs(opts: { provider?: string; toolName?: string; toolCallId?: string; args?: Record<string, Uint8Array> }) {
  return createPb(ExecServerMessageSchema, {
    id: 7,
    execId: "exec-test",
    message: {
      case: "mcpArgs",
      value: createPb(McpArgsSchema, {
        name: opts.toolName ?? "mcp__fs__read_file",
        toolName: opts.toolName ?? "mcp__fs__read_file",
        toolCallId: opts.toolCallId ?? "call_1",
        providerIdentifier: opts.provider ?? "opencodex-responses",
        ...(opts.args ? { args: opts.args } : {}),
      }),
    },
  });
}

describe("363-A: turn-1 termination for Responses client tool via exec mcpArgs", () => {
  test("Responses client mcpArgs surfaces the tool call then emits a terminal done (no stall, no native fallthrough)", () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["mcp__fs__read_file"] });
    const plan = planMcpArgsHandling(execMcpArgs({ args: { path: new TextEncoder().encode(JSON.stringify("a.txt")) } }), state);

    // The Responses provider OWNS this exec: it must NOT fall through to native MCP exec (which would
    // send Cursor a bogus "bridge suspension not implemented" mcpResult error).
    expect(plan.handledByResponsesBridge).toBe(true);
    // It surfaces the tool call to Codex...
    const types = plan.events.map(e => e.type);
    expect(types).toContain("tool_call_start");
    expect(types).toContain("tool_call_end");
    // ...but it must NOT synchronously end turn 1. A sibling client tool call may still be announced
    // in a LATER receive chunk (toolCallStarted after this exec); finalizing now would truncate it.
    // Instead the plan flags finalize-when-drained and the transport arms a revocable grace timer.
    expect(types).not.toContain("done");
    expect(types).not.toContain("error");
    expect(plan.cancelCursorRun).toBe(false);
    expect(plan.finalizeWhenDrained).toBe(true);
    expect(plan.writeMcpResult).toBeUndefined();
    // When the grace window elapses with the call set still drained, finalize emits exactly one done.
    const finalized = finalizeAfterDrain(state);
    expect(finalized.map(e => e.type)).toEqual(["done"]);
  });

  test("unified Desktop exec is surfaced as a Responses client tool instead of native-exec fallback", () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["exec"] });
    const plan = planMcpArgsHandling(execMcpArgs({
      toolName: "exec",
      toolCallId: "call_exec",
      args: { cmd: new TextEncoder().encode(JSON.stringify("pwd")) },
    }), state);

    expect(plan.handledByResponsesBridge).toBe(true);
    expect(plan.events).toEqual([
      { type: "tool_call_start", id: "call_exec", name: "exec" },
      { type: "tool_call_delta", arguments: "{\"cmd\":\"pwd\"}" },
      { type: "tool_call_end", id: "call_exec" },
    ]);
    expect(plan.writeMcpResult).toBeUndefined();
    expect(plan.finalizeWhenDrained).toBe(true);
  });

  test("no-checkpoint client-tool finalize carries forward the last known active context usage", () => {
    const tracker = createCursorContextUsageTracker();
    tracker.record("cursor_conv_1", 183_336);
    const state = createCursorProtobufEventState({
      clientToolNames: ["mcp__fs__read_file"],
      contextUsage: tracker.controlsForConversation("cursor_conv_1"),
    });
    state.usage.outputTokens = 109;

    expect(finalizeAfterDrain(state)).toEqual([
      { type: "done", usage: { inputTokens: 183_227, outputTokens: 109, totalTokens: 183_336, estimated: true } },
    ]);
  });

  test("non-Responses mcpArgs is left to native exec (not handled by the bridge)", () => {
    const state = createCursorProtobufEventState();
    const plan = planMcpArgsHandling(execMcpArgs({ provider: "real-mcp-server" }), state);
    expect(plan.handledByResponsesBridge).toBe(false);
    expect(plan.events).toEqual([]);
    expect(plan.cancelCursorRun).toBe(false);
  });

  test("a duplicate Responses mcpArgs (already surfaced via interactionUpdate) still ends turn 1 without native fallthrough", () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["mcp__fs__read_file"] });
    state.completedToolCalls.add("call_1"); // interaction_update already surfaced + completed it
    const plan = planMcpArgsHandling(execMcpArgs({ args: { path: new TextEncoder().encode(JSON.stringify("a.txt")) } }), state);
    // Must NOT fall through to native-exec even though the mapper yields no fresh tool events.
    expect(plan.handledByResponsesBridge).toBe(true);
    expect(plan.writeMcpResult).toBeUndefined();
    // The mapper yields no fresh events, but the call set is already drained, so the plan flags
    // finalize-when-drained (the transport's grace timer ends the turn) rather than falling through.
    expect(plan.cancelCursorRun).toBe(false);
    expect(plan.finalizeWhenDrained).toBe(true);
    expect(finalizeAfterDrain(state).map(e => e.type)).toEqual(["done"]);
  });

  test("parallel: an open sibling tool call defers turn-1 termination (no done, no cancel, no truncation error)", () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["echo_a", "echo_b"] });
    // Two parallel calls were started/streamed via interactionUpdate; neither has been committed yet.
    state.openToolCalls.set("call_a", { name: "echo_a", args: "" });
    state.openToolCalls.set("call_b", { name: "echo_b", args: "" });
    state.startedClientToolCalls = 2;

    // call_a's exec args arrive first. We commit call_a but call_b is still open -> must NOT finalize.
    const planA = planMcpArgsHandling(
      execMcpArgs({ toolName: "echo_a", toolCallId: "call_a", args: { text: new TextEncoder().encode(JSON.stringify("A")) } }),
      state,
    );
    expect(planA.handledByResponsesBridge).toBe(true);
    const typesA = planA.events.map(e => e.type);
    expect(typesA).toContain("tool_call_start");
    expect(typesA).toContain("tool_call_end");
    expect(typesA).not.toContain("done");
    expect(typesA).not.toContain("error");
    expect(planA.cancelCursorRun).toBe(false);
    expect(planA.finalizeWhenDrained).toBe(false);
    expect(state.openToolCalls.has("call_b")).toBe(true);

    const planB = planMcpArgsHandling(
      execMcpArgs({ toolName: "echo_b", toolCallId: "call_b", args: { text: new TextEncoder().encode(JSON.stringify("B")) } }),
      state,
    );
    const typesB = planB.events.map(e => e.type);
    expect(typesB).toContain("tool_call_end");
    expect(typesB).not.toContain("done");
    expect(typesB).not.toContain("error");
    expect(planB.cancelCursorRun).toBe(false);
    expect(planB.finalizeWhenDrained).toBe(true);
    expect(state.openToolCalls.size).toBe(0);
    expect(finalizeAfterDrain(state).map(e => e.type)).toEqual(["done"]);
  });

  test("hidden parallel sibling: a late-announced call revokes a pending finalize (no premature done)", () => {
    const state = createCursorProtobufEventState({ clientToolNames: ["echo_a", "echo_b"] });
    // Only call_a is known so far (its start + exec arrive in the same receive chunk).
    state.openToolCalls.set("call_a", { name: "echo_a", args: "" });
    state.startedClientToolCalls = 1;
    const planA = planMcpArgsHandling(
      execMcpArgs({ toolName: "echo_a", toolCallId: "call_a", args: { text: new TextEncoder().encode(JSON.stringify("A")) } }),
      state,
    );
    // call_a drains the known set, so the plan flags finalize-when-drained (timer armed by transport).
    expect(planA.finalizeWhenDrained).toBe(true);
    expect(planA.cancelCursorRun).toBe(false);
    expect(planA.events.map(e => e.type)).not.toContain("done");

    // BEFORE the grace timer fires, Cursor announces a sibling (call_b) in a later chunk.
    state.openToolCalls.set("call_b", { name: "echo_b", args: "" });
    state.startedClientToolCalls = 2;

    // The pending finalize must be revoked: re-checking the drain guard now yields NO done (call_b open).
    expect(finalizeAfterDrain(state)).toEqual([]);
    expect(state.terminated).not.toBe(true);

    // call_b's exec arrives and drains the set again; only now does finalize emit a single done.
    const planB = planMcpArgsHandling(
      execMcpArgs({ toolName: "echo_b", toolCallId: "call_b", args: { text: new TextEncoder().encode(JSON.stringify("B")) } }),
      state,
    );
    expect(planB.finalizeWhenDrained).toBe(true);
    expect(finalizeAfterDrain(state).map(e => e.type)).toEqual(["done"]);
  });
});

describe("Cursor Grok exec continuation output boundary", () => {
  const tools = [{ name: "exec", freeform: true, description: "Run JavaScript", parameters: {} }];
  const user = { role: "user" as const, content: "Use exec, then return only the final JSON object.", timestamp: 1 };
  const result = { role: "toolResult" as const, toolCallId: "call_exec", toolName: "exec", content: "Script completed\nOutput:\nPRIVATE_OBSERVATION", isError: false, timestamp: 3 };
  const call: OcxMessage = { role: "assistant", model: "cursor/grok-4.6", timestamp: 2, content: [{ type: "toolCall", id: "call_exec", name: "exec", arguments: { input: "text(await tools.read_fixture())" } }] };
  function encoded(modelId = "cursor-grok-4.6-high", catalog = tools, history: OcxMessage[] = [user, call, result], retry = false) {
    return encodeCursorRunRequest({ modelId, conversationId: "fixture-output-boundary", system: ["Follow the requested answer format."], tools: catalog, messages: [{ role: "tool", content: result.content }], rawMessages: history, ...(retry ? { echoRetryContinuationText: "Continue after a rejected envelope." } : {}) });
  }
  function action(bytes: Uint8Array) {
    const msg = fromBinary(AgentClientMessageSchema, bytes);
    if (msg.message.case !== "runRequest" || msg.message.value.action?.action.case !== "userMessageAction") throw new Error("Expected user action");
    return msg.message.value.action.action.value.userMessage?.text ?? "";
  }
  test.each([false, true])("keeps output-channel guidance after the current user request on normal/retry continuation %s", retry => {
    const before = JSON.stringify([user, call, result]);
    const bytes = encoded(undefined, undefined, undefined, retry);
    const text = action(bytes);
    expect(text.indexOf(CURSOR_GROK_CODE_MODE_CONTINUATION_GUIDANCE)).toBeGreaterThan(text.indexOf(user.content));
    expect(text).toContain("unless the user explicitly requests that raw output");
    expect(text).not.toContain("PRIVATE_OBSERVATION");
    expect(JSON.stringify(decodeRoots(bytes))).toContain("PRIVATE_OBSERVATION");
    expect(JSON.stringify([user, call, result])).toBe(before);
  });
  test("does not apply to another model, ordinary functions, or a fresh user turn", () => {
    expect(action(encoded("claude-4.6-sonnet-high"))).not.toContain("[Code-mode continuation]");
    expect(action(encoded(undefined, [{ ...tools[0]!, freeform: false }]))).not.toContain("[Code-mode continuation]");
    expect(action(encoded(undefined, undefined, [user]))).not.toContain("[Code-mode continuation]");
  });
  test("retains explicit raw-output requests instead of suppressing or rewriting evidence", () => {
    const rawUser = { ...user, content: "Return the complete raw output verbatim." };
    const bytes = encoded(undefined, undefined, [rawUser, call, result]);
    expect(action(bytes)).toContain(rawUser.content);
    expect(action(bytes)).toContain("unless the user explicitly requests that raw output");
    expect(decodeRoots(bytes).flatMap((root: any) => Array.isArray(root.content) ? root.content.map((part: any) => part.text ?? "") : [root.content]).join("\n")).toContain(result.content);
  });
});

test("corrective replay preserves the wire role while widening clipped arguments", () => {
  const args = { contents: "A".repeat(4600) };
  const bytes = encodeCursorRunRequest({
    modelId: "cursor-grok-4.6-high", conversationId: "role-restoration", system: ["Use tool evidence."],
    messages: [{ role: "tool", content: "saved" }], echoRetryContinuationText: "Do not repeat the envelope.",
    rawMessages: [
      { role: "user", content: "Write once.", timestamp: 1 },
      { role: "assistant", model: "cursor/grok-4.6", timestamp: 2, content: [{ type: "toolCall", id: "save", name: "write_file", arguments: args }] },
      { role: "toolResult", toolCallId: "save", toolName: "write_file", content: "saved", isError: false, timestamp: 3 },
    ],
  });
  const root = decodeRoots(bytes).find(item => JSON.stringify(item).includes("invoked:")) as { role: string; content: { text: string }[] };
  expect(root.role).toBe("user");
  expect(root.content[0]!.text).toContain(JSON.stringify(args));
  expect(root.content[0]!.text).not.toContain("arguments truncated");
});

import http2 from "node:http2";
import { toBinary } from "@bufbuild/protobuf";
import { parseRequest } from "../../../src/responses/parser";
import { createCursorAdapter } from "../../../src/adapters/cursor";
import { createCursorRequest } from "../../../src/adapters/cursor/request-builder";
import { prepareCursorRunRequest } from "../../../src/adapters/cursor/protobuf-request";
import {
  mapCursorProtobufServerMessage,
} from "../../../src/adapters/cursor/protobuf-events";
import {
  createLiveCursorTransport,
  parseConnectEndStreamError,
} from "../../../src/adapters/cursor/live-transport";
import { encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";
import {
  AgentServerMessageSchema,
  InteractionUpdateSchema,
  TextDeltaUpdateSchema,
  TurnEndedUpdateSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import type { ProviderAdapter } from "../../../src/adapters/base";
import { CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX } from "../../../src/adapters/cursor/cursor-errors";
import {
  clearCursorIncompleteToolRemintForTests,
  clearCursorThreadContinuityForTests,
} from "../../../src/adapters/cursor/thread-continuity";
import {
  armCursorClientToolTrace,
  claimCursorClientToolTraceTurn,
  disarmCursorClientToolTrace,
  evaluateCursorClientToolTraceStep,
  getCursorClientToolTraceView,
  resetCursorClientToolTraceForTests,
} from "../../../src/adapters/cursor/client-tool-trace";

describe("Cursor single-request client-tool metadata trace (#8866)", () => {
  function assertTraceViewPrivate(view: ReturnType<typeof getCursorClientToolTraceView>, secrets: string[]) {
    const serialized = JSON.stringify(view);
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
  }

  function prepareTraceFixture(request: Parameters<typeof prepareCursorRunRequest>[0]) {
    const { bytes, wireTools, blobRequestScope } = prepareCursorRunRequest(request);
    releaseCursorBlobRequestScope(blobRequestScope);
    return { bytes, wireTools };
  }

  function runSyntheticPipeline(opts: {
    targetTool?: string;
    body: Record<string, unknown>;
    wireStep: "mcpArgs_direct" | "mcpArgs_rejected" | "text_echo" | "connect_error";
  }) {
    resetCursorClientToolTraceForTests();
    armCursorClientToolTrace(opts.targetTool ? { targetTool: opts.targetTool } : undefined);
    const parsed = parseRequest(opts.body as never);
    const request = createCursorRequest(parsed);
    const turn = claimCursorClientToolTraceTurn(request);
    expect(turn).toBeDefined();
    turn!.beginAttempt();
    const prepared = prepareTraceFixture(request);
    const runMsg = fromBinary(AgentClientMessageSchema, prepared.bytes);
    const wireNames = runMsg.message.case === "runRequest"
      ? (runMsg.message.value.mcpTools?.mcpTools ?? []).map(t => t.toolName || t.name)
      : [];
    expect((prepared.wireTools ?? []).map(t => t.wireName)).toEqual(wireNames);
    turn!.noteWireTools(prepared.wireTools);
    turn!.markUpstreamOpened();

    const state = createCursorProtobufEventState({ clientToolNames: wireNames });
    if (opts.wireStep === "mcpArgs_direct" || opts.wireStep === "mcpArgs_rejected") {
      const argsMsg = execMcpArgs({
        toolName: "mcp__codex_app__send_message_to_thread",
        toolCallId: "call_handoff",
        args: { prompt: new TextEncoder().encode(JSON.stringify("Synthetic handoff prompt text")) },
      });
      if (argsMsg.message.case === "mcpArgs") {
        turn!.noteStructuredTool(argsMsg.message.value.toolName || argsMsg.message.value.name);
      }
      const plan = planMcpArgsHandling(argsMsg, state);
      const errEvent = plan.events.find((e): e is Extract<typeof e, { type: "error" }> => e.type === "error");
      if (errEvent) {
        turn!.noteAdapterError(
          errEvent.message.includes("unknown Responses tool")
            ? "unadvertised_tool_rejected"
            : "adapter_tool_error",
        );
      } else {
        for (const ev of plan.events) {
          if (ev.type === "tool_call_start") turn!.noteRelayedTool(ev.name, ev.id);
        }
      }
    } else if (opts.wireStep === "text_echo") {
      const frame = create(AgentServerMessageSchema, {
        message: {
          case: "interactionUpdate",
          value: create(InteractionUpdateSchema, {
            message: {
              case: "textDelta",
              value: { text: 'CallDynamicTool({"toolName":"send_message_to_thread"})\n[Tool Result] synthetic' },
            },
          }),
        },
      });
      turn!.noteIncomingAssistantText();
      const mapped = mapCursorProtobufServerMessage(frame, state);
      if (mapped.some(e => e.type === "text")) {
        turn!.noteTransportText();
      }
    } else if (opts.wireStep === "connect_error") {
      const err = parseConnectEndStreamError(
        new TextEncoder().encode(JSON.stringify({ error: { code: "unavailable", message: "synthetic" } })),
      );
      expect(err).toBeTruthy();
      turn!.noteThrownError();
    }

    const entry = turn!.finalize();
    const view = getCursorClientToolTraceView();
    assertTraceViewPrivate(view, [
      "SECRET_SYNTHETIC_PROMPT_MUST_NOT_LEAK",
      "send_message_to_thread",
      "Synthetic handoff prompt text",
      "call_handoff",
      request.conversationId,
    ]);
    return { entry, view };
  }

  const namespaceTools = [
    {
      type: "namespace",
      name: "mcp__codex_app",
      description: "Codex app handoff tools",
      tools: [
        {
          type: "function",
          name: "send_message_to_thread",
          description: "Send message to thread",
          parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
        },
      ],
    },
  ];

  test("covers all 5 synthetic declaration/wire/return/relay stage outcomes from #8866", () => {
    const baseBody = {
      model: "cursor/gemini-4-argon",
      input: "SECRET_SYNTHETIC_PROMPT_MUST_NOT_LEAK",
      tools: namespaceTools,
    };

    const okRes = runSyntheticPipeline({ targetTool: "send_message_to_thread", body: baseBody, wireStep: "mcpArgs_direct" });
    expect(okRes.entry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "tool",
      relay: "tool",
      nestedToolAvailability: "known",
      reasonCode: "ok",
      autoDisarmed: false,
    });
    expect(okRes.view.armed).toBe(true);

    const noneRes = runSyntheticPipeline({
      targetTool: "send_message_to_thread",
      body: { ...baseBody, tool_choice: "none" },
      wireStep: "mcpArgs_rejected",
    });
    expect(noneRes.entry).toMatchObject({
      declared: "direct",
      cursorWire: "absent",
      cursorReturn: "tool",
      relay: "adapter_error",
      reasonCode: "unadvertised_tool_rejected",
      autoDisarmed: true,
    });
    expect(noneRes.view.armed).toBe(false);

    const textRes = runSyntheticPipeline({ targetTool: "send_message_to_thread", body: baseBody, wireStep: "text_echo" });
    expect(textRes.entry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "text",
      relay: "text",
      reasonCode: "assistant_text_without_structured_tool",
      autoDisarmed: true,
    });

    const errRes = runSyntheticPipeline({ targetTool: "send_message_to_thread", body: baseBody, wireStep: "connect_error" });
    expect(errRes.entry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "upstream_error",
      relay: "none",
      reasonCode: "upstream_error",
      autoDisarmed: true,
    });

    const execOnlyRes = runSyntheticPipeline({
      targetTool: "send_message_to_thread",
      body: {
        model: "cursor/gemini-4-argon",
        input: "Use exec",
        tools: [{ type: "custom", name: "exec", description: "Freeform JS exec" }],
      },
      wireStep: "text_echo",
    });
    expect(execOnlyRes.entry).toMatchObject({
      declared: "exec_only",
      cursorWire: "exec_only",
      nestedToolAvailability: "unknown_without_host_evidence",
      reasonCode: "exec_only_nested_unknown",
      autoDisarmed: true,
    });
    disarmCursorClientToolTrace();
  });

  test("uses dotted target identity cleanly, keeps non-freeform exec as direct, and marks missing ingress as unobserved", () => {
    resetCursorClientToolTraceForTests();
    armCursorClientToolTrace({ targetTool: "mcp__codex_app.send_message_to_thread" });
    const parsed = parseRequest({ model: "cursor/gemini-4-argon", input: "Dotted", tools: namespaceTools } as never);
    const req = createCursorRequest(parsed);
    req._clientToolTraceTurn = claimCursorClientToolTraceTurn(req);
    const prepared = prepareTraceFixture(req);
    req._clientToolTraceTurn!.beginAttempt();
    req._clientToolTraceTurn!.noteWireTools(prepared.wireTools);
    req._clientToolTraceTurn!.markUpstreamOpened();
    req._clientToolTraceTurn!.noteTransportText();
    const dottedEntry = req._clientToolTraceTurn!.finalize();
    expect(dottedEntry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "text",
      reasonCode: "assistant_text_without_structured_tool",
      autoDisarmed: true,
    });

    const nonFreeformExec = evaluateCursorClientToolTraceStep({
      ingress: { declaredTools: [{ name: "exec", freeform: false }], toolChoiceNone: false },
      wireTools: [{ wireName: "exec", name: "exec", freeform: false }],
      structuredTool: true,
      assistantText: false,
      upstreamError: false,
      relayedTool: true,
      relayedText: false,
    });
    expect(nonFreeformExec).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      nestedToolAvailability: "not_applicable",
      reasonCode: "ok",
    });

    const unobservedIngress = evaluateCursorClientToolTraceStep({
      ingress: undefined,
      wireTools: [{ wireName: "read", name: "read" }],
      structuredTool: false,
      assistantText: true,
      upstreamError: false,
      relayedTool: false,
      relayedText: true,
    });
    expect(unobservedIngress.declared).toBe("unobserved");
    expect(unobservedIngress.cursorWire).toBe("direct");
    resetCursorClientToolTraceForTests();
  });

  test("distinguishes target tool from other relayed calls and requires matching callId for continuations", () => {
    resetCursorClientToolTraceForTests();
    armCursorClientToolTrace({ targetTool: "read" });
    const readAndWriteTools = [
      { type: "function", name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
      { type: "function", name: "write", description: "Write file", parameters: { type: "object", properties: {} } },
    ];
    const step1Parsed = parseRequest({ model: "cursor/gemini-4-argon", input: "Turn 1", tools: readAndWriteTools } as never);
    const step1Req = createCursorRequest(step1Parsed);
    const turn1 = claimCursorClientToolTraceTurn(step1Req)!;
    turn1.beginAttempt();
    turn1.noteWireTools(prepareTraceFixture(step1Req).wireTools);
    turn1.markUpstreamOpened();
    // Model called `write` instead of targeted `read`.
    turn1.noteStructuredTool("write");
    turn1.noteRelayedTool("write", "call_write_1");
    const step1Entry = turn1.finalize();
    expect(step1Entry).toMatchObject({
      stepOrdinal: 1,
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "unobserved",
      relay: "none",
      reasonCode: "other_tool_called",
      autoDisarmed: false,
    });
    expect(getCursorClientToolTraceView().armed).toBe(true);

    // Unrelated conversation or wrong toolCallId continuation on same thread cannot join step 2.
    expect(claimCursorClientToolTraceTurn({
      conversationId: "different-conv",
      rawMessages: [{ role: "user", content: "hi", timestamp: 1 }],
    })).toBeUndefined();

    // Matching callId `call_write_1` continuation claims step 2.
    const step2Turn = claimCursorClientToolTraceTurn({
      conversationId: step1Req.conversationId,
      rawMessages: [
        { role: "user", content: "Turn 1", timestamp: 1 },
        { role: "assistant", model: "cursor/gemini-4-argon", timestamp: 2, content: [{ type: "toolCall", id: "call_write_1", name: "write", arguments: {} }] },
        { role: "toolResult", toolCallId: "call_write_1", toolName: "write", content: "ok", isError: false, timestamp: 3 },
      ],
    })!;
    expect(step2Turn).toBeDefined();
    step2Turn.beginAttempt();
    step2Turn.noteWireTools(prepareTraceFixture(step1Req).wireTools);
    step2Turn.markUpstreamOpened();
    step2Turn.noteTransportText();
    const step2Entry = step2Turn.finalize();
    expect(step2Entry?.stepOrdinal).toBe(2);
    expect(step2Entry?.autoDisarmed).toBe(true);
    expect(getCursorClientToolTraceView().armed).toBe(false);

    // Non-matching toolCallId or subsequent user turn disarms an active continuation wait.
    armCursorClientToolTrace({ targetTool: "read" });
    const waitReq = createCursorRequest(step1Parsed);
    waitReq._clientToolTraceTurn = claimCursorClientToolTraceTurn(waitReq);
    waitReq._clientToolTraceTurn!.beginAttempt();
    waitReq._clientToolTraceTurn!.markUpstreamOpened();
    waitReq._clientToolTraceTurn!.noteRelayedTool("read", "call_read_expected");
    expect(waitReq._clientToolTraceTurn!.finalize()?.autoDisarmed).toBe(false);
    const wrongCallIdClaim = claimCursorClientToolTraceTurn({
      conversationId: waitReq.conversationId,
      rawMessages: [
        { role: "toolResult", toolCallId: "call_from_another_turn", toolName: "read", content: "x", isError: false, timestamp: 4 },
      ],
    });
    expect(wrongCallIdClaim).toBeUndefined();
    expect(getCursorClientToolTraceView().armed).toBe(false);
    resetCursorClientToolTraceForTests();
  });

  test("rejects late finalize after disarm/reset epoch change and preserves local_prepare_error", () => {
    resetCursorClientToolTraceForTests();
    armCursorClientToolTrace({ targetTool: "read" });
    const req = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Check", tools: namespaceTools } as never));
    req._clientToolTraceTurn = claimCursorClientToolTraceTurn(req);
    const staleTurn = req._clientToolTraceTurn!;
    staleTurn.beginAttempt();

    // Operator resets and re-arms before stale turn finishes.
    disarmCursorClientToolTrace();
    armCursorClientToolTrace({ targetTool: "write" });
    expect(staleTurn.finalize()).toBeUndefined();
    const viewAfterStale = getCursorClientToolTraceView();
    expect(viewAfterStale.armed).toBe(true);
    expect(viewAfterStale.entries).toHaveLength(0);

    // Local error thrown before markUpstreamOpened classifies as local_prepare_error.
    disarmCursorClientToolTrace();
    armCursorClientToolTrace({ targetTool: "send_message_to_thread" });
    const localFailReq = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Local fail", tools: namespaceTools } as never));
    localFailReq._clientToolTraceTurn = claimCursorClientToolTraceTurn(localFailReq);
    localFailReq._clientToolTraceTurn!.beginAttempt();
    localFailReq._clientToolTraceTurn!.noteThrownError();
    expect(localFailReq._clientToolTraceTurn!.finalize()).toMatchObject({
      declared: "direct",
      cursorWire: "unobserved",
      cursorReturn: "unobserved",
      relay: "adapter_error",
      reasonCode: "local_prepare_error",
      observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
      autoDisarmed: true,
    });
    resetCursorClientToolTraceForTests();
  });

  test("resolves functions.read target aliases for return and relay observations without matching another namespace", () => {
    resetCursorClientToolTraceForTests();
    const functionsTools = [
      {
        type: "namespace",
        name: "functions",
        description: "Codex built-in functions",
        tools: [
          { type: "function", name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
        ],
      },
    ];
    armCursorClientToolTrace({ targetTool: "functions.read" });
    const parsed = parseRequest({ model: "cursor/gemini-4-argon", input: "Read", tools: functionsTools } as never);
    const req = createCursorRequest(parsed);
    const turn = claimCursorClientToolTraceTurn(req)!;
    req._clientToolTraceTurn = turn;
    turn.beginAttempt();
    turn.noteWireTools(prepareTraceFixture(req).wireTools);
    turn.markUpstreamOpened();
    turn.noteStructuredTool("ocx_client_read");
    turn.noteRelayedTool("read", "call_functions_read");
    const entry = turn.finalize();
    expect(entry).toMatchObject({
      declared: "direct",
      cursorWire: "direct",
      cursorReturn: "tool",
      relay: "tool",
      nestedToolAvailability: "known",
      reasonCode: "ok",
      autoDisarmed: false,
      observedFrames: { structuredTool: true, assistantText: false, upstreamError: false },
    });

    // A same-named tool under a different namespace must not satisfy functions.read.
    resetCursorClientToolTraceForTests();
    const otherTools = [
      {
        type: "namespace",
        name: "mcp__other",
        description: "Other namespace",
        tools: [
          { type: "function", name: "read", description: "Other read", parameters: { type: "object", properties: {} } },
        ],
      },
    ];
    armCursorClientToolTrace({ targetTool: "functions.read" });
    const otherParsed = parseRequest({ model: "cursor/gemini-4-argon", input: "Other", tools: otherTools } as never);
    const otherReq = createCursorRequest(otherParsed);
    const otherTurn = claimCursorClientToolTraceTurn(otherReq)!;
    otherReq._clientToolTraceTurn = otherTurn;
    otherTurn.beginAttempt();
    otherTurn.noteWireTools(prepareTraceFixture(otherReq).wireTools);
    otherTurn.markUpstreamOpened();
    otherTurn.noteStructuredTool("mcp__other__read");
    otherTurn.noteRelayedTool("mcp__other__read", "call_other_read");
    const otherEntry = otherTurn.finalize();
    expect(otherEntry).toMatchObject({
      declared: "absent",
      cursorWire: "absent",
      cursorReturn: "unobserved",
      relay: "none",
      reasonCode: "not_declared",
      autoDisarmed: false,
      observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
    });
    resetCursorClientToolTraceForTests();
  });

  test("keeps a literal client prefix distinct from the selected tool's wire prefix", () => {
    const tools = ["read", "ocx_client_read"].map(name => ({
      type: "function", name, description: name, parameters: { type: "object", properties: {} },
    }));
    try {
      for (const [targetTool, matched] of [["functions.read", false], ["functions.ocx_client_read", true]] as const) {
        armCursorClientToolTrace({ targetTool });
        const req = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Read", tools } as never));
        const turn = claimCursorClientToolTraceTurn(req)!;
        req._clientToolTraceTurn = turn;
        turn.beginAttempt();
        turn.noteWireTools(prepareTraceFixture(req).wireTools);
        turn.markUpstreamOpened();
        turn.noteStructuredTool("ocx_client_ocx_client_read");
        turn.noteRelayedTool("ocx_client_read", "literal");
        expect(turn.finalize()).toMatchObject({
          observedFrames: { structuredTool: matched },
          relay: matched ? "tool" : "none",
          reasonCode: matched ? "ok" : "other_tool_called",
        });
      }
    } finally {
      resetCursorClientToolTraceForTests();
    }
  });

  test("a wire-form target selects the bare client tool advertised under that wire name", () => {
    const tools = ["read", "write"].map(name => ({
      type: "function", name, description: name, parameters: { type: "object", properties: {} },
    }));
    try {
      armCursorClientToolTrace({ targetTool: "ocx_client_read" });
      const req = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Read", tools } as never));
      const turn = claimCursorClientToolTraceTurn(req)!;
      req._clientToolTraceTurn = turn;
      turn.beginAttempt();
      turn.noteWireTools(prepareTraceFixture(req).wireTools);
      turn.markUpstreamOpened();
      turn.noteStructuredTool("ocx_client_read");
      turn.noteRelayedTool("read", "wire_target");
      expect(turn.finalize()).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "tool",
        relay: "tool",
        reasonCode: "ok",
      });

      armCursorClientToolTrace({ targetTool: "ocx_client_read" });
      const other = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Write", tools } as never));
      const otherTurn = claimCursorClientToolTraceTurn(other)!;
      other._clientToolTraceTurn = otherTurn;
      otherTurn.beginAttempt();
      otherTurn.noteWireTools(prepareTraceFixture(other).wireTools);
      otherTurn.markUpstreamOpened();
      otherTurn.noteStructuredTool("ocx_client_write");
      otherTurn.noteRelayedTool("write", "wire_target_other");
      expect(otherTurn.finalize()).toMatchObject({ relay: "none", reasonCode: "other_tool_called" });

      // A tool literally named ocx_client_read keeps the target; the bare read's wire alias does not join it.
      const literalTools = ["read", "ocx_client_read"].map(name => ({
        type: "function", name, description: name, parameters: { type: "object", properties: {} },
      }));
      armCursorClientToolTrace({ targetTool: "ocx_client_read" });
      const literal = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Read", tools: literalTools } as never));
      const literalTurn = claimCursorClientToolTraceTurn(literal)!;
      literal._clientToolTraceTurn = literalTurn;
      literalTurn.beginAttempt();
      literalTurn.noteWireTools(prepareTraceFixture(literal).wireTools);
      literalTurn.markUpstreamOpened();
      literalTurn.noteStructuredTool("ocx_client_read");
      literalTurn.noteRelayedTool("read", "bare_read");
      expect(literalTurn.finalize()).toMatchObject({ relay: "none", reasonCode: "other_tool_called" });

      // When only bare read reaches the wire, its ocx_client_read alias must not pass for the literal tool.
      armCursorClientToolTrace({ targetTool: "ocx_client_read" });
      const filtered = createCursorRequest(parseRequest({ model: "cursor/gemini-4-argon", input: "Read", tools: literalTools } as never));
      const filteredTurn = claimCursorClientToolTraceTurn(filtered)!;
      filtered._clientToolTraceTurn = filteredTurn;
      filteredTurn.beginAttempt();
      filteredTurn.noteWireTools(prepareTraceFixture(filtered).wireTools.filter(tool => tool.name === "read"));
      filteredTurn.markUpstreamOpened();
      filteredTurn.noteTransportText();
      expect(filteredTurn.finalize()).toMatchObject({
        declared: "direct",
        cursorWire: "absent",
        cursorReturn: "text",
        relay: "text",
        reasonCode: "filtered_from_wire",
      });
    } finally {
      resetCursorClientToolTraceForTests();
    }
  });

  test("enforces the deadline on completion without polling and renews after the first tool call", () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      armCursorClientToolTrace();
      const first = claimCursorClientToolTraceTurn({ conversationId: "expires" })!;
      first.noteRelayedTool("read", "one");
      now += 4 * 60_000;
      expect(first.finalize()?.autoDisarmed).toBe(false);
      now += 2 * 60_000;
      const continuation = claimCursorClientToolTraceTurn({
        conversationId: "expires",
        rawMessages: [{ role: "toolResult", toolCallId: "one", toolName: "read", content: "ok", isError: false, timestamp: now }],
      })!;
      continuation.noteRelayedTool("read", "two");
      now += 3 * 60_000;
      expect(continuation.finalize()).toBeUndefined();
      const view = getCursorClientToolTraceView();
      expect(view.armed).toBe(false);
      expect(view.entries.map(entry => entry.stepOrdinal)).toEqual([1]);
    } finally {
      clock.mockRestore();
      resetCursorClientToolTraceForTests();
    }
  });

  test("consumes matched continuation call IDs while keeping parallel calls eligible", () => {
    resetCursorClientToolTraceForTests();
    const tools = [
      { type: "function", name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
      { type: "function", name: "write", description: "Write file", parameters: { type: "object", properties: {} } },
    ];
    const parsed = parseRequest({ model: "cursor/gemini-4-argon", input: "Turn 1", tools } as never);
    const req = createCursorRequest(parsed);
    const conversationId = req.conversationId;
    armCursorClientToolTrace({ targetTool: "read" });
    const turn1 = claimCursorClientToolTraceTurn(req)!;
    req._clientToolTraceTurn = turn1;
    turn1.beginAttempt();
    turn1.markUpstreamOpened();
    turn1.noteStructuredTool("read");
    turn1.noteRelayedTool("read", "call_A");
    turn1.noteRelayedTool("read", "call_B");
    expect(turn1.finalize()?.autoDisarmed).toBe(false);

    const continuationFor = (conversation: string, callId: string) => claimCursorClientToolTraceTurn({
      conversationId: conversation,
      rawMessages: [{ role: "toolResult", toolCallId: callId, toolName: "read", content: "ok", isError: false, timestamp: 3 }],
    });

    // Step 2 answers A and relays C; A is consumed, B and C stay outstanding.
    const turn2 = continuationFor(conversationId, "call_A")!;
    expect(turn2).toBeDefined();
    turn2.beginAttempt();
    turn2.markUpstreamOpened();
    turn2.noteStructuredTool("read");
    turn2.noteRelayedTool("read", "call_C");
    expect(turn2.finalize()?.autoDisarmed).toBe(false);

    // A stale resubmission answering A again cannot claim a new step even though B/C are pending.
    expect(continuationFor(conversationId, "call_A")).toBeUndefined();
    const fresh = continuationFor(conversationId, "call_C")!;
    expect(fresh.finalize()?.stepOrdinal).toBe(3);

    // An outstanding parallel call (B) remains eligible for its own continuation.
    resetCursorClientToolTraceForTests();
    armCursorClientToolTrace({ targetTool: "read" });
    const parallelReq = createCursorRequest(parsed);
    const parallelConv = parallelReq.conversationId;
    const parallelStep1 = claimCursorClientToolTraceTurn(parallelReq)!;
    parallelReq._clientToolTraceTurn = parallelStep1;
    parallelStep1.beginAttempt();
    parallelStep1.markUpstreamOpened();
    parallelStep1.noteStructuredTool("read");
    parallelStep1.noteRelayedTool("read", "call_A");
    parallelStep1.noteRelayedTool("read", "call_B");
    expect(parallelStep1.finalize()?.autoDisarmed).toBe(false);

    const parallelStep2 = continuationFor(parallelConv, "call_A")!;
    expect(parallelStep2).toBeDefined();
    parallelStep2.beginAttempt();
    parallelStep2.markUpstreamOpened();
    parallelStep2.noteStructuredTool("read");
    parallelStep2.noteRelayedTool("read", "call_C");
    expect(parallelStep2.finalize()?.autoDisarmed).toBe(false);

    const parallelStep3 = continuationFor(parallelConv, "call_B")!;
    expect(parallelStep3).toBeDefined();
    parallelStep3.beginAttempt();
    parallelStep3.markUpstreamOpened();
    parallelStep3.noteRelayedTool("read", "call_D");
    expect(parallelStep3.finalize()?.stepOrdinal).toBe(3);
    resetCursorClientToolTraceForTests();
  });

  test("records text released by the echo filter at done", async () => {
    resetCursorClientToolTraceForTests();
    const adapter = createCursorAdapter(
      { adapter: "cursor", baseUrl: "https://api2.cursor.sh", apiKey: "test-token" },
      {
        createTransport: () => ({
          async *run(): AsyncGenerator<CursorServerMessage> {
            yield { type: "text", text: "[" } satisfies CursorServerMessage;
            yield { type: "done" } satisfies CursorServerMessage;
          },
          writeClient() {},
        }),
      },
    );
    armCursorClientToolTrace({ targetTool: "read" });
    const body: OcxParsedRequest = {
      modelId: "cursor/kimi-k3",
      context: {
        messages: [
          { role: "user", content: "go", timestamp: 1 },
          { role: "assistant", content: "calling", timestamp: 2 },
          { role: "toolResult", toolCallId: "call_1", toolName: "read", content: "x", isError: false, timestamp: 3 },
        ],
        tools: [{ name: "read", description: "Read file", parameters: { type: "object", properties: {} } }],
      },
      stream: false,
      options: {},
      _cursorConversationId: "cursor_flush_echo_fixture",
      _cursorIdentityScope: "acct-flush-echo",
    };
    try {
      const events: AdapterEvent[] = [];
      await adapter.runTurn?.(body, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
      expect(events.some(event => event.type === "text_delta" && event.text === "[")).toBe(true);
      const view = getCursorClientToolTraceView();
      expect(view.entries).toHaveLength(1);
      expect(view.entries[0]).toMatchObject({
        declared: "direct",
        cursorReturn: "text",
        relay: "text",
        observedFrames: { structuredTool: false, assistantText: true, upstreamError: false },
        reasonCode: "assistant_text_without_structured_tool",
        autoDisarmed: true,
      });
    } finally {
      resetCursorClientToolTraceForTests();
      await adapter.close?.();
    }
  });

  test("keeps a logical turn's trace decision across retries so a late-arm cannot be consumed", async () => {
    resetCursorClientToolTraceForTests();
    const server = http2.createServer();
    const sessions = new Set<http2.ServerHttp2Session>();
    server.on("session", session => {
      sessions.add(session);
      session.on("close", () => sessions.delete(session));
    });
    server.on("stream", stream => {
      stream.on("data", () => {});
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      const ended = create(AgentServerMessageSchema, {
        message: {
          case: "interactionUpdate",
          value: create(InteractionUpdateSchema, {
            message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
          }),
        },
      });
      stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, ended)));
      stream.write(encodeConnectFrame(new TextEncoder().encode("{}"), { endStream: true }));
      stream.end();
    });
    const listening = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected tcp address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    let adapter: ProviderAdapter | undefined;
    try {
      let transports = 0;
      adapter = createCursorAdapter(
        { adapter: "cursor", baseUrl, apiKey: "test-token" },
        {
          createTransport: input => {
            transports += 1;
            if (transports === 1) {
              return {
                requestCommitted: () => false,
                async *run(): AsyncGenerator<CursorServerMessage> {
                  armCursorClientToolTrace({ targetTool: "read" });
                  throw new Error("connect ECONNREFUSED 127.0.0.1:9");
                },
                writeClient() {},
              };
            }
            return createLiveCursorTransport({ ...input, clientToolFinalizeGraceMs: 10, firstFrameTimeoutMs: 2_000 });
          },
        },
      );
      const readTools = [{ type: "function", name: "read", description: "Read file", parameters: { type: "object", properties: {} } }];
      const retryBody = parseRequest({ model: "cursor/gemini-4-argon", input: "Retry turn", tools: readTools } as never);
      await adapter.runTurn?.(retryBody, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, () => {});
      expect(transports).toBeGreaterThanOrEqual(2);
      const afterRetry = getCursorClientToolTraceView();
      expect(afterRetry.armed).toBe(true);
      expect(afterRetry.entries).toHaveLength(0);

      const nextBody = parseRequest({ model: "cursor/gemini-4-argon", input: "Next turn", tools: readTools } as never);
      await adapter.runTurn?.(nextBody, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, () => {});
      const captured = getCursorClientToolTraceView();
      expect(captured.armed).toBe(false);
      expect(captured.entries).toHaveLength(1);
      expect(captured.entries[0]).toMatchObject({ declared: "direct", cursorWire: "direct", autoDisarmed: true });
    } finally {
      resetCursorClientToolTraceForTests();
      await adapter?.close?.();
      for (const session of sessions) session.destroy();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  });

  test("does not claim a capture while building an incomplete-tool remint that never runs", async () => {
    resetCursorClientToolTraceForTests();
    clearCursorIncompleteToolRemintForTests();
    clearCursorThreadContinuityForTests();
    let attempts = 0;
    const adapter = createCursorAdapter(
      { adapter: "cursor", baseUrl: "https://api2.cursor.sh", apiKey: "test-token" },
      {
        createTransport: () => ({
          async *run(): AsyncGenerator<CursorServerMessage> {
            attempts += 1;
            if (attempts === 1) {
              armCursorClientToolTrace({ targetTool: "read" });
              yield {
                type: "error",
                message: `${CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX} call_abc. Arguments may be truncated; the call was not committed.`,
              } satisfies CursorServerMessage;
              return;
            }
            yield { type: "done" } satisfies CursorServerMessage;
          },
          writeClient() {},
        }),
        rekeyContextUsage: () => {},
      },
    );
    const body: OcxParsedRequest = {
      modelId: "cursor/grok-4.6",
      context: {
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
        tools: [{ name: "read", description: "Read file", parameters: { type: "object", properties: {} } }],
      },
      stream: false,
      options: {},
      _cursorIdentityScope: "acct-trace-remint",
      _clientThreadId: "trace-remint-thread",
    };
    try {
      const firstEvents: AdapterEvent[] = [];
      await adapter.runTurn?.(body, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => firstEvents.push(event));
      expect(attempts).toBe(1);
      expect(firstEvents.some(event => event.type === "error")).toBe(true);
      const afterRemint = getCursorClientToolTraceView();
      expect(afterRemint.armed).toBe(true);
      expect(afterRemint.entries).toHaveLength(0);

      await adapter.runTurn?.(body, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, () => {});
      const captured = getCursorClientToolTraceView();
      expect(captured.armed).toBe(false);
      expect(captured.entries).toHaveLength(1);
      expect(captured.entries[0]).toMatchObject({ declared: "direct", autoDisarmed: true });
    } finally {
      resetCursorClientToolTraceForTests();
      clearCursorIncompleteToolRemintForTests();
      clearCursorThreadContinuityForTests();
      await adapter.close?.();
    }
  });

  test("collects live frames across LiveCursorTransport + END_STREAM and createCursorAdapter retries", async () => {
    // 1) Offline http2 fixture driving LiveCursorTransport with textual tool marker + clean END_STREAM.
    let mode: "text_fallback_end_stream" | "mcp_args_direct" | "post_terminal_text" = "text_fallback_end_stream";
    const server = http2.createServer();
    const sessions = new Set<http2.ServerHttp2Session>();
    server.on("session", session => {
      sessions.add(session);
      session.on("close", () => sessions.delete(session));
    });
    server.on("stream", stream => {
      stream.on("data", () => {});
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
      if (mode === "text_fallback_end_stream") {
        const marker = create(AgentServerMessageSchema, {
          message: {
            case: "interactionUpdate",
            value: create(InteractionUpdateSchema, {
              message: {
                case: "textDelta",
                value: create(TextDeltaUpdateSchema, {
                  text: '[TOOL_CALL]mcp__codex_app__send_message_to_thread[ARGS]{"prompt":"hi"}',
                }),
              },
            }),
          },
        });
        stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, marker)));
      } else if (mode === "post_terminal_text") {
        const ended = create(AgentServerMessageSchema, {
          message: {
            case: "interactionUpdate",
            value: create(InteractionUpdateSchema, {
              message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
            }),
          },
        });
        const lateText = create(AgentServerMessageSchema, {
          message: {
            case: "interactionUpdate",
            value: create(InteractionUpdateSchema, {
              message: {
                case: "textDelta",
                value: create(TextDeltaUpdateSchema, { text: "late post-terminal text" }),
              },
            }),
          },
        });
        stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, ended)));
        stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, lateText)));
      } else {
        stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
          message: {
            case: "execServerMessage",
            value: execMcpArgs({
              toolName: "mcp__codex_app__send_message_to_thread",
              toolCallId: "call_live_mcp",
              args: { prompt: new TextEncoder().encode(JSON.stringify("hi")) },
            }),
          },
        }))));
      }
      stream.write(encodeConnectFrame(new TextEncoder().encode("{}"), { endStream: true }));
      stream.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected tcp address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    let transportA: ReturnType<typeof createLiveCursorTransport> | undefined;
    let adapter: ReturnType<typeof createCursorAdapter> | undefined;

    try {
      // Case A: textual tool marker emitted by clean END_STREAM via push() -> observed assistantText + relay=tool.
      resetCursorClientToolTraceForTests();
      armCursorClientToolTrace({ targetTool: "send_message_to_thread" });
      const reqText = createCursorRequest(parseRequest({
        model: "cursor/gemini-4-argon",
        input: "Trigger textual fallback",
        tools: namespaceTools,
      } as never));
      transportA = createLiveCursorTransport({
        provider: { adapter: "cursor", baseUrl, apiKey: "test-token" },
        translatorBudget: createTestTranslatorBudget(),
        firstFrameTimeoutMs: 2_000,
      });
      const eventsA: string[] = [];
      for await (const msg of transportA.run(reqText)) {
        eventsA.push(msg.type);
      }
      await transportA.close?.();
      expect(eventsA).toContain("tool_call_start");
      const entryA = getCursorClientToolTraceView().entries[0]!;
      expect(entryA).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "text",
        relay: "tool",
        observedFrames: { structuredTool: false, assistantText: true, upstreamError: false },
        reasonCode: "ok",
        autoDisarmed: false,
      });

      // Case B: structured mcpArgs delivered cleanly over http2 via createCursorAdapter.
      mode = "mcp_args_direct";
      resetCursorClientToolTraceForTests();
      armCursorClientToolTrace({ targetTool: "send_message_to_thread" });
      adapter = createCursorAdapter(
        { adapter: "cursor", baseUrl, apiKey: "test-token" },
        {
          createTransport: input => createLiveCursorTransport({
            ...input,
            clientToolFinalizeGraceMs: 10,
            firstFrameTimeoutMs: 2_000,
          }),
        },
      );
      const parsedB = parseRequest({
        model: "cursor/gemini-4-argon",
        input: "Trigger structured mcpArgs",
        tools: namespaceTools,
      } as never);
      const emittedB: string[] = [];
      await adapter.runTurn(
        parsedB,
        { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
        ev => { emittedB.push(ev.type); },
      );
      expect(emittedB).toContain("tool_call_start");
      const entryB = getCursorClientToolTraceView().entries[0]!;
      expect(entryB).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "tool",
        relay: "tool",
        observedFrames: { structuredTool: true, assistantText: false, upstreamError: false },
        reasonCode: "ok",
        autoDisarmed: false,
      });

      // Case C: the same textual fallback through createCursorAdapter stays text, never structured.
      mode = "text_fallback_end_stream";
      resetCursorClientToolTraceForTests();
      armCursorClientToolTrace({ targetTool: "send_message_to_thread" });
      const parsedC = parseRequest({
        model: "cursor/gemini-4-argon",
        input: "Adapter textual fallback",
        tools: namespaceTools,
      } as never);
      const emittedC: string[] = [];
      await adapter.runTurn(
        parsedC,
        { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
        ev => { emittedC.push(ev.type); },
      );
      expect(emittedC).toContain("tool_call_start");
      const entryC = getCursorClientToolTraceView().entries[0]!;
      expect(entryC).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "text",
        relay: "tool",
        observedFrames: { structuredTool: false, assistantText: true, upstreamError: false },
        reasonCode: "ok",
        autoDisarmed: false,
      });

      // Case D: a textDelta after turnEnded is ignored by the mapper and excluded from the step.
      mode = "post_terminal_text";
      resetCursorClientToolTraceForTests();
      armCursorClientToolTrace({ targetTool: "read" });
      const reqPost = createCursorRequest(parseRequest({
        model: "cursor/gemini-4-argon",
        input: "Post-terminal text",
        tools: [{ type: "function", name: "read", description: "Read file", parameters: { type: "object", properties: {} } }],
      } as never));
      const transportPost = createLiveCursorTransport({
        provider: { adapter: "cursor", baseUrl, apiKey: "test-token" },
        translatorBudget: createTestTranslatorBudget(),
        firstFrameTimeoutMs: 2_000,
      });
      try {
        for await (const _msg of transportPost.run(reqPost)) { /* drain */ }
      } finally {
        await transportPost.close?.();
      }
      const entryD = getCursorClientToolTraceView().entries[0]!;
      expect(entryD).toMatchObject({
        declared: "direct",
        cursorWire: "direct",
        cursorReturn: "unobserved",
        relay: "none",
        observedFrames: { structuredTool: false, assistantText: false, upstreamError: false },
      });
    } finally {
      resetCursorClientToolTraceForTests();
      await transportA?.close?.();
      await adapter?.close?.();
      for (const session of sessions) session.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
