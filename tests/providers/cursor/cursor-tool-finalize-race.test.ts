import { describe, expect, spyOn, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  clientToolFinalizeGraceMsForRequest,
  createLiveCursorTransport,
  shouldExtendForCheckpointCapture,
} from "../../../src/adapters/cursor/live-transport";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";
import { CursorFrameWork } from "../../../src/adapters/cursor/frame-work";
import * as compression from "../../../src/adapters/cursor/connect-decompress";
import { encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import { cursorToolWireName } from "../../../src/adapters/cursor/tool-naming";
import { createCursorProtobufEventState } from "../../../src/adapters/cursor/protobuf-events";
import type { CursorRunRequest, CursorServerMessage } from "../../../src/adapters/cursor/types";
import {
  AgentServerMessageSchema,
  ExecServerMessageSchema,
  ConversationStateStructureSchema,
  McpArgsSchema,
  McpToolCallSchema,
  ToolCallSchema,
  ToolCallCompletedUpdateSchema,
  ToolCallStartedUpdateSchema,
  InteractionUpdateSchema,
  TextDeltaUpdateSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";

const PROVIDER = "opencodex-responses";

function startedFrame(callId: string, toolName: string) {
  const toolCall = create(ToolCallSchema, {
    tool: {
      case: "mcpToolCall",
      value: create(McpToolCallSchema, {
        args: create(McpArgsSchema, { name: toolName, toolName, toolCallId: callId, providerIdentifier: PROVIDER }),
      }),
    },
  });
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, {
        message: { case: "toolCallStarted", value: create(ToolCallStartedUpdateSchema, { callId, modelCallId: callId, toolCall }) },
      }),
    },
  });
}

function execFrame(id: number, callId: string, toolName: string, argText: string) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "execServerMessage",
      value: create(ExecServerMessageSchema, {
        id,
        execId: `exec-${callId}`,
        message: {
          case: "mcpArgs",
          value: create(McpArgsSchema, {
            name: toolName,
            toolName,
            toolCallId: callId,
            providerIdentifier: PROVIDER,
            args: { text: new TextEncoder().encode(JSON.stringify(argText)) },
          }),
        },
      }),
    },
  });
}

function completedFrame(callId: string, toolName: string) {
  const toolCall = create(ToolCallSchema, {
    tool: {
      case: "mcpToolCall",
      value: create(McpToolCallSchema, {
        args: create(McpArgsSchema, { name: toolName, toolName, toolCallId: callId, providerIdentifier: PROVIDER }),
      }),
    },
  });
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, {
        message: {
          case: "toolCallCompleted",
          value: create(ToolCallCompletedUpdateSchema, { callId, modelCallId: callId, toolCall }),
        },
      }),
    },
  });
}

function completedByCallIdFrame(callId: string) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, {
        message: {
          case: "toolCallCompleted",
          value: create(ToolCallCompletedUpdateSchema, { callId, modelCallId: callId }),
        },
      }),
    },
  });
}

interface Harness {
  feed(frame: unknown): Promise<void>;
  events: CursorServerMessage[];
  closeCodes: number[];
  cancelled(): boolean;
}

/** A conversation checkpoint frame: the only thing that sets `capturedCheckpointBytes`. */
function checkpointFrame() {
  return create(AgentServerMessageSchema, {
    message: {
      case: "conversationCheckpointUpdate",
      value: create(ConversationStateStructureSchema, { pendingToolCalls: ["suspended-fixture"] }),
    },
  });
}

function makeHarness(
  graceMs: number,
  clientToolNames: string[],
  freeformToolNames: string[] = [],
  wantsCheckpointCapture = false,
  afterReceivedFrames: (run: () => void) => void = run => run(),
): Harness {
  const transport = createLiveCursorTransport({
    provider: { adapter: "cursor", baseUrl: "https://api2.cursor.sh", apiKey: "test-token" },
    translatorBudget: createTestTranslatorBudget(),
    headers: new Headers(),
    clientToolFinalizeGraceMs: graceMs,
  }) as unknown as {
    stream: unknown;
    wantsCheckpointCapture: boolean;
    afterReceivedFrames: (run: () => void) => void;
    handleServerMessage: (m: unknown, s: unknown, p: (e: CursorServerMessage) => void) => Promise<void>;
  };
  // Normally set from the run request; the harness drives handleServerMessage directly.
  transport.wantsCheckpointCapture = wantsCheckpointCapture;
  transport.afterReceivedFrames = afterReceivedFrames;
  const events: CursorServerMessage[] = [];
  const closeCodes: number[] = [];
  // Fake h2 stream: records RST_STREAM close codes; never touches the network.
  transport.stream = {
    close: (code?: number) => { closeCodes.push(code ?? 0); },
    destroy: () => {},
    write: () => true,
    closed: false,
    destroyed: false,
  };
  const state = createCursorProtobufEventState({ clientToolNames, freeformToolNames });
  const push = (e: CursorServerMessage) => { events.push(e); };
  return {
    feed: (frame) => transport.handleServerMessage(frame, state, push),
    events,
    closeCodes,
    cancelled: () => closeCodes.length > 0,
  };
}

const NGHTTP2_CANCEL = 8;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function requestForGrace(content: string, rawTailRole?: "toolResult"): CursorRunRequest {
  return {
    modelId: "composer-2.5",
    conversationId: "c1",
    system: ["You are helpful."],
    messages: [{ role: "user", content }],
    rawMessages: rawTailRole === "toolResult"
      ? [
          { role: "user", content, timestamp: 1 },
          { role: "toolResult", toolCallId: "call_1", toolName: "exec_command", content: "ok", isError: false, timestamp: 2 },
        ]
      : undefined,
    tools: [{ name: "exec_command", description: "Run", parameters: {} }],
  };
}

describe("client-tool finalize grace selection", () => {
  test("keeps ordinary single-tool turns on the base grace", () => {
    expect(clientToolFinalizeGraceMsForRequest(requestForGrace("Run: echo hi"), 50)).toBe(50);
  });

  test("expands grace only for generic tool-count prompts", () => {
    expect(clientToolFinalizeGraceMsForRequest(requestForGrace("아무 tool 10개 써봐"), 50)).toBe(1250);
    expect(clientToolFinalizeGraceMsForRequest(requestForGrace("Use any 50 tools"), 50)).toBe(1800);
  });

  test("does not carry expanded grace into tool-result continuations", () => {
    expect(clientToolFinalizeGraceMsForRequest(requestForGrace("아무 tool 10개 써봐", "toolResult"), 50)).toBe(50);
  });
});

describe("transport finalize race (hidden parallel sibling)", () => {
  test("tool suspension settles after a body-read error while grace waits for decoding", async () => {
    const startedDecode = Promise.withResolvers<void>();
    const resumeDecode = Promise.withResolvers<void>();
    const queuedGrace = Promise.withResolvers<void>();
    const suspended = Promise.withResolvers<void>();
    const original = compression.decompressConnectFramePayload;
    const decoder = spyOn(compression, "decompressConnectFramePayload").mockImplementation(async (...args) => {
      startedDecode.resolve();
      await resumeDecode.promise;
      return original(...args);
    });
    const wire = (message: ReturnType<typeof startedFrame>) => encodeConnectFrame(toBinary(AgentServerMessageSchema, message));
    const tools = [{ name: "echo_a", description: "echo", parameters: {} }];
    const name = cursorToolWireName(tools[0]!, tools);
    const text = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message: {
      case: "interactionUpdate", value: create(InteractionUpdateSchema, { message: {
        case: "textDelta", value: create(TextDeltaUpdateSchema, { text: "after tool" }),
      } }),
    } }));
    let response!: ReadableStreamDefaultController<Uint8Array>;
    let sent = false;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).pathname.endsWith("/RunSSE")) {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { response = controller; } }), {
          headers: { "content-type": "application/connect+proto", "connect-content-encoding": "gzip" },
        });
      }
      if (!sent) {
        sent = true;
        const afterReceived = internals.afterReceivedFrames;
        internals.afterReceivedFrames = run => { afterReceived(run); queuedGrace.resolve(); };
        response.enqueue(Buffer.concat([
          wire(startedFrame("a", name)), wire(execFrame(1, "a", name, "A")),
          encodeConnectFrame(gzipSync(text), { compressed: true }),
          new Uint8Array([0, 0]), // An incomplete suffix must release its backlog reservation.
        ]));
      }
      return new Response();
    }) as typeof fetch;
    const budget = createTestTranslatorBudget();
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", upstreamHttpVersion: "http1.1", baseUrl: "https://cursor.example", apiKey: "test" },
      fetch: fetchImpl, translatorBudget: budget, clientToolFinalizeGraceMs: 5,
    });
    const internals = transport as unknown as { afterReceivedFrames: (run: () => void) => void };
    const events: CursorServerMessage[] = [];
    const controller = new AbortController();
    let settled = false;
    const run = (async () => {
      try {
        for await (const event of transport.run({ ...requestForGrace("hello"), tools, contextUsageStoreCheckpoints: false }, controller.signal)) {
          events.push(event);
          if (event.type === "done") suspended.resolve();
        }
      } finally { settled = true; }
    })();
    const earlyExit = run.then(() => { throw new Error("turn ended before tool suspension"); });
    try {
      await Promise.race([startedDecode.promise, earlyExit]);
      await Promise.race([queuedGrace.promise, earlyExit]);
      response.error(new Error("body failed after grace was queued"));
      await new Promise<void>(resolve => setImmediate(resolve));
      resumeDecode.resolve();
      await Promise.race([suspended.promise, earlyExit]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(true);
      await run;
      await transport.close?.();
      expect(events.filter(event => event.type === "done")).toHaveLength(1);
      expect(events.filter(event => event.type === "tool_call_end")).toHaveLength(1);
      expect(events).toContainEqual({ type: "text", text: "after tool" });
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      resumeDecode.resolve(); controller.abort();
      await transport.close?.(); await run.catch(() => {});
      decoder.mockRestore();
    }
  });

  test("a complete compressed sibling in the live transport survives a tool grace deadline", async () => {
    const startedDecode = Promise.withResolvers<void>();
    const resumeDecode = Promise.withResolvers<void>();
    const original = compression.decompressConnectFramePayload;
    const decoder = spyOn(compression, "decompressConnectFramePayload").mockImplementation(async (...args) => {
      startedDecode.resolve();
      await resumeDecode.promise;
      return original(...args);
    });
    const wire = (message: ReturnType<typeof startedFrame>) => encodeConnectFrame(toBinary(AgentServerMessageSchema, message));
    const tools = ["echo_a", "echo_b"].map(name => ({ name, description: name, parameters: {} }));
    const a = cursorToolWireName(tools[0]!, tools);
    const b = cursorToolWireName(tools[1]!, tools);
    const sibling = gzipSync(toBinary(AgentServerMessageSchema, startedFrame("b", b)));
    let response!: ReadableStreamDefaultController<Uint8Array>;
    let sent = false;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).pathname.endsWith("/RunSSE")) {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { response = controller; } }), {
          headers: { "content-type": "application/connect+proto", "connect-content-encoding": "gzip" },
        });
      }
      if (!sent) {
        sent = true;
        response.enqueue(wire(startedFrame("a", a)));
        response.enqueue(wire(execFrame(1, "a", a, "A")));
        response.enqueue(encodeConnectFrame(sibling, { compressed: true }));
        response.enqueue(wire(execFrame(2, "b", b, "B")));
      }
      return new Response();
    }) as typeof fetch;
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", upstreamHttpVersion: "http1.1", baseUrl: "https://cursor.example", apiKey: "test" },
      fetch: fetchImpl, translatorBudget: createTestTranslatorBudget(), clientToolFinalizeGraceMs: 5,
    });
    const events: CursorServerMessage[] = [];
    const controller = new AbortController();
    const run = (async () => {
      for await (const msg of transport.run({ ...requestForGrace("hello"), tools, contextUsageStoreCheckpoints: false }, controller.signal)) {
        events.push(msg);
      }
    })();
    try {
      await Promise.race([startedDecode.promise, run.then(() => { throw new Error("turn ended before sibling decode"); })]);
      await sleep(25);
      expect(events.filter(e => e.type === "done")).toHaveLength(0);
      resumeDecode.resolve();
      await run;
      expect(events.filter(e => e.type === "done")).toHaveLength(1);
      expect(events.filter(e => e.type === "tool_call_end")).toHaveLength(2);
    } finally {
      resumeDecode.resolve();
      controller.abort();
      decoder.mockRestore();
      await transport.close?.();
      await run.catch(() => {});
    }
  });

  test("tool grace waits for its received sibling while later input cannot extend the snapshot", async () => {
    const work = new CursorFrameWork(error => { throw error; });
    const fired = Promise.withResolvers<void>();
    const sibling = Promise.withResolvers<void>();
    const later = Promise.withResolvers<void>();
    let snapshot = Promise.resolve();
    const h = makeHarness(5, ["echo_a", "echo_b"], [], false, run => {
      work.afterReceived(0, run);
      snapshot = work.current;
      fired.resolve();
    });
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    work.frame(8, async () => { await sibling.promise; await h.feed(startedFrame("call_b", "echo_b")); });
    await fired.promise;
    work.frame(8, () => later.promise);
    try {
      expect(h.cancelled()).toBe(false);
      sibling.resolve();
      await snapshot;
      expect(h.cancelled()).toBe(false);
      expect(h.events.filter(e => e.type === "done")).toHaveLength(0);
    } finally { later.resolve(); }
    await work.current;
    await h.feed(execFrame(2, "call_b", "echo_b", "B"));
    await sleep(30);
    expect(h.events.filter(e => e.type === "done")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  });

  test("an admission backlog places snapshots after complete frames and before a partial suffix", async () => {
    const work = new CursorFrameWork(error => { throw error; });
    const events: string[] = [];
    work.frame(6, async () => { events.push("admitted"); });
    work.afterReceived(8, () => events.push("exact"));
    work.afterReceived(11, () => events.push("partial"));
    work.frame(8, async () => { events.push("backlogged"); });
    work.frame(5, async () => { events.push("completed later"); });
    work.afterReceived(2, () => events.push("idle suffix"));
    work.noCompleteFrameRemaining();
    await work.current;
    expect(events).toEqual(["admitted", "backlogged", "exact", "partial", "completed later", "idle suffix"]);
  });

  test("completion-only freeform wait emits liveness while native arguments are pending", async () => {
    const h = makeHarness(20, ["apply_patch"], ["apply_patch"]);

    await h.feed(completedFrame("call_completion_only", "apply_patch"));
    await h.feed(completedFrame("call_completion_only", "apply_patch"));

    // Repeated completion frames for the same pending call cannot refresh the watchdog forever.
    expect(h.events).toEqual([{ type: "heartbeat" }]);
    expect(h.cancelled()).toBe(false);
  });

  test("single client tool: grace timer fires once, emits done, cancels with RST_STREAM CANCEL", async () => {
    const h = makeHarness(20, ["echo_a"]);
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    // Before the grace window elapses the turn must NOT be finalized.
    expect(h.events.map(e => e.type)).not.toContain("done");
    expect(h.cancelled()).toBe(false);
    await sleep(60);
    const types = h.events.map(e => e.type);
    expect(types.filter(t => t === "done")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  });

  test("hidden sibling announced after first drain revokes the premature finalize", async () => {
    const h = makeHarness(40, ["echo_a", "echo_b"]);
    // call_a fully arrives (start + exec) in the first chunk; the known set drains -> finalize armed.
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    // call_b's start lands in a LATER chunk, still inside the grace window: must revoke the finalize.
    await sleep(15);
    await h.feed(startedFrame("call_b", "echo_b"));
    await sleep(40);
    // The premature finalize was revoked: no done yet, run still open, call_b still tracked.
    expect(h.events.map(e => e.type)).not.toContain("done");
    expect(h.cancelled()).toBe(false);
    // call_b's exec drains the set again; only now does the turn finalize, exactly once.
    await h.feed(execFrame(2, "call_b", "echo_b", "B"));
    await sleep(60);
    expect(h.events.map(e => e.type).filter(t => t === "done")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
    const ends = h.events.filter(e => e.type === "tool_call_end").length;
    expect(ends).toBe(2);
  });

  test("completion-only sibling re-arms finalize after draining the call set", async () => {
    const h = makeHarness(1_000, ["echo_a", "echo_b"]);
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    await sleep(300);

    // A completed sibling can arrive without a preceding started/mcpArgs frame. It revokes the
    // pending finalize while mapping the terminal tool event, then must arm a fresh finalize.
    await h.feed(completedFrame("call_b", "echo_b"));
    expect(h.events.map(e => e.type)).not.toContain("done");

    // Cross the original deadline while staying inside the re-armed grace window. If the first
    // timer survived, this assertion observes a premature terminal event with 150 ms of margin
    // on either side of the two deadlines.
    await sleep(850);
    expect(h.events.map(e => e.type)).not.toContain("done");
    expect(h.cancelled()).toBe(false);

    await sleep(250);
    expect(h.events.map(e => e.type).filter(t => t === "done")).toHaveLength(1);
    expect(h.events.filter(e => e.type === "tool_call_end")).toHaveLength(2);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  });

  test("call-id-only completion re-arms finalize for an open client tool", async () => {
    const h = makeHarness(20, ["echo_a"]);
    await h.feed(startedFrame("call_a", "echo_a"));

    // Cursor may omit the embedded ToolCall and identify a previously opened call only by id.
    await h.feed(completedByCallIdFrame("call_a"));
    expect(h.events.map(e => e.type)).not.toContain("done");

    await sleep(60);
    expect(h.events.map(e => e.type).filter(t => t === "done")).toHaveLength(1);
    expect(h.events.filter(e => e.type === "tool_call_end")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  });
});

describe("checkpoint capture grace (#4245)", () => {
  test("extends only when a checkpoint is wanted, absent, and not already extended", () => {
    const base = {
      terminated: false,
      openToolCallCount: 0,
      wantsCheckpointCapture: true,
      hasCapturedCheckpoint: false,
      alreadyExtended: false,
    };
    expect(shouldExtendForCheckpointCapture(base)).toBe(true);
    // Mirrors finalizeAfterDrain's guards: a terminated state or a reopened sibling set
    // must fall through to the normal path rather than spend the one extension.
    expect(shouldExtendForCheckpointCapture({ ...base, terminated: true })).toBe(false);
    expect(shouldExtendForCheckpointCapture({ ...base, terminated: undefined })).toBe(true);
    expect(shouldExtendForCheckpointCapture({ ...base, openToolCallCount: 1 })).toBe(false);
    // Nothing to wait for, or already waited once.
    expect(shouldExtendForCheckpointCapture({ ...base, wantsCheckpointCapture: false })).toBe(false);
    expect(shouldExtendForCheckpointCapture({ ...base, hasCapturedCheckpoint: true })).toBe(false);
    expect(shouldExtendForCheckpointCapture({ ...base, alreadyExtended: true })).toBe(false);
  });

  test("a turn that never sends a checkpoint waits once, then still finalizes and cancels", async () => {
    const h = makeHarness(20, ["echo_a"], [], true);
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    // Past the 20 ms base grace the turn is deliberately still open: the extension is running.
    await sleep(200);
    expect(h.events.map(e => e.type)).not.toContain("done");
    expect(h.cancelled()).toBe(false);
    // The extension is bounded, so the stream still dies at a known deadline.
    await sleep(1_600);
    expect(h.events.map(e => e.type).filter(t => t === "done")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  }, 10_000);

  test("a checkpoint arriving during the extension finalizes early instead of waiting it out", async () => {
    const h = makeHarness(20, ["echo_a"], [], true);
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    await sleep(120);
    expect(h.events.map(e => e.type)).not.toContain("done");

    await h.feed(checkpointFrame());
    // Early fire is deferred one tick so the checkpoint frame finishes being processed first.
    await sleep(120);
    expect(h.events.map(e => e.type).filter(t => t === "done")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  }, 10_000);

  test("without checkpoint capture wanted, the base grace is unchanged", async () => {
    const h = makeHarness(20, ["echo_a"], [], false);
    await h.feed(startedFrame("call_a", "echo_a"));
    await h.feed(execFrame(1, "call_a", "echo_a", "A"));
    await sleep(200);
    expect(h.events.map(e => e.type).filter(t => t === "done")).toHaveLength(1);
    expect(h.closeCodes).toEqual([NGHTTP2_CANCEL]);
  });
});
