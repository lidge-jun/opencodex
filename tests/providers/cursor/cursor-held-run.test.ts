import { afterEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { createLiveCursorTransport, type LiveCursorTransport } from "../../../src/adapters/cursor/live-transport";
import { attachCursorStreamPipeline } from "../../../src/adapters/cursor/stream-pipeline";
import {
  cursorHeldRunEnabled,
  cursorHeldRunKey,
  cursorHeldRunTransportFactory,
  heldCursorRunCountForTests,
  HeldCursorRunGoneError,
  matchHeldRunResults,
  parkHeldCursorRun,
  resetHeldCursorRunsForTests,
  sameHeldRunToolSelection,
  takeHeldCursorRun,
  HELD_RUN_MAX,
  type HeldCursorRunOwner,
} from "../../../src/adapters/cursor/held-run";
import { isRetryableCursorError } from "../../../src/adapters/cursor/transport-retry";
import { runCursorTurnWithRetry } from "../../../src/adapters/cursor/transport-retry";
import { encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import { cursorToolWireName } from "../../../src/adapters/cursor/tool-naming";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";
import type { CursorRunRequest, CursorServerMessage } from "../../../src/adapters/cursor/types";
import type { CursorTransport, CursorTransportFactoryInput } from "../../../src/adapters/cursor/transport";
import type { OcxProviderConfig } from "../../../src/types";
import {
  AgentClientMessageSchema,
  AgentServerMessageSchema,
  ExecServerMessageSchema,
  HeartbeatUpdateSchema,
  InteractionUpdateSchema,
  McpArgsSchema,
  McpToolCallSchema,
  TextDeltaUpdateSchema,
  ToolCallSchema,
  ToolCallStartedUpdateSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";

const PROVIDER_ID = "opencodex-responses";
const ON = { OPENCODEX_CURSOR_HELD_RUN: "1" } as NodeJS.ProcessEnv;
const MODEL = "cursor-grok-4.6-high";
const TOKEN = "test-token";
const provider: OcxProviderConfig = { adapter: "cursor", baseUrl: "https://api2.cursor.sh", apiKey: TOKEN };
const TOOL = { name: "lookup_notes", description: "Look up notes", parameters: { type: "object", properties: {} } };
const WIRE = cursorToolWireName(TOOL, [TOOL]);

afterEach(async () => { await resetHeldCursorRunsForTests(); });

class FakeStream extends EventEmitter {
  writes: Uint8Array[] = [];
  closeCodes: number[] = [];
  closed = false;
  destroyed = false;
  id = 1;
  write(bytes: Uint8Array): boolean { this.writes.push(bytes); return true; }
  close(code?: number): void { this.closeCodes.push(code ?? 0); this.closed = true; }
  destroy(): void { this.destroyed = true; }
  pause(): void {}
  resume(): void {}
}
class FakeSession extends EventEmitter {
  closed = false;
  destroyed = false;
  close(): void { this.closed = true; }
  destroy(): void { this.destroyed = true; }
}

const bytes = (message: ReturnType<typeof create<typeof AgentServerMessageSchema>>) => encodeConnectFrame(toBinary(AgentServerMessageSchema, message));
const interaction = (message: Parameters<typeof create<typeof InteractionUpdateSchema>>[1]["message"]) =>
  create(AgentServerMessageSchema, { message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, { message }) } });
const mcpArgs = (callId: string) => create(McpArgsSchema, { name: WIRE, toolName: WIRE, toolCallId: callId, providerIdentifier: PROVIDER_ID, args: { text: new TextEncoder().encode(JSON.stringify("ls")) } });
const started = (callId: string) => interaction({ case: "toolCallStarted", value: create(ToolCallStartedUpdateSchema, { callId, modelCallId: callId, toolCall: create(ToolCallSchema, { tool: { case: "mcpToolCall", value: create(McpToolCallSchema, { args: mcpArgs(callId) }) } }) }) });
const exec = (id: number, callId: string) => create(AgentServerMessageSchema, { message: { case: "execServerMessage", value: create(ExecServerMessageSchema, { id, execId: "exec-" + callId, message: { case: "mcpArgs", value: mcpArgs(callId) } }) } });
const heartbeat = () => interaction({ case: "heartbeat", value: create(HeartbeatUpdateSchema, {}) });
const textDelta = (text: string) => interaction({ case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) });
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function firstRequest(): CursorRunRequest {
  return { modelId: MODEL, conversationId: "c1", system: [], messages: [{ role: "user", content: "list files" }], tools: [TOOL], contextUsageStoreCheckpoints: false } as CursorRunRequest;
}
function continuation(results: Array<{ id: string; content: unknown; isError?: boolean; encrypted?: boolean }>, calls = results.map(r => r.id)): CursorRunRequest {
  return {
    ...firstRequest(),
    rawMessages: [
      { role: "user", content: [{ type: "text", text: "list files" }], timestamp: 1 },
      { role: "assistant", content: calls.map(id => ({ type: "toolCall", id, name: WIRE, arguments: {} })), timestamp: 2 },
      ...results.map((r, i) => ({ role: "toolResult", toolCallId: r.id, toolName: WIRE, content: r.content, isError: r.isError ?? false, ...(r.encrypted ? { containsEncryptedContent: true } : {}), timestamp: 3 + i })),
    ],
  } as unknown as CursorRunRequest;
}

/** One parked run: the first request's pipeline reads a fake HTTP/2 stream until the drained client tool parks it. */
async function parkedRun() {
  const stream = new FakeStream();
  const session = new FakeSession();
  const request = firstRequest();
  const input = { provider, translatorBudget: createTestTranslatorBudget(), headers: new Headers(), clientToolFinalizeGraceMs: 1 };
  const factory = cursorHeldRunTransportFactory(createLiveCursorTransport, request, provider, TOKEN, ON);
  const transport = factory(input) as LiveCursorTransport;
  transport.stream = stream as never;
  transport.session = session as never;
  const first = { events: [] as CursorServerMessage[], finished: 0, failed: undefined as Error | undefined, parked: 0 };
  const state = transport.prepareTurnState(request).buildState();
  const binding = {
    state,
    push: (event: CursorServerMessage) => { first.events.push(event); },
    fail: (error: Error) => { first.failed = error; },
    finish: () => { first.finished++; },
    parkComplete: () => { first.parked++; },
  };
  transport.currentBinding = binding;
  transport.pipeline = attachCursorStreamPipeline(transport, { useHttp1: false, baseUrl: "", requestId: "", session: session as never, stream: stream as never }, binding);
  stream.emit("data", bytes(started("call_1")));
  stream.emit("data", bytes(exec(7, "call_1")));
  await sleep(30);
  return { transport, stream, session, first };
}

function adopt(request: CursorRunRequest, options: { config?: OcxProviderConfig; onRunDispatch?: () => void; signal?: AbortSignal } = {}) {
  const { config = provider, onRunDispatch, signal } = options;
  const fresh = { run: async function* () {}, writeClient() {} };
  const makeTransport = mock(() => fresh);
  const factory = cursorHeldRunTransportFactory(makeTransport, request, config, TOKEN, ON);
  const input: CursorTransportFactoryInput = { provider: config, translatorBudget: createTestTranslatorBudget(), headers: new Headers(), onRunDispatch };
  const transport = factory(input);
  return { transport, fresh, makeTransport, iterator: () => transport.run(request, signal)[Symbol.asyncIterator]() };
}

/** Capture the factory's policy on an inert owner and park it without running a transport. */
function parkForSelection(config: OcxProviderConfig) {
  let armed: { key: string; modelId: string; policy: string } | undefined;
  const owner = {
    async *run() { throw new Error("selection fixture must not run"); },
    writeClient() { throw new Error("selection fixture must not write frames"); },
    armHeldRun(key, modelId, policy) {
      armed = { key, modelId, policy };
    },
    adoptHeldRun: mock((): CursorTransport => owner),
    closeHeld: mock(async () => {}),
  } satisfies HeldCursorRunOwner;
  const factory = cursorHeldRunTransportFactory(() => owner, firstRequest(), config, TOKEN, ON);
  factory({ provider: config, translatorBudget: createTestTranslatorBudget() });
  if (!armed) throw new Error("selection fixture was not armed");
  parkHeldCursorRun(armed.key, {
    owner,
    modelId: armed.modelId,
    policy: armed.policy,
    pending: [{ id: 7, execId: "exec-call_1", callId: "call_1" }],
  });
  return owner;
}

function selectionConfig() {
  return {
    ...provider,
    nativeLocalExec: "on" as const,
    desktopExecutor: { recordScreenCommand: "inert-desktop-descriptor", timeoutMs: 200 },
    mcpServers: { notes: { url: "https://notes.invalid/mcp", headers: { "X-Fixture": "first" } } },
    mcpMaxTools: 8,
    mcpMaxSchemaBytes: 16384,
    mcpMaxResultBytes: 32768,
  };
}

function expectFreshSelection(owner: ReturnType<typeof parkForSelection>, second: ReturnType<typeof adopt>) {
  expect(second.transport).toBe(second.fresh);
  expect(second.makeTransport).toHaveBeenCalledTimes(1);
  expect(owner.adoptHeldRun).not.toHaveBeenCalled();
  expect(owner.closeHeld).toHaveBeenCalledTimes(1);
  expect(heldCursorRunCountForTests()).toBe(0);
}

function sentMcpResults(stream: FakeStream) {
  return stream.writes.map(frame => fromBinary(AgentClientMessageSchema, frame.subarray(5)))
    .filter(message => message.message.case === "execClientMessage" && message.message.value.message.case === "mcpResult");
}

describe("held Cursor run policy (#8986)", () => {
  test("prepared prompt text can keep or change the advertised subset of the same tool list", () => {
    const initial = { ...firstRequest(), tools: [TOOL, { ...TOOL, name: "exec" }] };
    const prepared = (content: string) => ({ ...initial, messages: [{ role: "user" as const, content }] });
    expect(sameHeldRunToolSelection(initial, prepared("look up notes"))).toBe(true);
    expect(sameHeldRunToolSelection(initial, prepared("use any 2 tools"))).toBe(false);
  });
  test("only Grok 4.6 and 4.7 wire ids hold, and only with the switch on", () => {
    for (const id of ["cursor-grok-4.6-high", "grok-4.6", "grok-4.7-xhigh-fast"]) {
      expect(cursorHeldRunEnabled(id, ON)).toBe(true);
      expect(cursorHeldRunEnabled(id, {})).toBe(false);
    }
    for (const id of ["grok-4.5", "composer-2.5", "claude-opus-5-5"]) expect(cursorHeldRunEnabled(id, ON)).toBe(false);
  });

  test("the key separates accounts, conversations and credentials", () => {
    const base = cursorHeldRunKey("a", "c", "t");
    expect(new Set([base, cursorHeldRunKey("b", "c", "t"), cursorHeldRunKey("a", "d", "t"), cursorHeldRunKey("a", "c", "u")]).size).toBe(4);
  });

  test("results match by call id in parked exec order and frame tool errors as McpSuccess.isError", () => {
    const pending = [{ id: 1, execId: "e1", callId: "call_1" }, { id: 2, execId: "e2", callId: "call_2" }];
    const matched = matchHeldRunResults(continuation([{ id: "call_2", content: "two", isError: true }, { id: "call_1", content: "one" }]), pending)!;
    expect(matched.map(m => m.exec.callId)).toEqual(["call_1", "call_2"]);
    const second = matched[1]!.result.result;
    expect(second.case).toBe("success");
    if (second.case === "success") {
      expect(second.value.isError).toBe(true);
      expect(JSON.stringify(second.value.content)).toContain("two");
    }
  });

  test("anything but an exact text continuation is not a match", () => {
    const pending = [{ id: 1, execId: "e1", callId: "call_1" }];
    expect(matchHeldRunResults(continuation([]), pending)).toBeUndefined();
    expect(matchHeldRunResults(continuation([{ id: "call_9", content: "x" }]), pending)).toBeUndefined();
    expect(matchHeldRunResults(continuation([{ id: "call_1", content: "x" }, { id: "call_2", content: "y" }]), pending)).toBeUndefined();
    expect(matchHeldRunResults(continuation([{ id: "call_1", content: "x" }], ["call_1", "call_2"]), pending)).toBeUndefined();
    expect(matchHeldRunResults(continuation([{ id: "call_1", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }]), pending)).toBeUndefined();
    expect(matchHeldRunResults(continuation([{ id: "call_1", content: [{ type: "document", data: "AAAA", mimeType: "application/pdf" }] }]), pending)).toBeUndefined();
    expect(matchHeldRunResults(continuation([{ id: "call_1", content: "x", encrypted: true }]), pending)).toBeUndefined();
  });

  test("the registry is single-use, replaces a run for the same key and evicts the oldest past the cap", async () => {
    const closed: string[] = [];
    const owner = (name: string) => ({ closeHeld: async () => { closed.push(name); } }) as unknown as HeldCursorRunOwner;
    parkHeldCursorRun("k", { owner: owner("a"), pending: [], modelId: MODEL, policy: "policy-a" }, 1);
    parkHeldCursorRun("k", { owner: owner("b"), pending: [], modelId: MODEL, policy: "policy-b" }, 2);
    expect(closed).toEqual(["a"]);
    expect(takeHeldCursorRun("k")).toMatchObject({ modelId: MODEL, policy: "policy-b" });
    expect(takeHeldCursorRun("k")).toBeUndefined();
    for (let i = 0; i <= HELD_RUN_MAX; i++) parkHeldCursorRun("k" + i, { owner: owner("n" + i), pending: [], modelId: MODEL, policy: "policy" }, 10 + i);
    expect(heldCursorRunCountForTests()).toBe(HELD_RUN_MAX);
    expect(closed).toContain("n0");
  });
});

describe("held Cursor run policy compatibility", () => {
  test("an equivalent provider and tool surface reuse the parked transport", () => {
    const owner = parkForSelection(selectionConfig());
    const request = continuation([{ id: "call_1", content: "ok" }]);
    request.tools = [structuredClone(TOOL)];
    const second = adopt(request, { config: selectionConfig() });
    expect(second.transport).toBe(owner);
    expect(second.makeTransport).not.toHaveBeenCalled();
    expect(owner.adoptHeldRun).toHaveBeenCalledTimes(1);
    expect(owner.closeHeld).not.toHaveBeenCalled();
    expect(heldCursorRunCountForTests()).toBe(0);
  });

  test.each<[string, (config: ReturnType<typeof selectionConfig>) => OcxProviderConfig]>([
    ["native execution allowance", config => ({ ...config, nativeLocalExec: "off" })],
    ["desktop executor descriptor", config => ({ ...config, desktopExecutor: { ...config.desktopExecutor, timeoutMs: 100 } })],
    ["MCP connection descriptor", config => ({ ...config, mcpServers: { notes: { ...config.mcpServers.notes, url: "https://other.invalid/mcp" } } })],
    ["MCP tool count limit", config => ({ ...config, mcpMaxTools: 4 })],
    ["MCP schema size limit", config => ({ ...config, mcpMaxSchemaBytes: 8192 })],
    ["MCP result size limit", config => ({ ...config, mcpMaxResultBytes: 16384 })],
  ])("a change in %s releases the parked run and selects a fresh transport", (_name, changeConfig) => {
    const config = selectionConfig();
    const owner = parkForSelection(config);
    const second = adopt(continuation([{ id: "call_1", content: "ok" }]), { config: changeConfig(config) });
    expectFreshSelection(owner, second);
  });

  test("an in-place change to nested MCP config invalidates the parked snapshot", () => {
    const config = selectionConfig();
    const owner = parkForSelection(config);
    config.mcpServers.notes.headers["X-Fixture"] = "updated";
    expectFreshSelection(owner, adopt(continuation([{ id: "call_1", content: "ok" }]), { config }));
  });

  test("a changed advertised client tool schema requires a fresh transport", () => {
    const owner = parkForSelection(provider);
    const request = continuation([{ id: "call_1", content: "ok" }]);
    request.tools = [{ ...TOOL, parameters: { type: "object", properties: { note: { type: "string" } } } }];
    expectFreshSelection(owner, adopt(request));
  });
});

describe("held Cursor run on the transport (#8986)", () => {
  test("a drained client tool parks the run instead of cancelling it", async () => {
    const { transport, stream, first } = await parkedRun();
    expect(first.parked).toBe(1);
    expect(first.finished).toBe(0);
    expect(first.events.some(event => event.type === "tool_call_end")).toBe(true);
    expect(first.events.at(-1)?.type).toBe("done");
    expect(stream.closeCodes).toEqual([]);
    expect(heldCursorRunCountForTests()).toBe(1);
    // The retry wrapper's close() leaves a parked run to the registry.
    await transport.close();
    expect(stream.closed).toBe(false);
    // A server heartbeat while parked keeps the continuation.
    stream.emit("data", bytes(heartbeat()));
    await sleep(5);
    expect(heldCursorRunCountForTests()).toBe(1);
  });

  test("the continuing request writes one mcpResult on the same stream and reads the rest of the run", async () => {
    const { stream, transport, first } = await parkedRun();
    let dispatches = 0;
    const second = adopt(continuation([{ id: "call_1", content: "file.txt" }]), { onRunDispatch: () => { dispatches++; } });
    expect(second.transport).toBe(transport);
    expect(second.makeTransport).not.toHaveBeenCalled();
    const iterator = second.iterator();
    const next = iterator.next();
    await sleep(5);
    expect(dispatches).toBe(1);
    const results = sentMcpResults(stream);
    expect(results).toHaveLength(1);
    const reply = results[0]!.message.value as { id: number; execId: string; message: { value: { result: { case: string; value: { content: unknown } } } } };
    expect([reply.id, reply.execId]).toEqual([7, "exec-call_1"]);
    expect(reply.message.value.result.case).toBe("success");
    expect(JSON.stringify(reply.message.value.result.value.content)).toContain("file.txt");
    stream.emit("data", bytes(textDelta("done reading")));
    const event = await next;
    expect(event.value).toMatchObject({ type: "text", text: "done reading" });
    expect(first.finished).toBe(0);
    // After a resume close() is real teardown again.
    stream.emit("end");
    for (let step = await iterator.next(); !step.done; step = await iterator.next()) { /* drain */ }
    await transport.close();
    expect(stream.closed).toBe(true);
    expect(first.finished).toBe(0);
    expect(first.failed).toBeUndefined();
  });

  for (const [name, hit] of [
    ["stream error", (s: FakeStream) => s.emit("error", Object.assign(new Error("socket reset"), { code: "ECONNRESET" }))],
    ["GOAWAY", (_s: FakeStream, session: FakeSession) => session.emit("goaway", 2, 0)],
    ["trailers error", (s: FakeStream) => s.emit("trailers", { "grpc-status": "13", "grpc-message": "internal" })],
  ] as const) {
    test(name + " after resume fails only the continuing request", async () => {
      const { stream, session, first } = await parkedRun();
      const iterator = adopt(continuation([{ id: "call_1", content: "ok" }])).iterator();
      const next = iterator.next();
      await sleep(5);
      hit(stream, session);
      await expect(next).rejects.toBeInstanceOf(Error);
      expect(first.finished).toBe(0);
      expect(first.failed).toBeUndefined();
    });
  }

  test("an abort after resume fails only the continuing request", async () => {
    const { first } = await parkedRun();
    const controller = new AbortController();
    const iterator = adopt(continuation([{ id: "call_1", content: "ok" }]), { signal: controller.signal }).iterator();
    const next = iterator.next();
    await sleep(5);
    controller.abort();
    await expect(next).rejects.toThrow("aborted");
    expect(first.finished).toBe(0);
    expect(first.failed).toBeUndefined();
  });

  test("a stream gone before the first tool result is a retryable, uncommitted failure", async () => {
    const { stream, transport } = await parkedRun();
    stream.destroyed = true;
    const iterator = adopt(continuation([{ id: "call_1", content: "ok" }])).iterator();
    const failure = await iterator.next().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(HeldCursorRunGoneError);
    expect(isRetryableCursorError(failure)).toBe(true);
    expect(transport.requestCommitted()).toBe(false);
    expect(sentMcpResults(stream)).toHaveLength(0);
  });

  test("a request that does not answer the pending exec closes the held run and replays", async () => {
    const { stream } = await parkedRun();
    const second = adopt(continuation([{ id: "call_9", content: "x" }]));
    expect(second.makeTransport).toHaveBeenCalledTimes(1);
    await sleep(5);
    expect(stream.closeCodes).toContain(8);
    expect(heldCursorRunCountForTests()).toBe(0);
  });

  test("any other server message while parked evicts the run", async () => {
    const { stream } = await parkedRun();
    stream.emit("data", bytes(textDelta("unexpected")));
    await sleep(10);
    expect(heldCursorRunCountForTests()).toBe(0);
    expect(stream.closeCodes).toContain(8);
  });

  test("budgets and the abort controller follow the request that owns the stream", async () => {
    const { transport, stream } = await parkedRun();
    const firstBudget = transport.input.translatorBudget;
    expect(transport.translatorBudget).not.toBe(firstBudget);
    const second = adopt(continuation([{ id: "call_1", content: "ok" }]));
    const iterator = second.iterator();
    const next = iterator.next();
    await sleep(5);
    expect(transport.translatorBudget).toBe(transport.input.translatorBudget);
    expect(transport.translatorBudget).not.toBe(firstBudget);
    const controller = transport.frameAbort!;
    expect(controller.signal.aborted).toBe(false);
    await transport.close();
    expect(controller.signal.aborted).toBe(true);
    expect(stream.closed).toBe(true);
    stream.emit("end");
    await next.catch(() => undefined);
  });

  test("an attempt the retry wrapper refuses before building its transport leaves the run parked", async () => {
    await parkedRun();
    const request = continuation([{ id: "call_1", content: "ok" }]);
    let built = 0;
    const factory = cursorHeldRunTransportFactory(() => { built++; return { run: async function* () {}, writeClient() {} }; }, request, provider, TOKEN, ON);
    const controller = new AbortController();
    controller.abort();
    const input: CursorTransportFactoryInput = { provider, translatorBudget: createTestTranslatorBudget(), headers: new Headers() };
    await expect(runCursorTurnWithRetry(factory, input, request, controller.signal, () => {})).rejects.toBeInstanceOf(Error);
    expect(built).toBe(0);
    expect(heldCursorRunCountForTests()).toBe(1);
  });

  test("through the retry wrapper a resumed attempt reports committed once its tool result is written", async () => {
    const { stream, transport } = await parkedRun();
    const request = continuation([{ id: "call_1", content: "ok" }]);
    const factory = cursorHeldRunTransportFactory(() => { throw new Error("no fresh transport expected"); }, request, provider, TOKEN, ON);
    const input: CursorTransportFactoryInput = { provider, translatorBudget: createTestTranslatorBudget(), headers: new Headers() };
    const seen: CursorServerMessage[] = [];
    const turn = runCursorTurnWithRetry(factory, input, request, undefined, message => { seen.push(message); });
    await sleep(5);
    expect(sentMcpResults(stream)).toHaveLength(1);
    expect(transport.requestCommitted()).toBe(true);
    stream.emit("data", bytes(textDelta("after")));
    stream.emit("end");
    await turn;
    expect(seen.some(message => message.type === "text")).toBe(true);
  });
});
