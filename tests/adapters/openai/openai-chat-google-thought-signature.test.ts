import { describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../../src/adapters/openai-chat";
import { createTranslatorBudget } from "../../../src/lib/translator-budget";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

const REAL_SIG = "CiQBAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";

const GOOGLE_COMPAT_PROVIDER: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  apiKey: "AIza-test",
};

const NON_GOOGLE_PROVIDER: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "sk-test",
};

describe("openai-chat Gemini thought_signature multi-turn preservation (CLIProxyAPI 67303b0)", () => {
  test("extracts extra_content.google.thought_signature on streaming tool calls for Google OpenAI-compat hosts", async () => {
    const adapter = createOpenAIChatAdapter(GOOGLE_COMPAT_PROVIDER);
    const sse = [
      `data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_g1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Seoul"}' },
              extra_content: { google: { thought_signature: REAL_SIG } },
            }],
          },
          finish_reason: "tool_calls",
        }],
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const res = new Response(sse, { headers: { "content-type": "text/event-stream" } });
    const budget = createTranslatorBudget();
    const events: AdapterEvent[] = [];
    for await (const ev of adapter.parseStream(res, budget)) {
      events.push(ev);
    }
    const start = events.find(e => e.type === "tool_call_start");
    expect(start).toBeDefined();
    expect(start?.type === "tool_call_start" && start.providerMetadata?.google?.thoughtSignature).toBe(REAL_SIG);
    expect(budget.snapshot().highWaterBytes).toBeGreaterThanOrEqual(Buffer.byteLength(REAL_SIG));
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("extracts extra_content.google.thought_signature on buffered tool calls for Google OpenAI-compat hosts", async () => {
    const adapter = createOpenAIChatAdapter(GOOGLE_COMPAT_PROVIDER);
    const res = Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_g2",
            type: "function",
            function: { name: "lookup", arguments: '{"q":"docs"}' },
            extra_content: { google: { thought_signature: REAL_SIG } },
          }],
        },
        finish_reason: "tool_calls",
      }],
    });
    const events = await adapter.parseResponse(res, createTranslatorBudget());
    const start = events.find(e => e.type === "tool_call_start");
    expect(start).toBeDefined();
    expect(start?.type === "tool_call_start" && start.providerMetadata?.google?.thoughtSignature).toBe(REAL_SIG);
  });

  test("replays extra_content.google.thought_signature on outbound tool_calls ONLY for Google OpenAI-compat hosts", async () => {
    const parsed: OcxParsedRequest = {
      modelId: "gemini-3.1-pro",
      stream: true,
      context: {
        messages: [
          { role: "user", content: "Check weather" },
          {
            role: "assistant",
            content: [{
              type: "toolCall",
              id: "call_g1",
              name: "get_weather",
              arguments: { city: "Seoul" },
              providerMetadata: { google: { thoughtSignature: REAL_SIG } },
            }],
          },
          { role: "toolResult", toolCallId: "call_g1", toolName: "get_weather", content: "22C" },
        ],
      },
      options: {},
    };

    const googleReq = await createOpenAIChatAdapter(GOOGLE_COMPAT_PROVIDER).buildRequest(parsed, GOOGLE_COMPAT_PROVIDER);
    const googleBody = JSON.parse(googleReq.body!) as { messages: Array<{ role: string; tool_calls?: Array<Record<string, unknown>> }> };
    const googleCall = googleBody.messages.find(m => m.role === "assistant")?.tool_calls?.[0];
    expect(googleCall?.extra_content).toEqual({ google: { thought_signature: REAL_SIG } });

    // Vertex multi-region REP hosts are also first-party Google OpenAI-compat hosts
    const vertexRepProvider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://aiplatform.us.rep.googleapis.com/v1beta1/endpoints/openapi",
      apiKey: "vertex-key",
    };
    const repReq = await createOpenAIChatAdapter(vertexRepProvider).buildRequest(parsed, vertexRepProvider);
    const repBody = JSON.parse(repReq.body!) as { messages: Array<{ role: string; tool_calls?: Array<Record<string, unknown>> }> };
    expect(repBody.messages.find(m => m.role === "assistant")?.tool_calls?.[0]?.extra_content).toEqual({
      google: { thought_signature: REAL_SIG },
    });

    // Non-Google OpenAI-compat hosts must NEVER receive Google thought signatures
    const otherReq = await createOpenAIChatAdapter(NON_GOOGLE_PROVIDER).buildRequest(parsed, NON_GOOGLE_PROVIDER);
    const otherBody = JSON.parse(otherReq.body!) as { messages: Array<{ role: string; tool_calls?: Array<Record<string, unknown>> }> };
    const otherCall = otherBody.messages.find(m => m.role === "assistant")?.tool_calls?.[0];
    expect(otherCall?.extra_content).toBeUndefined();
  });
});
