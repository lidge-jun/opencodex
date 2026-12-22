import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { clearStepCliSessions, createStepCliAdapter } from "../../src/adapters/step-cli/adapter";
import { ConversationQueueFullError, withConversationLock } from "../../src/adapters/step-cli/conversation";
import { handleReverseRequest, handleRuntimeEvent } from "../../src/adapters/step-cli/events";
import { classifyStepChildError } from "../../src/adapters/step-cli/errors";
import { latestToolResult, pendingUserText, projectToolResultContent } from "../../src/adapters/step-cli/projection";
import {
  StepSessionPool,
  type StepConversationHost,
  type StepConversationRef,
  type StepConversationSession,
  type StepHeldTool,
} from "../../src/adapters/step-cli/session-pool";
import {
  encodeStepFrame,
  STEP_PROTOCOL_NAME,
  STEP_PROTOCOL_VERSION,
  StepFrameDecoder,
  stepResponse,
  type StepFrame,
} from "../../src/adapters/step-cli/stdio-frames";
import {
  didRunOptionalShutdownHooks,
  resetOptionalShutdownHooksForTests,
  runOptionalShutdownHooks,
} from "../../src/lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxParsedRequest } from "../../src/types";
import { parseRequest } from "../../src/responses/parser";
import { expandPreviousResponseInput, rememberResponseState } from "../../src/responses/state";
import { stripReplayedSearchPairs } from "../../src/web-search/sidecar-search-replay";

/**
 * A fake StepCode process.
 *
 * It exists so these tests drive the REAL `handleReverseRequest`, the REAL `handleRuntimeEvent` and
 * the REAL `runTurn`. The previous round's defects all lived in code the suite never executed, and a
 * mirror-based test would have passed just as happily over them — so nothing here reimplements the
 * behaviour under test.
 */
class FakeSession implements StepConversationSession {
  sessionId = "sess-1";
  closed = false;
  handshakeCount = 0;
  readonly allowed: string[] = [];
  readonly denied: Array<{ id: string; reason: string }> = [];
  readonly refused: Array<{ id: string; reason: string }> = [];
  readonly delivered: Array<{ id: string; result: unknown }> = [];
  readonly queries: Array<{ queryId: string; model?: string; sdkTools: unknown[] }> = [];
  readonly inputs: Array<{ queryId: string; text: string }> = [];
  readonly interrupts: string[] = [];
  readonly inputEnds: string[] = [];
  /** Frames the fake streams once a turn is under way, in order. */
  stream: StepFrame[] = [];
  #n = 0;

  /** Deliver a frame immediately, standing in for the CLI streaming it at this moment. */
  emitNow(frame: StepFrame): void {
    const payload = frame.payload as Record<string, unknown>;
    frame = { ...frame, sessionId: this.sessionId, payload: frame.kind === "request"
      ? payload
      : { queryId: `q_${this.#n}`, message: payload } };
    if (frame.kind === "request") handleReverseRequest(this, frame);
    else handleRuntimeEvent(this, frame);
  }

  async handshake(): Promise<StepFrame> {
    this.handshakeCount += 1;
    return {
      protocol: STEP_PROTOCOL_NAME,
      version: STEP_PROTOCOL_VERSION,
      kind: "response",
      id: "r",
      replyTo: "init",
      payload: {},
    };
  }

  async startQuery(options: { model?: string; sdkTools: unknown[] }): Promise<{ queryId: string; sessionId: string }> {
    this.#n += 1;
    const queryId = `q_${this.#n}`;
    this.queries.push({ queryId, model: options.model, sdkTools: options.sdkTools });
    this.#flush();
    return { queryId, sessionId: this.sessionId };
  }

  async sendInput(queryId: string, text: string): Promise<void> {
    this.inputs.push({ queryId, text });
    this.#flush();
  }

  async interrupt(queryId: string): Promise<void> {
    this.interrupts.push(queryId);
  }

  async endInput(queryId: string): Promise<void> {
    this.inputEnds.push(queryId);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  allowPermission(frame: StepFrame): void {
    this.allowed.push(frame.id);
  }

  denyPermission(frame: StepFrame, reason: string): void {
    this.denied.push({ id: frame.id, reason });
  }

  refuseToolCall(frame: StepFrame, reason: string): void {
    this.refused.push({ id: frame.id, reason });
  }

  resolveHeldToolResult(frame: StepFrame, result: unknown): boolean {
    this.delivered.push({ id: frame.id, result });
    this.#flush();
    return true;
  }

  /**
   * Stream the queued frames after the current stack unwinds.
   *
   * The adapter registers the turn around the dispatch that reaches here, so a synchronous delivery
   * would arrive before there is a turn to deliver to — a race a real subprocess never has.
   */
  #flush(): void {
    const queued = this.stream.splice(0, this.stream.length);
    if (queued.length === 0) return;
    setTimeout(() => {
      for (const f of queued) {
        // Dispatch the way the real session does: reverse requests go to the reverse handler, events
        // to the event handler. The DECISIONS under test stay in the real functions.
        this.emitNow(f);
      }
    }, 0);
  }
}

function requestFrame(id: string, method: string, payload: Record<string, unknown> = {}): StepFrame {
  return { protocol: STEP_PROTOCOL_NAME, version: STEP_PROTOCOL_VERSION, kind: "request", id, method, payload };
}

function eventFrame(payload: Record<string, unknown>): StepFrame {
  return {
    protocol: STEP_PROTOCOL_NAME,
    version: STEP_PROTOCOL_VERSION,
    kind: "event",
    id: "evt",
    method: "query.message",
    sequence: 1,
    payload,
  };
}

const TURN_COMPLETE = eventFrame({ type: "status", status: "turn_complete" });

/** The pool bookkeeping the adapter uses, so the tests exercise `rememberHeldTool`/`takeHeldTool`. */
function host(session: FakeSession): StepConversationHost & { ref: StepConversationRef } {
  const ref: StepConversationRef = { handle: "conv-1", sessionId: "sess-1" };
  const held = new Map<string, StepHeldTool>();
  return {
    ref,
    get: () => session,
    open: async () => session,
    nextRef: () => ({ handle: "conv-next", sessionId: "" }),
    rememberHeldTool: (target, value) => {
      held.set(target.handle, value);
    },
    takeHeldTool: target => {
      const value = held.get(target.handle);
      held.delete(target.handle);
      return value;
    },
    closeAll: async () => {},
  };
}

function provider() {
  return {
    adapter: "step-cli",
    baseUrl: "https://api.stepfun.com/step_plan",
    authMode: "key",
  } as never;
}

const THREAD_META = { headers: new Headers({ "thread-id": "conv-1" }) } as never;

function parsed(messages: unknown[]): OcxParsedRequest {
  return {
    modelId: "step-5-preview",
    context: {
      messages,
      tools: [{ name: "shell", description: "run", parameters: { type: "object" } }],
    },
    options: {},
    _reasoningReplayScope: { clientPrincipalId: "test-caller", clientThreadId: "conv-1" },
  } as unknown as OcxParsedRequest;
}

const USER_ASK = [{ role: "user", content: "run it", timestamp: 0 }];

test("starting a conversation without user text refuses before preparing a StepCode session", async () => {
  let preparations = 0;
  const pool = new StepSessionPool({
    openCodexHome: "unused", idleTimeoutMs: 60_000,
    buildOptions() { preparations++; throw new Error("unexpected session preparation"); },
  }, { onEvent() {} });
  const adapter = createStepCliAdapter(provider(), { openSession: pool });
  try {
    const noInput = [
      [],
      [...USER_ASK, { role: "assistant", content: "Earlier reply" }],
      [...USER_ASK, { role: "toolResult", toolCallId: "call-9", toolName: "shell", content: "done" }],
      [...USER_ASK, { role: "user", content: "  " }],
      [...USER_ASK, { role: "user", content: [{ type: "text", text: "\n" }] }],
    ];
    const replayOnly = { ...parsed(USER_ASK), previousResponseId: "prev", _replayPrefixLen: 3 };
    for (const turn of [...noInput.map(parsed), replayOnly]) {
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(turn, THREAD_META, event => events.push(event));
      expect(events).toMatchObject([{ type: "error", status: 400, code: "step_cli_no_user_text",
        errorType: "invalid_request_error", retryable: false }]);
    }
    expect(preparations).toBe(0);
  } finally { await pool.closeAll(); }
});

function hostedSearchHistory() {
  return { type: "web_search_call", id: "ws_history", status: "completed", action: { type: "search", query: "old search" } };
}

test("fresh user input survives stripping restored search history and copying the remaining messages", () => {
  const model = "step-5-preview";
  const prior = `resp_${crypto.randomUUID()}`;
  rememberResponseState({ model, input: [{ role: "user", content: "Old question" }] },
    { id: prior, status: "completed", output: [hostedSearchHistory()] });
  const body = expandPreviousResponseInput({
    model, previous_response_id: prior, tools: [{ type: "web_search" }],
    input: [{ role: "user", content: "Next question" }, { role: "developer", content: "Answer briefly" }],
  });
  const turn = parseRequest(body);
  expect(turn._replayedWebSearchCells).toHaveLength(1);
  expect(pendingUserText(turn)).toBe("Next question");
  stripReplayedSearchPairs(turn);
  expect(turn.context.messages.map(m => m.role)).toEqual(["user", "user", "developer"]);
  const copied = { ...turn, context: { ...turn.context, messages: turn.context.messages.map(m => ({ ...m })) } };
  expect(pendingUserText(copied)).toBe("Next question");
  // A later sidecar iteration appends an actual, current tool result to the parsed context.
  copied.context.messages.push({ role: "toolResult", toolCallId: "sidecar-1", toolName: "web_search", content: "found", isError: false, timestamp: 1 });
  expect(latestToolResult(copied)?.toolCallId).toBe("sidecar-1");
});

test.each([false, true])("stateless hosted search history never shadows fresh input (stripped=%s)", strip => {
  const tools = [{ type: "function", name: "shell", parameters: { type: "object" } }, { type: "web_search" }];
  const withResult = parseRequest({ model: "step-5-preview", tools, input: [
    { role: "user", content: "run it" },
    { type: "function_call", name: "shell", call_id: "call-1", arguments: "{}" },
    hostedSearchHistory(),
    { type: "function_call_output", call_id: "call-1", output: "done" },
  ] });
  const searchOnly = parseRequest({ model: "step-5-preview", tools, input: [
    { role: "user", content: "Old question" }, hostedSearchHistory(),
  ] });
  expect(withResult._replayedWebSearchCells).toHaveLength(1);
  expect(searchOnly._replayedWebSearchCells).toHaveLength(1);
  if (strip) { stripReplayedSearchPairs(withResult); stripReplayedSearchPairs(searchOnly); }
  expect(latestToolResult(withResult)?.toolCallId).toBe("call-1");
  // The answered question sits before the search the model already ran; it is not pending input.
  expect(pendingUserText(searchOnly)).toBeUndefined();
});

describe("StepCode reverse requests are always answered", () => {
  test("a permission request with no turn is denied", () => {
    const session = new FakeSession();
    handleReverseRequest(session, requestFrame("p1", "permission.request"));
    expect(session.allowed).toEqual([]);
    expect(session.denied.map(entry => entry.id)).toEqual(["p1"]);
  });

  test("a tool call with no turn is refused, never dropped", () => {
    // Regression: every branch used to `return` when no turn was registered, so the runtime waited out
    // its own window with no answer and no diagnostic.
    const session = new FakeSession();
    handleReverseRequest(session, requestFrame("t1", "sdk_tool.invoke", { serverName: "ocx", toolName: "shell" }));
    expect(session.refused.map(entry => entry.id)).toEqual(["t1"]);
    expect(session.refused[0]?.reason).toMatch(/not expecting a tool call/i);
  });

  test("an unknown reverse method is denied rather than ignored", () => {
    const session = new FakeSession();
    handleReverseRequest(session, requestFrame("x1", "some.future.method"));
    expect(session.denied.map(entry => entry.id)).toEqual(["x1"]);
  });

  test("an expired hold is refused and never re-dispatched", () => {
    const session = new FakeSession();
    handleReverseRequest(session, requestFrame("t2", "sdk_tool.invoke", { __expired: true }));
    expect(session.refused.map(entry => entry.id)).toEqual(["t2"]);
    // The client already received this call, so a second dispatch for the same id would duplicate it.
    expect(session.allowed).toEqual([]);
    expect(session.denied).toEqual([]);
  });
});

describe("StepCode runTurn, two turns through one conversation", () => {
  test("turn 1 declares the client's tools and ends the turn on a captured call", async () => {
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    const events: AdapterEvent[] = [];
    // The CLI asks permission, calls the tool, and waits for the result: the call is held, so the turn
    // ends with the client's `tool_call` rather than waiting for the model to finish.
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo LIVE_BRIDGE_OK" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
      TURN_COMPLETE, // Lets a rejected callback fail assertions without waiting for the turn timeout.
    ];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, event => events.push(event));

    expect(session.queries[0]?.sdkTools).toEqual([
      expect.objectContaining({ serverName: "ocx", toolName: "shell", description: "run" }),
    ]);
    expect(session.queries[0]?.model).toBe("step-5-preview");
    expect(session.allowed).toEqual(["req_101"]);
    // The client regains tool ownership: the call is reported, and nothing is executed in StepCode.
    const kinds = events.map(event => event.type);
    expect(kinds).toContain("tool_call_start");
    expect(kinds).toContain("tool_call_end");
    expect(events.find(event => event.type === "done")).toMatchObject({ stopReason: "tool_use" });
    expect(session.delivered).toHaveLength(0);
  });

  test.each([
    ["function_call_output", false], ["function_call_output", true],
    ["custom_tool_call_output", false], ["custom_tool_call_output", true],
  ] as const)("fresh %s resumes the held query with stripped hosted search=%s", async (outputType, strip) => {
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx", toolName: "shell", input: {}, toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, () => {});
    expect(session.queries).toHaveLength(1);
    const heldResult = { role: "toolResult", toolCallId: "call-9", toolName: "shell", content: "done", isError: false, timestamp: 1 };
    const continuation = { previousResponseId: "resp-1", _replayPrefixLen: 3 };
    const blank = [" \t ", [{ type: "text", text: " \n " }], []];
    const unusable = [
      ...blank.map(content => parsed([...USER_ASK, { role: "user", content }])),
      { ...parsed(USER_ASK), ...continuation },
      { ...parsed([...USER_ASK, heldResult]), ...continuation },
      { ...parsed([...USER_ASK, { ...heldResult, toolCallId: "other" }]), ...continuation, _currentInputMessageStart: 1 },
    ];
    for (const turn of unusable) {
      const events: AdapterEvent[] = [];
      session.stream = [TURN_COMPLETE];
      await adapter.runTurn!(turn, THREAD_META, e => events.push(e));
      expect(events).toMatchObject([{ type: "error", code: "step_cli_no_user_text" }]);
      expect(session.queries).toHaveLength(1);
      expect(session.inputs).toHaveLength(1);
      expect(session.interrupts).toHaveLength(0);
      expect(session.delivered).toHaveLength(0);
    }
    const result: AdapterEvent[] = [];
    const model = "step-5-preview";
    const prior = `resp_${crypto.randomUUID()}`;
    rememberResponseState(
      { model, input: [{ role: "user", content: "run it" }] },
      { id: prior, status: "completed", output: [
        { type: "function_call", name: "shell", call_id: "call-9", arguments: "{}" }, hostedSearchHistory(),
      ] },
    );
    const continuationBody = {
      model, previous_response_id: prior,
      tools: [{ type: "function", name: "shell", description: "run", parameters: { type: "object" } }, { type: "web_search" }],
    };
    const restored = parseRequest(expandPreviousResponseInput({ ...continuationBody, input: [] }));
    expect(restored._replayPrefixLen).toBeGreaterThan(0);
    restored._reasoningReplayScope = parsed(USER_ASK)._reasoningReplayScope;
    const declined: AdapterEvent[] = [];
    await adapter.runTurn!(restored, THREAD_META, e => declined.push(e));
    expect(declined).toMatchObject([{ type: "error", code: "step_cli_no_user_text" }]);
    const fresh = parseRequest(expandPreviousResponseInput({
      ...continuationBody, input: [{ type: outputType, call_id: "call-9", output: "done" }],
    }));
    expect(fresh._replayPrefixLen).toBeGreaterThan(0);
    expect(fresh._replayedWebSearchCells).toHaveLength(1);
    expect(fresh.context.messages.filter(m => m.role === "toolResult").map(m => m.toolCallId)).toEqual([
      "call-9", fresh._replayedWebSearchCells![0]!.callId,
    ]);
    expect(fresh._continuationConversationMessageIndex).toBe(fresh.context.messages.length);
    if (strip) stripReplayedSearchPairs(fresh);
    fresh._reasoningReplayScope = parsed(USER_ASK)._reasoningReplayScope;
    await adapter.runTurn!(fresh, THREAD_META, e => result.push(e));
    expect(result.find(e => e.type === "done")).toMatchObject({ stopReason: "stop" });
    expect(session.delivered).toHaveLength(1);
    expect(session.queries).toHaveLength(1);
  });

  test.each([true, false])("a matching tool result continues the same query (user history: %s)", async includeHistory => {
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });

    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo LIVE_BRIDGE_OK" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, () => {});

    const second: AdapterEvent[] = [];
    session.stream = [
      eventFrame({ type: "stream_event", event: { delta: { type: "text_delta", text: "Output: OK" } } }),
      TURN_COMPLETE,
    ];
    await adapter.runTurn!(
      parsed([
        ...(includeHistory ? USER_ASK : []),
        { role: "toolResult", toolCallId: "call-9", toolName: "shell", content: "LIVE_BRIDGE_OK", isError: false, timestamp: 1 },
      ]),
      THREAD_META,
      event => second.push(event),
    );

    // The result is delivered to the HELD call, and the model continues in the same query: no second
    // query, no interrupt, and the user's question is not re-prompted.
    expect((session.delivered[0]?.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
      "LIVE_BRIDGE_OK",
    );
    expect(session.queries).toHaveLength(1);
    expect(session.interrupts).toEqual([]);
    expect(session.inputs).toHaveLength(1);
    expect(second.map(event => event.type)).toContain("text_delta");
    expect(second.find(event => event.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  test("new user text after another call's result replaces the held call", async () => {
    const staleCall = "call-SOMEONE-ELSE";
    // Regression: the code set `continuedQuery = true` whenever a held call existed, so a client that
    // sent a new user message instead of the result had that message swallowed and its request
    // answered with `step_cli_turn_abandoned`.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo LIVE_BRIDGE_OK" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, () => {});

    const second: AdapterEvent[] = [];
    session.stream = [TURN_COMPLETE];
    await adapter.runTurn!(
      parsed([
        ...USER_ASK,
        { role: "toolResult", toolCallId: staleCall, toolName: "shell", content: "stale", isError: false, timestamp: 1 },
        { role: "user", content: "actually do this instead", timestamp: 2 },
      ]),
      THREAD_META,
      event => second.push(event),
    );

    // Released as a refusal rather than somebody else's result.
    expect((session.delivered[0]?.result as { isError?: boolean }).isError).toBe(true);
    // The abandoned query is interrupted so a new one can start, and the user's text still goes out.
    expect(session.interrupts).toEqual(["q_1"]);
    expect(session.queries).toHaveLength(2);
    expect(session.inputs.at(-1)?.text).toContain("actually do this instead");
  });

  test("the held call's own result followed by steering text is delivered, not discarded", async () => {
    // Codex records text the user steers with during a tool call after the call's output, so the
    // turn ends [toolResult call-9, user]. The tool already ran: answering it with an empty error
    // would tell the model it failed and invite a second run of whatever side effects it had.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo LIVE_BRIDGE_OK" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, () => {});

    session.stream = [TURN_COMPLETE];
    await adapter.runTurn!(
      parsed([
        ...USER_ASK,
        { role: "toolResult", toolCallId: "call-9", toolName: "shell", content: "LIVE_BRIDGE_OK", isError: false, timestamp: 1 },
        { role: "user", content: "and then summarize it", timestamp: 2 },
      ]),
      THREAD_META,
      () => {},
    );

    const delivered = session.delivered[0]?.result as { content: Array<{ text: string }>; isError?: boolean };
    expect(delivered.isError).toBeUndefined();
    expect(delivered.content[0]?.text).toBe("LIVE_BRIDGE_OK");
    // The held query continues; nothing is interrupted or restarted.
    expect(session.interrupts).toEqual([]);
    expect(session.queries).toHaveLength(1);
  });

  test("an identity-less request is not routed onto the conversation host's own handle", async () => {
    const session = new FakeSession();
    const conversation = host(session);
    const adapter = createStepCliAdapter(provider(), { openSession: conversation });
    session.stream = [TURN_COMPLETE];
    await adapter.runTurn!(
      parsed(USER_ASK),
      { headers: new Headers() } as never,
      () => {},
    );
    // Regression: a request with no identity used to resolve to the shared string "default", so every
    // such client shared one StepCode process. It now gets a private conversation.
    expect(conversation.ref.handle).toBe("conv-1");
    expect(session.queries).toHaveLength(1);
  });
});

describe("StepCode query lifecycle", () => {
  test("a completed turn ends the query's input so the next turn can start", async () => {
    // StepCode's `#maybeFinish` refuses to finish a query whose input has not ended, so without this the
    // runtime's single query slot is never released and the NEXT query.start fails with SESSION_BUSY.
    // Measured on the real CLI before the fix: a second turn on the same conversation failed.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [eventFrame({ type: "stream_event", event: { delta: { type: "text_delta", text: "hi" } } }), TURN_COMPLETE];
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(
      parsed([{ role: "user", content: "first", timestamp: 0 }]),
      THREAD_META,
      event => events.push(event),
    );
    expect(events.find(event => event.type === "done")).toMatchObject({ stopReason: "stop" });
    await Bun.sleep(5);
    expect(session.inputEnds).toEqual(["q_1"]);
  });

  test("a captured tool call keeps its query open for the result", async () => {
    // The opposite requirement: ending the input here would let the runtime finish the query before the
    // client's tool result arrives, and the model would never see it.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo ok" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    await adapter.runTurn!(
      parsed([{ role: "user", content: "first", timestamp: 0 }]),
      THREAD_META,
      () => {},
    );
    await Bun.sleep(5);
    expect(session.inputEnds).toEqual([]);
  });

  test("two text turns on one conversation both run", async () => {
    // The plain multi-turn text conversation is what the missing input_end broke; it is not a tool path.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [
      eventFrame({ type: "stream_event", event: { delta: { type: "text_delta", text: "one" } } }),
      TURN_COMPLETE,
    ];
    await adapter.runTurn!(parsed([{ role: "user", content: "first", timestamp: 0 }]), THREAD_META, () => {});
    session.stream = [
      eventFrame({ type: "stream_event", event: { delta: { type: "text_delta", text: "two" } } }),
      TURN_COMPLETE,
    ];
    const second: AdapterEvent[] = [];
    await adapter.runTurn!(
      parsed([
        { role: "user", content: "first", timestamp: 0 },
        { role: "assistant", content: "one", timestamp: 1 },
        { role: "user", content: "second", timestamp: 2 },
      ]),
      THREAD_META,
      event => second.push(event),
    );
    expect(session.queries).toHaveLength(2);
    expect(second.some(event => event.type === "done")).toBe(true);
    expect(second.some(event => event.type === "error")).toBe(false);
  });
});

describe("StepCode concurrent turns on one conversation", () => {
  test("two overlapping turns are serialised instead of corrupting each other", async () => {
    // Measured against the real CLI before the fix: two concurrent requests on one `thread-id` both
    // failed — one with SESSION_NOT_FOUND, the other with step_cli_session_closed — because this
    // proxy's turn state is keyed by the single process StepCode serves one query from.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [];
    const firstEvents: AdapterEvent[] = [];
    const first = adapter.runTurn!(parsed(USER_ASK), THREAD_META, event => firstEvents.push(event));

    // Let the first turn take the conversation, then overlap a second request on it.
    await Bun.sleep(10);
    expect(session.queries).toHaveLength(1);

    const secondEvents: AdapterEvent[] = [];
    session.stream = [TURN_COMPLETE];
    const second = adapter.runTurn!(
      parsed([{ role: "user", content: "second", timestamp: 9 }]),
      THREAD_META,
      event => secondEvents.push(event),
    );

    // While the first turn still owns the conversation, the second must not have started a query.
    await Bun.sleep(10);
    expect(session.queries).toHaveLength(1);

    // Release the first; the second then runs on the same conversation.
    session.emitNow(TURN_COMPLETE);
    await Promise.all([first, second]);

    expect(firstEvents.some(event => event.type === "done")).toBe(true);
    expect(secondEvents.some(event => event.type === "done")).toBe(true);
    // Neither turn ended in a failure event, which is what the pre-fix run produced twice.
    expect(firstEvents.some(event => event.type === "error")).toBe(false);
    expect(secondEvents.some(event => event.type === "error")).toBe(false);
    expect(session.queries).toHaveLength(2);
  });

  test("sequential turns on one conversation are not serialised against each other needlessly", async () => {
    // Regression guard on the lock itself: the common Codex flow is one request at a time, and the
    // second turn must deliver a held result without waiting behind anything.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo ok" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    // Awaited deliberately: the fake drains `stream` when it flushes, so queuing the next turn's
    // frames before this one has settled would hand them to the wrong turn.
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, () => {});
    session.stream = [TURN_COMPLETE];
    const second = adapter.runTurn!(
      parsed([
        ...USER_ASK,
        { role: "toolResult", toolCallId: "call-9", toolName: "shell", content: "ok", isError: false, timestamp: 1 },
      ]),
      THREAD_META,
      () => {},
    );
    await second;
    expect(session.queries).toHaveLength(1);
  });
});

describe("StepCode query start retries", () => {
  test("a busy runtime is retried rather than failing the turn", async () => {
    // Measured on the real CLI: a turn settles when the CLI reports `turn_complete`, which can precede
    // the runtime freeing its single query slot, so the next request failed with SESSION_BUSY.
    const session = new FakeSession();
    let attempts = 0;
    const original = session.startQuery.bind(session);
    session.startQuery = async options => {
      attempts += 1;
      if (attempts < 3) {
        throw classifyStepChildError({ code: "SESSION_BUSY", message: "the runtime serves one query at a time" });
      }
      return original(options);
    };
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [TURN_COMPLETE];
    await adapter.runTurn!(
      parsed([{ role: "user", content: "hello", timestamp: 0 }]),
      THREAD_META,
      () => {},
    );
    expect(attempts).toBe(3);
    expect(session.inputs).toHaveLength(1);
  });

  test("a non-busy failure is not retried", async () => {
    const session = new FakeSession();
    let attempts = 0;
    session.startQuery = async () => {
      attempts += 1;
      throw new Error("synthetic child diagnostic");
    };
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(
      parsed([{ role: "user", content: "hello", timestamp: 0 }]),
      THREAD_META,
      event => events.push(event),
    );
    expect(attempts).toBe(1);
    expect(events).toMatchObject([{
      type: "error", code: "step_cli_session_failed", message: "StepCode could not complete the request.",
    }]);
  });

  test("a child permission-denial event emits only the local description", async () => {
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    const events: AdapterEvent[] = [];
    session.stream = [eventFrame({ type: "permission_denied", message: "synthetic child permission detail" })];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, event => events.push(event));
    expect(events).toMatchObject([{
      type: "error", code: "step_cli_permission_denied", message: "StepCode refused a tool call.",
    }]);
  });
});

describe("StepCode tool-catalog ceiling", () => {
  test("an oversized catalog names the count and the shared ceiling", async () => {
    // Measured against a real Codex 0.162.0 client: 1749 declared tools / 2.5 MB, because Codex
    // flattens every MCP server's tools into the function catalog. The shared CLI-family ceiling is
    // 128 tools, the same bound `qoder`, `codebuddy` and `claude-cli` enforce — so the message has to
    // say "too many, and this is the family limit", not just "invalid".
    const many = Array.from({ length: 200 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x",
      parameters: { type: "object" },
    }));
    const adapter = createStepCliAdapter(provider(), { openSession: host(new FakeSession()) });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(
      {
        modelId: "step-5-preview",
        context: { messages: [{ role: "user", content: "go", timestamp: 0 }], tools: many },
        options: {},
      } as unknown as OcxParsedRequest,
      THREAD_META,
      event => events.push(event),
    );
    const error = events.find(event => event.type === "error") as { message?: string } | undefined;
    expect(error?.message).toMatch(/declares 200 tools/);
    expect(error?.message).toMatch(/128-tool ceiling/);
    expect(error?.message).toMatch(/CLI-backed provider shares/);
  });
});

describe("StepCode session teardown on proxy shutdown", () => {
  test("a stopped proxy closes the StepCode processes it still owns", async () => {
    resetOptionalShutdownHooksForTests();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, signalCode: null,
      kill() {
        this.exitCode = 0;
        this.emit("close", 0, null);
        return true;
      },
    });
    const responses: Record<string, unknown> = {
      initialize: { runtimeVersion: "step", selectedProtocol: 1, capabilities: ["streaming-input", "sdk-tools"] },
      "query.start": { queryId: "q_1", sessionId: "sess_1" },
      "query.input": { accepted: true },
      "query.input_end": {},
    };
    const decoder = new StepFrameDecoder();
    child.stdin.on("data", (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        child.stdout.write(encodeStepFrame(stepResponse(frame.id, responses[frame.method ?? ""])));
        if (frame.method === "query.input") {
          child.stdout.write(encodeStepFrame({
            ...TURN_COMPLETE, payload: { queryId: "q_1", message: TURN_COMPLETE.payload },
          }));
        }
      }
    });
    const adapter = createStepCliAdapter(provider(), {
      spawn: () => child as unknown as ChildProcess,
      which: () => process.execPath,
    });
    try {
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed(USER_ASK), THREAD_META, event => events.push(event));
      expect(events.some(event => event.type === "done")).toBe(true);
      expect(child.exitCode).toBeNull();
      expect(didRunOptionalShutdownHooks()).toBe(false);
      expect(await runOptionalShutdownHooks()).toBe(true);
      expect(child.exitCode).toBe(0);
      expect(didRunOptionalShutdownHooks()).toBe(true);
    } finally {
      try { await clearStepCliSessions(); }
      finally { resetOptionalShutdownHooksForTests(); }
    }
  });
});

describe("StepCode tool-result content projection", () => {
  const PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  test("text passes through unchanged", () => {
    expect(projectToolResultContent("hello")).toEqual([{ type: "text", text: "hello" }]);
  });

  test("an inline image is forwarded as base64 with its media type", () => {
    // Codex's `view_image` returns an image part. StepCode's SDK tool takes
    // `{type:"image", data, mimeType}`, so a `data:` URL has to be split rather than inlined as text.
    expect(projectToolResultContent([{ type: "image", imageUrl: PNG }])).toEqual([
      {
        type: "image",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        mimeType: "image/png",
      },
    ]);
  });

  test("text and an image travel together in order", () => {
    expect(
      projectToolResultContent([{ type: "text", text: "before" }, { type: "image", imageUrl: PNG }]),
    ).toEqual([
      { type: "text", text: "before" },
      { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", mimeType: "image/png" },
    ]);
  });

  test("a remote image becomes an actionable note instead of vanishing", () => {
    // StepCode cannot fetch a URL, and dropping it would leave the model believing the tool returned
    // nothing at all — the same misleading-empty-result failure as a mismatched call.
    const blocks = projectToolResultContent([{ type: "image", imageUrl: "https://example.invalid/a.png" }]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("text");
    expect(String(blocks[0]?.text)).toMatch(/could not be inlined/);
  });

  test("a result with no readable part says so rather than looking empty", () => {
    expect(projectToolResultContent([{ type: "video", videoUrl: "https://example.invalid/v" }])).toEqual([
      { type: "text", text: "a video result part was dropped" },
    ]);
    expect(projectToolResultContent([])).toEqual([
      { type: "text", text: "the tool returned no readable content" },
    ]);
  });
});

describe("StepCode conversation queue", () => {
  test("turns on one conversation run in arrival order", async () => {
    const order: number[] = [];
    const slow = async (label: number, ms: number) => {
      await Bun.sleep(ms);
      order.push(label);
      return label;
    };
    const first = withConversationLock("c", () => slow(1, 20));
    const second = withConversationLock("c", () => slow(2, 1));
    const third = withConversationLock("c", () => slow(3, 1));
    await Promise.all([first, second, third]);
    expect(order).toEqual([1, 2, 3]);
  });

  test("different conversations do not wait on each other", async () => {
    let running = 0;
    let peak = 0;
    const body = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await Bun.sleep(10);
      running -= 1;
    };
    await Promise.all([withConversationLock("a", body), withConversationLock("b", body)]);
    expect(peak).toBe(2);
  });

  test("a pile-up past the cap is refused instead of queued forever", async () => {
    // The refusal is the only thing standing between a retry storm and an unbounded wait, so it has to
    // be a refusal rather than another queue slot: the holder plus MAX_QUEUED_TURNS waiters are
    // admitted, and the next caller is turned away.
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const held = withConversationLock("busy", () => gate);
    await Bun.sleep(5); // let the holder register

    const accepted = [
      withConversationLock("busy", async () => undefined),
      withConversationLock("busy", async () => undefined),
    ];
    const refused = withConversationLock("busy", async () => undefined).catch(error => error);

    const outcome = await refused;
    expect(outcome).toBeInstanceOf(Error);
    expect(String((outcome as Error).message)).toMatch(/one turn per conversation at a time/);

    release();
    await Promise.all([held, ...accepted]);
  });

  test("completed turns release queue capacity for rolling overlapping turns", async () => {
    const order: number[] = [];
    let running = 0;
    let peak = 0;
    const defer = () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let started!: () => void;
      const entered = new Promise<void>(resolve => { started = resolve; });
      return { gate, release, entered, started };
    };

    const g1 = defer();
    const g2 = defer();
    const g3 = defer();
    const run = (id: number, slot?: ReturnType<typeof defer>) =>
      withConversationLock("rolling", async () => {
        running += 1;
        peak = Math.max(peak, running);
        order.push(id);
        slot?.started();
        if (slot) await slot.gate;
        running -= 1;
      });

    const t1 = run(1, g1);
    await g1.entered;
    const t2 = run(2, g2); // active=1, queued=1 (total 2)
    g1.release();
    await t1;
    await g2.entered;

    const t3 = run(3, g3); // active=1, queued=1 (total 2)
    g2.release();
    await t2;
    await g3.entered;

    // Only Turn 3 is running (0 queued): two more queued turns must be admitted,
    // and only a fourth simultaneous turn on the handle should be refused.
    const t4 = run(4);
    const t5 = run(5);
    const refused = run(6).catch(error => error);
    expect(await refused).toBeInstanceOf(ConversationQueueFullError);

    g3.release();
    await Promise.all([t3, t4, t5]);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(1);
  });

  test("failed turns also release queue capacity for subsequent turns", async () => {
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>(resolve => { enteredFirst = resolve; });
    let releaseSecond!: () => void;
    let enteredSecond!: () => void;
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    const secondStarted = new Promise<void>(resolve => { enteredSecond = resolve; });

    const failing = withConversationLock("rolling-failure", async () => {
      enteredFirst();
      await firstGate;
      throw new Error("boom");
    });
    await firstStarted;
    const second = withConversationLock("rolling-failure", async () => {
      enteredSecond();
      await secondGate;
      return "second";
    });
    releaseFirst();
    await expect(failing).rejects.toThrow("boom");
    await secondStarted;

    // With Turn 1 failed and Turn 2 active, both queued slots must be free again.
    const third = withConversationLock("rolling-failure", async () => "third");
    const fourth = withConversationLock("rolling-failure", async () => "fourth");
    const refused = withConversationLock("rolling-failure", async () => "fifth").catch(error => error);
    expect(await refused).toBeInstanceOf(ConversationQueueFullError);

    releaseSecond();
    expect(await Promise.all([second, third, fourth])).toEqual(["second", "third", "fourth"]);
  });
});

describe("StepCode abandoned-turn recovery", () => {
  /**
   * A terminal deadline the test fires by hand, so the "CLI went quiet" path is driven without
   * waiting ten minutes and without depending on wall-clock timing.
   */
  function manualTimers() {
    const pending: Array<() => void> = [];
    return {
      setTimeout: ((fn: () => void) => {
        pending.push(fn);
        return pending.length as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout,
      clearTimeout: (() => {}) as unknown as typeof clearTimeout,
      armed: () => pending.length,
      fire: () => {
        for (const fn of pending.splice(0, pending.length)) fn();
      },
    };
  }

  /** Wait for the turn to reach its terminal deadline, rather than assuming a fixed sleep is enough. */
  async function untilArmed(timers: ReturnType<typeof manualTimers>): Promise<void> {
    for (let attempt = 0; attempt < 200 && timers.armed() === 0; attempt += 1) await Bun.sleep(1);
  }

  function expectRecovered(events: AdapterEvent[], session: FakeSession): void {
    const error = events.find(event => event.type === "error") as { code?: string } | undefined;
    // The client has to be told: a stream that just stops is indistinguishable from a hung proxy.
    expect(error?.code).toBe("step_cli_turn_abandoned");
    // StepCode serves one query per process, so a query left running makes every later request for
    // this conversation collide with it. Interrupting is what stops the bleed.
    expect(session.interrupts).toEqual(["q_1"]);
    // And the process itself is released, rather than held for a conversation that just failed.
    expect(session.closed).toBe(true);
  }

  test("a client abort interrupts the query and closes the session", async () => {
    // Regression: the guard deciding "nothing terminated this turn" was written as
    // `!currentTurn(session) !== undefined`. `!x` is ALWAYS a boolean and a boolean is never
    // `undefined`, so the comparison was always true and the whole recovery block below it was dead
    // code — the exact opposite of the refactor that introduced it. Every one of the existing tests
    // passed over it, because on the happy path a terminal event ends the turn first and the
    // distinction is invisible.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    // No frames: the CLI accepts the query and then says nothing, forever.
    session.stream = [];

    const controller = new AbortController();
    const events: AdapterEvent[] = [];
    const turn = adapter.runTurn!(
      parsed(USER_ASK),
      { headers: new Headers({ "thread-id": "conv-1" }), abortSignal: controller.signal } as never,
      event => events.push(event),
    );

    await Bun.sleep(10);
    expect(session.queries).toHaveLength(1);
    controller.abort();
    await turn;

    expectRecovered(events, session);
  });

  test("the terminal deadline recovers the same way when no abort arrives", async () => {
    const session = new FakeSession();
    const timers = manualTimers();
    const adapter = createStepCliAdapter(provider(), {
      openSession: host(session),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    session.stream = [];

    const events: AdapterEvent[] = [];
    const turn = adapter.runTurn!(parsed(USER_ASK), THREAD_META, event => events.push(event));

    await untilArmed(timers);
    expect(session.queries).toHaveLength(1);
    timers.fire();
    await turn;

    expectRecovered(events, session);
  });

  test("a normally completed turn is not treated as abandoned", async () => {
    // The other direction: the recovery must not fire on the path that already produced a terminal
    // event, or every successful turn would interrupt its own query and drop the conversation.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    session.stream = [TURN_COMPLETE];
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, event => events.push(event));
    await Bun.sleep(5);
    expect(events.some(event => event.type === "done")).toBe(true);
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(session.interrupts).toEqual([]);
    expect(session.closed).toBe(false);
  });
});

describe("StepCode held-result delivery ordering", () => {
  test("a turn is registered before the tool result unblocks the CLI", async () => {
    // The CLI may answer the instant it receives a tool result. Delivering the result before
    // registering the turn drops those frames — no runtime to route them to — and the turn then waits
    // out its deadline on a model that already answered. The fake delivers synchronously inside
    // `resolveHeldToolResult` so the race is deterministic rather than timing-dependent.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });

    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo ok" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
    await adapter.runTurn!(
      parsed([{ role: "user", content: "go", timestamp: 0 }]),
      THREAD_META,
      () => {},
    );
    expect(session.queries).toHaveLength(1);

    // Second turn: answering the held call makes the fake emit the completion SYNCHRONOUSLY, inside
    // the delivery call, before `resolveHeldToolResult` returns.
    const original = session.resolveHeldToolResult.bind(session);
    session.resolveHeldToolResult = (frame, result) => {
      const out = original(frame, result);
      session.emitNow(eventFrame({ type: "status", status: "turn_complete" }));
      return out;
    };
    session.stream = [];
    const second: AdapterEvent[] = [];
    const settled = adapter.runTurn!(
      parsed([
        { role: "user", content: "go", timestamp: 0 },
        { role: "toolResult", toolCallId: "call-9", toolName: "shell", content: "ok", isError: false, timestamp: 1 },
      ]),
      THREAD_META,
      event => second.push(event),
    );
    // The completion arrived during delivery, so it must already be recorded rather than lost.
    await Bun.sleep(5);
    expect(second.some(event => event.type === "done")).toBe(true);
    await settled;
    expect(second.some(event => event.type === "done")).toBe(true);
    expect(second.some(event => event.type === "error")).toBe(false);
  });
});

describe("StepCode turn ownership", () => {
  function captureCall(session: FakeSession): void {
    session.stream = [
      requestFrame("req_101", "permission.request", {
        toolName: "ocx__shell", input: {}, toolUseId: "perm_100",
        decisionReason: "tool execution requires approval", timeoutMs: 60_000,
      }),
      requestFrame("req_102", "sdk_tool.invoke", {
        serverName: "ocx",
        toolName: "shell",
        input: { cmd: "echo LIVE_BRIDGE_OK" },
        toolUseId: "call-9", timeoutMs: 120_000,
      }),
    ];
  }

  test("a held call followed by user text with no tool result is refused and the text still runs", async () => {
    // Regression: `heldResult!.toolCallId` dereferenced an undefined result when the transcript had no
    // toolResult at all, so a client that cancelled its first tool and typed a new message threw before
    // the held frame was released, and the outer catch misreported it as conversation_busy.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    captureCall(session);
    await adapter.runTurn!(parsed(USER_ASK), THREAD_META, () => {});

    const second: AdapterEvent[] = [];
    session.stream = [TURN_COMPLETE];
    await adapter.runTurn!(
      parsed([...USER_ASK, { role: "user", content: "never mind, do this", timestamp: 2 }]),
      THREAD_META,
      event => second.push(event),
    );

    expect(second.some(event => event.type === "error")).toBe(false);
    expect(second.find(event => event.type === "done")).toMatchObject({ stopReason: "stop" });
    expect(session.delivered).toHaveLength(1);
    expect(session.delivered[0]?.id).toBe("req_102");
    expect((session.delivered[0]?.result as { isError?: boolean }).isError).toBe(true);
    expect(session.interrupts).toEqual(["q_1"]);
    expect(session.queries).toHaveLength(2);
    expect(session.inputs.at(-1)?.text).toContain("never mind, do this");
    expect(session.closed).toBe(false);
  });

  test("a turn refused at the queue cap leaves the active turn and the accepted queue intact", async () => {
    // Regression: the cap refusal shared a catch with post-ownership failures and closed the session
    // unconditionally, disconnecting the turn that owned it and every caller already queued behind it.
    const session = new FakeSession();
    const adapter = createStepCliAdapter(provider(), { openSession: host(session) });
    const ask = (text: string) => parsed([{ role: "user", content: text, timestamp: 0 }]);

    session.stream = [];
    const activeEvents: AdapterEvent[] = [];
    const active = adapter.runTurn!(ask("active"), THREAD_META, event => activeEvents.push(event));
    await Bun.sleep(10);
    expect(session.queries).toHaveLength(1);

    const queuedEvents: AdapterEvent[][] = [[], []];
    const queued = queuedEvents.map((events, index) =>
      adapter.runTurn!(ask(`queued-${index}`), THREAD_META, event => events.push(event)),
    );
    await Bun.sleep(10);

    const rejectedEvents: AdapterEvent[] = [];
    await adapter.runTurn!(ask("rejected"), THREAD_META, event => rejectedEvents.push(event));
    expect(rejectedEvents).toEqual([
      expect.objectContaining({ type: "error", status: 409, code: "step_cli_conversation_busy", retryable: true }),
    ]);
    // The refusal touched nothing the accepted turns depend on.
    expect(session.closed).toBe(false);
    expect(session.queries).toHaveLength(1);
    expect(session.interrupts).toEqual([]);

    // Drain: the active turn, then each queued turn in arrival order, all on the same open session.
    for (let turn = 0; turn < 3; turn += 1) {
      session.emitNow(TURN_COMPLETE);
      await Bun.sleep(10);
    }
    await Promise.all([active, ...queued]);

    for (const events of [activeEvents, ...queuedEvents]) {
      expect(events.some(event => event.type === "done")).toBe(true);
      expect(events.some(event => event.type === "error")).toBe(false);
    }
    expect(session.queries).toHaveLength(3);
    expect(session.inputs.map(input => input.text.includes("rejected"))).toEqual([false, false, false]);
    expect(session.closed).toBe(false);
  });
});
