import { describe, expect, spyOn, test } from "bun:test";
import { buildOpenAIChatPassthroughRequest } from "../../../src/adapters/openai-chat/passthrough";
import { chatToolCallingDisabled, rawChatToolChoiceRequiresTool } from "../../../src/adapters/openai-chat/tool-calling";
import { handleResponses } from "../../../src/server/responses/core";
import { handleChatCompletions } from "../../../src/server/chat-completions";
import { resetProviderRequestPacingForTest } from "../../../src/providers/request-pacing";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";
import * as destinationPolicy from "../../../src/lib/destination-policy";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";

// #9556: a Chat model served without a tool-call parser refuses any request that offers tools, so a
// client that always advertises optional tools cannot ask it a plain question.
const CHAT_ONLY = "NIA/qwen4-35b-a3b";
const nia = (): OcxProviderConfig => ({
  adapter: "openai-chat", baseUrl: "https://nia.example/v1", apiKey: "test-nia-key",
  modelCapabilities: { [CHAT_ONLY]: { toolCalling: false } },
});
const lookup = { type: "function", function: { name: "lookup_code", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } };
const chatBody = (extra: Record<string, unknown> = {}) =>
  ({ model: CHAT_ONLY, messages: [{ role: "user", content: "What is 19+23?" }], tools: [lookup], ...extra });
const responsesTool = { type: "function", name: "lookup_code", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false } };
const sse = (text: string) => [
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  "data: [DONE]\n\n",
].join("");

async function withUpstream<T>(run: (sent: Array<Record<string, unknown>>) => Promise<T>): Promise<T> {
  const restoreFetch = globalThis.fetch;
  const releaseSpend = acquireOwnedSpendHome();
  const resolved = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
  const sent: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url) !== "https://nia.example/v1/chat/completions") throw new Error(`unexpected upstream ${String(url)}`);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    if (body.stream === true) return new Response(sse("42"), { headers: { "content-type": "text/event-stream" } });
    return Response.json({ id: "c1", object: "chat.completion", model: CHAT_ONLY,
      choices: [{ index: 0, message: { role: "assistant", content: "42" }, finish_reason: "stop" }] });
  }) as typeof fetch;
  try { return await run(sent); }
  finally { globalThis.fetch = restoreFetch; resolved.mockRestore(); resetProviderRequestPacingForTest(); releaseSpend(); }
}

const config = () => ({ providers: { NIA: nia() } }) as unknown as OcxConfig;

describe("chat-only models (#9556)", () => {
  test("only the declared model is chat-only, matched like the other Chat axes", () => {
    expect(chatToolCallingDisabled(nia(), CHAT_ONLY)).toBe(true);
    expect(chatToolCallingDisabled(nia(), "nia/QWEN4-35B-A3B")).toBe(true);
    expect(chatToolCallingDisabled(nia(), "deepseek-v4-flash")).toBe(false);
    expect(chatToolCallingDisabled({ ...nia(), modelCapabilities: { [CHAT_ONLY]: { toolCalling: true } } }, CHAT_ONLY)).toBe(false);
    expect(chatToolCallingDisabled({ ...nia(), modelCapabilities: undefined }, CHAT_ONLY)).toBe(false);
  });

  test("a raw Chat tool_choice obliges a tool call only when required, named or required allowed_tools", () => {
    for (const choice of ["required", { type: "function", function: { name: "lookup_code" } }, { type: "custom", custom: { name: "x" } },
      { type: "allowed_tools", allowed_tools: { mode: "required", tools: [] } }]) expect(rawChatToolChoiceRequiresTool(choice)).toBe(true);
    for (const choice of [undefined, "auto", "none", { type: "allowed_tools", allowed_tools: { mode: "auto", tools: [] } }, "bogus"])
      expect(rawChatToolChoiceRequiresTool(choice)).toBe(false);
  });

  test("native Chat sends no tool fields for the chat-only model and keeps them for the provider's other models", () => {
    for (const toolChoice of [undefined, "auto", "none"]) {
      const body = JSON.parse(buildOpenAIChatPassthroughRequest(nia(), chatBody({ tool_choice: toolChoice, parallel_tool_calls: false }), CHAT_ONLY, false).body);
      expect(body.tools).toBeUndefined();
      expect(body.tool_choice).toBeUndefined();
      expect(body.parallel_tool_calls).toBeUndefined();
      expect(body.messages).toEqual([{ role: "user", content: "What is 19+23?" }]);
    }
    const other = JSON.parse(buildOpenAIChatPassthroughRequest(nia(), { ...chatBody({ tool_choice: "auto" }), model: "deepseek-v4-flash" }, "deepseek-v4-flash", false).body);
    expect(other.tools).toEqual([lookup]);
    expect(other.tool_choice).toBe("auto");
  });

  test("native Chat refuses a mandatory tool choice for the chat-only model before sending", () => {
    for (const toolChoice of ["required", { type: "function", function: { name: "lookup_code" } }])
      expect(() => buildOpenAIChatPassthroughRequest(nia(), chatBody({ tool_choice: toolChoice }), CHAT_ONLY, false))
        .toThrow(`Model "${CHAT_ONLY}" is configured as chat-only`);
  });

  test("POST /v1/chat/completions with optional tools gets the answer, and a required choice gets a 400 without a send", async () => {
    await withUpstream(async sent => {
      const ok = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ ...chatBody(), model: `NIA/${CHAT_ONLY}`, stream: false }) }),
        config(), { model: "", provider: "" });
      expect(ok.status).toBe(200);
      expect(JSON.stringify(await ok.json())).toContain("42");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.tools).toBeUndefined();
      expect(sent[0]!.tool_choice).toBeUndefined();
      const refused = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ ...chatBody({ tool_choice: "required" }), model: `NIA/${CHAT_ONLY}`, stream: false }) }),
        config(), { model: "", provider: "" });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("chat-only");
      expect(sent).toHaveLength(1);
    });
  });

  test("POST /v1/responses streaming with an optional tool completes with text; required is refused without a send", async () => {
    await withUpstream(async sent => {
      const ok = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `NIA/${CHAT_ONLY}`, input: "What is 19+23?", stream: true, tools: [responsesTool], tool_choice: "auto" }) }),
        config(), { model: "", provider: "" });
      const events = await ok.text();
      expect(ok.status).toBe(200);
      expect(events).toContain("response.completed");
      expect(events).toContain("42");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.tools).toBeUndefined();
      expect(sent[0]!.tool_choice).toBeUndefined();
      const refused = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `NIA/${CHAT_ONLY}`, input: "What is 19+23?", stream: false, tools: [responsesTool], tool_choice: "required" }) }),
        config(), { model: "", provider: "" });
      expect(refused.status).toBe(400);
      const refusal = await refused.text();
      expect(refusal).toContain(CHAT_ONLY);
      expect(refusal).toContain("is configured as chat-only");
      expect(sent).toHaveLength(1);
    });
  });

  test("the provider's other models still receive the translated tool catalog", async () => {
    await withUpstream(async sent => {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "NIA/deepseek-v4-flash", input: "Look up ABC.", stream: true, tools: [responsesTool], tool_choice: "auto" }) }),
        config(), { model: "", provider: "" });
      await response.text();
      expect(sent).toHaveLength(1);
      expect((sent[0]!.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name)).toEqual(["lookup_code"]);
    });
  });
});
