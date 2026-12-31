import { expect, spyOn, test } from "bun:test";
import { createCommandCodeAdapter } from "../../src/adapters/command-code";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import type { AdapterEvent } from "../../src/types";

// The byte accounting streams carry no finish event, so each of them ends in this error.
const TRUNCATED = { type: "error", message: "upstream stream ended without a terminal signal — possible truncation" } satisfies AdapterEvent;
const adapter = () => createCommandCodeAdapter({ adapter: "command-code", baseUrl: "https://command.example" });
const content = "é한😀".repeat(32);
const line = JSON.stringify({ type: "text-delta", text: content });
const encoder = new TextEncoder();

for (const ending of ["\n", ""] as const) {
  test(`Command Code bounds fragmented NDJSON measurement and scan work with ${JSON.stringify(ending)} termination`, async () => {
    const text = "a".repeat(256 * 256);
    const bytes = encoder.encode(JSON.stringify({ type: "text-delta", text }) + ending);
    const budget = createTestTranslatorBudget({ maxTurnBytes: bytes.length });
    const source = input(bytes, 256);
    const encode = TextEncoder.prototype.encode;
    const indexOf = String.prototype.indexOf;
    let measuredChars = 0;
    let scannedChars = 0;
    const measuring = spyOn(TextEncoder.prototype, "encode").mockImplementation(function (value = "") {
      measuredChars += value.length;
      return Reflect.apply(encode, this, [value]);
    });
    const scanning = spyOn(String.prototype, "indexOf").mockImplementation(function (search, position = 0) {
      if (search === "\n") scannedChars += Math.max(0, this.length - position);
      return Reflect.apply(indexOf, this, [search, position]);
    });
    const events: AdapterEvent[] = [];
    try {
      for await (const event of adapter().parseStream(source.response, budget)) events.push(event);
    } finally {
      measuring.mockRestore();
      scanning.mockRestore();
    }
    expect(events).toEqual([
      { type: "text_delta", text },
      TRUNCATED,
    ]);
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, highWaterBytes: bytes.length, overflows: 0 });
    expect(measuredChars).toBeLessThanOrEqual(4 * bytes.length);
    expect(scannedChars).toBeLessThanOrEqual(2 * bytes.length);
  });
}

function input(bytes: Uint8Array, chunkSize: number, beforeRead?: (offset: number) => void) {
  let offset = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      beforeRead?.(offset);
      if (offset === bytes.length) { controller.close(); return; }
      const end = Math.min(bytes.length, offset + chunkSize);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  return { response: new Response(body), cancelled: () => cancelled };
}

for (const maxTurnBytes of [2, 3]) {
  test(`Command Code accounts for EOF decoder replacement bytes with a ${maxTurnBytes}-byte budget`, async () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes });
    const source = input(Uint8Array.of(0xe2), 1); // Incomplete UTF-8 becomes a 3-byte U+FFFD at EOF.
    const events: AdapterEvent[] = [];
    const consume = async () => {
      for await (const event of adapter().parseStream(source.response, budget)) events.push(event);
    };
    if (maxTurnBytes === 2) {
      await expect(consume()).rejects.toMatchObject({ code: "translation_buffer_limit", kind: "live_transient" });
      expect(events).toEqual([]);
    } else {
      await consume();
      expect(events).toEqual([TRUNCATED]);
    }
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, overflows: maxTurnBytes === 2 ? 1 : 0 });
  });
}

for (const ending of ["\n", ""] as const) {
  for (const fragmented of [false, true]) {
    test(`Command Code admits an exact-limit ${fragmented ? "fragmented" : "whole"} record with ${JSON.stringify(ending)} termination`, async () => {
      const bytes = encoder.encode(line + ending);
      const budget = createTestTranslatorBudget({ maxTurnBytes: bytes.length });
      const source = input(bytes, fragmented ? 1 : bytes.length);
      const events: AdapterEvent[] = [];
      for await (const event of adapter().parseStream(source.response, budget)) events.push(event);
      expect(events).toEqual([
        { type: "text_delta", text: content },
        TRUNCATED,
      ]);
      expect(budget.snapshot()).toMatchObject({ currentBytes: 0, highWaterBytes: bytes.length, overflows: 0 });
    });
  }
}

for (const fragmented of [false, true]) {
  test(`Command Code refuses a ${fragmented ? "fragmented" : "whole"} record one byte over budget and cleans up`, async () => {
    const bytes = encoder.encode(line);
    const budget = createTestTranslatorBudget({ maxTurnBytes: bytes.length - 1 });
    const source = input(bytes, fragmented ? 1 : bytes.length);
    const events: AdapterEvent[] = [];
    const consume = async () => {
      for await (const event of adapter().parseStream(source.response, budget)) events.push(event);
    };
    await expect(consume()).rejects.toMatchObject({ code: "translation_buffer_limit", kind: "live_transient" });
    expect(events).toHaveLength(0);
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, overflows: 1 });
    expect(source.cancelled()).toBe(true);
  });
}

for (const deficit of [0, 1]) {
  test(`Command Code preserves another live_transient owner's bytes on ${deficit ? "refused" : "successful"} growth`, async () => {
    const bytes = encoder.encode(line);
    const budget = createTestTranslatorBudget({ maxTurnBytes: bytes.length + 64 - deficit });
    budget.chargeRetained(64, { kind: "live_transient" });
    const source = input(bytes, 1);
    const events: AdapterEvent[] = [];
    const consume = async () => {
      for await (const event of adapter().parseStream(source.response, budget)) events.push(event);
    };
    if (deficit) {
      await expect(consume()).rejects.toMatchObject({ code: "translation_buffer_limit" });
      expect(events).toHaveLength(0);
      expect(source.cancelled()).toBe(true);
    } else {
      await consume();
      expect(events.at(-1)).toEqual(TRUNCATED);
    }
    expect(budget.snapshot()).toMatchObject({ currentBytes: 64, highWaterBytes: bytes.length + 64 - deficit, overflows: deficit });
    budget.releaseRetained(64, { kind: "live_transient" });
    expect(budget.snapshot().currentBytes).toBe(0);
  });
}

test("Command Code releases drained bytes before reading the next fragment", async () => {
  const carryBytes = 16; // The second record's ASCII JSON prefix, before any text content.
  const firstReadBytes = encoder.encode(line + "\n").length + carryBytes;
  const budget = createTestTranslatorBudget({ maxTurnBytes: firstReadBytes });
  const retainedBeforeSecondRead: number[] = [];
  const source = input(encoder.encode(line + "\n" + line), firstReadBytes, offset => {
    if (offset === firstReadBytes) retainedBeforeSecondRead.push(budget.snapshot().currentBytes);
  });
  const events: AdapterEvent[] = [];
  for await (const event of adapter().parseStream(source.response, budget)) events.push(event);
  expect(retainedBeforeSecondRead).toEqual([carryBytes]);
  expect(events.filter(event => event.type === "text_delta").map(event => event.text)).toEqual([content, content]);
  expect(events.at(-1)).toEqual(TRUNCATED);
  expect(budget.snapshot()).toMatchObject({ currentBytes: 0, highWaterBytes: firstReadBytes, overflows: 0 });
});

test("Command Code consumer return releases its retained record and cancels upstream", async () => {
  const bytes = encoder.encode(line + "\n");
  const budget = createTestTranslatorBudget({ maxTurnBytes: bytes.length });
  const source = input(bytes, bytes.length);
  const events = adapter().parseStream(source.response, budget);
  expect((await events.next()).value).toMatchObject({ type: "text_delta", text: content });
  expect(budget.snapshot().currentBytes).toBe(bytes.length);
  await events.return();
  expect(budget.snapshot().currentBytes).toBe(0);
  expect(source.cancelled()).toBe(true);
});

// Reporting these as `done` made a client take a cut-off answer for a complete one.
const partialText = JSON.stringify({ type: "text-delta", text: "partial" });
const toolCall = JSON.stringify({ type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: { q: "x" } });
test.each<[string, string | null, AdapterEvent[]]>([
  ["partial text", partialText, [{ type: "text_delta", text: "partial" }]],
  ["an empty body", "", []],
  ["a missing body", null, []],
  ["an open tool input", JSON.stringify({ type: "tool-input-start", id: "call_1", toolName: "lookup" }), []],
  ["a half-received tool call", toolCall.slice(0, 60), []],
  ["a complete tool call", toolCall, [
    { type: "tool_call_start", id: "call_1", name: "lookup" },
    { type: "tool_call_delta", arguments: '{"q":"x"}' },
    { type: "tool_call_end" },
  ]],
])("Command Code reports a stream that ends after %s without a finish event as truncated", async (_name, body, before) => {
  const events: AdapterEvent[] = [];
  for await (const event of adapter().parseStream(new Response(body), createTestTranslatorBudget())) events.push(event);
  expect(events).toEqual([...before, TRUNCATED]);
});

test.each([
  // How the AI SDK finishes a stream its provider cut off: a reason of its own, none from the provider.
  [{ finishReason: "other" }, TRUNCATED.message],
  [{ finishReason: "other", rawFinishReason: "  " }, TRUNCATED.message],
  [{ finishReason: "error", rawFinishReason: "stop" }, 'Command Code upstream ended the turn with finishReason "error"'],
  [{ finishReason: "connection_error", rawFinishReason: "unknown" }, 'Command Code upstream ended the turn with finishReason "connection_error"'],
  [{ finishReason: "other", rawFinishReason: "network_error" }, 'Command Code upstream ended the turn with finishReason "network_error"'],
  [{ finishReason: "other", rawFinishReason: "upstream-error" }, 'Command Code upstream ended the turn with finishReason "upstream-error"'],
])("Command Code reports a finish of %j as a failure and keeps its usage", async (finish, message) => {
  const body = partialText + "\n" + JSON.stringify({ type: "finish", ...finish, totalUsage: { inputTokens: 7, outputTokens: 3 } });
  const events: AdapterEvent[] = [];
  for await (const event of adapter().parseStream(new Response(body), createTestTranslatorBudget())) events.push(event);
  expect(events).toEqual([
    { type: "text_delta", text: "partial" },
    { type: "error", message, status: 502, errorType: "upstream_error", usage: expect.objectContaining({ inputTokens: 7, outputTokens: 3 }) },
  ]);
});

test("Command Code keeps a finish of \"other\" with a provider reason as a completed turn", async () => {
  const body = JSON.stringify({ type: "finish", finishReason: "other", rawFinishReason: "pause_turn" });
  const events: AdapterEvent[] = [];
  for await (const event of adapter().parseStream(new Response(body), createTestTranslatorBudget())) events.push(event);
  expect(events).toEqual([{ type: "done", usage: undefined, stopReason: "pause_turn" }]);
});

test("Command Code stops reading at the first terminal and releases the unread tail", async () => {
  const cases: [object, AdapterEvent][] = [
    [{ type: "error", error: "failed" }, { type: "error", message: "failed", status: 502 }],
    [{ type: "finish-step", finishReason: "stop" }, { type: "done", stopReason: "stop" }],
    [{ type: "finish", finishReason: "other" }, { ...TRUNCATED, status: 502, errorType: "upstream_error" }],
  ];
  for (const [first, expected] of cases) {
    const firstRead = [JSON.stringify(first), partialText, toolCall, '{"type":"error","error":"late"}', ""].join("\n");
    const source = input(encoder.encode(firstRead + line), firstRead.length);
    const budget = createTestTranslatorBudget();
    const events = await adapter().parseResponse!(source.response, budget);
    expect(events).toEqual([expected]);
    expect(source.cancelled()).toBe(true);
    expect(budget.snapshot().currentBytes).toBe(0);
  }
});

test("Command Code retains explicit replay vetoes on failed turns", async () => {
  const nested = JSON.stringify({ type: "error", error: { message: "failed", retryable: false } });
  expect(await adapter().parseResponse!(new Response(nested), createTestTranslatorBudget()))
    .toEqual([{ type: "error", message: "failed", status: 502, retryable: false }]);
  const refused = JSON.stringify({ type: "error", error: { code: "upstream_response_refused", message: "failure" } });
  expect(await adapter().parseResponse!(new Response(refused), createTestTranslatorBudget()))
    .toEqual([{ type: "error", message: "failure", status: 502, code: "upstream_response_refused", retryable: false }]);
  const response = new Response(partialText, { headers: { "x-should-retry": "false" } });
  expect(await adapter().parseResponse!(response, createTestTranslatorBudget()))
    .toEqual([{ type: "text_delta", text: "partial" }, { ...TRUNCATED, retryable: false }]);
});
