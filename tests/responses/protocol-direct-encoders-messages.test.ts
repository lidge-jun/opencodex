import { describe, expect, test } from "bun:test";
import { collectedMessagesErrorStatus } from "../../src/claude/failure-verdict";
import { bridgeToResponsesSSE } from "../../src/bridge";
import { kiroStructuredOutputFailure } from "../../src/adapters/kiro/structured-output";
import {
  anthropicErrorResponse,
  collectAnthropicMessage,
  responsesJsonToAnthropicMessage,
  responsesSseToAnthropicSse,
} from "../../src/claude/outbound";
import { isTranslatorBudgetExceededError } from "../../src/lib/translator-budget";
import { encodeAnthropicMessageSse, foldAnthropicMessage } from "../../src/protocols/encoders/messages";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { AdapterEvent, OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTestTranslatorBudget } from "../helpers/translator-budget";


interface ToolOptions {
  hideThinkingSummary?: boolean;
  hideRawReasoning?: boolean;
  toolParameterSchemas?: Map<string, Record<string, unknown>>;
}

const INPUT_FLOOR = 42;

async function* replay(events: AdapterEvent[]): AsyncGenerator<AdapterEvent> {
  for (const event of events) yield event;
}

function legacyMessagesStream(events: AdapterEvent[], options: ToolOptions = {}) {
  const translatorBudget = createTestTranslatorBudget();
  const proxyErrorContext = {};
  const responses = bridgeToResponsesSSE(
    replay(events), "internal/model", undefined, undefined, undefined, undefined, 2_000,
    {
      translatorBudget,
      proxyErrorContext,
      ...(options.hideThinkingSummary ? { hideThinkingSummary: true } : {}),
      ...(options.hideRawReasoning ? { hideRawReasoning: true } : {}),
      ...(options.toolParameterSchemas ? { toolParameterSchemas: options.toolParameterSchemas } : {}),
      enforceDeclaredToolNames: false,
    },
  );
  return {
    stream: responsesSseToAnthropicSse(responses, "client-model", {
      translatorBudget, proxyErrorContext, inputTokenFloor: INPUT_FLOOR, pingIntervalMs: 0,
    }),
    translatorBudget,
  };
}

function directOptions(options: ToolOptions = {}) {
  return {
    model: "client-model",
    inputTokenFloor: INPUT_FLOOR,
    proxyErrorContext: {},
    translatorBudget: createTestTranslatorBudget(),
    ...(options.hideThinkingSummary ? { hideThinkingSummary: true } : {}),
    ...(options.hideRawReasoning ? { hideRawReasoning: true } : {}),
    ...(options.toolParameterSchemas ? { toolParameterSchemas: options.toolParameterSchemas } : {}),
  };
}

function normalizeIds(value: unknown, ids: Map<string, string>): unknown {
  if (typeof value === "string") {
    if (/^(ws|msg)_[0-9a-f]{32}$/.test(value)) {
      if (!ids.has(value)) ids.set(value, `${value.slice(0, value.indexOf("_"))}#${ids.size}`);
      return ids.get(value);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(entry => normalizeIds(entry, ids));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalizeIds(entry, ids)]));
  }
  return value;
}

function normalizeEvents(text: string): unknown[] {
  const ids = new Map<string, string>();
  return text.split("\n\n").filter(block => block.trim().length > 0).map(block => {
    const lines = block.split("\n");
    if (lines.every(line => line.startsWith(":"))) return { keepalive: lines.join("\n") };
    const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("");
    return { event, data: normalizeIds(JSON.parse(data), ids) };
  });
}

async function expectStreamParity(events: AdapterEvent[], options: ToolOptions = {}): Promise<{ event?: string; data: any }[]> {
  const legacy = normalizeEvents(await new Response(legacyMessagesStream(events, options).stream).text());
  const direct = normalizeEvents(await new Response(encodeAnthropicMessageSse(replay(events), directOptions(options))).text());
  expect(direct).toEqual(legacy);
  return direct as { event?: string; data: any }[];
}

async function legacyFold(events: AdapterEvent[], options: ToolOptions = {}): Promise<Response> {
  const { stream, translatorBudget } = legacyMessagesStream(events, options);
  let message: Record<string, unknown>;
  try {
    message = await collectAnthropicMessage(stream, "client-model", translatorBudget);
  } catch (error) {
    if (isTranslatorBudgetExceededError(error)) return anthropicErrorResponse(413, error.message, "request_too_large", error.code);
    return anthropicErrorResponse(502, error instanceof Error ? error.message : String(error), "api_error");
  }
  const isError = message.type === "error";
  const translatedError = isError && typeof message.error === "object"
    ? (message as { error: { type?: unknown; code?: unknown; message?: unknown } }).error
    : undefined;
  if (translatedError?.code === "translation_buffer_limit") {
    return anthropicErrorResponse(
      413,
      typeof translatedError.message === "string" ? translatedError.message : "upstream translation buffer exceeded the safe limit",
      "request_too_large",
      "translation_buffer_limit",
    );
  }
  return new Response(JSON.stringify(message), {
    status: isError ? collectedMessagesErrorStatus(translatedError) : 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function expectFoldParity(events: AdapterEvent[], options: ToolOptions = {}) {
  const normalize = async (response: Response) => ({
    status: response.status,
    body: normalizeIds(await response.json(), new Map()) as Record<string, any>,
  });
  const legacy = await normalize(await legacyFold(events, options));
  const direct = await normalize(await foldAnthropicMessage(replay(events), directOptions(options)));
  expect(direct).toEqual(legacy);
  return direct;
}

const usage = {
  inputTokens: 120, outputTokens: 30, cachedInputTokens: 40, cacheCreationInputTokens: 8, reasoningOutputTokens: 6,
};

const SCENARIOS: Record<string, { events: AdapterEvent[]; options?: ToolOptions }> = {
  "text with cache-aware usage": {
    events: [
      { type: "text_delta", text: "Hello" },
      { type: "heartbeat" },
      { type: "text_delta", text: ", world" },
      { type: "done", usage },
    ],
  },
  "tool call streams input_json_delta": {
    events: [
      { type: "text_delta", text: "Checking." },
      { type: "tool_call_start", id: "toolu_1", name: "lookup" },
      { type: "tool_call_delta", arguments: "{\"q\":" },
      { type: "tool_call_delta", arguments: "\"weather\"}" },
      { type: "tool_call_end" },
      { type: "done", usage },
    ],
  },
  "no-argument tool call": {
    events: [
      { type: "tool_call_start", id: "toolu_empty", name: "list_apps" },
      { type: "tool_call_end" },
      { type: "done" },
    ],
  },
  "parallel tool calls get their own blocks": {
    events: [
      { type: "tool_call_start", id: "toolu_a", name: "alpha" },
      { type: "tool_call_delta", arguments: "{}" },
      { type: "tool_call_end" },
      { type: "tool_call_start", id: "toolu_b", name: "beta" },
      { type: "tool_call_delta", arguments: "{\"x\":1.0}" },
      { type: "tool_call_end" },
      { type: "done" },
    ],
    options: { toolParameterSchemas: new Map([["beta", { type: "object", properties: { x: { type: "integer" } } }]]) },
  },
  "WebSearch client tool input is buffered and sanitized": {
    events: [
      { type: "tool_call_start", id: "toolu_ws", name: "WebSearch" },
      { type: "tool_call_delta", arguments: "{\"query\":\"bun\",\"allowed_domains\":[]," },
      { type: "tool_call_delta", arguments: "\"blocked_domains\":[\"a.com\"]}" },
      { type: "tool_call_end" },
      { type: "done" },
    ],
  },
  "signed thinking block precedes the answer": {
    events: [
      { type: "thinking_delta", thinking: "Think " },
      { type: "thinking_delta", thinking: "harder." },
      { type: "thinking_signature", signature: "sig-1" },
      { type: "text_delta", text: "Answer" },
      { type: "done" },
    ],
  },
  "raw reasoning gets the ocxr1 fallback signature": {
    events: [
      { type: "reasoning_raw_delta", text: "raw notes" },
      { type: "tool_call_start", id: "toolu_r", name: "lookup" },
      { type: "tool_call_delta", arguments: "{}" },
      { type: "tool_call_end" },
      { type: "done" },
    ],
  },
  "redacted thinking is its own block": {
    events: [
      { type: "thinking_delta", thinking: "visible" },
      { type: "redacted_thinking", data: "opaque-blob" },
      { type: "text_delta", text: "After" },
      { type: "done" },
    ],
  },
  "hidden thinking still returns its signature": {
    events: [
      { type: "thinking_delta", thinking: "secret" },
      { type: "thinking_signature", signature: "sig-2" },
      { type: "text_delta", text: "Visible" },
      { type: "done" },
    ],
    options: { hideThinkingSummary: true },
  },
  "raw reasoning hidden by the provider policy keeps summaries": {
    events: [
      { type: "reasoning_raw_delta", text: "private cot" },
      { type: "thinking_delta", thinking: "summary" },
      { type: "text_delta", text: "Answer" },
      { type: "done" },
    ],
    options: { hideRawReasoning: true },
  },
  "server-side web search pair": {
    events: [
      { type: "web_search_call_begin", id: "ws1" },
      { type: "web_search_call_end", id: "ws1", queries: ["bun"], sources: [{ url: "https://bun.sh", title: "Bun" }] },
      { type: "text_delta", text: "Found it" },
      { type: "done", usage },
    ],
  },
  "failed server-side search": {
    events: [
      { type: "web_search_call_begin", id: "ws2" },
      { type: "web_search_call_end", id: "ws2", queries: ["a", "b"], status: "failed" },
      { type: "done" },
    ],
  },
  "length stop becomes max_tokens": {
    events: [
      { type: "text_delta", text: "cut" },
      { type: "done", stopReason: "max_tokens", usage },
    ],
  },
  "content filter becomes refusal": {
    events: [
      { type: "text_delta", text: "partial" },
      { type: "incomplete", reason: "content_filter", usage },
    ],
  },
  "other incomplete reasons are a retryable overload": {
    events: [
      { type: "text_delta", text: "partial" },
      { type: "incomplete", reason: "upstream_disconnect" },
    ],
  },
  "turn ended without a final answer": {
    events: [
      { type: "text_delta", text: "commentary" },
      { type: "done", endTurn: false },
    ],
  },
  "error before output has no message_start": {
    events: [
      { type: "error", message: "invalid api key", status: 401 },
    ],
  },
  "mid-stream error closes the open block first": {
    events: [
      { type: "text_delta", text: "partial" },
      { type: "error", message: "rate limited by provider", status: 429, errorType: "rate_limit_error" },
    ],
  },
  "translation buffer overflow": {
    events: [
      { type: "text_delta", text: "x" },
      { type: "error", message: "too big", code: "translation_buffer_limit" },
    ],
  },
  "malformed tool arguments": {
    events: [
      { type: "tool_call_start", id: "toolu_bad", name: "lookup" },
      { type: "tool_call_delta", arguments: "{\"q\":" },
      { type: "tool_call_end" },
      { type: "done" },
    ],
  },
  "adapter EOF without a terminal": {
    events: [
      { type: "text_delta", text: "dangling" },
    ],
  },
};

describe("direct Messages encoder matches bridge + converter (stream)", () => {
  test.each([["length", "max_tokens"], ["refusal", "refusal"]] as const)(
    "explicit %s incomplete stops with %s on both paths", async (reason, stopReason) => {
      const events: AdapterEvent[] = [
        { type: "text_delta", text: "partial" }, { type: "incomplete", reason, usage },
      ];
      const frames = await expectStreamParity(events);
      expect(frames.at(-1)!.event).toBe("message_stop");
      expect(frames.at(-2)!.data).toMatchObject({
        delta: { stop_reason: stopReason }, usage: { output_tokens: 30 },
      });
      const folded = await expectFoldParity(events);
      expect(folded.status).toBe(200);
      expect(folded.body.stop_reason).toBe(stopReason);
    },
  );

  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    test(name, async () => {
      await expectStreamParity(scenario.events, scenario.options);
    });
  }

  test("frame shape: message_start with the input floor, then ping, message_stop last", async () => {
    const frames = await expectStreamParity(SCENARIOS["tool call streams input_json_delta"]!.events);
    expect(frames[0]!.event).toBe("message_start");
    expect(frames[0]!.data.message.usage).toEqual({ input_tokens: INPUT_FLOOR, output_tokens: 0 });
    expect(frames[1]!.event).toBe("ping");
    expect(frames.at(-2)!.data.delta.stop_reason).toBe("tool_use");
    expect(frames.at(-1)!.event).toBe("message_stop");
  });

  test("a Kiro structured-output error and identical remote fields keep distinct Messages presentations", async () => {
    const local = kiroStructuredOutputFailure("private validator diagnostic", { inputTokens: 1, outputTokens: 2 });
    const remote = structuredClone(local);
    expect(remote).toEqual(local);
    expect(await expectStreamParity([local])).toEqual([{ event: "error", data: {
      type: "error", retryable: false,
      error: { type: "overloaded_error", message: "The provider failed to complete the request." },
    } }]);
    expect(await expectStreamParity([remote])).toEqual([{ event: "error", data: {
      type: "error", retryable: false,
      error: { type: "api_error", message: "Provider error 502: upstream diagnostic withheld for a non-replayable failure" },
    } }]);
  });

  test("an initial failure is an error stream without message_start", async () => {
    const frames = await expectStreamParity(SCENARIOS["error before output has no message_start"]!.events);
    expect(frames.map(frame => frame.event)).toEqual(["error"]);
  });
});

describe("direct Messages fold matches bridge + collector (non-stream)", () => {
  test.each([
    ["server_error", "server_error"],
    ["upstream_error", "server_error"],
    ["api_error", "server_error"],
    ["internal_error", "server_error"],
    ["upstream_error", "upstream_error"],
  ])("generic-coded %s context overflow with errorType %s stays terminal on both paths", async (code, errorType) => {
    const events: AdapterEvent[] = [{ type: "error", errorType,
      code, message: "Your input exceeds the context window of this model", retryable: true }];
    const frames = await expectStreamParity(events);
    expect(frames).toEqual([{ event: "error", data: { type: "error", error: {
      type: "invalid_request_error", code: "context_length_exceeded",
      message: "prompt is too long: The request exceeds the model's context window.",
    } } }]);
    const response = await expectFoldParity(events);
    expect(response.status).toBe(400);
    expect(response.body).toEqual(frames[0]!.data);
  });

  test.each([400, 413, undefined])("context rejection remains terminal with upstream status %s", async status => {
    const events: AdapterEvent[] = [{ type: "error", status, errorType: "invalid_request_error",
      code: "context_length_exceeded", message: "Synthetic input limit", retryable: false }];
    const frames = await expectStreamParity(events);
    expect(frames).toEqual([{ event: "error", data: { type: "error", retryable: false, error: {
      type: "invalid_request_error", code: "context_length_exceeded", message: "prompt is too long: The request exceeds the model's context window.",
    } } }]);
    const response = await foldAnthropicMessage(replay(events), directOptions());
    expect(response.status).toBe(400);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(await response.json()).toEqual({ type: "error", retryable: false, error: {
      type: "invalid_request_error", code: "context_length_exceeded", message: "prompt is too long: The request exceeds the model's context window.",
    } });
  });

  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    test(name, async () => {
      await expectFoldParity(scenario.events, scenario.options);
    });
  }

  test("status mapping: overflow is 413, a stream error is 502", async () => {
    expect((await expectFoldParity(SCENARIOS["translation buffer overflow"]!.events)).status).toBe(413);
    expect((await expectFoldParity(SCENARIOS["adapter EOF without a terminal"]!.events)).status).toBe(502);
  });
});

describe("direct Messages encoder stream lifecycle", () => {
  test("wire-silence heartbeats reach the client as the converter's pings", async () => {
    const beats: (() => void)[] = [];
    const timers = {
      setInterval: (handler: () => void, ms: number) => { if (ms === 1_000) beats.push(handler); return beats.length; },
      clearInterval: () => {},
    };
    const run = async (encode: (events: AsyncGenerator<AdapterEvent>) => ReadableStream<Uint8Array>) => {
      beats.length = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>(resolve => { release = resolve; });
      async function* quiet(): AsyncGenerator<AdapterEvent> {
        yield { type: "text_delta", text: "thinking" };
        await gate;
        yield { type: "text_delta", text: " done" };
        yield { type: "done" };
      }
      const text = new Response(encode(quiet())).text();
      await Bun.sleep(5);
      for (let i = 0; i < 3; i++) for (const beat of beats) beat();
      release?.();
      return normalizeEvents(await text) as { event?: string }[];
    };
    const legacy = await run(events => {
      const translatorBudget = createTestTranslatorBudget();
      return responsesSseToAnthropicSse(
        bridgeToResponsesSSE(events, "internal/model", undefined, undefined, undefined, undefined, 1_000, {
          translatorBudget, enforceDeclaredToolNames: false, timers,
        }),
        "client-model",
        { translatorBudget, inputTokenFloor: INPUT_FLOOR, pingIntervalMs: 0 },
      );
    });
    const relayed: unknown[] = [];
    let firstOutputs = 0;
    const direct = await run(events => encodeAnthropicMessageSse(events, {
      ...directOptions(), heartbeatMs: 1_000, timers,
      hooks: { onRelayed: observation => { relayed.push(observation); }, onFirstOutput: () => { firstOutputs++; } },
    }));

    expect(direct).toEqual(legacy);
    // message_start's own ping, then one per silent beat after the first clears wire activity.
    const pings = direct.filter(frame => frame.event === "ping");
    expect(pings).toHaveLength(3);
    expect(relayed).toHaveLength(direct.length - 2);
    expect(firstOutputs).toBe(1);
  });
});

describe("Responses refusal -> Anthropic Messages", () => {
  type Rec = Record<string, unknown>;
  const MODEL = "fixture-model";
  const refusal = (text: string) => ({ type: "refusal", refusal: text });
  const message = (...content: Rec[]) => ({ type: "message", id: "msg_1", role: "assistant", content });
  const messageAs = (id: string, ...content: Rec[]) => ({ ...message(...content), id });
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}" };
  const completed = (...output: Rec[]) => ({ type: "response.completed", response: { status: "completed", output } });
  const at = (type: string, content_index: number, fields: Rec) =>
    ({ type, output_index: 0, content_index, item_id: "msg_1", ...fields });

  function upstream(events: Rec[]): ReadableStream<Uint8Array> {
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")).body!;
  }

  async function translate(events: Rec[]) {
    const translatorBudget = createTestTranslatorBudget();
    const stream = responsesSseToAnthropicSse(upstream(events), MODEL, { translatorBudget, pingIntervalMs: 0 });
    const frames = (await new Response(stream).text()).split("\n\n").filter(Boolean)
      .map(frame => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
    const blocks: string[] = [];
    let stopReason: unknown;
    for (const frame of frames) {
      if (frame.type === "content_block_start") blocks[frame.index] = frame.content_block.type + ":";
      else if (frame.type === "content_block_delta") blocks[frame.index] += frame.delta.text ?? frame.delta.partial_json;
      else if (frame.type === "message_delta") stopReason = frame.delta.stop_reason;
    }
    expect(frames.map(frame => frame.type).filter(type => type === "message_stop" || type === "error")).toEqual(["message_stop"]);
    return { blocks, stopReason };
  }

  test("stream: the terminal refusal is sent once, or the streamed one if the terminal is cut short", async () => {
    const delta = (output_index: number, text: string) =>
      ({ ...at("response.refusal.delta", 0, { delta: text }), output_index, item_id: `msg_${output_index}` });
    const reasoning = { type: "reasoning", summary: [] };
    expect(await translate([
      delta(1, "No."),
      { ...at("response.refusal.done", 0, { refusal: "No." }), output_index: 1 },
      delta(2, "No."),
      completed(messageAs("msg_1", refusal("No.")), reasoning, messageAs("msg_2", refusal("No. More."))),
    ])).toEqual({ blocks: ["text:No.No. More."], stopReason: "refusal" });
    expect(await translate([delta(0, "I can"), completed(messageAs("msg_0", refusal("I can't "), refusal("help.")))]))
      .toEqual({ blocks: ["text:I can't help."], stopReason: "refusal" });
    expect(await translate([delta(0, "I cannot give details."), completed(messageAs("msg_0", refusal("No.")))]))
      .toEqual({ blocks: ["text:No."], stopReason: "refusal" });
    const cutShort = [delta(0, "I can't help."), completed(messageAs("msg_0", refusal("I can't")))];
    expect(await translate(cutShort)).toEqual({ blocks: ["text:I can't help."], stopReason: "refusal" });
    const translatorBudget = createTestTranslatorBudget();
    const stream = responsesSseToAnthropicSse(upstream(cutShort), MODEL, { translatorBudget, pingIntervalMs: 0 });
    expect(await collectAnthropicMessage(stream, MODEL, translatorBudget))
      .toMatchObject({ content: [{ type: "text", text: "I can't help." }], stop_reason: "refusal" });
    expect(await translate([{
      type: "response.incomplete",
      response: { output: [message(refusal("No"))], incomplete_details: { reason: "max_output_tokens" } },
    }])).toEqual({ blocks: ["text:No"], stopReason: "max_tokens" });
  });

  test("stream: a turn without a refusal never asks for the mask", async () => {
    const stream = responsesSseToAnthropicSse(upstream([at("response.output_text.delta", 0, { delta: "Hi." }), completed()]), MODEL, {
      translatorBudget: createTestTranslatorBudget(), pingIntervalMs: 0, refusalMask: { apply: () => "[REDACTED]" },
    });
    const text = await new Response(stream).text();
    expect(text).toContain('"stop_reason":"end_turn"');
    expect(text).not.toContain("[REDACTED]");
  });

  test("stream: streamed refusal text is used when the terminal response has none", async () => {
    expect(await translate([
      at("response.output_text.delta", 0, { delta: "Hi. " }),
      at("response.refusal.delta", 1, { delta: "I can't " }),
      at("response.refusal.delta", 1, { delta: "help." }),
      completed(),
    ])).toEqual({ blocks: ["text:Hi. I can't help."], stopReason: "refusal" });
  });

  test("stream: a refusal during a tool call leaves the arguments whole and tool_use wins", async () => {
    const tool = { ...call, arguments: '{"q":1}' };
    const { arguments: _, ...added } = tool;
    const args = { output_index: 0, item_id: "fc_1" };
    expect(await translate([
      { type: "response.output_item.added", output_index: 0, item: added },
      { type: "response.function_call_arguments.delta", ...args, delta: '{"q":' },
      { ...at("response.refusal.delta", 0, { delta: "No." }), output_index: 1 },
      { type: "response.function_call_arguments.delta", ...args, delta: "1}" },
      { type: "response.function_call_arguments.done", ...args, arguments: tool.arguments },
      { type: "response.output_item.done", output_index: 0, item: tool },
      completed(tool, message(refusal("No."))),
    ])).toEqual({ blocks: ['tool_use:{"q":1}', "text:No."], stopReason: "tool_use" });
  });

  test("stream: a failed or cancelled turn releases the waiting refusal without sending it", async () => {
    const delta = at("response.refusal.delta", 0, { delta: "x".repeat(3000) });
    for (const ending of [{ type: "response.failed", response: { error: { code: "server_error", message: "failed" } } }, undefined]) {
      const translatorBudget = createTestTranslatorBudget();
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const open = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
      const reader = responsesSseToAnthropicSse(open, MODEL, { translatorBudget, pingIntervalMs: 0 }).getReader();
      const send = (event: Rec) => source.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      send(at("response.output_text.delta", 0, { delta: "Hi. " }));
      send(delta);
      await reader.read();
      await Bun.sleep(0);
      expect(translatorBudget.snapshot().currentBytes).toBeGreaterThanOrEqual(3000);
      if (ending) send(ending);
      else await reader.cancel();
      await Bun.sleep(0);
      // The upstream is still open after a failed terminal, so this is not the end-of-stream cleanup.
      expect(translatorBudget.snapshot().currentBytes).toBeLessThan(3000);
      if (!ending) continue;
      source.close();
      let rest = "";
      for (let next = await reader.read(); !next.done; next = await reader.read()) rest += new TextDecoder().decode(next.value);
      expect(rest).toContain("event: error");
      expect(rest).not.toContain("xxx");
    }

    const translatorBudget = createTestTranslatorBudget({ maxTurnBytes: 20_000 });
    let pending = 10;
    const chunked = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pending-- === 0) return controller.close();
        for await (const chunk of upstream([delta])) controller.enqueue(chunk);
      },
    });
    const output = await new Response(responsesSseToAnthropicSse(chunked, MODEL, { translatorBudget, pingIntervalMs: 0 })).text();
    expect(output.match(/^event: .*$/gm)).toEqual(["event: error"]);
    expect(output).toContain("translation_buffer_limit");
    expect(translatorBudget.snapshot().currentBytes).toBeLessThan(3000);
  });

  test("buffered: adjacent refusal parts are one block in their place and set the stop reason", () => {
    const item = message({ type: "output_text", text: "Hi. " }, refusal("I can't "), refusal("help."));
    const content = ["Hi. ", "I can't help."].map(text => ({ type: "text", text }));
    expect(responsesJsonToAnthropicMessage({ status: "completed", output: [item] }, MODEL))
      .toMatchObject({ content, stop_reason: "refusal" });
    expect(responsesJsonToAnthropicMessage({ status: "completed", output: [item, call] }, MODEL))
      .toMatchObject({ content: [...content, { type: "tool_use", id: "call_1" }], stop_reason: "tool_use" });
    const apart = [message(refusal("A"), { type: "output_text", text: "B" }, refusal("C")), message(refusal("D"))];
    expect(responsesJsonToAnthropicMessage({ status: "completed", output: apart }, MODEL))
      .toMatchObject({ content: ["A", "B", "CD"].map(text => ({ type: "text", text })), stop_reason: "refusal" });
  });

  describe("route", () => {
    const key = "demo-mask-80452719";
    const visible = { type: "output_text", text: `Hi ${key}. ` };
    const incomplete = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
    const json = (fields: Rec) => JSON.stringify({ id: "resp_1", object: "response", output: [message(visible, refusal(`No access for ${key}.`))], ...fields });
    const splitJson = { output: [message(visible, ...["No access for demo-m", "ask-80", "452719."].map(refusal))], status: "completed" };
    const pieces = ["No access for demo-m", "ask-804", "52719."].map(delta => at("response.refusal.delta", 0, { delta }));
    const cutShort = (end: string) => completed(message(refusal(`No access for ${end}`)));
    const sse = (terminal: Rec) => [...pieces, terminal].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

    test.each([
      ["a JSON reply", "application/json", json({ status: "completed" }), "refusal"],
      ["a JSON reply with the key split across parts", "application/json", json(splitJson), "refusal"],
      ["an incomplete JSON reply", "application/json", json(incomplete), "max_tokens"],
      ["JSON with another content type", "text/plain", json({ status: "completed" }), "refusal"],
      ["a key split across deltas", "text/event-stream", sse(completed()), "refusal"],
      ["a split key and a terminal cut after it", "text/event-stream", sse(cutShort(key)), "refusal"],
      ["a split key and a terminal cut inside it", "text/event-stream", sse(cutShort("demo-m")), "refusal"],
      ["SSE with an unusual content type", "text/event-stream-extra", sse(completed()), "refusal"],
    ])("masks the provider key in the refusal of %s", async (_, contentType, body, stopReason) => {
      const config = { defaultProvider: "a", providers: { a: {
        adapter: "openai-responses", authMode: "key", proxy: "direct", baseUrl: "https://responses.example/v1", apiKey: key, models: ["m"],
      } } } as unknown as OcxConfig;
      const releaseSpend = acquireOwnedSpendHome();
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response(body, { headers: { "content-type": contentType } })) as unknown as typeof fetch;
      try {
        for (const stream of [false, true]) {
          const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "m", max_tokens: 32, stream, messages: [{ role: "user", content: "fixture" }] }),
          }), config, { model: "", provider: "" });
          const text = await response.text();
          expect(response.status, text).toBe(200);
          expect(text).toContain("No access for [REDACTED].");
          expect(text).toContain(`"stop_reason":"${stopReason}"`);
          // The key stays in ordinary text, so only the refusal was masked.
          expect(text.split(key)).toHaveLength(body.startsWith("{") ? 2 : 1);
        }
      } finally { globalThis.fetch = originalFetch; releaseSpend(); }
    });
  });
});
