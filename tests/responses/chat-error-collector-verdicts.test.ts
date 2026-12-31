import { expect, spyOn, test } from "bun:test";
import { createCommandCodeAdapter } from "../../src/adapters/command-code";
import { buildResponseJSON } from "../../src/bridge";
import { foldAnthropicMessage } from "../../src/protocols/encoders/messages";
import { chatCompletionsErrorBody, chatCompletionsFailedResponse, chatCompletionsStreamErrorPayload, ownedChatErrorResponse, collectChatCompletion, responsesSseToChatCompletionsSse, ChatCompletionsStreamError } from "../../src/chat/outbound";
import { nativeChatSse } from "../../src/server/chat-native-sse";
import { collectChatCompletionResponse, encodeChatCompletionSse } from "../../src/protocols/encoders/chat";
import { CLIENT_ERROR_CONTRACTS, rememberProxyErrorMessage } from "../../src/lib/client-error-body";
import { deliverClientEncodedResponse } from "../../src/server/inference/client-encoder-delivery";
import type { FailureVerdictSink } from "../../src/chat/failure-verdict";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import type { AdapterEvent } from "../../src/types";
const KEY = "zq7Vb2LmN4pX9tR1sK8wD3fH6jY0cA5e";
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
async function verdict(stream: ReadableStream<Uint8Array>, sink?: FailureVerdictSink) {
  try { await collectChatCompletion(stream, "fixture", createTestTranslatorBudget(), sink); }
  catch (error) { expect(error).toBeInstanceOf(ChatCompletionsStreamError); const e = error as ChatCompletionsStreamError; return { status: e.status, type: e.type, code: e.code, message: e.message }; }
  throw new Error("Expected a terminal error frame");
}
const fixtures = [
  { message: `invalid api key ${KEY}`, status: 401, type: "authentication_error", code: "invalid_api_key" },
  { message: `model not found ${KEY}`, status: 404, type: "invalid_request_error", code: "invalid_request_error" },
  { message: `rate limit ${KEY}`, status: 429, type: "rate_limit_error", code: "rate_limit_exceeded" },
  { message: `quota exhausted ${KEY}`, status: 400, type: "insufficient_quota", code: "insufficient_quota" },
  { message: `cyber policy ${KEY}`, status: 400, type: "invalid_request_error", code: "cyber_policy" },
  { message: `invalid prompt ${KEY}`, status: 400, type: "invalid_request_error", code: "invalid_prompt" },
  { message: `transport failure ${KEY}`, status: 502, type: "server_error", code: "upstream_server_error" },
];
for (const fixture of fixtures) for (const producer of ["native", "translated", "direct", "delivery"] as const) test(`legacy collector verdict ${producer} ${fixture.code}`, async () => {
  const legacyPayload = chatCompletionsErrorBody(fixture.status, fixture.message, fixture.type, fixture.code);
  const expected = await verdict(new Response(frame(legacyPayload)).body!);
  expect(expected.type).toBe(fixture.type); expect(expected.code).toBe(fixture.code);
  const event: AdapterEvent = { type: "error", message: fixture.message, status: fixture.status, errorType: fixture.type, code: fixture.code };
  const events = async function* () { yield event; };
  if (producer === "delivery") {
    const response = await deliverClientEncodedResponse({ encoder: { protocol: "chat", model: "fixture", stream: false }, events: events(), logCtx: { provider: "fixture", model: "fixture" }, translatorBudget: createTestTranslatorBudget(), responseModelId: "fixture", adapterName: "openai-chat", fold: {}, stopUpstream() {}, onStreamDone() {}, onCompletedResponse() {}, bindUsage() {} });
    expect(response.status).toBe(expected.status);
    const body = await response.json(); expect(body.error.type).toBe(expected.type); expect(body.error.code).toBe(expected.code);
    expect(JSON.stringify(body)).not.toContain(KEY);
    return;
  }
  const sink: FailureVerdictSink = {};
  const budget = createTestTranslatorBudget();
  const stream = producer === "native" ? nativeChatSse(new Response(frame({ error: { ...fixture } })).body!, { requestedModel: "fixture", translatorBudget: budget, signal: new AbortController().signal, failureVerdictSink: sink, onUsage() {} })
    : producer === "translated" ? responsesSseToChatCompletionsSse(new Response(`event: response.failed\n${frame({ type: "response.failed", response: { status: "failed", error: fixture } })}`).body!, "fixture", { translatorBudget: budget, failureVerdictSink: sink })
    : encodeChatCompletionSse(events(), { model: "fixture", translatorBudget: budget, failureVerdictSink: sink });
  const [collected, wire] = stream.tee();
  const actual = await verdict(collected, sink);
  expect(actual).toEqual(expected);
  const text = await new Response(wire).text();
  const error = JSON.parse(text.split("\n").find(line => line.startsWith("data: {") && line.includes('"error"'))!.slice(6)).error;
  expect(error.type).toBe(expected.type); expect(error.code).toBe(expected.code);
  expect(text).not.toContain(KEY);
});
for (const producer of ["translated", "direct"]) test(`incomplete ${producer} retains the original collector verdict`, async () => {
  const sink: FailureVerdictSink = {};
  const budget = createTestTranslatorBudget();
  const message = `invalid api key ${KEY}`;
  const expected = await verdict(new Response(frame(chatCompletionsErrorBody(401, message, "authentication_error", "invalid_api_key"))).body!);
  const stream = producer === "translated" ? responsesSseToChatCompletionsSse(new Response(`event: response.incomplete\n${frame({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "adapter_eof", message } } })}`).body!, "fixture", { translatorBudget: budget, failureVerdictSink: sink })
    : encodeChatCompletionSse((async function* () { yield { type: "incomplete", reason: "adapter_eof", message } as AdapterEvent; })(), { model: "fixture", translatorBudget: budget, failureVerdictSink: sink });
  expect(await verdict(stream, sink)).toEqual(expected);
});

for (const producer of ["native", "translated", "direct"]) test(`suppressed error frame ${producer} does not convert EOF to failure`, async () => {
  const sink: FailureVerdictSink = {};
  const budget = createTestTranslatorBudget();
  const error = fixtures[0]!;
  const nativeBody = new Response(frame({ error })).body!;
  const translatedBody = new Response(`event: response.failed\n${frame({ type: "response.failed", response: { status: "failed", error } })}`).body!;
  const original = TextEncoder.prototype.encode;
  const encoding = spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, input?: string) {
    if (input?.startsWith("data:") && input.includes('"error"')) throw new Error("fixture frame emission failed");
    return original.call(this, input);
  });
  try {
    const stream = producer === "native" ? nativeChatSse(nativeBody, { requestedModel: "fixture", translatorBudget: budget, signal: new AbortController().signal, failureVerdictSink: sink, onUsage() {} })
      : producer === "translated" ? responsesSseToChatCompletionsSse(translatedBody, "fixture", { translatorBudget: budget, failureVerdictSink: sink })
      : encodeChatCompletionSse((async function* () { yield { type: "error", message: error.message, status: 401 } as AdapterEvent; })(), { model: "fixture", translatorBudget: budget, failureVerdictSink: sink });
    const completion = await collectChatCompletion(stream, "fixture", budget, sink);
    expect(completion.object).toBe("chat.completion"); expect(completion.choices).toHaveLength(1);
    expect(sink.verdict).toBeUndefined();
  } finally { encoding.mockRestore(); }
});

for (const scenario of ["empty", "mid-tool", "read-error", "policy-read-error", "auth-read-error"]) test(`generated native failure retains the legacy envelope: ${scenario}`, async () => {
  const message = scenario === "empty" ? "upstream SSE ended before a terminal event"
    : scenario === "mid-tool" ? "upstream SSE ended mid tool call without a terminal signal — possible truncation"
    : scenario === "policy-read-error" ? `flagged for possible cybersecurity risk ${KEY}`
    : scenario === "auth-read-error" ? `invalid api key ${KEY}` : `fixture stream read failed ${KEY}`;
  const code = scenario === "empty" || scenario === "mid-tool" ? "upstream_sse_truncated" : "upstream_sse_error";
  const legacy = chatCompletionsErrorBody(502, message, "upstream_error", code);
  const expected = await verdict(new Response(frame(legacy)).body!);
  expect(expected.code).toBe(scenario === "policy-read-error" ? "cyber_policy" : code);
  const terminals: Array<{ status: number; message?: string }> = [];
  const sink: FailureVerdictSink = {};
  const input = scenario === "empty" ? new Response("").body!
    : scenario === "mid-tool" ? new Response(frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "fixture-call", type: "function", function: { name: "lookup", arguments: "{" } }] }, finish_reason: null }] })).body!
    : new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error(message)); } });
  const stream = nativeChatSse(input, { requestedModel: "fixture", translatorBudget: createTestTranslatorBudget(), signal: new AbortController().signal,
    failureVerdictSink: sink, onUsage() {}, onTerminal(status, message) { terminals.push({ status, message }); } });
  const [collected, wire] = stream.tee();
  expect(await verdict(collected, sink)).toEqual(expected);
  expect(sink.verdict).toEqual(expected);
  expect(terminals).toEqual([{ status: 502, message }]);
  const text = await new Response(wire).text();
  const errorLine = text.split("\n").find(line => line.startsWith("data: {") && line.includes('"error"'));
  expect(errorLine).toBeDefined();
  const error = JSON.parse(errorLine!.slice(6)).error;
  expect(error.type).toBe(expected.type); expect(error.code).toBe(expected.code);
  if (scenario === "policy-read-error") expect(error.message).toBe("Request blocked by the upstream cybersecurity policy.");
  expect(text).not.toContain(KEY);
});

test("Chat preserves a structured veto after the native diagnostic was sanitized", async () => {
  const message = "Upstream reported a non-replayable failed completion.";
  for (const [status, expected] of [[503, 503], [200, 502], [undefined, 502]] as const) {
    const { details } = chatCompletionsFailedResponse({ message, code: "server_error", status, retryable: false });
    expect(details).toMatchObject({ status: expected, replayVeto: true });
    const response = ownedChatErrorResponse(expected, message, undefined, "server_error", undefined, false, details.replayVeto);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect((await response.json()).error.message).toBe(`Provider error ${expected}: upstream diagnostic withheld for a non-replayable failure`);
  }
  expect(chatCompletionsFailedResponse({ message, code: "server_error" }).details.replayVeto).toBeUndefined();
});

for (const producer of ["direct", "translated"] as const) test(`Chat ${producer} keeps identified failures and an explicit retry veto`, async () => {
  const context = {};
  const scope = "Provider continuation error 403: Kiro authentication failed: HTTP 403";
  rememberProxyErrorMessage(context, scope, { status: 403, presentation: "scope" });
  for (const example of [
    { message: `Input exceeds the model context window. ${KEY}`, sourceStatus: 400, sourceCode: "context_length_exceeded",
      status: 400, code: "context_length_exceeded", text: CLIENT_ERROR_CONTRACTS.context_overflow },
    { message: `Your input exceeds the context window. ${KEY}`, sourceStatus: undefined, sourceCode: "context_length_exceeded",
      status: 400, code: "context_length_exceeded", text: CLIENT_ERROR_CONTRACTS.context_overflow },
    { message: scope, sourceStatus: 403, status: 403, code: "invalid_api_key", text: scope },
    { message: scope, sourceStatus: 403, status: 403, code: null, foreign: true,
      text: "Provider error 403: upstream diagnostic withheld for a non-replayable failure" },
    { message: `Too many tokens per minute. ${KEY}`, sourceStatus: 429, sourceCode: "context_length_exceeded",
      status: 429, code: "rate_limit_exceeded", text: "Provider error 429: upstream diagnostic withheld for a non-replayable failure" },
    { message: `Unsupported parameter: private. ${KEY}`, sourceStatus: 400, sourceCode: "context_length_exceeded",
      status: 400, code: null, text: "Provider error 400: upstream diagnostic withheld for a non-replayable failure" },
  ]) {
    const budget = createTestTranslatorBudget();
    const sink: FailureVerdictSink = {};
    const options = { model: "fixture", translatorBudget: budget, failureVerdictSink: sink, proxyErrorContext: example.foreign ? {} : context };
    const source = { message: example.message, code: example.sourceCode, status: example.sourceStatus, retryable: false };
    const data = producer === "direct"
      ? encodeChatCompletionSse((async function* () { yield { ...source, type: "error" as const }; })(), options)
      : responsesSseToChatCompletionsSse(new Response("event: response.failed\n" + frame({ type: "response.failed", response: {
        status: "failed", retryable: false, error: source,
      } })).body!, "fixture", options);
    const [wire, client] = data.tee();
    const response = await collectChatCompletionResponse(client, "fixture", budget, sink);
    const text = await new Response(wire).text();
    const event = JSON.parse(text.split("\n").find(line => line.startsWith("data: ") && line.includes('"error"'))!.slice(6));
    expect(event.retryable).toBe(false);
    expect(text).not.toContain(KEY);
    expect(response.status).toBe(example.status);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const body = await response.json();
    expect(body.error).toEqual(event.error);
    expect(body.error).toMatchObject({ code: example.code, message: example.text });
  }
});

test("a provider failure inside a 200 stream says so in its text, and every other text stays", async () => {
  const detail = "upstream detail that stays private";
  const midStream = "The provider returned an error before the response was complete.";
  const cutOff = "upstream stream ended without a terminal signal — possible truncation";
  const streamed = (message: string, details?: Parameters<typeof chatCompletionsStreamErrorPayload>[1]) =>
    chatCompletionsStreamErrorPayload(message, details).payload as { error: { message: string; type: string }; retryable?: boolean };
  expect(streamed(detail, { status: 502 }).error).toMatchObject({ message: midStream, type: "server_error" });
  expect(streamed(cutOff, { status: 502 }).error.message).toBe(cutOff);
  expect(streamed(detail, { status: 429 }).error.message).toBe("The provider rate limit was reached; retry later.");
  // A specific refusal comes back on every repeat, and a vetoed failure must not be repeated: both keep the neutral text.
  expect(streamed(detail, { status: 502, code: "missing_tool_result" }).error.message).toBe("The provider failed to complete the request.");
  expect(streamed(detail, { status: 502, replayVeto: "preserve_error" })).toMatchObject({ error: { message: "The provider failed to complete the request." }, retryable: false });
  // An HTTP error still carries its status, so its text is unchanged.
  const http = await ownedChatErrorResponse(502, detail).json() as { error: { message: string } };
  expect(http.error.message).toBe("The provider failed to complete the request.");
  const buffered = ownedChatErrorResponse(502, cutOff, "server_error", "upstream_server_error");
  expect((await buffered.json()).error.message).toBe("The provider failed to complete the request.");
});

test("translated Chat does not invite a retry for a rejected request with generic text", async () => {
  for (const source of [{ status: 403 }, { status: 429, code: "server_error" }, { type: "invalid_request_error" }, { type: "permission_error" }]) {
    const error = { ...source, message: "private detail" };
    const body = new Response("event: response.failed\n" + frame({ type: "response.failed", response: { status: "failed", error } }));
    const data = responsesSseToChatCompletionsSse(body.body!, "fixture", { translatorBudget: createTestTranslatorBudget() });
    const wire = await new Response(data).text();
    const events = wire.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    expect(events.at(-1).error, JSON.stringify(source)).toEqual({
      message: "The provider failed to complete the request.", param: null,
      type: source.type === "permission_error" ? "permission_error" : "server_error",
      code: source.type === "permission_error" ? "permission_denied" : "upstream_server_error",
    });
  }
});

test("Command Code keeps a missing tool result distinct from a broken answer across client protocols", async () => {
  const adapter = createCommandCodeAdapter({ adapter: "command-code", baseUrl: "https://command.example" });
  const body = [
    { type: "text-delta", text: "partial" },
    { type: "error", error: { code: "missing_tool_result", message: "rejected continuation" } },
    { type: "finish", finishReason: "stop" },
  ].map(event => JSON.stringify(event)).join("\n");
  const source = () => adapter.parseStream(new Response(body), createTestTranslatorBudget());
  const options = () => ({ model: "fixture", translatorBudget: createTestTranslatorBudget() });
  const chat = await new Response(encodeChatCompletionSse(source(), options())).text();
  const frames = chat.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  expect(frames.at(-1).error).toEqual({ message: "The provider failed to complete the request.",
    type: "server_error", code: "upstream_server_error", param: null });
  const messages = await foldAnthropicMessage(source(), options());
  expect(messages.status).toBe(502);
  expect(await messages.json()).toMatchObject({ type: "error", error: { type: "overloaded_error", message: "The provider failed to complete the request." } });
  const events = await adapter.parseResponse!(new Response(body), createTestTranslatorBudget());
  expect(buildResponseJSON(events, "fixture")).toMatchObject({ status: "failed", error: { code: "missing_tool_result", type: "upstream_error" } });
});
