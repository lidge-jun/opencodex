import { expect, test } from "bun:test";
import {
  collectChatCompletion,
  responsesSseToChatCompletionsSse,
} from "../../src/chat/outbound";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

function dataOnly(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function named(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

const DONE = "data: [DONE]\n\n";

async function translate(frames: string[]): Promise<string> {
  const budget = createTestTranslatorBudget();
  const encoder = new TextEncoder();
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(responsesSseToChatCompletionsSse(upstream, "mock/test-model", {
    translatorBudget: budget,
  })).text();
}

test("chat translator infers event names for data-only Responses frames", async () => {
  const raw = await translate([
    dataOnly({ type: "response.created", response: { id: "resp_data_only", status: "in_progress" } }),
    dataOnly({ type: "response.output_text.delta", delta: "data-only stream" }),
    dataOnly({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 8, output_tokens: 2 } } }),
    DONE,
  ]);
  expect(raw).toContain('"role":"assistant"');
  expect(raw).toContain('"content":"data-only stream"');
  expect(raw).toContain('"finish_reason":"stop"');
  expect(raw).toContain("data: [DONE]");
  expect(raw).not.toContain('"error"');
});

test("explicit and data-only Responses frames can interleave", async () => {
  const raw = await translate([
    named("response.created", { response: { id: "resp_mixed", status: "in_progress" } }),
    dataOnly({ type: "response.output_text.delta", delta: "mixed " }),
    named("response.output_text.delta", { type: "response.output_text.delta", delta: "stream" }),
    named("response.completed", { response: { status: "completed", usage: { input_tokens: 8, output_tokens: 2 } } }),
    DONE,
  ]);
  expect(raw).toContain('"content":"mixed "');
  expect(raw).toContain('"content":"stream"');
  expect(raw).toContain('"finish_reason":"stop"');
  expect(raw).toContain("data: [DONE]");
});

test("data-only Responses frames survive non-streaming chat aggregation", async () => {
  const budget = createTestTranslatorBudget();
  const encoder = new TextEncoder();
  const stream = responsesSseToChatCompletionsSse(new ReadableStream({
    start(controller) {
      for (const frame of [
        dataOnly({ type: "response.output_text.delta", delta: "data-only message" }),
        dataOnly({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3 } } }),
        DONE,
      ]) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  }), "mock/test-model", { translatorBudget: budget });
  await expect(collectChatCompletion(stream, "mock/test-model", budget)).resolves.toMatchObject({
    object: "chat.completion",
    model: "mock/test-model",
    choices: [{ message: { role: "assistant", content: "data-only message" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 3 },
  });
});

test("explicit event names override payload types and untyped data-only frames stay ignored", async () => {
  const raw = await translate([
    dataOnly({ delta: "must stay ignored" }),
    named("response.output_text.delta", { type: "response.ignored", delta: "visible" }),
    named("response.completed", {
      type: "response.output_text.delta",
      delta: "must not override the explicit terminal event",
      response: { status: "completed", usage: { input_tokens: 8, output_tokens: 2 } },
    }),
    DONE,
  ]);
  expect(raw).toContain('"content":"visible"');
  expect(raw).not.toContain("must stay ignored");
  expect(raw).not.toContain("must not override");
  expect(raw).toContain('"finish_reason":"stop"');
  expect(raw).toContain("data: [DONE]");
});

test("data-only [DONE] without a terminal Responses frame fails closed", async () => {
  const raw = await translate([
    dataOnly({ type: "response.created", response: { id: "resp_partial", status: "in_progress" } }),
    dataOnly({ type: "response.output_text.delta", delta: "partial" }),
    DONE,
  ]);
  expect(raw).toContain('"content":"partial"');
  expect(raw).toContain("upstream stream ended before a terminal frame (truncated response)");
  expect(raw).not.toContain("data: [DONE]");
});

test("a data-only terminal without its response object does not complete the chat stream", async () => {
  const raw = await translate([
    dataOnly({ type: "response.output_text.delta", delta: "partial" }),
    dataOnly({ type: "response.completed" }),
    DONE,
  ]);
  expect(raw).toContain('"content":"partial"');
  expect(raw).not.toContain('"finish_reason":"stop"');
  expect(raw).toContain("upstream stream ended before a terminal frame (truncated response)");
  expect(raw).not.toContain("data: [DONE]");
});
