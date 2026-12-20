import { describe, expect, test } from "bun:test";
import { createOllamaNativeAdapter } from "../../../src/adapters/ollama-native";
import { ollamaNativeChatUrl } from "../../../src/adapters/ollama-native-url";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";
import type { AdapterEvent } from "../../../src/types";
import type { OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

/**
 * Parser/request contract tests for the native Ollama transport.
 * Structural-receipt tooling deliberately does not exist in production code; these tests use the
 * public adapter surface (buildRequest / parseStream / parseResponse) and plain fixtures only.
 */

function provider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "ollama-native",
    baseUrl: "https://ollama.com/v1",
    authMode: "key",
    apiKey: "test-key-not-a-real-credential",
    liveModels: false,
    models: ["glm-5.3-flash"],
    ...overrides,
  } as OcxProviderConfig;
}

function parsedWith(
  messages: unknown[],
  options: Record<string, unknown> = {},
  modelId = "glm-5.3-flash",
): OcxParsedRequest {
  return { modelId, stream: true, options, context: { messages } } as unknown as OcxParsedRequest;
}

function ndjsonResponse(frames: unknown[]): Response {
  const body = frames.map(frame => `${JSON.stringify(frame)}\n`).join("");
  return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
}

function frame(message: Record<string, unknown>, done: boolean, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: "glm-5.3-flash", message, done, ...extra };
}

async function collect(adapter: ReturnType<typeof createOllamaNativeAdapter>, response: Response): Promise<AdapterEvent[]> {
  const budget = createTestTranslatorBudget();
  const out: AdapterEvent[] = [];
  for await (const event of adapter.parseStream(response, budget)) out.push(event);
  return out;
}

describe("ollama-native — observer-free streaming", () => {
  test("no structural-receipt machinery exists in the module surface", async () => {
    const mod = await import("../../../src/adapters/ollama-native") as unknown as Record<string, unknown>;
    for (const name of [
      "setOllamaNativeObservationSink",
      "createOllamaNativeObservationBuffer",
    ]) {
      expect(mod[name], name).toBeUndefined();
    }
  });

  test("a ~30 MiB valid line split across reads is delivered intact", async () => {
    // The safety bound applies to the assembled RECORD, not to read boundaries. The old
    // accounting committed old + replacement together, so growth steps double-charged.
    const line = "x".repeat(30 * 1024 * 1024); // 30 MiB: under the 32 MiB record ceiling...
    // First read: 18 MiB of the giant line (incomplete), second: the remaining ~12 MiB + newline.
    // Under old+replacement charging this transiently holds 18 + 30 = 48 MiB against the 32 MiB
    // turn cap and the turn dies, even though the finished record is perfectly valid.
    const giantLine = `${JSON.stringify({ model: "m", message: { role: "assistant", content: line }, done: true, done_reason: "stop" })}\n`;
    const read1 = giantLine.slice(0, 18 * 1024 * 1024);
    const read2 = giantLine.slice(18 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(read1));
        controller.enqueue(new TextEncoder().encode(read2));
        controller.close();
      },
    });
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(new Response(body), budget)) events.push(event);
    const text = events.filter(e => e.type === "text_delta").reduce((s, e) => s + (e as { text: string }).text.length, 0);
    expect(text).toBe(line.length);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("one >32 MiB read carrying individually-valid smaller records is accepted", async () => {
    // Nine complete 4 MiB records arrive in ONE transport read of 36 MiB. The old accounting
    // reserved the whole READ before splitting it and rejected at 36 MiB even though every record
    // was individually valid. The record is the safety unit, not the read.
    const line = "y".repeat(4 * 1024 * 1024);
    const frames: string[] = [];
    for (let i = 0; i < 8; i++) {
      frames.push(`${JSON.stringify({ model: "m", message: { role: "assistant", content: line }, done: false })}
`);
    }
    frames.push(`${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}
`);
    const oneRead = frames.join("");
    expect(new TextEncoder().encode(oneRead).byteLength).toBeGreaterThan(32 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(oneRead)); controller.close(); },
    });

    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(new Response(body), budget)) events.push(event);
    const deltas = events.filter(e => e.type === "text_delta");
    expect(deltas).toHaveLength(8);
    expect(deltas.reduce((s, e) => s + (e as { text: string }).text.length, 0)).toBe(8 * line.length);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("a single NDJSON record over the ceiling fails with the translation buffer limit", async () => {
    // 33 MiB in ONE record: the record itself exceeds the 32 MiB ceiling and must fail closed.
    const line = "z".repeat(33 * 1024 * 1024);
    const response = new Response(
      `${JSON.stringify({ model: "m", message: { role: "assistant", content: line }, done: true })}\n`,
      { headers: { "content-type": "application/x-ndjson" } },
    );
    const adapter = createOllamaNativeAdapter(provider());
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(response, createTestTranslatorBudget())) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "translation_buffer_limit" });
  });

  test("retained high-water tracks the in-flight record/residual, not read size", async () => {
    // Same single 32 MiB read as above: the in-flight unit is one ~4 MiB record plus a near-zero
    // residual, so the high-water mark must stay near one record. The removed implementation
    // committed the whole read (≈32 MiB) before splitting it, and its release-after-reserve
    // ordering transiently double-charged growth steps.
    const line = "w".repeat(4 * 1024 * 1024);
    const frames: string[] = [];
    for (let i = 0; i < 8; i++) {
      frames.push(`${JSON.stringify({ model: "m", message: { role: "assistant", content: line }, done: false })}
`);
    }
    frames.push(`${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}
`);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frames.join("")));
        controller.close();
      },
    });

    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(new Response(body), budget)) events.push(event);
    expect(events.at(-1)?.type).toBe("done");
    const snapshot = budget.snapshot();
    expect(snapshot.highWaterBytes).toBeLessThan(line.length * 2);
  });

  test("thinking deltas stream interleaved with content and a terminal", async () => {
    const frames = [
      { model: "m", message: { role: "assistant", thinking: "step one" }, done: false },
      { model: "m", message: { role: "assistant", content: "hello" }, done: false },
      { model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", eval_count: 7 },
    ];
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse(frames), budget)) events.push(event);
    expect(events.map(e => e.type)).toEqual(["reasoning_raw_delta", "text_delta", "done"]);
    expect(events[0]).toMatchObject({ type: "reasoning_raw_delta", text: "step one" });
    expect(events[1]).toMatchObject({ type: "text_delta", text: "hello" });
    expect(events[2]).toMatchObject({ type: "done", stopReason: "stop", usage: { outputTokens: 7 } });
  });

  test("usage and done_reason map onto the terminal event", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const frames = [
      { model: "m", message: { role: "assistant", content: "hi" }, done: true, done_reason: "length", prompt_eval_count: 11, eval_count: 5 },
    ];
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse(frames), budget)) events.push(event);
    const done = events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      stopReason: "max_tokens",
      usage: { inputTokens: 11, outputTokens: 5 },
    });
  });

  test("malformed NDJSON fails closed with a parser error, never a done", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const response = new Response("{not json\n", { headers: { "content-type": "application/x-ndjson" } });
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(response, budget)) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
  });

  test("a native error record is sanitized and terminates without done", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    // "Bearer <short token>" is a recognized secret shape for redaction (8+ chars) while
    // staying below the privacy scanner's 24-char bearer rule, so the fixture stays scannable.
    const frames = [{ error: { message: "boom for Bearer abcdef12345678" } }];
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse(frames), budget)) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", errorType: "upstream_error" });
    expect(JSON.stringify(events[0])).not.toContain("abcdef12345678");
    expect(JSON.stringify(events[0])).toContain("[REDACTED]");
  });

  test("stream that ends without done:true is an error, not a done", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const frames = [{ model: "m", message: { role: "assistant", content: "partial" }, done: false }];
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse(frames), budget)) events.push(event);
    expect(events.at(-1)?.type).toBe("error");
    expect(events.some(e => e.type === "done")).toBe(false);
  });
});

describe("ollama-native — buffered terminal contract", () => {
  test("buffered done:true produces content + done with usage", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const events = await adapter.parseResponse!(
      ndjsonResponse([{
        model: "m",
        message: { role: "assistant", content: "answer" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 3,
        eval_count: 4,
      }]),
      createTestTranslatorBudget(),
    );
    expect(events.map(e => e.type)).toEqual(["text_delta", "done"]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  });

  test("buffered done:false is incomplete: never a downstream done", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const events = await adapter.parseResponse!(
      ndjsonResponse([{ model: "m", message: { role: "assistant", content: "half" }, done: false }]),
      createTestTranslatorBudget(),
    );
    expect(events.at(-1)?.type).toBe("error");
    expect((events.at(-1) as { message?: string }).message).toContain("done:false");
    expect(events.some(e => e.type === "done")).toBe(false);
    // The complete payload is already known invalid, so its partial text is suppressed too.
    expect(events.some(e => e.type === "text_delta")).toBe(false);
    expect(events).toHaveLength(1);
  });

  test("buffered tool calls are suppressed unless done:true", async () => {
    const call = {
      model: "m",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [{ index: 0, type: "function", id: "c0", function: { name: "ns_x__f", arguments: { p: 1 } } }],
      },
    };
    const adapter = createOllamaNativeAdapter(provider());
    // done:true -> the tool call is emitted normally.
    const ok = await adapter.parseResponse!(
      ndjsonResponse([{ ...call, done: true, done_reason: "stop" }]), createTestTranslatorBudget());
    expect(ok.filter(e => e.type === "tool_call_start")).toHaveLength(1);
    expect(ok.at(-1)?.type).toBe("done");

    // done:false / missing / malformed -> error only: no tool_call events may execute.
    for (const envelope of [{ done: false }, {}, { done: "yes" }]) {
      const events = await adapter.parseResponse!(
        ndjsonResponse([{ ...call, ...envelope }]), createTestTranslatorBudget());
      expect(events.filter(e => e.type === "tool_call_start"), JSON.stringify(envelope)).toHaveLength(0);
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe("error");
    }
  });

  test("buffered missing done is incomplete", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const events = await adapter.parseResponse!(
      ndjsonResponse([{ model: "m", message: { role: "assistant", content: "half" } }]),
      createTestTranslatorBudget(),
    );
    expect(events.at(-1)?.type).toBe("error");
    expect((events.at(-1) as { message?: string }).message).toContain("did not include done:true");
  });

  test("buffered malformed done is malformed", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const events = await adapter.parseResponse!(
      ndjsonResponse([{ model: "m", message: { role: "assistant", content: "x" }, done: "yes" }]),
      createTestTranslatorBudget(),
    );
    expect(events.at(-1)?.type).toBe("error");
    expect((events.at(-1) as { message?: string }).message).toContain("done flag was not boolean");
  });

  test("buffered invalid JSON and non-object payloads fail closed", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const badJson = await adapter.parseResponse!(new Response("[1,2"), budget);
    expect(badJson[0].type).toBe("error");
    expect((badJson[0] as { message?: string }).message).toContain("not valid JSON");
    const notObject = await adapter.parseResponse!(ndjsonResponse([[1, 2]]), budget);
    expect(notObject[0]).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
  });
});

describe("ollama-native — tool calls", () => {
  const capturedFrame = {
    message: {
      role: "assistant", content: "", tool_calls: [
        { id: "PpZ8JqRmm", function: { index: 0, name: "read_file", arguments: { path: "/etc/hostname" } } },
        { id: "DDe4wZqkx", function: { index: 0, name: "read_file", arguments: { path: "/etc/os-release" } } },
      ],
    },
    done: false,
  };
  const toolTerminal = { done: true, done_reason: "tool_calls" };

  test.each(["stream", "buffered"])("native identity: captured index-zero calls stay distinct (%s)", async mode => {
    const adapter = createOllamaNativeAdapter(provider());
    adapter.buildRequest(parsedWith([{ role: "user", content: "go" }], { parallelToolCalls: true }));
    const budget = createTestTranslatorBudget({ maxCallArgumentBytes: 32 });
    const events: AdapterEvent[] = [];
    if (mode === "buffered") {
      events.push(...await adapter.parseResponse!(new Response(JSON.stringify({ ...capturedFrame, ...toolTerminal })), budget));
    } else {
      for await (const event of adapter.parseStream(ndjsonResponse([capturedFrame, toolTerminal]), budget)) events.push(event);
    }
    expect(events.filter(event => event.type !== "heartbeat")).toEqual([
      { type: "tool_call_start", id: "PpZ8JqRmm", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"/etc/hostname"}' },
      { type: "tool_call_end" },
      { type: "tool_call_start", id: "DDe4wZqkx", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"/etc/os-release"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_calls" },
    ]);
    expect(budget.snapshot()).toMatchObject({ activeCalls: 0, overflows: 0 });
    // Buffered parsing retains the translated event batch until its response owner disposes it.
    if (mode === "stream") expect(budget.snapshot().currentBytes).toBe(0);
    budget.dispose();
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("native identity: captured parallel calls fail at the parallel policy guard", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    adapter.buildRequest(parsedWith([{ role: "user", content: "go" }], { parallelToolCalls: false }));
    const budget = createTestTranslatorBudget();
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse([capturedFrame, toolTerminal]), budget)) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
    expect((events[0] as { message: string }).message).toContain("parallel tool calls");
    expect((events[0] as { message: string }).message).not.toContain("changed a tool-call id");
    expect(events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, activeCalls: 0, overflows: 0 });
  });

  test.each([0, 1])("native identity: repeated id replaces arguments even at index %i", async nextIndex => {
    const adapter = createOllamaNativeAdapter(provider());
    adapter.buildRequest(parsedWith([{ role: "user", content: "go" }], { parallelToolCalls: false }));
    const events = await collect(adapter, ndjsonResponse([
      frame({ tool_calls: [{ id: "stable", function: { index: 0, name: "read_file", arguments: { path: "old", stale: true } } }] }, false),
      frame({ tool_calls: [{ id: "stable", function: { index: nextIndex, name: "read_file", arguments: { path: "new" } } }] }, false),
      toolTerminal,
    ]));
    expect(events.filter(event => event.type !== "heartbeat")).toEqual([
      { type: "tool_call_start", id: "stable", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"new"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_calls" },
    ]);
  });

  test.each(["index", "position"])("native identity: id-less %s updates across frames", async identity => {
    const index = identity === "index" ? { index: 3 } : {};
    const events = await collect(createOllamaNativeAdapter(provider()), ndjsonResponse([
      frame({ tool_calls: [{ function: { ...index, name: "read_file", arguments: { path: "old", stale: true } } }] }, false),
      frame({ tool_calls: [{ function: { ...index, name: "read_file", arguments: { path: "new" } } }] }, false),
      toolTerminal,
    ]));
    const starts = events.filter(event => event.type === "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ name: "read_file", id: expect.stringMatching(/^ollama_call_/) });
    expect(events.filter(event => event.type === "tool_call_delta")).toEqual([{ type: "tool_call_delta", arguments: '{"path":"new"}' }]);
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_calls" });
  });

  test("native identity: repeated id in one frame replaces arguments despite differing indexes", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    adapter.buildRequest(parsedWith([{ role: "user", content: "go" }], { parallelToolCalls: false }));
    const events = await collect(adapter, ndjsonResponse([
      frame({ tool_calls: [
        { id: "stable", function: { index: 0, name: "read_file", arguments: { path: "old" } } },
        { id: "stable", function: { index: 1, name: "read_file", arguments: { path: "new" } } },
      ] }, false),
      toolTerminal,
    ]));
    expect(events.filter(event => event.type !== "heartbeat")).toEqual([
      { type: "tool_call_start", id: "stable", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"new"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_calls" },
    ]);
  });

  test.each([0, 1])("native identity: id-less entries in one frame stay distinct at index %i", async secondIndex => {
    const events = await collect(createOllamaNativeAdapter(provider()), ndjsonResponse([
      frame({ tool_calls: [
        { function: { index: 0, name: "read_file", arguments: { path: "old-first" } } },
        { function: { index: secondIndex, name: "read_file", arguments: { path: "old-second" } } },
      ] }, false),
      frame({ tool_calls: [
        { function: { index: 0, name: "read_file", arguments: { path: "first" } } },
        { function: { index: secondIndex, name: "read_file", arguments: { path: "second" } } },
      ] }, false),
      toolTerminal,
    ]));
    const starts = events.filter(event => event.type === "tool_call_start");
    expect(starts).toHaveLength(2);
    expect(starts.map(event => event.name)).toEqual(["read_file", "read_file"]);
    expect(new Set(starts.map(event => event.id)).size).toBe(2);
    expect(events.filter(event => event.type === "tool_call_delta")).toEqual([
      { type: "tool_call_delta", arguments: '{"path":"first"}' },
      { type: "tool_call_delta", arguments: '{"path":"second"}' },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_calls" });
  });

  test("native identity: an id-less index updates an existing native-id call", async () => {
    const events = await collect(createOllamaNativeAdapter(provider()), ndjsonResponse([
      frame({ tool_calls: [{ id: "stable", function: { index: 0, name: "read_file", arguments: { path: "old" } } }] }, false),
      frame({ tool_calls: [{ function: { index: 0, name: "read_file", arguments: { path: "new" } } }] }, false),
      toolTerminal,
    ]));
    expect(events.filter(event => event.type !== "heartbeat")).toEqual([
      { type: "tool_call_start", id: "stable", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"new"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_calls" },
    ]);
  });

  test("native identity: a later id adopts the id-less call at its index", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    adapter.buildRequest(parsedWith([{ role: "user", content: "go" }], { parallelToolCalls: false }));
    const events = await collect(adapter, ndjsonResponse([
      frame({ tool_calls: [{ function: { index: 0, name: "read_file", arguments: { path: "old" } } }] }, false),
      frame({ tool_calls: [{ id: "late", function: { index: 0, name: "read_file", arguments: { path: "new" } } }] }, false),
      toolTerminal,
    ]));
    expect(events.filter(event => event.type !== "heartbeat")).toEqual([
      { type: "tool_call_start", id: "late", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"new"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_calls" },
    ]);
  });

  test.each([0, 1])("native identity: the same id cannot change function at index %i", async nextIndex => {
    const events = await collect(createOllamaNativeAdapter(provider()), ndjsonResponse([
      frame({ tool_calls: [{ id: "stable", function: { index: 0, name: "read_file", arguments: {} } }] }, false),
      frame({ tool_calls: [{ id: "stable", function: { index: nextIndex, name: "write_file", arguments: {} } }] }, false),
      toolTerminal,
    ]));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
    expect((events.at(-1) as { message: string }).message).toContain("another function");
    expect(events.some(event => event.type === "tool_call_start")).toBe(false);
  });

  test("native identity: different ids and functions at one index across frames preserve order", async () => {
    const events = await collect(createOllamaNativeAdapter(provider()), ndjsonResponse([
      frame({ tool_calls: [{ id: "first", function: { index: 0, name: "read_file", arguments: { path: "first" } } }] }, false),
      frame({ tool_calls: [{ id: "second", function: { index: 0, name: "write_file", arguments: { path: "second" } } }] }, false),
      frame({ tool_calls: [{ id: "first", function: { index: 0, name: "read_file", arguments: { path: "updated" } } }] }, false),
      toolTerminal,
    ]));
    expect(events.filter(event => event.type !== "heartbeat")).toEqual([
      { type: "tool_call_start", id: "first", name: "read_file" },
      { type: "tool_call_delta", arguments: '{"path":"updated"}' },
      { type: "tool_call_end" },
      { type: "tool_call_start", id: "second", name: "write_file" },
      { type: "tool_call_delta", arguments: '{"path":"second"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_calls" },
    ]);
  });

  test("native identity: the pending-call cap counts distinct ids at one index", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const calls = Array.from({ length: 129 }, (_, index) => ({
      id: `call_${index}`, function: { index: 0, name: "read_file", arguments: {} },
    }));
    const accepted = await collect(adapter, ndjsonResponse([
      frame({ tool_calls: calls.slice(0, 128) }, false), toolTerminal,
    ]));
    expect(accepted.filter(event => event.type === "tool_call_start").map(event => event.id)).toEqual(calls.slice(0, 128).map(call => call.id));
    expect(accepted.at(-1)?.type).toBe("done");
    const budget = createTestTranslatorBudget();
    const rejected: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse([frame({ tool_calls: calls }, false)]), budget)) rejected.push(event);
    expect(rejected.at(-1)).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
    expect((rejected.at(-1) as { message: string }).message).toContain("exceeded 128 pending tool calls");
    expect(rejected.some(event => event.type === "tool_call_start")).toBe(false);
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, activeCalls: 0, overflows: 0 });
  });

  test("native identity: distinct ids at one index retain separate metadata charges", async () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes: 2000 });
    const frames = Array.from({ length: 3 }, (_, index) => frame({ tool_calls: [{
      id: `call_${index}`, function: { index: 0, name: "n".repeat(700), arguments: {} },
    }] }, false));
    const events: AdapterEvent[] = [];
    for await (const event of createOllamaNativeAdapter(provider()).parseStream(ndjsonResponse(frames), budget)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "translation_buffer_limit" });
    expect(events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, activeCalls: 0, overflows: 1 });
  });

  test("indexed tool calls preserve order and identity", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const budget = createTestTranslatorBudget();
    const frames = [
      {
        model: "m",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { index: 0, type: "function", id: "c0", function: { name: "ns_one__alpha", arguments: { a: 1 } } },
            { index: 1, type: "function", id: "c1", function: { name: "ns_two__beta", arguments: { b: 2 } } },
          ],
        },
        done: true,
        done_reason: "stop",
      },
    ];
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse(frames), budget)) events.push(event);
    const starts = events.filter(e => e.type === "tool_call_start") as Array<{ type: "tool_call_start"; id: string; name: string }>;
    expect(starts.map(s => s.id)).toEqual(["c0", "c1"]);
    expect(starts.map(s => s.name)).toEqual(["ns_one__alpha", "ns_two__beta"]);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("parallelToolCalls:false rejects a second provider tool call", async () => {
    const frames = [
      {
        model: "m",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { index: 0, type: "function", function: { name: "ns_a__t", arguments: {} } },
            { index: 1, type: "function", function: { name: "ns_b__u", arguments: {} } },
          ],
        },
        done: true,
        done_reason: "stop",
      },
    ];
    // buildRequest latches the request-level parallel flag into the adapter closure; parseStream
    // then enforces it against the wire. Same instance, sequential calls — exactly the runtime path.
    const strict = createOllamaNativeAdapter(provider());
    strict.buildRequest(parsedWith([{ role: "user", content: "go" }], { parallelToolCalls: false }));
    const events: AdapterEvent[] = [];
    for await (const event of strict.parseStream!(ndjsonResponse(frames), createTestTranslatorBudget())) {
      events.push(event);
    }
    expect(events.some(e => e.type === "tool_call_start")).toBe(false);
    expect(events.at(-1)?.type).toBe("error");
    expect((events.at(-1) as { message?: string }).message).toContain("parallel tool calls");

    // The default (parallel allowed) still forwards both calls.
    const permissive = createOllamaNativeAdapter(provider());
    permissive.buildRequest(parsedWith([{ role: "user", content: "go" }]));
    const both: AdapterEvent[] = [];
    for await (const event of permissive.parseStream!(ndjsonResponse(frames), createTestTranslatorBudget())) {
      both.push(event);
    }
    expect(both.filter(e => e.type === "tool_call_start")).toHaveLength(2);
  });

  test("rejects oversized tool names and too many pending calls", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const oversized = await collect(adapter, ndjsonResponse([
      frame({
        role: "assistant",
        tool_calls: [{ index: 0, function: { name: "x".repeat(1025), arguments: {} } }],
      }, false),
    ]));
    expect(oversized.at(-1)).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
    expect((oversized.at(-1) as { message?: string }).message).toContain("name exceeded 1024 bytes");

    // The limit counts UTF-8 bytes, not JS code units: 513 multibyte characters exceed it even
    // though the string is shorter than 1024 code units, while exactly 1024 bytes is accepted.
    const oversizedUtf8 = await collect(adapter, ndjsonResponse([
      frame({
        role: "assistant",
        tool_calls: [{ index: 0, function: { name: "\u00e9".repeat(513), arguments: {} } }],
      }, true),
    ]));
    expect(oversizedUtf8.at(-1)).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
    expect((oversizedUtf8.at(-1) as { message?: string }).message).toContain("name exceeded 1024 bytes");

    const boundaryUtf8 = await collect(adapter, ndjsonResponse([
      frame({
        role: "assistant",
        tool_calls: [{ index: 0, function: { name: "\u00e9".repeat(512), arguments: {} } }],
      }, true),
    ]));
    expect(boundaryUtf8.filter(e => e.type === "tool_call_start")).toHaveLength(1);

    const calls = Array.from({ length: 129 }, (_, index) => ({
      index,
      function: { name: `tool_${index}`, arguments: {} },
    }));
    const excessive = await collect(adapter, ndjsonResponse([
      frame({ role: "assistant", tool_calls: calls }, false),
    ]));
    expect(excessive.at(-1)).toMatchObject({ type: "error", code: "invalid_ollama_native_payload" });
    expect((excessive.at(-1) as { message?: string }).message).toContain("exceeded 128 pending tool calls");
  });

  test("charges retained tool names to the aggregate translator budget", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    // 2000 sits below the three name+ledger charges alone (3 x (700 + 128) = 2484), so the
    // overflow can no longer hide behind the buffered JSON line the way 2500 let it.
    const budget = createTestTranslatorBudget({ maxTurnBytes: 2000 });
    const frames = Array.from({ length: 3 }, (_, index) => frame({
      role: "assistant",
      tool_calls: [{ function: { index, name: `${index}${"n".repeat(699)}`, arguments: {} } }],
    }, false));
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(ndjsonResponse(frames), budget)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "translation_buffer_limit" });
    expect(budget.snapshot().overflows).toBe(1);
  });

  test("tool-result replay pairs a toolResult message with its call id", () => {
    const adapter = createOllamaNativeAdapter(provider());
    const built = adapter.buildRequest(parsedWith([
      { role: "user", content: "run it" },
      {
        role: "assistant",
        timestamp: 1,
        content: [{ type: "toolCall", id: "c0", name: "f", namespace: "ns", arguments: { p: 1 } }],
      },
      {
        role: "toolResult",
        toolCallId: "c0",
        toolName: "f",
        toolNamespace: "ns",
        content: "result-text",
        isError: false,
      },
    ] as never));
    const body = JSON.parse(String(built.body));
    const assistant = body.messages.at(-2);
    const replayed = body.messages.at(-1);
    expect(assistant.role).toBe("assistant");
    expect(assistant.tool_calls[0].id).toBe("c0");
    expect(assistant.tool_calls[0].function.name).toBe("ns__f");
    expect(replayed.role).toBe("tool");
    expect(replayed.tool_call_id).toBe("c0");
    expect(replayed.content).toContain("result-text");
  });
});

describe("ollama-native — request control parity", () => {
  test("presence/frequency penalties map onto native Options", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const built = await adapter.buildRequest(
      parsedWith([{ role: "user", content: "hi" }], { presencePenalty: 0.25, frequencyPenalty: -0.5 }),
    );
    expect(ollamaNativeChatUrl(provider().baseUrl as string)).toBe(built.url);
    const options = JSON.parse(String(built.body)).options;
    expect(options.presence_penalty).toBe(0.25);
    expect(options.frequency_penalty).toBe(-0.5);
  });

  test("noPenaltyModels suppresses both penalties; noTemperature/noTopP suppress their own", async () => {
    const gated = provider({
      noPenaltyModels: ["glm-5.3-flash"],
      noTemperatureModels: ["glm-5.3-flash"],
      noTopPModels: ["glm-5.3-flash"],
    });
    const adapter = createOllamaNativeAdapter(gated);
    const built = await adapter.buildRequest(parsedWith(
      [{ role: "user", content: "hi" }],
      { presencePenalty: 1, frequencyPenalty: 1, temperature: 0.7, topP: 0.9 },
    ));
    const options = JSON.parse(String(built.body)).options;
    expect(options).not.toHaveProperty("presence_penalty");
    expect(options).not.toHaveProperty("frequency_penalty");
    expect(options).not.toHaveProperty("temperature");
    expect(options).not.toHaveProperty("top_p");

    // The gates are per model, not per provider: a non-listed id keeps its controls.
    const otherAdapter = createOllamaNativeAdapter(provider({
      noPenaltyModels: ["some-other-model"],
    }));
    const ok = await otherAdapter.buildRequest(
      parsedWith([{ role: "user", content: "hi" }], { presencePenalty: 0.5 }, "glm-5.3-flash"),
    );
    expect(JSON.parse(String(ok.body)).options.presence_penalty).toBe(0.5);
  });

  test("num_predict, temperature, top_p and stop map as before", async () => {
    const adapter = createOllamaNativeAdapter(provider());
    const built = await adapter.buildRequest(parsedWith(
      [{ role: "user", content: "hi" }],
      { maxOutputTokens: 128, temperature: 0.2, topP: 0.9, stopSequences: ["END"] },
    ));
    const options = JSON.parse(String(built.body)).options;
    expect(options).toMatchObject({ num_predict: 128, temperature: 0.2, top_p: 0.9, stop: ["END"] });
  });

  test("modelSuffixBracketStrip matches the shared wire model helper, including nested brackets", async () => {
    const adapter = createOllamaNativeAdapter(provider({ modelSuffixBracketStrip: true }));
    for (const [modelId, expected] of [
      ["glm-5.3-flash[1m]", "glm-5.3-flash"],
      ["glm-5.3-flash[first][second]", "glm-5.3-flash[first]"],
      ["glm-5.3-flash[[1m]]", "glm-5.3-flash[[1m]]"],
      ["[[1m]", "[[1m]"],
    ] as const) {
      const built = await adapter.buildRequest(parsedWith([{ role: "user", content: "hi" }], {}, modelId));
      expect(JSON.parse(String(built.body)).model).toBe(expected);
    }
  });
});

describe("ollama-native — transport security", () => {
  function headered(headers: Record<string, string>, overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
    return provider({ headers, ...overrides });
  }

  test("remote http with an apiKey is refused", () => {
    expect(() => createOllamaNativeAdapter(
      provider({ baseUrl: "http://api.example.test", apiKey: "k" }),
    ).buildRequest(parsedWith([{ role: "user", content: "hi" }]))).toThrow(/plaintext non-loopback HTTP/);
  });

  test("remote http with an Authorization header is refused even without an apiKey", () => {
    expect(() => createOllamaNativeAdapter(
      headered({ Authorization: "Bearer x" }, { baseUrl: "http://api.example.test", apiKey: undefined }),
    ).buildRequest(parsedWith([{ role: "user", content: "hi" }]))).toThrow(/credential headers: Authorization/);
  });

  test("remote http with x-api-key and api-key headers is refused", () => {
    for (const name of ["x-api-key", "api-key"]) {
      expect(() => createOllamaNativeAdapter(
        headered({ [name]: "v" }, { baseUrl: "http://api.example.test", apiKey: undefined }),
      ).buildRequest(parsedWith([{ role: "user", content: "hi" }]))).toThrow(/plaintext non-loopback HTTP/);
    }
  });

  test("remote http with an environment reference under any header name is refused", () => {
    expect(() => createOllamaNativeAdapter(
      headered({ "x-custom": "${OCX_TEST_OLLAMA_HEADER_SECRET}" }, { baseUrl: "http://api.example.test", apiKey: undefined }),
    ).buildRequest(parsedWith([{ role: "user", content: "hi" }]))).toThrow(/credential headers: x-custom/);
  });

  test("loopback targets never receive credential headers, even from a copied provider row", () => {
    const adapter = createOllamaNativeAdapter(headered(
      { Authorization: "Bearer x", "x-api-key": "v", "api-key": "v2", "X-Custom": "keep" },
      { baseUrl: "http://127.0.0.1:11434", apiKey: "local-should-not-leak" },
    ));
    const built = adapter.buildRequest(parsedWith([{ role: "user", content: "hi" }]));
    const headers = built.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["api-key"]).toBeUndefined();
    expect(headers["X-Custom"]).toBe("keep");
    expect(JSON.stringify(headers)).not.toContain("Bearer");
  });

  test("loopback targets never receive an environment-referenced header under any name", () => {
    const name = "OCX_TEST_OLLAMA_LOCAL_SECRET";
    const previous = process.env[name];
    process.env[name] = "cloud-secret-0123456789";
    try {
      const built = createOllamaNativeAdapter(headered({ "X-Custom": `$${name}`, "X-Plain": "keep" },
        { baseUrl: "http://127.0.0.1:11434", apiKey: undefined })).buildRequest(parsedWith([{ role: "user", content: "hi" }]));
      const headers = built.headers as Record<string, string>;
      expect(headers["X-Custom"]).toBeUndefined();
      expect(headers["X-Plain"]).toBe("keep");
      expect(JSON.stringify(headers)).not.toContain("cloud-secret");
    } finally {
      if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
    }
  });

  test("https header precedence matches openAIChatTransport: configured Authorization wins", () => {
    // apiKey only -> generated Bearer.
    const keyOnly = createOllamaNativeAdapter(provider({ baseUrl: "https://api.example.test", apiKey: "k" }));
    expect((keyOnly.buildRequest(parsedWith([{ role: "user", content: "hi" }])).headers as Record<string, string>).Authorization)
      .toBe("Bearer k");

    // apiKey + configured Authorization -> the CONFIGURED header wins (openai-chat applies
    // provider.headers after the generated Bearer; V2 had this reversed).
    const both = createOllamaNativeAdapter(
      headered({ Authorization: "Bearer configured" }, { baseUrl: "https://api.example.test", apiKey: "k" }),
    );
    expect((both.buildRequest(parsedWith([{ role: "user", content: "hi" }])).headers as Record<string, string>).Authorization)
      .toBe("Bearer configured");

    // apiKey + configured LOWERCASE authorization -> exactly one effective authorization header,
    // with the configured value.
    const lower = createOllamaNativeAdapter(
      headered({ authorization: "Bearer configured-lower" }, { baseUrl: "https://api.example.test", apiKey: "k" }),
    );
    const lowerHeaders = lower.buildRequest(parsedWith([{ role: "user", content: "hi" }])).headers as Record<string, string>;
    const authKeys = Object.keys(lowerHeaders).filter(name => name.toLowerCase() === "authorization");
    expect(authKeys).toEqual(["authorization"]);
    expect(lowerHeaders.authorization).toBe("Bearer configured-lower");

    // Header-only auth with keyOptional stays supported on a secure channel.
    const headerOnly = createOllamaNativeAdapter(
      headered({ Authorization: "Bearer configured" }, { baseUrl: "https://api.example.test", apiKey: undefined, keyOptional: true }),
    );
    expect((headerOnly.buildRequest(parsedWith([{ role: "user", content: "hi" }])).headers as Record<string, string>).Authorization)
      .toBe("Bearer configured");
  });
});
