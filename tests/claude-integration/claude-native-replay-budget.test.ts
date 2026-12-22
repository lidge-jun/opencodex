import { expect, mock, test } from "bun:test";
import type { OcxConfig } from "../../src/types";
import { encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";

let dispatches = 0;
mock.module("../../src/server/responses", () => ({
  handleResponses: async () => {
    dispatches++;
    return Response.json({ id: "resp_fixture", object: "response", status: "completed", output: [
      { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] },
    ], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  },
}));
const { handleClaudeMessages } = await import("../../src/server/claude-messages");
const model = "fixture/model";
const config = { port: 0, defaultProvider: "fixture", claudeCode: { nativePassthrough: false },
  providers: { fixture: { adapter: "openai-responses", baseUrl: "https://offline.invalid/v1", apiKey: "synthetic" } },
} as OcxConfig;

async function send(count: number) {
  const content = Array.from({ length: count }, (_, i) => ({ type: "thinking", thinking: "",
    signature: encodeReasoningEnvelope({ nat: { enc: String(i).padStart(3874, "e"), model,
      tag: "synthetic-unverified-tag", id: `rs_synthetic_${i}` } }),
  }));
  const before = dispatches;
  const response = await handleClaudeMessages(new Request("http://offline.invalid/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16, stream: false,
      messages: [{ role: "assistant", content }, { role: "user", content: "continue" }] }),
  }), config, {});
  return { response, payload: await response.json() as { error?: { type?: string; code?: string; message?: string } }, dispatched: dispatches - before };
}

test("native replay is charged once and an oversized replay has actionable guidance", async () => {
  const fits = await send(2132);
  expect(fits.response.status).toBe(200);
  expect(fits.dispatched).toBe(1);
  const exceeds = await send(9000);
  expect(exceeds.response.status).toBe(413);
  expect(exceeds.dispatched).toBe(0);
  expect(exceeds.payload.error).toMatchObject({ type: "request_too_large", code: "translation_buffer_limit" });
  expect(exceeds.payload.error?.message).toContain("native reasoning");
  expect(exceeds.payload.error?.message).toContain("switch to another model with /model, then run /compact");
}, 60000);

test("an oversized request without native replay keeps the generic message", async () => {
  const before = dispatches;
  const response = await handleClaudeMessages(new Request("http://offline.invalid/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16, stream: false,
      messages: [{ role: "user", content: "x".repeat(33 * 1024 * 1024) }] }),
  }), config, {});
  const payload = await response.json() as { error?: { type?: string; code?: string; message?: string } };
  expect(response.status).toBe(413);
  expect(dispatches - before).toBe(0);
  expect(payload.error).toMatchObject({ type: "request_too_large", code: "translation_buffer_limit",
    message: "request translation buffer exceeded the safe limit" });
}, 60000);

test("a tool schema made of many tiny containers is refused before it is copied", async () => {
  const before = dispatches;
  const schema = async (count: number) => handleClaudeMessages(new Request("http://offline.invalid/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16, stream: false, messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "tool", input_schema: { type: "object", examples: Array.from({ length: count }, () => []) } }] }),
  }), config, {});
  expect((await schema(1_000)).status).toBe(200);
  expect(dispatches - before).toBe(1);
  expect((await schema(1_000_000)).status).toBe(413);
  expect(dispatches - before).toBe(1);
}, 60000);
