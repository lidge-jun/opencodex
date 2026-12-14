import { describe, expect, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { handleCursorNativeKv } from "../../../src/adapters/cursor/native-exec";
import { CURSOR_GROK_CODE_MODE_CONTINUATION_GUIDANCE, encodeCursorRunRequest } from "../../../src/adapters/cursor/protobuf-request";
import {
  AgentClientMessageSchema,
  GetBlobArgsSchema,
  KvServerMessageSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import type { OcxMessage } from "../../../src/types";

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

import { parseRequest } from "../../../src/responses/parser";
import { createCursorRequest } from "../../../src/adapters/cursor/request-builder";
import { prepareCursorRunRequest } from "../../../src/adapters/cursor/protobuf-request";
import {
  mapCursorProtobufServerMessage,
} from "../../../src/adapters/cursor/protobuf-events";
import {
  parseConnectEndStreamError,
} from "../../../src/adapters/cursor/live-transport";
import {
  AgentServerMessageSchema,
  InteractionUpdateSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import {
  armCursorClientToolTrace,
  claimCursorClientToolTraceTurn,
  disarmCursorClientToolTrace,
  getCursorClientToolTraceView,
  resetCursorClientToolTraceForTests,
} from "../../../src/adapters/cursor/client-tool-trace";

describe("Cursor single-request client-tool metadata trace (#8866)", () => {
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
    const prepared = prepareCursorRunRequest(request);
    const runMsg = fromBinary(AgentClientMessageSchema, prepared.bytes);
    const wireNames = runMsg.message.case === "runRequest"
      ? (runMsg.message.value.mcpTools?.mcpTools ?? []).map(t => t.toolName || t.name)
      : [];
    expect(prepared.wireToolNames).toEqual(wireNames);

    const state = createCursorProtobufEventState({ clientToolNames: wireNames });
    let structuredTool = false;
    let assistantText = false;
    let upstreamError = false;
    let relayedTool = false;
    let relayedText = false;
    let adapterErrorReason: "unadvertised_tool_rejected" | "adapter_tool_error" | undefined;

    if (opts.wireStep === "mcpArgs_direct" || opts.wireStep === "mcpArgs_rejected") {
      structuredTool = true;
      const plan = planMcpArgsHandling(
        execMcpArgs({
          toolName: "mcp__codex_app__send_message_to_thread",
          toolCallId: "call_handoff",
          args: { prompt: new TextEncoder().encode(JSON.stringify("Synthetic handoff prompt text")) },
        }),
        state,
      );
      const errEvent = plan.events.find((e): e is Extract<typeof e, { type: "error" }> => e.type === "error");
      if (errEvent) {
        adapterErrorReason = errEvent.message.includes("unknown Responses tool")
          ? "unadvertised_tool_rejected"
          : "adapter_tool_error";
      } else if (plan.events.some(e => e.type === "tool_call_end")) {
        relayedTool = true;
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
      const mapped = mapCursorProtobufServerMessage(frame, state);
      if (mapped.some(e => e.type === "text")) {
        assistantText = true;
        relayedText = true;
      }
    } else if (opts.wireStep === "connect_error") {
      const err = parseConnectEndStreamError(
        new TextEncoder().encode(JSON.stringify({ error: { code: "unavailable", message: "synthetic" } })),
      );
      expect(err).toBeTruthy();
      upstreamError = true;
    }

    const entry = turn!.finalize({
      wireToolNames: prepared.wireToolNames,
      structuredTool,
      assistantText,
      upstreamError,
      relayedTool,
      relayedText,
      adapterErrorReason,
    });
    return { entry, view: getCursorClientToolTraceView() };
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
    const serialized = JSON.stringify(getCursorClientToolTraceView());
    expect(serialized).not.toContain("SECRET_SYNTHETIC_PROMPT_MUST_NOT_LEAK");
    expect(serialized).not.toContain("send_message_to_thread");
    expect(serialized).not.toContain("Synthetic handoff prompt text");
    disarmCursorClientToolTrace();
  });

  test("follows only correlated toolResult continuations then auto-disarms cleanly", () => {
    resetCursorClientToolTraceForTests();
    armCursorClientToolTrace({ targetTool: "send_message_to_thread" });

    const step1Parsed = parseRequest({ model: "cursor/gemini-4-argon", input: "Turn 1", tools: namespaceTools } as never);
    const step1Req = createCursorRequest(step1Parsed);
    const step1Turn = claimCursorClientToolTraceTurn(step1Req)!;
    expect(step1Turn).toBeDefined();

    // Unrelated conversation must not steal the active trace while waiting on client tool execution.
    const unrelatedTurn = claimCursorClientToolTraceTurn({
      conversationId: "different-conv",
      rawMessages: [{ role: "user", content: "hi", timestamp: 1 }],
    });
    expect(unrelatedTurn).toBeUndefined();

    const step1Entry = step1Turn.finalize({
      wireToolNames: prepareCursorRunRequest(step1Req).wireToolNames,
      structuredTool: true,
      assistantText: false,
      upstreamError: false,
      relayedTool: true,
      relayedText: false,
    });
    expect(step1Entry?.stepOrdinal).toBe(1);
    expect(step1Entry?.autoDisarmed).toBe(false);
    expect(getCursorClientToolTraceView().armed).toBe(true);

    // Continuation on the SAME conversation carries trailing toolResult -> claimed as step 2.
    const step2Req = {
      ...step1Req,
      rawMessages: [
        { role: "user" as const, content: "Turn 1", timestamp: 1 },
        {
          role: "assistant" as const,
          model: "cursor/gemini-4-argon",
          timestamp: 2,
          content: [{ type: "toolCall" as const, id: "call_1", name: "send_message_to_thread", namespace: "mcp__codex_app", arguments: {} }],
        },
        { role: "toolResult" as const, toolCallId: "call_1", toolName: "send_message_to_thread", toolNamespace: "mcp__codex_app", content: "ok", isError: false, timestamp: 3 },
      ],
    };
    const step2Turn = claimCursorClientToolTraceTurn(step2Req)!;
    expect(step2Turn).toBeDefined();
    const step2Entry = step2Turn.finalize({
      wireToolNames: prepareCursorRunRequest(step2Req).wireToolNames,
      structuredTool: true,
      assistantText: true,
      upstreamError: false,
      relayedTool: false,
      relayedText: true,
    });
    expect(step2Entry?.stepOrdinal).toBe(2);
    expect(step2Entry?.cursorReturn).toBe("tool_and_text");
    expect(step2Entry?.autoDisarmed).toBe(true);
    expect(getCursorClientToolTraceView().armed).toBe(false);

    // Subsequent turn cannot claim once auto-disarmed.
    expect(claimCursorClientToolTraceTurn(step1Req)).toBeUndefined();
    resetCursorClientToolTraceForTests();
  });
});
