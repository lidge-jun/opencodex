import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { createClaudeCliAdapter } from "../../src/adapters/claude-cli/adapter";
import {
  CLAUDE_STRUCTURED_OUTPUT_LIMITS,
  createClaudeStructuredOutputEmitter,
  prepareClaudeStructuredOutput,
  validateClaudeCoreInstance,
} from "../../src/adapters/claude-cli/structured-output";
import { CLAUDE_CLI_PROFILE, clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const enc = new TextEncoder();

beforeEach(() => clearClaudeCliBinaryCache());

interface FakeChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  killed: boolean;
  exitCode: number | null;
  kill: (signal?: string) => boolean;
  written: string[];
}

function fakeChild(stdout: Uint8Array[], opts: { exitCode?: number; emitClose?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = Readable.from(stdout);
  child.stderr = Readable.from([]);
  child.written = [];
  child.stdin = new Writable({ write(chunk, _enc, cb) { child.written.push(String(chunk)); cb(); } });
  child.killed = false;
  child.exitCode = null;
  child.kill = () => { child.killed = true; return true; };
  if (opts.emitClose !== false) setTimeout(() => { child.exitCode = opts.exitCode ?? 0; child.emit("close", opts.exitCode ?? 0); }, 3);
  return child;
}

function provider(): OcxProviderConfig {
  return {
    adapter: "claude-cli",
    baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  } as OcxProviderConfig;
}

function parsed(overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "claude-sonnet-5",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "return the fixture", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest;
}

function textDelta(text: string): Uint8Array {
  return enc.encode(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }) + "\n");
}

const resultSuccess = enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n');
const systemInit = enc.encode('{"type":"system","subtype":"init"}\n');

function incoming(signal?: AbortSignal) {
  return { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), ...(signal ? { abortSignal: signal } : {}) };
}

async function run(adapter: ReturnType<typeof createClaudeCliAdapter>, request: OcxParsedRequest): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  await adapter.runTurn!(request, incoming(), event => events.push(event));
  return events;
}

const recordSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    status: { type: "string", enum: ["draft", "published"] },
    revision: { type: "integer", const: 2 },
    note: { type: "null" },
  },
  required: ["id", "title"],
  additionalProperties: false,
};

describe("Claude CLI structured output admission", () => {
  test.each([
    ["missing schema", { type: "json_schema", name: "fixture" }],
    ["non-object root", { type: "json_schema", name: "fixture", schema: { type: "array", items: { type: "string" } } }],
    ["unsupported keyword", { type: "json_schema", name: "fixture", schema: { type: "object", properties: { value: { type: "string", format: "email" } } } }],
    ["references", { type: "json_schema", name: "fixture", schema: { type: "object", properties: { value: { $ref: "#/$defs/value" } }, $defs: { value: { type: "string" } } } }],
    ["composition", { type: "json_schema", name: "fixture", schema: { type: "object", anyOf: [{ type: "object" }] } }],
    ["open additionalProperties", { type: "json_schema", name: "fixture", schema: { type: "object", properties: {}, additionalProperties: true } }],
    ["malformed properties", { type: "json_schema", name: "fixture", schema: { type: "object", properties: [] } }],
    ["duplicate required", { type: "json_schema", name: "fixture", schema: { type: "object", properties: { a: { type: "string" } }, required: ["a", "a"] } }],
    ["metadata-only child", { type: "json_schema", name: "fixture", schema: { type: "object", properties: { child: { description: "unconstrained" } } } }],
    ["enum duplicate", { type: "json_schema", name: "fixture", schema: { type: "object", properties: { kind: { type: "string", enum: ["a", "a"] } } } }],
    ["union type list", { type: "json_schema", name: "fixture", schema: { type: "object", properties: { value: { type: ["string", "null"] } } } }],
    ["strict non-certifiable", { type: "json_schema", name: "fixture", strict: true, schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } }],
    ["oversized schema", { type: "json_schema", name: "fixture", schema: { type: "object", description: "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaBytes), properties: {} } }],
  ])("%s is refused before usage admission and CLI spawn", async (_label, format) => {
    let admissions = 0;
    let spawns = 0;
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => { admissions++; return { state: "unknown" }; },
      which: () => "/opt/homebrew/bin/claude",
      spawn: () => { spawns++; return fakeChild([resultSuccess]) as unknown as ChildProcess; },
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed({ options: { textFormat: format as OcxParsedRequest["options"]["textFormat"] } }));
    expect(admissions).toBe(0);
    expect(spawns).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      code: "structured_output_schema_invalid",
      retryable: false,
    });
  });

  test("a Messages json_schema conformance flag keeps optional properties non-strict", () => {
    const schema = {
      type: "object",
      properties: { answer: { type: "string" }, note: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const spec = prepareClaudeStructuredOutput(parsed({
      options: { textFormat: { type: "json_schema", name: "fixture", schema } },
      _structuredOutputConformance: true,
    }))!;
    expect(spec.strict).toBe(false);
    expect(spec.validateFinalText('{"answer":"ok"}')).toEqual({ ok: true });
    expect(spec.validateFinalText('{"answer":"ok","note":"optional"}')).toEqual({ ok: true });
    expect(spec.validateFinalText('{"answer":"ok","extra":true}')).toMatchObject({ ok: false });
  });

  test("a strict certifiable Core schema is accepted and its guidance preserves the schema", () => {
    const strictSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const spec = prepareClaudeStructuredOutput(parsed({
      options: { textFormat: { type: "json_schema", name: "answer", schema: strictSchema, strict: true } },
    }))!;
    expect(spec.kind).toBe("json_schema");
    expect(spec.strict).toBe(true);
    expect(spec.promptGuidance).toContain('"additionalProperties":false');
    expect(spec.validateFinalText('{"answer":"ok"}')).toEqual({ ok: true });
    expect(spec.validateFinalText('{"answer":42}')).toMatchObject({ ok: false });
    expect(spec.validateFinalText('{"answer":"ok","extra":true}')).toMatchObject({ ok: false });
  });

  test("json_object requires only a plain JSON object and has no schema subset admission", () => {
    const spec = prepareClaudeStructuredOutput(parsed({ options: { textFormat: { type: "json_object" } } }))!;
    expect(spec.kind).toBe("json_object");
    expect(spec.validateFinalText('{"ok":true}')).toEqual({ ok: true });
    expect(spec.validateFinalText("[1,2]")).toMatchObject({ ok: false });
    expect(spec.validateFinalText("null")).toMatchObject({ ok: false });
    expect(spec.validateFinalText("not-json")).toMatchObject({ ok: false });
  });
});

describe("Claude Core schema validation", () => {
  test.each([
    [{ id: "demo-1", title: "Example record", tags: ["a", "b"], status: "draft", revision: 2, note: null }, true],
    [{ id: "demo-1", title: "Example record" }, true],
    [{ id: "demo-1", title: 42 }, false],
    [{ id: "demo-1", title: "Example", status: "archived" }, false],
    [{ id: "demo-1", title: "Example", revision: 3 }, false],
    [{ id: "demo-1", title: "Example", tags: ["a", 2] }, false],
    [{ id: "demo-1", title: "Example", note: "not-null" }, false],
    [{ id: "demo-1", title: "Example", extra: true }, false],
    [{ title: "Example" }, false],
    [{ id: "demo-1", title: "Example", tags: [] }, true],
  ])("%j -> %s", (value, expected) => {
    expect(validateClaudeCoreInstance(recordSchema, value)).toBe(expected);
  });

  test("own-property checks reject inherited required names and allow own __proto__ data", () => {
    const requiredSchema = {
      type: "object",
      properties: { required: { type: "string" }, ["__proto__"]: { type: "string" } },
      required: ["required"],
      additionalProperties: false,
    };
    const inherited = Object.create({ required: "inherited" });
    expect(validateClaudeCoreInstance(requiredSchema, inherited)).toBe(false);
    const parsedValue = JSON.parse('{"required":"ok","__proto__":"own"}') as Record<string, unknown>;
    expect(Object.hasOwn(parsedValue, "__proto__")).toBe(true);
    expect(validateClaudeCoreInstance(requiredSchema, parsedValue)).toBe(true);
  });

  test("additionalProperties:false is enforced only on own keys of the instance", () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
    expect(validateClaudeCoreInstance(schema, JSON.parse('{"a":"x"}'))).toBe(true);
    expect(validateClaudeCoreInstance(schema, JSON.parse('{"a":"x","b":1}'))).toBe(false);
    expect(validateClaudeCoreInstance(schema, JSON.parse('{"toString":1}'))).toBe(false);
  });

  test("the original caller schema is used for guidance and validation", () => {
    const original = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    };
    const spec = prepareClaudeStructuredOutput(parsed({
      options: { textFormat: { type: "json_schema", name: "fixture", schema: original } },
    }))!;
    expect(spec.promptGuidance).toContain(JSON.stringify(original));
    expect(spec.promptGuidance).not.toContain('"additionalProperties":false');
    expect(spec.validateFinalText('{"answer":"ok","extra":1}')).toEqual({ ok: true });
  });

  test("guidance preserves required properties absent from properties", () => {
    const schema = { type: "object", required: ["answer"] };
    const spec = prepareClaudeStructuredOutput(parsed({
      options: { textFormat: { type: "json_schema", name: "fixture", schema } },
    }))!;
    expect(spec.promptGuidance).toContain(JSON.stringify(schema));
    expect(spec.validateFinalText('{"answer":"ok"}')).toEqual({ ok: true });
  });

  test("generated output limits reject oversized, deeply nested, and malformed values", () => {
    const schema = { type: "object", properties: { value: { type: "string" } } };
    const spec = prepareClaudeStructuredOutput(parsed({
      options: { textFormat: { type: "json_schema", name: "fixture", schema } },
    }))!;
    expect(spec.validateFinalText("not-json")).toMatchObject({ ok: false, message: expect.stringContaining("not valid JSON") });
    expect(spec.validateFinalText(JSON.stringify({ value: "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes) })))
      .toMatchObject({ ok: false, message: expect.stringContaining("size limit") });
    let deep: unknown = "leaf";
    for (let index = 0; index < CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputDepth + 2; index++) deep = [deep];
    expect(spec.validateFinalText(JSON.stringify(deep))).toMatchObject({ ok: false, message: expect.stringContaining("nests deeper") });
  });
});

describe("Claude structured output emit boundary", () => {
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
  const spec = prepareClaudeStructuredOutput(parsed({
    options: { textFormat: { type: "json_schema", name: "answer", schema } },
  }))!;

  test("valid final text emits value-free heartbeats, releases buffered deltas then done; invalid text emits the explicit incomplete", () => {
    const valid: AdapterEvent[] = [];
    const validEmitter = createClaudeStructuredOutputEmitter(spec, event => valid.push(event));
    validEmitter.emit({ type: "text_delta", text: '{"answer":' });
    validEmitter.emit({ type: "text_delta", text: '"ok"}' });
    validEmitter.emit({ type: "text_delta", text: "" });
    expect(valid).toEqual([{ type: "heartbeat" }, { type: "heartbeat" }]);
    validEmitter.emit({ type: "done", stopReason: "stop", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    expect(valid.map(event => event.type)).toEqual(["heartbeat", "heartbeat", "text_delta", "text_delta", "text_delta", "done"]);

    const invalid: AdapterEvent[] = [];
    const invalidEmitter = createClaudeStructuredOutputEmitter(spec, event => invalid.push(event));
    invalidEmitter.emit({ type: "text_delta", text: '{"answer":42}' });
    invalidEmitter.emit({ type: "done", stopReason: "stop", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    expect(invalid).toEqual([{ type: "heartbeat" }, {
      type: "incomplete",
      reason: "structured_output_not_conforming",
      message: "The provider's final output did not conform to the requested structured output format.",
      retryable: false,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    }]);
  });

  test("tool events release prior commentary, stream immediately, and the tool-use done is never schema-validated", () => {
    const events: AdapterEvent[] = [];
    const emitter = createClaudeStructuredOutputEmitter(spec, event => events.push(event));
    emitter.emit({ type: "text_delta", text: "Checking the record." });
    expect(events).toEqual([{ type: "heartbeat" }]);
    emitter.emit({ type: "tool_call_start", id: "call_1", name: "lookup_record" });
    expect(events.map(event => event.type)).toEqual(["heartbeat", "text_delta", "tool_call_start"]);
    emitter.emit({ type: "tool_call_delta", arguments: '{"id":"demo-1"}' });
    emitter.emit({ type: "tool_call_end" });
    emitter.emit({ type: "done", stopReason: "tool_use", endTurn: false });
    expect(events.map(event => event.type)).toEqual([
      "heartbeat", "text_delta", "tool_call_start", "tool_call_delta", "tool_call_end", "done",
    ]);
    expect(events.some(event => event.type === "incomplete")).toBe(false);
  });

  test("overflow discards text but keeps emitting value-free heartbeats", () => {
    const events: AdapterEvent[] = [];
    const emitter = createClaudeStructuredOutputEmitter(spec, event => events.push(event));
    emitter.emit({ type: "text_delta", text: "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes + 1) });
    emitter.emit({ type: "text_delta", text: "still generating" });
    emitter.emit({ type: "text_delta", text: "" });
    expect(events).toEqual([{ type: "heartbeat" }, { type: "heartbeat" }]);
    emitter.emit({ type: "done", stopReason: "stop", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    expect(events.at(-1)).toMatchObject({
      type: "incomplete", reason: "structured_output_not_conforming", retryable: false,
    });
    expect(events.some(event => event.type === "text_delta" || event.type === "done")).toBe(false);
  });

  test("overflow loses no verdict when a tool call disables buffering", () => {
    const events: AdapterEvent[] = [];
    const emitter = createClaudeStructuredOutputEmitter(spec, event => events.push(event));
    emitter.emit({ type: "text_delta", text: "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes + 1) });
    emitter.emit({ type: "tool_call_start", id: "call_overflow", name: "lookup_record" });
    emitter.emit({ type: "tool_call_delta", arguments: '{"id":"demo-1"}' });
    emitter.emit({ type: "tool_call_end" });
    emitter.emit({ type: "text_delta", text: "must stay hidden" });
    emitter.emit({ type: "done", stopReason: "tool_use", endTurn: false, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events).toContainEqual({ type: "tool_call_start", id: "call_overflow", name: "lookup_record" });
    expect(events.some(event => event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "incomplete", reason: "structured_output_not_conforming", retryable: false,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    });
  });

  test("overflow still fails tool and non-final done bypasses while buffering remains active", () => {
    for (const terminal of [
      { type: "done", stopReason: "tool_use", endTurn: false, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      { type: "done", endTurn: false, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
    ] as AdapterEvent[]) {
      const events: AdapterEvent[] = [];
      const emitter = createClaudeStructuredOutputEmitter(spec, event => events.push(event));
      emitter.emit({ type: "text_delta", text: "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes + 1) });
      emitter.emit(terminal);
      expect(events.some(event => event.type === "done" || event.type === "text_delta")).toBe(false);
      expect(events.at(-1)).toMatchObject({
        type: "incomplete", reason: "structured_output_not_conforming", retryable: false,
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      });
    }
  });

  test("truncation, incomplete, and error terminals discard buffered text and never emit the schema failure", () => {
    for (const terminal of [
      { type: "done", stopReason: "max_tokens", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      { type: "incomplete", reason: "content_filter", retryable: false },
      { type: "error", message: "refusal" },
    ] as AdapterEvent[]) {
      const events: AdapterEvent[] = [];
      const emitter = createClaudeStructuredOutputEmitter(spec, event => events.push(event));
      emitter.emit({ type: "text_delta", text: "partial" });
      emitter.emit(terminal);
      expect(events).toEqual([{ type: "heartbeat" }, terminal]);
    }
  });
});

describe("Claude CLI structured output integration", () => {
  test("invalid final JSON ends with structured_output_not_conforming and never leaks text", async () => {
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "unknown" }),
      which: () => "/opt/homebrew/bin/claude",
      spawn: () => fakeChild([
        systemInit,
        textDelta('{"answer":'),
        textDelta("42}"),
        resultSuccess,
      ]) as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const request = parsed({ options: { textFormat: { type: "json_schema", name: "answer", schema: {
      type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
    } } } });
    const events = await run(adapter, request);
    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.some(event => event.type === "done" || event.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "incomplete", reason: "structured_output_not_conforming", retryable: false,
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });
  });

  test("schema cancellation terminates the CLI and drops buffered text", async () => {
    const abort = new AbortController();
    async function* stdoutFrames(): AsyncGenerator<Uint8Array> {
      yield systemInit;
      yield textDelta('{"answer":"partial"}');
      await new Promise<void>(resolve => {
        if (abort.signal.aborted) resolve();
        else abort.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    const child = fakeChild([], { emitClose: false });
    child.stdout = Readable.from(stdoutFrames(), { objectMode: false });
    let spawned!: () => void;
    const spawnSeen = new Promise<void>(resolve => { spawned = resolve; });
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "unknown" }),
      which: () => "/opt/homebrew/bin/claude",
      spawn: () => {
        spawned();
        return child as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    const events: AdapterEvent[] = [];
    const heartbeat = Promise.withResolvers<void>();
    const request = parsed({ options: { textFormat: { type: "json_schema", name: "answer", schema: {
      type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
    } } } });
    const turn = adapter.runTurn!(request, incoming(abort.signal), event => {
      events.push(event);
      if (event.type === "heartbeat") heartbeat.resolve();
    });
    await spawnSeen;
    await heartbeat.promise;
    expect(child.killed).toBe(false);
    expect(events.some(event => event.type === "text_delta" || event.type === "done")).toBe(false);
    abort.abort();
    await turn;
    expect(child.killed).toBe(true);
    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.some(event => event.type === "done")).toBe(false);
    expect(events.find(event => event.type === "error")).toMatchObject({
      type: "error", message: "Claude Code turn was aborted.", retryable: false,
    });
  });

  test("terminal provider failure before schema validation discards buffered text", async () => {
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "unknown" }),
      which: () => "/opt/homebrew/bin/claude",
      spawn: () => fakeChild([
        systemInit,
        textDelta('{"answer":"partial"}'),
        enc.encode('{"type":"result","subtype":"success","is_error":true,"result":"model refused","usage":{"input_tokens":4,"output_tokens":1}}\n'),
      ]) as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const events = await run(adapter, parsed({ options: { textFormat: { type: "json_schema", name: "answer", schema: {
      type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
    } } } }));
    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.find(event => event.type === "error")).toMatchObject({ type: "error", message: "model refused" });
    expect(events.some(event => event.type === "done" || event.type === "incomplete")).toBe(false);
  });

  test("a later validation failure neither replays nor erases an already exposed tool call", async () => {
    let spawns = 0;
    const toolCall = enc.encode(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_demo_1", name: "mcp__opencodex__lookup_record" } },
    }) + "\n" + JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"id":"demo-1"}' } },
    }) + "\n" + JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_stop", index: 0 },
    }) + "\n" + JSON.stringify({
      type: "stream_event",
      event: { type: "message_stop" },
    }) + "\n");
    const firstChild = fakeChild([
      enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
      toolCall,
    ]);
    const invalidSecond = fakeChild([
      enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n'),
      textDelta('{"id":"demo-1"}'),
      resultSuccess,
    ]);
    const adapter = createClaudeCliAdapter(provider(), {
      usageAdmission: async () => ({ state: "unknown" }),
      which: () => "/opt/homebrew/bin/claude",
      spawn: () => (++spawns === 1 ? firstChild : invalidSecond) as unknown as ChildProcess,
      killGraceMs: 20,
    });
    const schema = {
      type: "object",
      properties: { id: { type: "string" }, title: { type: "string" } },
      required: ["id", "title"],
      additionalProperties: false,
    };
    const request = parsed({
      options: { textFormat: { type: "json_schema", name: "record_summary", schema } },
      context: {
        messages: [{ role: "user", content: "Read record demo-1", timestamp: 0 }],
        tools: [{ name: "lookup_record", description: "Read a record", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
      },
    });
    const first = await run(adapter, request);
    const call = first.find(event => event.type === "tool_call_start");
    expect(call).toMatchObject({ type: "tool_call_start", id: "call_demo_1", name: "lookup_record" });
    expect(first.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use" });
    expect(first.some(event => event.type === "incomplete")).toBe(false);

    const second = await run(adapter, {
      ...request,
      context: {
        ...request.context,
        messages: [
          ...request.context.messages,
          { role: "assistant", content: [{ type: "toolCall", id: "call_demo_1", name: "lookup_record", arguments: { id: "demo-1" } }], timestamp: 1 },
          { role: "toolResult", toolCallId: "call_demo_1", toolName: "lookup_record", content: '{"id":"demo-1","title":"Example record"}', isError: false, timestamp: 2 },
        ],
      },
    });
    expect(second.filter(event => event.type === "tool_call_start")).toEqual([]);
    expect(second.filter(event => event.type === "text_delta")).toEqual([]);
    expect(second.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
    expect(spawns).toBe(2);
    expect(firstChild.written.join("")).toContain("Read record demo-1");
    expect(invalidSecond.written.join("")).toContain("TOOL RESULT (call_id: call_demo_1)");
    expect(invalidSecond.written.join("")).toContain("Example record");
  });
});
