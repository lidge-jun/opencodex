import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { redirectCanonicalCodexTo } from "../helpers/pool-retry-harness";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  anthropicErrorBody,
  anthropicErrorType,
  anthropicUsage,
  collectAnthropicMessage as collectAnthropicMessageProduction,
  responsesJsonToAnthropicMessage,
  responsesSseToAnthropicSse as responsesSseToAnthropicSseProduction,
  sanitizeWebSearchInput,
} from "../../src/claude/outbound";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import {
  TRANSLATOR_MAX_CALL_ARGUMENT_BYTES,
  type TranslatorBudget,
} from "../../src/lib/translator-budget";
import { decodeReasoningEnvelope, encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";

const streamBudgets = new WeakMap<ReadableStream<Uint8Array>, TranslatorBudget>();

function responsesSseToAnthropicSse(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  opts: { pingIntervalMs?: number; translatorBudget?: TranslatorBudget; inputTokenFloor?: number } = {},
): ReadableStream<Uint8Array> {
  const translatorBudget = opts.translatorBudget ?? createTestTranslatorBudget();
  const stream = responsesSseToAnthropicSseProduction(upstream, model, {
    ...opts,
    translatorBudget,
  });
  streamBudgets.set(stream, translatorBudget);
  return stream;
}

function collectAnthropicMessage(
  stream: ReadableStream<Uint8Array>,
  model: string,
  translatorBudget = streamBudgets.get(stream) ?? createTestTranslatorBudget(),
) {
  return collectAnthropicMessageProduction(stream, model, translatorBudget);
}

function sse(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function dataOnlySse(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

/** Unspaced counterparts of `sse` / `dataOnlySse` — `data:{...}` is as valid as `data: {...}` (#1170). */
function unspacedSse(name: string, data: Record<string, unknown>): string {
  return `event:${name}\ndata:${JSON.stringify(data)}\n\n`;
}

const DONE_SSE = "data: [DONE]\n\n";

test("a streamed Messages terminal retains the explicit veto on both coded and ordinary failures", async () => {
  for (const code of ["upstream_reset_replay_refused", "server_error"]) {
    const response = { status: "failed", error: { code, message: "private fixture diagnostic", retryable: false } };
    const wire = responsesSseToAnthropicSse(streamFrom(sse("response.failed", { type: "response.failed", response })), "fixture");
    const text = await new Response(wire).text();
    expect(text).not.toContain("private fixture diagnostic");
    const data = text.split("\n").find(line => line.startsWith("data: "))!;
    expect(JSON.parse(data.slice(6))).toMatchObject({ type: "error", retryable: false });
  }
});

function streamFrom(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      // Split into odd chunks so frame-boundary buffering is exercised.
      for (let i = 0; i < text.length; i += 7) controller.enqueue(encoder.encode(text.slice(i, i + 7)));
      controller.close();
    },
  });
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collectEvents(stream: ReadableStream<Uint8Array>): Promise<{ name: string; data: Record<string, any> }[]> {
  const text = await new Response(stream).text();
  const events: { name: string; data: Record<string, any> }[] = [];
  for (const frame of text.split("\n\n")) {
    if (!frame.trim()) continue;
    let name = "";
    let data = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event: ")) name = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    events.push({ name, data: JSON.parse(data) });
  }
  return events;
}

describe("claude outbound SSE", () => {
  test("translator overflow emits one typed error and cancels the upstream reader", async () => {
    const frame = sse("response.failed", {
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          message: "upstream translation buffer exceeded the safe limit",
          type: "upstream_error",
          code: "translation_buffer_limit",
        },
      },
    });
    let cancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
      },
      cancel() {
        cancelled = true;
      },
    });

    const events = await collectEvents(responsesSseToAnthropicSse(upstream, "m"));
    expect(events).toEqual([{
      name: "error",
      data: {
        type: "error",
        error: {
          type: "request_too_large",
          message: "upstream translation buffer exceeded the safe limit",
          code: "translation_buffer_limit",
        },
      },
    }]);
    expect(cancelled).toBe(true);
  });

  test("multiline Responses data assembly is charged as an old/new replacement", async () => {
    const half = 512 * 1024;
    const multiline = `data: {"type":"unknown","payload":"${"x".repeat(half)}\n`
      + `data: ${"y".repeat(half)}"}\n\n`;
    // Source + raw frame peaks below 3.5 MiB; admitting old data + fragment + replacement does not.
    const budget = createTestTranslatorBudget({ maxTurnBytes: Math.floor(3.5 * 1024 * 1024) });
    const events = await collectEvents(responsesSseToAnthropicSse(
      streamFromChunks([multiline]),
      "m",
      { translatorBudget: budget },
    ));

    expect(events).toEqual([{
      name: "error",
      data: {
        type: "error",
        error: {
          type: "request_too_large",
          message: "upstream translation buffer exceeded the safe limit",
          code: "translation_buffer_limit",
        },
      },
    }]);
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("#1170: the budgeted raw-frame parser accepts unspaced event/data fields and still balances the budget", async () => {
    // This drives the offset-based parser inside responsesSseToAnthropicSse, which reserves and
    // releases translator budget by offset rather than by slicing each line. A spaced-only prefix
    // check dropped every frame here, producing an empty translation.
    const frames = [
      { name: "response.created", data: { response: { id: "resp_1" } } },
      { name: "response.output_item.added", data: { output_index: 0, item: { type: "message", id: "msg_1", role: "assistant" } } },
      { name: "response.content_part.added", data: { item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text" } } },
      { name: "response.output_text.delta", data: { item_id: "msg_1", output_index: 0, content_index: 0, delta: "unspaced" } },
      { name: "response.output_item.done", data: { output_index: 0, item: { type: "message", id: "msg_1" } } },
      { name: "response.completed", data: { response: { status: "completed", usage: { input_tokens: 5, output_tokens: 2 } } } },
    ];

    const spacedBudget = createTestTranslatorBudget();
    const spaced = await collectEvents(responsesSseToAnthropicSse(
      streamFrom(frames.map(f => sse(f.name, f.data)).join("")),
      "claude-ocx-test",
      { translatorBudget: spacedBudget },
    ));

    const unspacedBudget = createTestTranslatorBudget();
    const unspaced = await collectEvents(responsesSseToAnthropicSse(
      streamFrom(frames.map(f => unspacedSse(f.name, f.data)).join("")),
      "claude-ocx-test",
      { translatorBudget: unspacedBudget },
    ));

    const textOf = (events: { name: string; data: Record<string, any> }[]) => events
      .filter(e => e.name === "content_block_delta")
      .map(e => e.data?.delta?.text ?? "")
      .join("");

    expect(textOf(spaced)).toBe("unspaced");
    expect(unspaced.map(e => e.name)).toEqual(spaced.map(e => e.name));
    expect(textOf(unspaced)).toBe(textOf(spaced));
    // The offset arithmetic must not change accounting: the unspaced path retains exactly what
    // the spaced path retains. (Both leave a small non-zero residue at stream end; that is
    // pre-existing behavior of this translator, not something this fix introduces — asserting
    // equality is the contract that matters here.)
    expect(unspacedBudget.snapshot().currentBytes).toBe(spacedBudget.snapshot().currentBytes);
  });

  test("done-only function arguments reach Claude tool input", async () => {
    const upstream = [
      sse("response.created", { response: { id: "resp_done", status: "in_progress" } }),
      sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_done", call_id: "toolu_done", name: "Bash", arguments: "", status: "in_progress" } }),
      sse("response.function_call_arguments.done", { item_id: "fc_done", output_index: 0, arguments: "{\"command\":\"printf RHODIZ_TOOL_OK\"}" }),
      sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_done", call_id: "toolu_done", name: "Bash", arguments: "{\"command\":\"printf RHODIZ_TOOL_OK\"}" } }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "claude-ocx-test"));
    const argDeltas = events.filter(e => e.name === "content_block_delta" && e.data.delta?.type === "input_json_delta");
    expect(argDeltas).toHaveLength(1);
    expect(argDeltas[0].data.delta.partial_json).toBe("{\"command\":\"printf RHODIZ_TOOL_OK\"}");
    expect(events.find(e => e.name === "content_block_start")?.data.content_block).toMatchObject({ type: "tool_use", name: "Bash", input: {} });
  });

  test("message_start uses confirmed pre-content usage without changing cumulative terminal usage", async () => {
    const earlyUsage = {
      input_tokens: 120,
      output_tokens: 0,
      input_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
    };
    const terminalUsage = { ...earlyUsage, output_tokens: 30 };
    const upstream = [
      sse("response.created", { response: { id: "resp_early_usage", status: "in_progress", usage: null } }),
      sse("response.in_progress", { response: { id: "resp_early_usage", status: "in_progress", usage: earlyUsage } }),
      sse("response.output_text.delta", { delta: "ready" }),
      sse("response.completed", { response: { status: "completed", usage: terminalUsage } }),
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "claude-ocx-test"));
    expect(events.find(event => event.name === "message_start")!.data.message.usage).toEqual({
      input_tokens: 15,
      output_tokens: 0,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 5,
    });
   expect(events.find(event => event.name === "message_delta")!.data.usage).toEqual({
     input_tokens: 15,
     output_tokens: 30,
     cache_read_input_tokens: 100,
     cache_creation_input_tokens: 5,
   });
 });

  test("a caller-counted prompt reaches message_start when the upstream reports none early", async () => {
    // The path this report came from: the internal bridge attaches usage: null to its lifecycle
    // frames, so #4891 has nothing to publish and the first frame used to claim an empty prompt.
    const upstream = [
      sse("response.created", { response: { id: "resp_floor", status: "in_progress", usage: null } }),
      sse("response.in_progress", { response: { id: "resp_floor", status: "in_progress", usage: null } }),
      sse("response.output_text.delta", { delta: "ready" }),
      sse("response.completed", {
        response: {
          status: "completed",
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            input_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
          },
        },
      }),
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(
      streamFrom(upstream),
      "claude-ocx-test",
      { inputTokenFloor: 97_000 },
    ));
    expect(events.find(event => event.name === "message_start")!.data.message.usage).toEqual({
      input_tokens: 97_000,
      output_tokens: 0,
    });
    // The floor is a first-frame courtesy, never a claim about the upstream tokenizer: the
    // terminal frame is still the authoritative count and is untouched by it.
    expect(events.find(event => event.name === "message_delta")!.data.usage).toEqual({
      input_tokens: 15,
      output_tokens: 30,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 5,
    });
  });

  test("confirmed early usage outranks the caller floor", async () => {
    // An upstream measurement beats the proxy counting its own outbound prompt, always. The
    // floor exists for the destinations that report nothing before content, not beside them.
    const earlyUsage = {
      input_tokens: 120,
      output_tokens: 0,
      input_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
    };
    const upstream = [
      sse("response.in_progress", { response: { id: "resp_both", status: "in_progress", usage: earlyUsage } }),
      sse("response.output_text.delta", { delta: "ready" }),
      sse("response.completed", { response: { status: "completed", usage: { ...earlyUsage, output_tokens: 30 } } }),
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(
      streamFrom(upstream),
      "claude-ocx-test",
      { inputTokenFloor: 97_000 },
    ));
    expect(events.find(event => event.name === "message_start")!.data.message.usage).toEqual({
      input_tokens: 15,
      output_tokens: 0,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 5,
    });
  });

  test("a floor that measures nothing is not published", async () => {
    // Zero and negative are not measurements of a prompt, and a fractional token is not a token.
    // A caller that cannot count must not be able to turn that into a number on the wire.
    const upstream = [
      sse("response.created", { response: { id: "resp_no_floor", status: "in_progress", usage: null } }),
      sse("response.output_text.delta", { delta: "ready" }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 5, output_tokens: 1 } } }),
    ].join("");

    for (const inputTokenFloor of [0, -1, Number.NaN]) {
      const events = await collectEvents(responsesSseToAnthropicSse(
        streamFrom(upstream),
        "claude-ocx-test",
        { inputTokenFloor },
      ));
      expect({ inputTokenFloor, usage: events.find(event => event.name === "message_start")!.data.message.usage })
        .toEqual({ inputTokenFloor, usage: { input_tokens: 0, output_tokens: 0 } });
    }

    const fractional = await collectEvents(responsesSseToAnthropicSse(
      streamFrom(upstream),
      "claude-ocx-test",
      { inputTokenFloor: 12.7 },
    ));
    expect(fractional.find(event => event.name === "message_start")!.data.message.usage)
      .toEqual({ input_tokens: 12, output_tokens: 0 });
  });


  test("message_start reports zero only when the caller supplies no measurement either", async () => {
    const upstream = [
      sse("response.created", { response: { id: "resp_terminal_usage", status: "in_progress", usage: null } }),
      sse("response.output_text.delta", { delta: "ready" }),
      sse("response.completed", {
        response: {
          status: "completed",
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            input_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
          },
        },
      }),
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "claude-ocx-test"));
    // No caller floor and no early upstream usage: there is nothing to report, and the
    // Anthropic schema makes the field required, so zero is what goes out. This is the case the
    // Lab conformance executor exercises, and it is unchanged.
    //
    // This case used to read "zero is the documented honest placeholder ... do not replace it
    // with an estimate", and the position narrowed rather than reversed. Zero is not honest
    // about a prompt that exists: it asserts an empty one, which is what showed a Paseo context
    // ring at a few hundred tokens for a turn whose own context command reported ~97k (#4857).
    // When the caller HAS counted the prompt it forwarded, publishing that count beats
    // publishing a false one -- see the three floor cases in this file. What survives from the
    // old position is its second half: the first content frame is never delayed to await usage.
    expect(events.find(event => event.name === "message_start")!.data.message.usage).toEqual({
      input_tokens: 0,
      output_tokens: 0,
    });
    expect(events.find(event => event.name === "message_delta")!.data.usage).toEqual({
      input_tokens: 15,
      output_tokens: 30,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 5,
    });
  });

  test("text + thinking + tool call + completed w/ usage -> exact Anthropic sequence", async () => {
    const upstream = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      sse("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "hmm" }),
      sse("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
      sse("response.output_item.added", { output_index: 1, item: { type: "message", id: "msg_1" } }),
      sse("response.output_text.delta", { item_id: "msg_1", output_index: 1, content_index: 0, delta: "Hello " }),
      sse("response.output_text.delta", { item_id: "msg_1", output_index: 1, content_index: 0, delta: "world" }),
      sse("response.output_item.done", { output_index: 1, item: { type: "message", id: "msg_1" } }),
      sse("response.output_item.added", { output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "toolu_9", name: "Read", arguments: "", status: "in_progress" } }),
      sse("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 2, delta: "{\"file_path\":" }),
      sse("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 2, delta: "\"/x\"}" }),
      sse("response.output_item.done", { output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "toolu_9", name: "Read" } }),
      sse("response.heartbeat", {}),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 120, output_tokens: 30, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 } } } }),
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "claude-ocx-test"));
    const names = events.map(e => e.name);
    expect(names).toEqual([
      "message_start", "ping",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", // thinking (+signature)
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", // text
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", // tool_use
      "ping",
      "message_delta", "message_stop",
    ]);

    const start = events[0].data;
    expect(start.type).toBe("message_start");
    expect(start.message).toMatchObject({ type: "message", role: "assistant", content: [], model: "claude-ocx-test", stop_reason: null });

    // thinking block: index 0, thinking_delta then synthetic signature_delta before stop
    expect(events[2].data.content_block).toEqual({ type: "thinking", thinking: "", signature: "" });
    expect(events[3].data.delta).toEqual({ type: "thinking_delta", thinking: "hmm" });
    expect(events[4].data.delta.type).toBe("signature_delta");
    expect(events[4].data.delta.signature.length).toBeGreaterThan(0);
    expect(events[5].data).toEqual({ type: "content_block_stop", index: 0 });

    // text block: index 1
    expect(events[6].data.content_block).toEqual({ type: "text", text: "" });
    expect(events[7].data.delta).toEqual({ type: "text_delta", text: "Hello " });

    // tool_use block: index 2, id = call_id
    expect(events[10].data.content_block).toMatchObject({ type: "tool_use", id: "toolu_9", name: "Read", input: {} });
    expect(events[11].data.delta).toEqual({ type: "input_json_delta", partial_json: "{\"file_path\":" });

    // message_delta: tool_use stop reason + mapped usage (input minus cache read+write)
    const md = events[names.indexOf("message_delta")].data;
    expect(md.delta).toEqual({ stop_reason: "tool_use", stop_sequence: null });
    expect(md.usage).toEqual({ input_tokens: 15, output_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 });

    // monotonic block indexes
    const startIndexes = events.filter(e => e.name === "content_block_start").map(e => e.data.index);
    expect(startIndexes).toEqual([0, 1, 2]);
  });

  test("done-only function-call arguments reach Claude tool input", async () => {
    const args = JSON.stringify({ command: "printf RHODIZ_TOOL_OK" });
    const upstream = [
      sse("response.created", { response: { id: "resp_done_args", status: "in_progress" } }),
      sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_done", call_id: "toolu_done", name: "Bash", arguments: "", status: "in_progress" } }),
      sse("response.function_call_arguments.done", { item_id: "fc_done", output_index: 0, arguments: args }),
      sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_done", call_id: "toolu_done", name: "Bash", arguments: args, status: "completed" } }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "claude-ocx-test"));
    const deltas = events.filter(e => e.name === "content_block_delta" && e.data.delta?.type === "input_json_delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0].data.delta.partial_json).toBe(args);
  });

  test("multi-part reasoning summaries keep the JSON path's part separator", async () => {
    const upstream = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      sse("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
      sse("response.reasoning_summary_part.added", { item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "**A**\n\nOne." }),
      sse("response.reasoning_summary_part.added", { item_id: "rs_1", output_index: 0, summary_index: 1, part: { type: "summary_text", text: "" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 1, delta: "**B**\n\nTwo." }),
      sse("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
      sse("response.output_item.added", { output_index: 1, item: { type: "reasoning", id: "rs_2" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_2", output_index: 1, summary_index: 0, delta: "Three." }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join("");
    const msg = await collectAnthropicMessage(responsesSseToAnthropicSse(streamFrom(upstream), "m"), "m") as Record<string, any>;
    // Parts within an item are separated; a new reasoning item opens its own block.
    const thinkingBlocks = msg.content.filter((b: Record<string, unknown>) => b.type === "thinking");
    expect(thinkingBlocks.map((b: Record<string, unknown>) => b.thinking)).toEqual([
      "**A**\n\nOne.\n\n**B**\n\nTwo.",
      "Three.",
    ]);
    expect(decodeReasoningEnvelope(thinkingBlocks[0].signature)?.txt)
      .toBe("**A**\n\nOne.\n\n**B**\n\nTwo.");

    // Parity: the non-streaming translator joins the same summary parts identically.
    const json = responsesJsonToAnthropicMessage({
      id: "resp_1",
      status: "completed",
      output: [{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "**A**\n\nOne." }, { type: "summary_text", text: "**B**\n\nTwo." }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }, "m") as Record<string, any>;
    const jsonThinking = json.content.find((b: Record<string, unknown>) => b.type === "thinking");
    expect(jsonThinking.thinking).toBe("**A**\n\nOne.\n\n**B**\n\nTwo.");
  });

  test("reasoning fallback buffering is bounded and releases its retained budget", async () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes: 8 * 1024 });
    let reasoningCommitted = 0;
    let reasoningReleased = 0;
    const trackedBudget: TranslatorBudget = {
      openCall: id => budget.openCall(id),
      closeCall: id => budget.closeCall(id),
      reserveTransient(bytes, scope) {
        const reservation = budget.reserveTransient(bytes, scope);
        return {
          commitRetained() {
            reservation.commitRetained();
            if (scope.kind === "reasoning") reasoningCommitted += bytes;
          },
          release: () => reservation.release(),
        };
      },
      chargeRetained(bytes, scope) {
        budget.chargeRetained(bytes, scope);
        if (scope.kind === "reasoning") reasoningCommitted += bytes;
      },
      releaseRetained(bytes, scope) {
        budget.releaseRetained(bytes, scope);
        if (scope.kind === "reasoning") reasoningReleased += bytes;
      },
      observeAcceptedRequestCopy: bytes => budget.observeAcceptedRequestCopy(bytes),
      observeExternallyCapped: (kind, bytes) => budget.observeExternallyCapped(kind, bytes),
      snapshot: () => budget.snapshot(),
      dispose: () => budget.dispose(),
    };
    const frames = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      ...Array.from({ length: 32 }, (_, index) => sse("response.reasoning_text.delta", {
        item_id: "rs_1",
        content_index: 0,
        delta: `${index}:` + "x".repeat(512),
      })),
    ];
    const events = await collectEvents(responsesSseToAnthropicSse(
      streamFromChunks(frames),
      "m",
      { translatorBudget: trackedBudget },
    ));

    expect(events.at(-1)).toMatchObject({
      name: "error",
      data: { error: { type: "request_too_large", code: "translation_buffer_limit" } },
    });
    expect(budget.snapshot().overflows).toBe(1);
    expect(reasoningCommitted).toBeGreaterThan(0);
    expect(reasoningReleased).toBe(reasoningCommitted);
  });

  for (const terminal of ["eof", "failed", "completed", "incomplete"] as const) {
    for (const buffered of [false, true]) {
      test(`closure-only reasoning overflow: ${terminal}, ${buffered ? "collector" : "stream"}`, async () => {
        // All small deltas fit, including replacement reservations. Closing needs
        // the retained 32 KiB text PLUS its base64 signature frame. Capture the
        // generated stream before collection: concurrent collector retention can
        // exceed a shared budget during ingestion instead of exercising closure.
        // Collection below reuses this SAME budget, without resetting it.
        const budget = createTestTranslatorBudget({ maxTurnBytes: 70 * 1024 });
        let reasoningBytes = 0;
        let maxReasoningBytes = 0;
        let reasoningBytesAtOverflow = -1;
        const trackedBudget: TranslatorBudget = {
          openCall: id => budget.openCall(id),
          closeCall: id => budget.closeCall(id),
          reserveTransient(bytes, scope) {
            let reservation: ReturnType<TranslatorBudget["reserveTransient"]>;
            try { reservation = budget.reserveTransient(bytes, scope); }
            catch (error) { reasoningBytesAtOverflow = reasoningBytes; throw error; }
            return {
              commitRetained() {
                reservation.commitRetained();
                if (scope.kind === "reasoning") {
                  reasoningBytes += bytes;
                  maxReasoningBytes = Math.max(maxReasoningBytes, reasoningBytes);
                }
              },
              release: () => reservation.release(),
            };
          },
          chargeRetained: (bytes, scope) => budget.chargeRetained(bytes, scope),
          releaseRetained(bytes, scope) {
            if (scope.kind === "reasoning") reasoningBytes -= bytes;
            budget.releaseRetained(bytes, scope);
          },
          observeAcceptedRequestCopy: bytes => budget.observeAcceptedRequestCopy(bytes),
          observeExternallyCapped: (kind, bytes) => budget.observeExternallyCapped(kind, bytes),
          snapshot: () => budget.snapshot(),
          dispose: () => budget.dispose(),
        };
        const text = "x".repeat(32 * 1024);
        const frames = Array.from({ length: 128 }, () => sse("response.reasoning_text.delta", {
          item_id: "rs_closure", content_index: 0, delta: text.slice(0, 256),
        }));
        if (terminal !== "eof") {
          frames.push(sse(`response.${terminal}`, { response: terminal === "failed"
            ? { error: { message: "upstream failure", status: 502 } }
            : terminal === "incomplete"
              ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: {} }
              : { status: "completed", usage: {} } }));
          // Neither a repeated completion nor a later failure may add a terminal.
          frames.push(sse("response.completed", { response: { status: "completed", usage: {} } }));
          frames.push(sse("response.failed", { response: { error: { message: "late failure" } } }));
        }
        const stream = responsesSseToAnthropicSse(streamFromChunks(frames), "m", {
          translatorBudget: trackedBudget, pingIntervalMs: 0,
        });
        const captured = buffered ? await new Response(stream).text() : undefined;
        const capturedFrames = captured?.split("\n\n").filter(Boolean).map(frame => `${frame}\n\n`);
        const events = await collectEvents(capturedFrames ? streamFromChunks(capturedFrames) : stream);
        const deltas = events.filter(event => event.data.delta?.type === "thinking_delta");
        expect(deltas.map(event => event.data.delta.thinking).join("")).toBe(text);
        expect(events.filter(event => event.name === "error")).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({ name: "error", data: { type: "error", error: {
          type: "request_too_large", code: "translation_buffer_limit",
        } } });
        expect(JSON.stringify(events.at(-1)).length).toBeLessThan(1024);
        expect(events.some(event => event.name === "message_stop" || event.name === "message_delta" || event.name === "content_block_stop")).toBe(false);
        expect(events.some(event => event.data.delta?.type === "signature_delta")).toBe(false);
        if (capturedFrames) {
          expect(capturedFrames.join("")).toBe(captured);
          expect(reasoningBytesAtOverflow).toBe(text.length);
          expect(reasoningBytes).toBe(0);
          expect(budget.snapshot().overflows).toBe(1);
          // Feed the actual generated frames, without inventing an error event or
          // collecting one huge chunk that introduces a different buffer limit.
          const message = await collectAnthropicMessage(streamFromChunks(capturedFrames), "m", trackedBudget);
          expect(message).toMatchObject({ type: "error", error: {
            type: "request_too_large", code: "translation_buffer_limit",
          } });
          expect(message).not.toHaveProperty("content");
          expect(message).not.toHaveProperty("stop_reason");
        }
        // These prove failure happened after all text was retained, not while
        // ingesting a delta, and the error path released the thinking reservation.
        expect(reasoningBytesAtOverflow).toBe(text.length);
        expect(maxReasoningBytes).toBeGreaterThanOrEqual(text.length);
        expect(reasoningBytes).toBe(0);
        expect(budget.snapshot().overflows).toBe(1);
      });
    }
  }

  test("same-part deltas and index-free reasoning frames never get a separator", async () => {
    const samePart = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Hel" }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "lo" }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join("");
    const msg1 = await collectAnthropicMessage(responsesSseToAnthropicSse(streamFrom(samePart), "m"), "m") as Record<string, any>;
    expect(msg1.content.find((b: Record<string, unknown>) => b.type === "thinking").thinking).toBe("Hello");

    const indexFree = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      sse("response.reasoning_text.delta", { delta: "A" }),
      sse("response.reasoning_text.delta", { delta: "B" }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join("");
    const msg2 = await collectAnthropicMessage(responsesSseToAnthropicSse(streamFrom(indexFree), "m"), "m") as Record<string, any>;
    expect(msg2.content.find((b: Record<string, unknown>) => b.type === "thinking").thinking).toBe("AB");
  });

  test("huge reasoning identities stay bounded without collapsing item or part boundaries", async () => {
    const hugeItemA = "a".repeat(1024 * 1024);
    const hugeItemB = `${"a".repeat(1024 * 1024 - 1)}b`;
    const hugePartA = "p".repeat(1024 * 1024);
    const hugePartB = `${"p".repeat(1024 * 1024 - 1)}q`;
    const upstream = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      sse("response.reasoning_summary_text.delta", {
        item_id: hugeItemA, summary_index: hugePartA, delta: "A",
      }),
      sse("response.reasoning_summary_text.delta", {
        item_id: hugeItemA, summary_index: hugePartA, delta: "B",
      }),
      sse("response.reasoning_summary_text.delta", {
        item_id: hugeItemB, summary_index: hugePartA, delta: "C",
      }),
      sse("response.reasoning_summary_text.delta", {
        item_id: hugeItemB, summary_index: hugePartB, delta: "D",
      }),
      sse("response.completed", {
        response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
      }),
    ].join("");

    const msg = await collectAnthropicMessage(
      responsesSseToAnthropicSse(streamFromChunks([upstream]), "m"),
      "m",
    ) as Record<string, any>;
    expect(msg.content.filter((b: Record<string, unknown>) => b.type === "thinking")
      .map((b: Record<string, unknown>) => b.thinking)).toEqual(["AB", "C\n\nD"]);
  });

  test("malformed array reasoning identities retain distinct boundaries", async () => {
    const upstream = [
      sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      sse("response.reasoning_summary_text.delta", {
        item_id: [1], summary_index: [0], delta: "A",
      }),
      sse("response.reasoning_summary_text.delta", {
        item_id: [2], summary_index: [0], delta: "B",
      }),
      sse("response.completed", {
        response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
      }),
    ].join("");

    const msg = await collectAnthropicMessage(
      responsesSseToAnthropicSse(streamFromChunks([upstream]), "m"),
      "m",
    ) as Record<string, any>;
    expect(msg.content.filter((b: Record<string, unknown>) => b.type === "thinking")
      .map((b: Record<string, unknown>) => b.thinking)).toEqual(["A", "B"]);
  });

  test("data-only Responses frames infer event names from payload types", async () => {
    const upstream = [
      dataOnlySse({ type: "response.created", response: { id: "resp_data_only", status: "in_progress" } }),
      dataOnlySse({ type: "response.output_text.delta", delta: "data-only stream" }),
      dataOnlySse({
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 8, output_tokens: 2 } },
      }),
      DONE_SSE,
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.map(e => e.name)).toEqual([
      "message_start", "ping",
      "content_block_start", "content_block_delta", "content_block_stop",
      "message_delta", "message_stop",
    ]);
    expect(events.find(e => e.name === "content_block_delta")!.data.delta).toEqual({
      type: "text_delta",
      text: "data-only stream",
    });
    expect(events.find(e => e.name === "message_delta")!.data).toMatchObject({
      delta: { stop_reason: "end_turn" },
      usage: { input_tokens: 8, output_tokens: 2 },
    });
  });

  test("explicit and data-only Responses frames can interleave", async () => {
    const upstream = [
      sse("response.created", { response: { id: "resp_mixed", status: "in_progress" } }),
      dataOnlySse({ type: "response.output_text.delta", delta: "mixed stream" }),
      sse("response.completed", { response: { status: "completed" } }),
      DONE_SSE,
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.find(e => e.name === "content_block_delta")!.data.delta).toEqual({
      type: "text_delta",
      text: "mixed stream",
    });
    expect(events.at(-1)!.name).toBe("message_stop");
  });

  test("data-only Responses frames survive non-streaming aggregation", async () => {
    const upstream = [
      dataOnlySse({ type: "response.output_text.delta", delta: "data-only message" }),
      dataOnlySse({
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3 } },
      }),
      DONE_SSE,
    ].join("");

    const anthropicSse = responsesSseToAnthropicSse(streamFrom(upstream), "m");
    const message = await collectAnthropicMessage(anthropicSse, "m");
    expect(message).toMatchObject({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "data-only message" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 3 },
    });
  });

  test("explicit event names override payload types and untyped data-only frames stay ignored", async () => {
    const upstream = [
      dataOnlySse({ delta: "must stay ignored" }),
      sse("response.output_text.delta", { type: "response.ignored", delta: "visible" }),
      sse("response.completed", {
        type: "response.output_text.delta",
        delta: "must not override the explicit terminal event",
        response: { status: "completed" },
      }),
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    const textDeltas = events
      .filter(e => e.name === "content_block_delta" && e.data.delta?.type === "text_delta")
      .map(e => e.data.delta.text);
    expect(textDeltas).toEqual(["visible"]);
    expect(events.at(-1)!.name).toBe("message_stop");
  });

  test("data-only [DONE] without a Responses terminal frame still fails closed", async () => {
    const upstream = [
      dataOnlySse({ type: "response.output_text.delta", delta: "partial" }),
      DONE_SSE,
    ].join("");

    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.some(e => e.name === "message_stop")).toBe(false);
    expect(events.find(e => e.name === "content_block_delta")!.data.delta).toEqual({
      type: "text_delta",
      text: "partial",
    });
    expect(events.at(-1)).toMatchObject({
      name: "error",
      data: {
        type: "error",
        error: {
          type: "overloaded_error",
          message: "upstream stream ended before a terminal frame (truncated response)",
        },
      },
    });
  });

  test("failed -> error event with taxonomy type", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_text.delta", { delta: "par" }),
      sse("response.failed", { response: { status: "failed", error: { status: 429, message: "rate limited" } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    const names = events.map(e => e.name);
    // open text block is closed before the error event
    expect(names).toEqual(["message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "error"]);
    expect(events.at(-1)!.data).toEqual({ type: "error", error: { type: "rate_limit_error", message: "The provider rate limit was reached; retry later." } });
  });

  test("incomplete(max_output_tokens) -> max_tokens; EOF w/o terminal fails closed", async () => {
    const incomplete = [
      sse("response.created", { response: {} }),
      sse("response.output_text.delta", { delta: "x" }),
      sse("response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 5, output_tokens: 6 } } }),
    ].join("");
    const e1 = await collectEvents(responsesSseToAnthropicSse(streamFrom(incomplete), "m"));
    const md1 = e1.find(e => e.name === "message_delta")!.data;
    expect(md1.delta.stop_reason).toBe("max_tokens");
    expect(e1.at(-1)!.name).toBe("message_stop");

    // Truncation must surface as a retryable Anthropic error event, not a polite
    // end_turn close (devlog 100: silent-truncation gateway failure pattern).
    const eof = sse("response.created", { response: {} }) + sse("response.output_text.delta", { delta: "y" });
    const e2 = await collectEvents(responsesSseToAnthropicSse(streamFrom(eof), "m"));
    expect(e2.map(e => e.name)).toEqual(["message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "error"]);
    // Truncation is upstream-derived transient (502) -> overloaded_error so Claude Code retries
    // (devlog/_plan/260716_claudecode_hardening/020).
    expect(e2.at(-1)!.data).toMatchObject({ type: "error", error: { type: "overloaded_error" } });
  });

  test("failed with transient upstream status 502 -> overloaded_error", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", { response: { status: "failed", error: { status: 502, message: "bad gateway" } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({ type: "error", error: { type: "overloaded_error", message: "The provider failed to complete the request." } });
  });

  test("pre-output heartbeat stays transport-only before an initial error", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.heartbeat", {}),
      sse("response.failed", { response: { status: "failed", error: { status: 502, message: "bad gateway" } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m", { pingIntervalMs: 0 }));
    expect(events.map(event => event.name)).toEqual(["ping", "error"]);
    expect(events.some(event => event.name === "message_start")).toBe(false);
    expect(events.at(-1)!.data).toEqual({ type: "error", error: { type: "overloaded_error", message: "The provider failed to complete the request." } });
  });

  test("failed with NO status (relaySseWithFailedTail synthetic tail) -> default 500 -> overloaded_error", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", { response: { status: "failed", error: { type: "upstream_reset", code: "upstream_reset", message: "Upstream stream terminated unexpectedly" } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({
      type: "error",
      error: { type: "overloaded_error", message: "The provider failed to complete the request." },
    });
  });

  // Internal response.failed envelopes carry the classified {type, code, message} but no
  // numeric status (adapterFailureFromEvent drops httpStatus at the wire boundary). The
  // classified status must be derived the same way /api/logs derives it, or every classified
  // failure is masked as retryable overloaded_error — a Cursor plan/quota 429 surfaced in
  // Claude Code as "Repeated 529 Overloaded errors".
  test("failed with classified rate_limit_error but NO numeric status -> rate_limit_error, not overloaded", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", {
        response: {
          status: "failed",
          error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Cursor rate limit exceeded: quota exhausted" },
        },
      }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({
      type: "error",
      error: { type: "rate_limit_error", message: "The provider rate limit was reached; retry later." },
    });
  });

  test("failed with classified authentication_error but NO numeric status -> authentication_error, not overloaded", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", {
        response: {
          status: "failed",
          error: { type: "authentication_error", code: "invalid_api_key", message: "Cursor authentication failed: expired token" },
        },
      }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({
      type: "error",
      error: { type: "authentication_error", message: "The provider rejected the configured credentials." },
    });
  });

  test("failed with classified invalid_request_error but NO numeric status -> invalid_request_error, not overloaded", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", {
        response: {
          status: "failed",
          error: { type: "invalid_request_error", code: "context_length_exceeded", message: "Cursor context limit exceeded" },
        },
      }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "prompt is too long: The request exceeds the model's context window.", code: "context_length_exceeded" },
    });
  });

  test("failed with classified server overload but NO numeric status -> still overloaded_error", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", {
        response: {
          status: "failed",
          error: { type: "server_error", code: "server_is_overloaded", message: "Cursor server overloaded: unavailable" },
        },
      }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({
      type: "error",
      error: { type: "overloaded_error", message: "The provider is temporarily unavailable; retry later." },
    });
  });

  // Deriving the status from the classified payload is only safe if a STRUCTURED server
  // class outranks the message heuristics. `httpStatusFromTerminalError` recognized only
  // `server_error` + `server_is_overloaded`, so a generic `upstream_server_error` fell
  // through to `inferHttpStatusFromAdapterMessage`. An upstream 5xx whose text happens to
  // contain "malformed" or "invalid request" then returned 400, and Claude Code stopped
  // retrying a genuinely retryable upstream failure — the exact inversion this PR set out
  // to fix, reintroduced one layer down. classifyError assigns `upstream_server_error` to
  // every 5xx it sees, so the class is authoritative over the words in the message.
  test("generic upstream_server_error with client-sounding text stays a transient server failure", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.failed", {
        response: {
          status: "failed",
          error: {
            type: "server_error",
            code: "upstream_server_error",
            message: "upstream stream produced malformed tool call arguments",
          },
        },
      }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)!.data).toEqual({
      type: "error",
      error: {
        type: "overloaded_error",
        message: "The provider failed to complete the request.",
      },
    });
  });

  test("internal reader exception stays api_error (not promoted to overloaded)", async () => {
    const boom = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse("response.created", { response: {} })));
      },
      pull() {
        throw new Error("proxy-internal read failure");
      },
    });
    const events = await collectEvents(responsesSseToAnthropicSse(boom, "m"));
    expect(events.at(-1)!.data).toMatchObject({ type: "error", error: { type: "api_error", message: "The proxy could not reach or read the provider." } });
  });

  test("incomplete(content_filter) -> refusal stop_reason", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_text.delta", { delta: "I can" }),
      sse("response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: { input_tokens: 5, output_tokens: 2 } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.find(e => e.name === "message_delta")!.data.delta.stop_reason).toBe("refusal");
    expect(events.at(-1)!.name).toBe("message_stop");
  });

  test("retryable or unknown incomplete becomes overloaded_error, never end_turn", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_text.delta", { delta: "partial" }),
      sse("response.incomplete", {
        response: {
          status: "incomplete",
          incomplete_details: {
            reason: "empty_kiro_fallback",
            message: "Kiro produced no final answer on its bounded completion retry",
            retryable: true,
          },
        },
      }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.some(event => event.name === "message_delta" || event.name === "message_stop")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      name: "error",
      data: {
        type: "error",
        error: {
          type: "overloaded_error",
          message: "The provider stream ended before the request completed.",
        },
      },
    });

    const json = responsesJsonToAnthropicMessage({
      status: "incomplete",
      incomplete_details: { reason: "reasoning_only_kiro_fallback", retryable: true },
      output: [],
    }, "m");
    expect(json).toEqual({
      type: "error",
      error: {
        type: "overloaded_error",
        message: "The provider stream ended before the request completed.",
      },
    });
  });

  test("completed end_turn:false without a client tool becomes overloaded_error", async () => {
    const upstream = sse("response.created", { response: {} })
      + sse("response.completed", { response: { status: "completed", end_turn: false } });
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.at(-1)).toMatchObject({ name: "error", data: { error: { type: "overloaded_error" } } });
  });

  test("idle keepalive pings flow after semantic output during upstream silence", async () => {
    // response.created is transport-only and must not start Anthropic framing because the
    // next semantic frame could still be an initial error. Once real output starts the
    // Anthropic message, periodic pings keep an otherwise idle connection alive.
    const PING_INTERVAL_MS = 25;
    const SILENCE_MS = 300;
    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(sse("response.created", { response: {} })));
        controller.enqueue(encoder.encode(sse("response.output_text.delta", { delta: "x" })));
        await new Promise(r => setTimeout(r, SILENCE_MS));
        controller.enqueue(encoder.encode(sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })));
        controller.close();
      },
    });
    const events = await collectEvents(responsesSseToAnthropicSse(upstream, "m", { pingIntervalMs: PING_INTERVAL_MS }));
    const pings = events.filter(e => e.name === "ping").length;
    expect(pings).toBeGreaterThanOrEqual(3); // startup ping + >=2 idle pings after semantic start
    expect(events.at(-1)!.name).toBe("message_stop");
  });

  test("idle keepalive pings flow before the first semantic output", async () => {
    const PING_INTERVAL_MS = 25;
    const SILENCE_MS = 300;
    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(sse("response.created", { response: {} })));
        await new Promise(r => setTimeout(r, SILENCE_MS));
        controller.enqueue(encoder.encode(sse("response.output_text.delta", { delta: "x" })));
        controller.enqueue(encoder.encode(sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })));
        controller.close();
      },
    });
    const events = await collectEvents(responsesSseToAnthropicSse(upstream, "m", { pingIntervalMs: PING_INTERVAL_MS }));
    const messageStartIndex = events.findIndex(event => event.name === "message_start");
    expect(messageStartIndex).toBeGreaterThanOrEqual(2);
    expect(events.slice(0, messageStartIndex).every(event => event.name === "ping")).toBe(true);
    expect(events.at(-1)!.name).toBe("message_stop");
  });

  test("unread pre-output keepalives preserve budget for semantic output", async () => {
    const HEARTBEAT_COUNT = 100;
    const MAX_BUFFERED_PINGS = 10;
    const UNREAD_MS = 100;
    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(sse("response.created", { response: {} })));
        for (let index = 0; index < HEARTBEAT_COUNT; index++) {
          controller.enqueue(encoder.encode(sse("response.heartbeat", {})));
        }
        await new Promise(r => setTimeout(r, UNREAD_MS));
        controller.enqueue(encoder.encode(sse("response.output_text.delta", { delta: "x" })));
        controller.enqueue(encoder.encode(sse("response.completed", { response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })));
        controller.close();
      },
    });
    const budget = createTestTranslatorBudget({ maxTurnBytes: 2 * 1024 });
    const output = responsesSseToAnthropicSse(upstream, "m", { pingIntervalMs: 1, translatorBudget: budget });
    await new Promise(r => setTimeout(r, UNREAD_MS + 25));

    const events = await collectEvents(output);
    // The exact number admitted depends on the runtime's stream queue size. A generous
    // ceiling still catches either an unguarded heartbeat burst or the 1 ms timer.
    expect(events.filter(event => event.name === "ping").length).toBeLessThanOrEqual(MAX_BUFFERED_PINGS);
    expect(events.some(event => event.name === "error")).toBe(false);
    expect(events.at(-1)!.name).toBe("message_stop");
    const snapshot = budget.snapshot();
    expect(snapshot.overflows).toBe(0);
    expect(snapshot.highWaterBytes).toBeLessThan(2 * 1024);
  });

  test("no-output completed still emits a valid empty message", async () => {
    const upstream = sse("response.created", { response: {} }) + sse("response.completed", { response: { status: "completed" } });
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.map(e => e.name)).toEqual(["message_start", "ping", "message_delta", "message_stop"]);
    expect(events[2].data.delta.stop_reason).toBe("end_turn");
  });
});

describe("claude outbound non-stream + helpers", () => {
  test("responses JSON -> anthropic message", () => {
    const msg = responsesJsonToAnthropicMessage({
      status: "completed",
      output: [
        { type: "reasoning", id: "rs", summary: [{ type: "summary_text", text: "think" }] },
        { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
        { type: "function_call", id: "f", call_id: "toolu_1", name: "Read", arguments: "{\"a\":1}" },
      ],
      usage: { input_tokens: 10, output_tokens: 4 },
    }, "claude-ocx-x") as any;
    expect(msg.type).toBe("message");
    expect(msg.model).toBe("claude-ocx-x");
    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.content[0]).toMatchObject({ type: "thinking", thinking: "think" });
    expect(msg.content[1]).toEqual({ type: "text", text: "hi" });
    expect(msg.content[2]).toEqual({ type: "tool_use", id: "toolu_1", name: "Read", input: { a: 1 } });
    expect(msg.usage).toEqual({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  test("error taxonomy table", () => {
    expect(anthropicErrorType(400)).toBe("invalid_request_error");
    expect(anthropicErrorType(401)).toBe("authentication_error");
    expect(anthropicErrorType(402)).toBe("billing_error");
    expect(anthropicErrorType(403)).toBe("permission_error");
    expect(anthropicErrorType(404)).toBe("not_found_error");
    expect(anthropicErrorType(409)).toBe("conflict_error");
    expect(anthropicErrorType(413)).toBe("request_too_large");
    expect(anthropicErrorType(429)).toBe("rate_limit_error");
    expect(anthropicErrorType(504)).toBe("timeout_error");
    expect(anthropicErrorType(500)).toBe("api_error");
    expect(anthropicErrorType(502)).toBe("api_error");
    expect(anthropicErrorType(529)).toBe("overloaded_error");
    expect(anthropicErrorType(418)).toBe("invalid_request_error");
    expect(anthropicErrorBody(429, "slow down")).toEqual({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
  });

  test("usage mapping tolerates missing fields", () => {
    expect(anthropicUsage(undefined)).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    expect(anthropicUsage({ input_tokens: 7, output_tokens: 2 })).toEqual({ input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  test("a 1-hour cache write survives the Responses round trip as the cache_creation split", async () => {
    const { responsesUsage } = await import("../../src/bridge/internal");
    const wire = responsesUsage({
      inputTokens: 160, outputTokens: 10, cachedInputTokens: 40, cacheReadInputTokens: 40,
      cacheCreationInputTokens: 20, cacheCreation1hInputTokens: 15,
    });
    expect(anthropicUsage(wire)).toEqual({
      input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 20,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 15 },
    });
  });
});

describe("claude outbound web_search translation", () => {
  const wsItem = (over: Record<string, unknown> = {}) => ({
    type: "web_search_call", id: "ws_1", status: "completed",
    action: { type: "search", query: "latest bun release" },
    sources: [
      { url: "https://bun.sh/blog", title: "Bun Blog" },
      { url: "https://github.com/oven-sh/bun/releases" },
    ],
    ...over,
  });

  test("T1 single search -> server_tool_use + web_search_tool_result pair with usage count", async () => {
    const upstream = [
      sse("response.created", { response: { id: "r", status: "in_progress" } }),
      sse("response.output_item.added", { output_index: 0, item: { type: "web_search_call", id: "ws_1", status: "in_progress" } }),
      sse("response.output_item.done", { output_index: 0, item: wsItem() }),
      sse("response.output_item.added", { output_index: 1, item: { type: "message", id: "m1" } }),
      sse("response.output_text.delta", { item_id: "m1", output_index: 1, content_index: 0, delta: "answer" }),
      sse("response.output_item.done", { output_index: 1, item: { type: "message", id: "m1" } }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 9, output_tokens: 3 } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.map(e => e.name)).toEqual([
      "message_start", "ping",
      "content_block_start", "content_block_delta", "content_block_stop", // server_tool_use
      "content_block_start", "content_block_stop", // web_search_tool_result
      "content_block_start", "content_block_delta", "content_block_stop", // text
      "message_delta", "message_stop",
    ]);
    // server_tool_use start has no inline input; query arrives via input_json_delta.
    expect(events[2].data.content_block).toEqual({ type: "server_tool_use", id: "ws_1", name: "web_search" });
    expect(events[3].data.delta).toEqual({ type: "input_json_delta", partial_json: JSON.stringify({ query: "latest bun release" }) });
    const result = events[5].data.content_block;
    expect(result.type).toBe("web_search_tool_result");
    expect(result.tool_use_id).toBe("ws_1");
    expect(result.content).toEqual([
      { type: "web_search_result", title: "Bun Blog", url: "https://bun.sh/blog" },
      { type: "web_search_result", title: "", url: "https://github.com/oven-sh/bun/releases" },
    ]);
    const usage = events[10].data.usage;
    expect(usage.server_tool_use).toEqual({ web_search_requests: 1 });
    // stop_reason stays end_turn: server_tool_use is not a client tool call.
    expect(events[10].data.delta.stop_reason).toBe("end_turn");
  });

  test("T2 multi-search -> two pairs, usage 2, monotonic indexes", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_item.done", { output_index: 0, item: wsItem() }),
      sse("response.output_item.done", { output_index: 1, item: wsItem({ id: "ws_2", action: { type: "search", queries: ["a", "b"] }, sources: [] }) }),
      sse("response.completed", { response: { status: "completed", usage: {} } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    const starts = events.filter(e => e.name === "content_block_start");
    expect(starts.map(e => e.data.content_block.type)).toEqual([
      "server_tool_use", "web_search_tool_result", "server_tool_use", "web_search_tool_result",
    ]);
    const indexes = starts.map(e => e.data.index);
    expect(indexes).toEqual([0, 1, 2, 3]);
    // Batched queries keep the plural form in input.
    const secondDelta = events.filter(e => e.name === "content_block_delta")[1];
    expect(secondDelta.data.delta.partial_json).toBe(JSON.stringify({ queries: ["a", "b"] }));
    const msgDelta = events.find(e => e.name === "message_delta")!;
    expect(msgDelta.data.usage.server_tool_use).toEqual({ web_search_requests: 2 });
  });

  test("T3 failed search -> error-shaped content, NOT counted in usage", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_item.done", { output_index: 0, item: wsItem({ status: "failed", sources: undefined }) }),
      sse("response.completed", { response: { status: "completed", usage: {} } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    const result = events.filter(e => e.name === "content_block_start")[1].data.content_block;
    expect(result.content).toEqual({ type: "web_search_tool_result_error", error_code: "unavailable" });
    const msgDelta = events.find(e => e.name === "message_delta")!;
    expect(msgDelta.data.usage.server_tool_use).toBeUndefined();
  });

  test("T4 no sources -> empty hits array still emits the pair (search count registers)", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_item.done", { output_index: 0, item: wsItem({ sources: undefined }) }),
      sse("response.completed", { response: { status: "completed", usage: {} } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    const result = events.filter(e => e.name === "content_block_start")[1].data.content_block;
    expect(result.content).toEqual([]);
    expect(events.find(e => e.name === "message_delta")!.data.usage.server_tool_use).toEqual({ web_search_requests: 1 });
  });

  test("T5 JSON path: pair emitted, stop_reason preserved, failed not counted", () => {
    const msg = responsesJsonToAnthropicMessage({
      status: "completed",
      output: [
        wsItem(),
        wsItem({ id: "ws_9", status: "failed" }),
        { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      ],
      usage: { input_tokens: 5, output_tokens: 1 },
    }, "claude-ocx-x") as Record<string, any>;
    expect(msg.stop_reason).toBe("end_turn");
    expect(msg.content[0]).toEqual({ type: "server_tool_use", id: "ws_1", name: "web_search", input: { query: "latest bun release" } });
    expect(msg.content[1]).toMatchObject({ type: "web_search_tool_result", tool_use_id: "ws_1" });
    expect(msg.content[1].content).toHaveLength(2);
    expect(msg.content.map((c: Record<string, unknown>) => c.type)).toEqual([
      "server_tool_use", "web_search_tool_result", "server_tool_use", "web_search_tool_result", "text",
    ]);
    expect(msg.content[3]).toMatchObject({ type: "web_search_tool_result", tool_use_id: "ws_9" });
    expect(msg.content[3].content).toEqual({ type: "web_search_tool_result_error", error_code: "unavailable" });
    expect(msg.usage.server_tool_use).toEqual({ web_search_requests: 1 });
  });

  test("T6 regression: turn without web_search emits no server_tool_use and no usage field", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "m1" } }),
      sse("response.output_text.delta", { item_id: "m1", output_index: 0, content_index: 0, delta: "plain" }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1 } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    expect(events.some(e => e.name === "content_block_start" && e.data.content_block.type === "server_tool_use")).toBe(false);
    expect(events.find(e => e.name === "message_delta")!.data.usage.server_tool_use).toBeUndefined();
  });

  test("T7 collect path: server_tool_use input survives aggregation, usage passthrough", async () => {
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_item.done", { output_index: 0, item: wsItem() }),
      sse("response.output_text.delta", { item_id: "m1", output_index: 1, content_index: 0, delta: "hi" }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 4, output_tokens: 2 } } }),
    ].join("");
    const anthropicSse = responsesSseToAnthropicSse(streamFrom(upstream), "m");
    const msg = await collectAnthropicMessage(anthropicSse, "m") as Record<string, any>;
    expect(msg.content.map((c: Record<string, unknown>) => c.type)).toEqual(["server_tool_use", "web_search_tool_result", "text"]);
    expect(msg.content[0].input).toEqual({ query: "latest bun release" });
    expect(msg.content[1].tool_use_id).toBe("ws_1");
    expect(msg.usage.server_tool_use).toEqual({ web_search_requests: 1 });
  });
});

describe("sanitizeWebSearchInput (#381)", () => {
  test("omits empty allowed_domains and blocked_domains arrays", () => {
    expect(sanitizeWebSearchInput({
      query: "CLAUDE.md practices",
      allowed_domains: ["code.claude.com"],
      blocked_domains: [],
    })).toEqual({
      query: "CLAUDE.md practices",
      allowed_domains: ["code.claude.com"],
    });
    expect(sanitizeWebSearchInput({
      query: "community",
      allowed_domains: [],
      blocked_domains: ["example.com"],
    })).toEqual({
      query: "community",
      blocked_domains: ["example.com"],
    });
    expect(sanitizeWebSearchInput({
      query: "open",
      allowed_domains: [],
      blocked_domains: [],
    })).toEqual({ query: "open" });
  });

  test("keeps allowed_domains and drops blocked_domains when both are non-empty", () => {
    expect(sanitizeWebSearchInput({
      query: "docs",
      allowed_domains: ["code.claude.com"],
      blocked_domains: ["example.com"],
    })).toEqual({
      query: "docs",
      allowed_domains: ["code.claude.com"],
    });
  });

  test("JSON path sanitizes WebSearch function_call arguments", () => {
    const msg = responsesJsonToAnthropicMessage({
      status: "completed",
      output: [{
        type: "function_call",
        call_id: "toolu_ws",
        name: "WebSearch",
        arguments: JSON.stringify({
          query: "site:code.claude.com memory",
          allowed_domains: ["code.claude.com"],
          blocked_domains: [],
        }),
      }],
      usage: { input_tokens: 3, output_tokens: 1 },
    }, "claude-ocx-native--gpt-5.6-sol") as Record<string, any>;
    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.content[0]).toEqual({
      type: "tool_use",
      id: "toolu_ws",
      name: "WebSearch",
      input: {
        query: "site:code.claude.com memory",
        allowed_domains: ["code.claude.com"],
      },
    });
  });

  test("SSE path buffers WebSearch args and emits one sanitized input_json_delta", async () => {
    const args = JSON.stringify({
      query: "CLAUDE.md token cost",
      allowed_domains: [],
      blocked_domains: ["example.com"],
    });
    const upstream = [
      sse("response.created", { response: {} }),
      sse("response.output_item.added", {
        output_index: 0,
        item: { type: "function_call", id: "fc_ws", call_id: "toolu_ws", name: "WebSearch", arguments: "", status: "in_progress" },
      }),
      sse("response.function_call_arguments.delta", { item_id: "fc_ws", output_index: 0, delta: args.slice(0, 20) }),
      sse("response.function_call_arguments.delta", { item_id: "fc_ws", output_index: 0, delta: args.slice(20) }),
      sse("response.output_item.done", {
        output_index: 0,
        item: { type: "function_call", id: "fc_ws", call_id: "toolu_ws", name: "WebSearch", arguments: args },
      }),
      sse("response.completed", { response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1 } } }),
    ].join("");
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom(upstream), "m"));
    const deltas = events.filter(e => e.name === "content_block_delta" && e.data.delta?.type === "input_json_delta");
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0].data.delta.partial_json)).toEqual({
      query: "CLAUDE.md token cost",
      blocked_domains: ["example.com"],
    });
  });

  test("fragmented WebSearch args admit exact 2 MiB and reject one byte over", async () => {
    const prefix = "{\"query\":\"";
    const suffix = "\"}";
    const exactArgs = prefix
      + "x".repeat(TRANSLATOR_MAX_CALL_ARGUMENT_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix))
      + suffix;
    const exactSplit = Math.floor(exactArgs.length / 2);
    const exactBudget = createTestTranslatorBudget();
    const exactEvents = await collectEvents(responsesSseToAnthropicSse(streamFromChunks([
      sse("response.output_item.added", {
        item: { type: "function_call", id: "fc_exact", call_id: "toolu_exact", name: "WebSearch" },
      }),
      sse("response.function_call_arguments.delta", { item_id: "fc_exact", delta: exactArgs.slice(0, exactSplit) }),
      sse("response.function_call_arguments.delta", { item_id: "fc_exact", delta: exactArgs.slice(exactSplit) }),
      sse("response.output_item.done", {
        item: { type: "function_call", id: "fc_exact", call_id: "toolu_exact", name: "WebSearch" },
      }),
      sse("response.completed", { response: { status: "completed" } }),
    ]), "m", { translatorBudget: exactBudget }));
    const exactDelta = exactEvents.find(event => event.data.delta?.type === "input_json_delta");
    expect(JSON.parse(exactDelta!.data.delta.partial_json).query.length)
      .toBe(exactArgs.length - prefix.length - suffix.length);
    expect(exactEvents.at(-1)?.name).toBe("message_stop");
    expect(exactBudget.snapshot().activeCalls).toBe(0);

    const overArgs = exactArgs.slice(0, -suffix.length) + "z" + suffix;
    const overSplit = Math.floor(overArgs.length / 2);
    const overEvents = await collectEvents(responsesSseToAnthropicSse(streamFromChunks([
      sse("response.output_item.added", {
        item: { type: "function_call", id: "fc_over", call_id: "toolu_over", name: "WebSearch" },
      }),
      sse("response.function_call_arguments.delta", { item_id: "fc_over", delta: overArgs.slice(0, overSplit) }),
      sse("response.function_call_arguments.delta", { item_id: "fc_over", delta: overArgs.slice(overSplit) }),
    ]), "m"));
    expect(overEvents.at(-1)).toMatchObject({
      name: "error",
      data: { error: { type: "request_too_large", code: "translation_buffer_limit" } },
    });
  }, 60_000);

  test("redacted-only reasoning emits a standalone redacted_thinking block", async () => {
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom([
      sse("response.output_item.done", {
        item: { type: "reasoning", id: "rs_red", encrypted_content: encodeReasoningEnvelope({ red: ["opaque"] }) },
      }),
      sse("response.completed", { response: { status: "completed", usage: {} } }),
    ].join("")), "m"));
    expect(events.map(event => event.name)).toEqual([
      "message_start", "ping", "content_block_start", "content_block_stop", "message_delta", "message_stop",
    ]);
    expect(events[2].data.content_block).toEqual({ type: "redacted_thinking", data: "opaque" });
  });

  test("redacted reasoning closes an open text block before opening its opaque block", async () => {
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom([
      sse("response.output_text.delta", { delta: "text" }),
      sse("response.output_item.done", {
        item: { type: "reasoning", id: "rs_red", encrypted_content: encodeReasoningEnvelope({ red: ["opaque"] }) },
      }),
      sse("response.completed", { response: { status: "completed", usage: {} } }),
    ].join("")), "m"));
    expect(events.filter(event => event.name === "content_block_start" || event.name === "content_block_stop")
      .map(event => ({ name: event.name, index: event.data.index }))).toEqual([
      { name: "content_block_start", index: 0 },
      { name: "content_block_stop", index: 0 },
      { name: "content_block_start", index: 1 },
      { name: "content_block_stop", index: 1 },
    ]);
  });

  test("signature-only reasoning emits an empty thinking block with the genuine signature", async () => {
    const events = await collectEvents(responsesSseToAnthropicSse(streamFrom([
      sse("response.output_item.done", {
        item: { type: "reasoning", id: "rs_sig", encrypted_content: encodeReasoningEnvelope({ sig: "sig-only" }) },
      }),
      sse("response.completed", { response: { status: "completed", usage: {} } }),
    ].join("")), "m"));
    expect(events.map(event => event.name)).toEqual([
      "message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop",
      "message_delta", "message_stop",
    ]);
    expect(events[2].data.content_block).toEqual({ type: "thinking", thinking: "", signature: "" });
    expect(events[3].data.delta).toEqual({ type: "signature_delta", signature: "sig-only" });
  });
});

describe("deferred Claude thinking order", () => {
  const fixtures = [
    {
      name: "combined envelope with preceding multipart deltas",
      envelope: { sig: "signed-visible", red: ["opaque-1", "opaque-2"], txt: "hidden-only" },
      deltas: [
        sse("response.reasoning_summary_text.delta", { item_id: "rs", summary_index: 0, delta: "Fir" }),
        sse("response.reasoning_summary_text.delta", { item_id: "rs", summary_index: 0, delta: "st" }),
        sse("response.reasoning_summary_text.delta", { item_id: "rs", summary_index: 1, delta: "Second" }),
        sse("response.reasoning_text.delta", { item_id: "rs", content_index: 0, delta: "Third" }),
      ],
      summary: [{ text: "First" }, { text: "Second" }],
      content: [{ text: "Third" }],
      expected: [
        { type: "text", text: "prefix" },
        { type: "redacted_thinking", data: "opaque-1" },
        { type: "redacted_thinking", data: "opaque-2" },
        { type: "thinking", thinking: "First\n\nSecond\n\nThird", signature: "signed-visible" },
      ],
    },
    {
      name: "combined envelope without deltas keeps signed thinking empty",
      envelope: { sig: "signed-empty", red: ["opaque-1", "opaque-2"], txt: "hidden-only" },
      deltas: [], summary: [], content: [],
      expected: [
        { type: "text", text: "prefix" },
        { type: "redacted_thinking", data: "opaque-1" },
        { type: "redacted_thinking", data: "opaque-2" },
        { type: "thinking", thinking: "", signature: "signed-empty" },
      ],
    },
    {
      name: "signed-only envelope",
      envelope: { sig: "signed-only", txt: "hidden-only" },
      deltas: [], summary: [], content: [],
      expected: [
        { type: "text", text: "prefix" },
        { type: "thinking", thinking: "", signature: "signed-only" },
      ],
    },
    {
      name: "red-only envelope",
      envelope: { red: ["opaque-1", "opaque-2"], txt: "hidden-only" },
      deltas: [], summary: [], content: [],
      expected: [
        { type: "text", text: "prefix" },
        { type: "redacted_thinking", data: "opaque-1" },
        { type: "redacted_thinking", data: "opaque-2" },
      ],
    },
  ];

  for (const fixture of fixtures) {
    test(`${fixture.name}: JSON and collected SSE match literal content`, async () => {
      const item = {
        type: "reasoning", id: "rs", summary: fixture.summary, content: fixture.content,
        encrypted_content: encodeReasoningEnvelope(fixture.envelope),
      };
      const frames = [
        sse("response.output_text.delta", { delta: "prefix" }),
        ...fixture.deltas,
        sse("response.output_item.done", { item }),
        sse("response.completed", { response: { status: "completed" } }),
      ];
      const json = responsesJsonToAnthropicMessage({ status: "completed", output: [
        { type: "message", content: [{ type: "output_text", text: "prefix" }] }, item,
      ] }, "m");
      const message = await collectAnthropicMessage(
        responsesSseToAnthropicSse(streamFromChunks(frames), "m", { pingIntervalMs: 0 }), "m",
      );
      expect(json.content).toEqual(fixture.expected);
      expect(message.content).toEqual(fixture.expected);
      expect(JSON.stringify(message)).not.toContain("hidden-only");
      expect(message.stop_reason).toBe("end_turn");

      const events = await collectEvents(responsesSseToAnthropicSse(streamFromChunks(frames), "m", { pingIntervalMs: 0 }));
      let active: number | null = null;
      let next = 0;
      for (const event of events) {
        if (event.name === "content_block_start") {
          expect(active).toBeNull();
          expect(event.data.index).toBe(next);
          active = next++;
        } else if (event.name === "content_block_delta" || event.name === "content_block_stop") {
          expect(active).not.toBeNull();
          expect(event.data.index).toBe(active);
          if (event.name === "content_block_stop") active = null;
        }
      }
      expect(active).toBeNull();
      expect(next).toBe(fixture.expected.length);
      expect(events.at(-1)?.name).toBe("message_stop");
    });
  }

  for (const [deltaId, doneId, matching] of [
    ["a", "a", true], ["a", "b", false],
    [undefined, undefined, true], ["a", undefined, false], [undefined, "b", false],
  ] as const) {
    test(`done item boundary ${String(deltaId)} -> ${String(doneId)}`, async () => {
      const message = await collectAnthropicMessage(responsesSseToAnthropicSse(streamFromChunks([
        sse("response.reasoning_text.delta", { item_id: deltaId, delta: "A" }),
        sse("response.output_item.done", { item: {
          type: "reasoning", id: doneId,
          encrypted_content: encodeReasoningEnvelope({ sig: "done-signature", red: ["done-red"] }),
        } }),
        sse("response.completed", { response: { status: "completed" } }),
      ]), "m", { pingIntervalMs: 0 }), "m");
      expect(message.content).toEqual(matching ? [
        { type: "redacted_thinking", data: "done-red" },
        { type: "thinking", thinking: "A", signature: "done-signature" },
      ] : [
        { type: "thinking", thinking: "A", signature: "ocxr1:eyJ0eHQiOiJBIn0=" },
        { type: "redacted_thinking", data: "done-red" },
        { type: "thinking", thinking: "", signature: "done-signature" },
      ]);
    });
  }

  for (const [firstId, secondId] of [["a", "b"], ["a", undefined], [undefined, "b"]] as const) {
    test(`delta item boundary ${String(firstId)} -> ${String(secondId)} flushes first`, async () => {
      const message = await collectAnthropicMessage(responsesSseToAnthropicSse(streamFromChunks([
        sse("response.reasoning_text.delta", { item_id: firstId, delta: "A" }),
        sse("response.reasoning_text.delta", { item_id: secondId, delta: "B" }),
        sse("response.output_item.done", { item: {
          type: "reasoning", id: secondId,
          encrypted_content: encodeReasoningEnvelope({ sig: "second-signature", red: ["second-red"] }),
        } }),
        sse("response.completed", { response: { status: "completed" } }),
      ]), "m", { pingIntervalMs: 0 }), "m");
      expect(message.content).toEqual([
        { type: "thinking", thinking: "A", signature: "ocxr1:eyJ0eHQiOiJBIn0=" },
        { type: "redacted_thinking", data: "second-red" },
        { type: "thinking", thinking: "B", signature: "second-signature" },
      ]);
    });
  }

  test("separate red and signed items preserve their stream order", async () => {
    const items = [
      { type: "reasoning", id: "red", encrypted_content: encodeReasoningEnvelope({ red: ["first-red"] }) },
      { type: "reasoning", id: "signed", summary: [{ text: "A" }], encrypted_content: encodeReasoningEnvelope({ sig: "sig-A" }) },
      { type: "reasoning", id: "red-last", encrypted_content: encodeReasoningEnvelope({ red: ["last-red"] }) },
    ];
    const message = await collectAnthropicMessage(responsesSseToAnthropicSse(streamFromChunks([
      sse("response.output_item.done", { item: items[0] }),
      sse("response.reasoning_text.delta", { item_id: "signed", delta: "A" }),
      sse("response.output_item.done", { item: items[1] }),
      sse("response.output_item.done", { item: items[2] }),
      sse("response.completed", { response: { status: "completed" } }),
    ]), "m", { pingIntervalMs: 0 }), "m");
    const expected = [
      { type: "redacted_thinking", data: "first-red" },
      { type: "thinking", thinking: "A", signature: "sig-A" },
      { type: "redacted_thinking", data: "last-red" },
    ];
    expect(message.content).toEqual(expected);
    expect(responsesJsonToAnthropicMessage({ output: items }, "m").content).toEqual(expected);
  });

  for (const genuineSignature of [false, true]) {
    for (const buffered of [false, true]) {
      test(`near-limit valid thinking: ${genuineSignature ? "genuine" : "fallback"}, ${buffered ? "shared collector" : "stream"}`, async () => {
        // The live collector also retains the emitted content/signature, unlike
        // the stream-only near-limit control. Both use one budget throughout.
        // Shared encoding admission needs ~254 KiB for the 20 KiB fallback
        // including source and queued text; genuine signatures bypass encoding.
        const maxTurnBytes = (genuineSignature ? (buffered ? 128 : 70) : (buffered ? 320 : 280)) * 1024;
        const budget = createTestTranslatorBudget({ maxTurnBytes });
        const text = "x".repeat((genuineSignature ? 32 : 20) * 1024);
        const frames = Array.from({ length: text.length / 256 }, () => sse("response.reasoning_text.delta", {
          item_id: "rs_control", content_index: 0, delta: text.slice(0, 256),
        }));
        frames.push(sse("response.output_item.done", { item: {
          type: "reasoning", id: "rs_control",
          ...(genuineSignature ? { encrypted_content: encodeReasoningEnvelope({ sig: "control-signature", red: ["control-red"] }) } : {}),
        } }));
        frames.push(sse("response.completed", { response: { status: "completed" } }));
        const stream = responsesSseToAnthropicSse(streamFromChunks(frames), "m", {
          translatorBudget: budget, pingIntervalMs: 0,
        });
        if (buffered) {
          // Collect live with the exact translator budget; no capture/reset/new budget.
          const message = await collectAnthropicMessage(stream, "m", budget);
          expect(message.type).toBe("message");
          const content = message.content as Record<string, unknown>[];
          expect(content.map(block => block.type)).toEqual(genuineSignature
            ? ["redacted_thinking", "thinking"] : ["thinking"]);
          const thinking = content.at(-1)!;
          expect(thinking.thinking).toBe(text);
          if (genuineSignature) expect(thinking.signature).toBe("control-signature");
          else expect(decodeReasoningEnvelope(thinking.signature as string)?.txt).toBe(text);
          expect(message.stop_reason).toBe("end_turn");
        } else {
          const events = await collectEvents(stream);
          expect(events.filter(event => event.data.delta?.type === "thinking_delta")
            .map(event => event.data.delta.thinking).join("")).toBe(text);
          const signature = events.find(event => event.data.delta?.type === "signature_delta")?.data.delta.signature;
          if (genuineSignature) expect(signature).toBe("control-signature");
          else expect(decodeReasoningEnvelope(signature)?.txt).toBe(text);
          expect(events.at(-1)?.name).toBe("message_stop");
          expect(events.some(event => event.name === "error")).toBe(false);
        }
        expect(budget.snapshot().overflows).toBe(0);
        expect(budget.snapshot().highWaterBytes).toBeGreaterThan(60 * 1024);
        expect(budget.snapshot().highWaterBytes).toBeLessThanOrEqual(maxTurnBytes);
      });
    }
  }

  test("cancelling deferred thinking releases its buffer and cancels upstream", async () => {
    const budget = createTestTranslatorBudget();
    const text = "pending".repeat(1024);
    let signalConsumed!: () => void;
    const consumed = new Promise<void>(resolve => { signalConsumed = resolve; });
    let sent = false;
    let cancelReason: unknown;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          // A second read proves the first delta has passed through handleFrame.
          signalConsumed();
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode(sse("response.reasoning_text.delta", {
          item_id: "pending", delta: text,
        })));
      },
      cancel(reason) { cancelReason = reason; },
    }, { highWaterMark: 0 });
    const stream = responsesSseToAnthropicSse(upstream, "m", { translatorBudget: budget, pingIntervalMs: 0 });
    await consumed;
    expect(budget.snapshot().currentBytes).toBeGreaterThanOrEqual(text.length);
    await stream.cancel("client cancelled");
    expect(cancelReason).toBe("client cancelled");
    expect(budget.snapshot().currentBytes).toBe(0);
    expect(budget.snapshot().overflows).toBe(0);
  });

  test("thinking waits for closure while text and tool arguments remain incremental; late done stays late", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    const reader = responsesSseToAnthropicSse(upstream, "m", { pingIntervalMs: 0 }).getReader();
    const send = (name: string, data: Record<string, unknown>) => controller.enqueue(new TextEncoder().encode(sse(name, data)));
    const next = async () => {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      return JSON.parse(new TextDecoder().decode(value).split("\ndata: ")[1]!.trim()) as Record<string, unknown>;
    };
    try {
      send("response.reasoning_text.delta", { item_id: "early", delta: "A" });
      expect(await next()).toMatchObject({ type: "message_start" });
      expect(await next()).toEqual({ type: "ping" });
      // An explicit transport checkpoint proves no thinking start/index/text escaped.
      send("response.heartbeat", {});
      expect(await next()).toEqual({ type: "ping" });

      send("response.output_text.delta", { delta: "live-1" });
      expect(await next()).toMatchObject({ type: "content_block_start", index: 0, content_block: { type: "thinking" } });
      expect(await next()).toEqual({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "A" } });
      expect(await next()).toEqual({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "ocxr1:eyJ0eHQiOiJBIn0=" } });
      expect(await next()).toEqual({ type: "content_block_stop", index: 0 });
      expect(await next()).toMatchObject({ type: "content_block_start", index: 1, content_block: { type: "text" } });
      expect(await next()).toEqual({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "live-1" } });
      send("response.output_text.delta", { delta: "live-2" });
      expect(await next()).toEqual({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "live-2" } });

      send("response.output_item.added", { item: { type: "function_call", id: "fc", call_id: "call", name: "Read" } });
      expect(await next()).toEqual({ type: "content_block_stop", index: 1 });
      expect(await next()).toMatchObject({ type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "Read" } });
      for (const fragment of ['{"path":', '"/x"}']) {
        send("response.function_call_arguments.delta", { item_id: "fc", delta: fragment });
        expect(await next()).toEqual({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: fragment } });
      }
      send("response.output_item.done", { item: { type: "function_call", id: "fc" } });
      expect(await next()).toEqual({ type: "content_block_stop", index: 2 });

      send("response.output_item.done", { item: {
        type: "reasoning", id: "early", encrypted_content: encodeReasoningEnvelope({ sig: "late-sig", red: ["late-red"] }),
      } });
      expect(await next()).toEqual({ type: "content_block_start", index: 3, content_block: { type: "redacted_thinking", data: "late-red" } });
      expect(await next()).toEqual({ type: "content_block_stop", index: 3 });
      expect(await next()).toEqual({ type: "content_block_start", index: 4, content_block: { type: "thinking", thinking: "", signature: "" } });
      expect(await next()).toEqual({ type: "content_block_delta", index: 4, delta: { type: "signature_delta", signature: "late-sig" } });
      expect(await next()).toEqual({ type: "content_block_stop", index: 4 });
      send("response.completed", { response: { status: "completed" } });
      controller.close();
      expect(await next()).toMatchObject({ type: "message_delta", delta: { stop_reason: "tool_use" } });
      expect(await next()).toEqual({ type: "message_stop" });
      expect((await reader.read()).done).toBe(true);
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  });
});

describe("Messages ingress context errors", () => {
  let home: string;
  let previousHome: string | undefined;
  let isolated: IsolatedCodexHome;
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-messages-context-"));
    process.env.OPENCODEX_HOME = home;
    isolated = installIsolatedCodexHome("ocx-messages-context-codex-");
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    isolated.restore();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });

  const contextError = {
    type: "invalid_request_error", code: "context_length_exceeded", message: "Synthetic input context limit exceeded",
  };
  function failedSse(error: Record<string, unknown>): Response {
    const frame = { type: "response.failed", response: { status: "failed", error } };
    return new Response(`event: response.failed\ndata: ${JSON.stringify(frame)}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  async function withMessages(upstreamResponse: () => Response, stream: boolean, check: (response: Response, hits: () => number) => Promise<void>, canonical = false) {
    let hits = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { hits++; return upstreamResponse(); } });
    let server: ReturnType<typeof startServer> | undefined;
    try {
      let canonicalSends = 0;
      const config = { port: 0, hostname: "127.0.0.1", defaultProvider: "native", providers: {
        native: { adapter: "openai-responses", baseUrl: `${upstream.url.origin}/v1`, authMode: "forward", allowPrivateNetwork: true },
      } } as OcxConfig;
      if (canonical) {
        config.providers.native!.baseUrl = "https://chatgpt.com/backend-api/codex";
        // This fixture owns HTTP/SSE only; keep native WSS off the real service.
        redirectCanonicalCodexTo(upstream.url.toString());
        globalThis.fetch = ((input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === "https://chatgpt.com/backend-api/codex/responses") {
            canonicalSends++;
            return originalFetch(new URL("/v1/responses", upstream.url), init);
          }
          // A fixture must never make an unmocked external call.
          if (!url.startsWith("http://127.0.0.1:") && !url.startsWith("http://localhost:")) {
            throw new Error("unexpected external request in context fixture");
          }
          return originalFetch(input, init);
        }) as typeof fetch;
      }
      saveConfig(config);
      server = startServer(0);
      const response = await fetch(new URL("/v1/messages", server.url), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "native/gpt-test", stream, max_tokens: 32, messages: [{ role: "user", content: "synthetic input" }] }),
      });
      await check(response, () => hits);
      if (canonical) expect(canonicalSends).toBe(1);
    } finally {
      try { await server?.stop(true); }
      finally { await upstream.stop(true); }
    }
  }

  async function expectContext(response: Response, stream: boolean) {
    expect(response.headers.has("retry-after")).toBe(false);
    const text = await response.text();
    expect(text).not.toContain("private-413-marker");
    if (stream && response.headers.get("content-type")?.includes("text/event-stream")) {
      expect(response.status).toBe(200);
      const frames = text.split("\n\n").filter(frame => frame.includes("event: error"));
      expect(frames).toHaveLength(1);
      expect(text).not.toContain("event: message_start");
      expect(text).not.toContain("event: message_stop");
      const line = frames[0]!.split("\n").find(line => line.startsWith("data:"))!;
      expect(JSON.parse(line.slice(5))).toMatchObject({ type: "error", error: { type: "invalid_request_error", code: "context_length_exceeded" } });
    } else {
      expect(response.status, text).toBe(400);
      expect(JSON.parse(text)).toMatchObject({ type: "error", error: { type: "invalid_request_error", code: "context_length_exceeded" } });
    }
  }

  describe("Messages context failures preserve terminal semantics", () => {
    for (const stream of [false, true]) {
      test(`canonical native terminal reaches the Messages wire (stream=${stream})`, async () => {
        await withMessages(() => failedSse(contextError), stream, async (response, hits) => {
          await expectContext(response, stream);
          expect(hits()).toBe(1);
        }, true);
      });
      test(`classified terminal SSE stays terminal (stream=${stream})`, async () => {
        await withMessages(() => failedSse(contextError), stream, async (response, hits) => {
          await expectContext(response, stream);
          expect(hits()).toBe(1);
        });
      });
      test(`provider 413 becomes a safe context error (stream=${stream})`, async () => {
        await withMessages(() => Response.json({ message: "private-413-marker" }, { status: 413 }), stream, async (response, hits) => {
          await expectContext(response, stream);
          expect(hits()).toBe(1);
        });
      });
      test(`non-2xx context error preserves code and suppresses retry hint (stream=${stream})`, async () => {
        await withMessages(() => Response.json({ error: contextError }, { status: 400, headers: { "Retry-After": "7" } }), stream, async (response, hits) => {
          await expectContext(response, stream);
          expect(hits()).toBe(1);
        });
      });
      test(`failed Responses JSON retains context identity (stream=${stream})`, async () => {
        await withMessages(() => Response.json({ id: "resp_context", object: "response", status: "failed", error: contextError, output: [] }), stream, async (response, hits) => {
          await expectContext(response, stream);
          expect(hits()).toBe(1);
        });
      });
    }
    test("unknown collected failure remains 502 and does not gain context identity", async () => {
      await withMessages(() => failedSse({ type: "server_error", code: "upstream_server_error", message: "synthetic upstream failure" }), false, async (response, hits) => {
        expect(response.status).toBe(502);
        const body = await response.json();
        expect(body.error.type).toBe("overloaded_error");
        expect(body.error.code).toBeUndefined();
        expect(hits()).toBe(1);
      });
    });
  });
});
