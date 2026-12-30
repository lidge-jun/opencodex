import { handleClaudeMessages } from "../../src/server/claude-messages";
import { getCachedProviderAccountQuota } from "../../src/providers/quota/account-cache";
import { REPLAY_REFUSAL_MESSAGE } from "../../src/lib/upstream-retry";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { handleResponses } from "../../src/server/responses";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { httpStatusFromTerminalError } from "../../src/lib/errors";
import { errorDetailFor } from "../../src/usage/error-detail";
import { inspectResponseLogJson, type RequestLogContext } from "../../src/server/request-log";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import type { AdapterEvent, OcxConfig } from "../../src/types";
import * as resolver from "../../src/server/adapter-resolve";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { saveCredential, setActiveAccount, getAccountSet } from "../../src/oauth/store";
import { clearAnthropicAccountPoolState, formatAnthropicProviderForLog } from "../../src/oauth/anthropic-routing";
import { deriveOAuthProviderConfig } from "../../src/providers/derive";
import { readUsageEntries } from "../../src/usage/log";
import { parseSpendJournalRecord, SPEND_LEDGER_JOURNAL_FILENAME } from "../../src/lib/spend-reservation-ledger";

let releaseInheritedSpendHome: (() => void) | undefined;

// Acquire per dispatch because some cases install a different home.
function takeInheritedSpendHome(): void {
  releaseInheritedSpendHome = acquireOwnedSpendHome();
}

function releaseSpendHome(): void {
  releaseInheritedSpendHome?.();
  releaseInheritedSpendHome = undefined;
}

function installHome(prefix: string) {
  const previous = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), prefix));
  process.env.OPENCODEX_HOME = home;
  function restore() {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    removeTreeWithRetry(home);
  }
  return { home, restore };
}

const claudeModel = "se-claude-opus-4.8";
const chatModel = "glm-gw/glm-5.2";
const prompt = "请检查这个问题并修复代码";
const plan = "我接下来会修改相关文件。";
const tool = { name: "exec_command", description: "run a command", parameters: { type: "object" } };
const toolUse = { type: "tool_use", id: "toolu_1", name: "exec_command", input: {} };
const claudeProvider = { adapter: "anthropic", baseUrl: "https://example.test", apiKey: "sk-test" };
const config = {
  port: 0, defaultProvider: "claude-se", providers: { "claude-se": claudeProvider },
} as unknown as OcxConfig;

function retryConfig(attempts = 1, intervalMs = 120, extra: object = {}): OcxConfig {
  return {
    ...config,
    providers: { "claude-se": { ...claudeProvider, ...extra, retryOn429: { attempts, intervalMs, respectRetryAfter: false } } },
  } as unknown as OcxConfig;
}

function stallConfig(base = config): OcxConfig {
  return { ...base, stallTimeoutSec: 1 } as unknown as OcxConfig;
}

function openAiChatConfig(terminalContinuationGuard?: boolean): OcxConfig {
  return {
    port: 0, defaultProvider: "glm-gw",
    providers: {
      "glm-gw": {
        adapter: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "key", defaultModel: "glm-5.2", models: ["glm-5.2"],
        ...(terminalContinuationGuard !== undefined ? { terminalContinuationGuard } : {}),
      },
    },
  } as unknown as OcxConfig;
}

function newLog(): RequestLogContext {
  return { model: "", provider: "" };
}

function post(path: string, body: object): Request {
  return new Request(`http://localhost/v1/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

function responseBody(stream = true, model = claudeModel, input: string | object[] = prompt) {
  return { model, input, stream, tools: [{ type: "function", ...tool }] };
}

function responses(cfg = config, options: { log?: RequestLogContext; body?: object; abort?: AbortController } = {}) {
  const { log = newLog(), body = responseBody(), abort } = options;
  const request = post("responses", body);
  return abort ? handleResponses(request, cfg, log, { abortSignal: abort.signal }) : handleResponses(request, cfg, log);
}

function chatCompletions(log: RequestLogContext, cfg = config) {
  return handleChatCompletions(post("chat/completions", {
    model: claudeModel, stream: true, stream_options: { include_usage: true },
    messages: [{ role: "user", content: prompt }], tools: [{ type: "function", function: tool }],
  }), cfg, log);
}

function sse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function event(type: string, fields: object = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

function messageStart(input_tokens: number, output_tokens = 1): string {
  return event("message_start", { message: { usage: { input_tokens, output_tokens } } });
}

function anthropicTurn(input: number, initial: number, output: number, block?: object, deltas: object[] = []): string {
  const content = block ? [
    event("content_block_start", { index: 0, content_block: block }),
    ...deltas.map(delta => event("content_block_delta", { index: 0, delta })),
    event("content_block_stop", { index: 0 }),
  ] : [];
  return [
    messageStart(input, initial), ...content,
    event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } }),
    event("message_stop"),
  ].join("");
}

function textTurn(...chunks: string[]): string {
  return anthropicTurn(10, 1, 2, { type: "text", text: "" }, chunks.map(text => ({ type: "text_delta", text })));
}

const firstTurn = textTurn(plan);
const continuationTurn = anthropicTurn(20, 1, 3, toolUse, [{ type: "input_json_delta", partial_json: "{}" }]);
const failedContinuation = messageStart(20) + event("error", { error: { type: "overloaded_error", message: "Overloaded" } });

const chatFirstTurn = [
  'data: {"choices":[{"delta":{"content":"我接下来会修改相关文件。"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
].join("");

// The continuation supplies the tool call missing from the first turn.
const chatContinuationTurn = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"exec_command","arguments":""}}]}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
  "data: [DONE]\n\n",
].join("");

function textMessage(text = plan, reported = true) {
  return {
    type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn",
    ...(reported ? { usage: { input_tokens: 10, output_tokens: 2 } } : {}),
  };
}

function toolMessage(reported = true) {
  return {
    type: "message", role: "assistant", content: [toolUse], stop_reason: "tool_use",
    ...(reported ? { usage: { input_tokens: 20, output_tokens: 3 } } : {}),
  };
}

function bufferedFirst(empty = false, output_tokens = 1): Response {
  return Response.json({
    id: "msg_fixture", type: "message", role: "assistant", model: claudeModel,
    content: empty ? [] : [{ type: "text", text: plan }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens },
  });
}

function rateLimited(): Response {
  return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
    status: 429, headers: { "content-type": "application/json" },
  });
}

function replayTurn(send: number): Response {
  return send === 2 ? rateLimited() : sse(send === 1 ? firstTurn : continuationTurn);
}

function stalled(stream: boolean, source: UnderlyingDefaultSource<Uint8Array> = {}): Response {
  return new Response(new ReadableStream<Uint8Array>(source), {
    status: 200, headers: { "content-type": stream ? "text/event-stream" : "application/json" },
  });
}

function providerCost(input: number) {
  return { input, output: 0, cacheRead: 0, cacheWrite: 0 };
}

type TerminalError = { code: string; message: string };
type FailedResponse = { status: string; error: TerminalError };
type Terminal = {
  output: unknown;
  usage: { input_tokens: number };
  error?: TerminalError;
  retryable?: boolean;
};
type Frame = { type?: string; response?: Terminal; usage?: unknown; error?: TerminalError; retryable?: boolean };

function dataFrames(text: string): Frame[] {
  return text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)) as Frame);
}

function completedUsage(text: string) {
  return dataFrames(text).find(frame => frame.type === "response.completed")?.response?.usage;
}

function failureFrame(text: string): { response: FailedResponse } {
  const line = text.split("\n").find(line => line.startsWith("data: ") && line.includes('"type":"response.failed"'));
  return JSON.parse(line!.slice(6));
}

function expectStallError(error: TerminalError) {
  expect(error).toMatchObject({ code: "upstream_stall_timeout", message: "Upstream response body stalled for 1000ms" });
}

function expectStallDetail(details: Parameters<typeof errorDetailFor>[0]) {
  expect(errorDetailFor(details).failureDetail).toEqual({ code: "body_stall", value: 1000 });
}

function expectLoggedStall(failure: { response: FailedResponse }) {
  const log: RequestLogContext = { model: "fixture-model", provider: "fixture" };
  inspectResponseLogJson(log, JSON.stringify(failure));
  expect(log.terminalHttpStatus).toBe(504);
  expectStallDetail({ status: log.terminalHttpStatus!, upstreamError: log.upstreamError });
}

describe("server terminal guard integration", () => {
  let originalFetch: typeof fetch;
  let calls: number;
  let requestBodies: Record<string, unknown>[];

  function mockFetch(reply: (send: number, body: unknown) => Response) {
    globalThis.fetch = (async (_input, init) => reply(++calls, init?.body)) as typeof fetch;
  }

  function mockTurns(first: string, next: string) {
    mockFetch((send, body) => {
      requestBodies.push(JSON.parse(String(body ?? "{}")) as Record<string, unknown>);
      return sse(send === 1 ? first : next);
    });
  }

  function mockContinuation(next: () => Response, first = () => sse(firstTurn)) {
    mockFetch(send => send === 1 ? first() : next());
  }

  async function expectToolTurn(response: Response, sends = 2) {
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(calls).toBe(sends);
    expect(text).toContain("response.completed");
    expect(text).toContain("exec_command");
  }

  async function expectSingleTurn(cfg: OcxConfig, body: object = responseBody(true, chatModel), compaction = false) {
    takeInheritedSpendHome();
    mockFetch(() => sse(chatFirstTurn));
    const response = await responses(cfg, { body });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(calls).toBe(1);
    if (compaction) expect(text).toContain('"type":"compaction"');
    expect(text).toContain("response.completed");
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    calls = 0;
    requestBodies = [];
    mockTurns(firstTurn, continuationTurn);
  });

  afterEach(() => {
    // Release first so a failed row cannot carry its writer lease into the next case.
    releaseSpendHome();
    globalThis.fetch = originalFetch;
  });

  test("re-asks Claude once inside the same Responses turn and forwards the tool call", async () => {
    takeInheritedSpendHome();
    await expectToolTurn(await responses());
    const messages = requestBodies[1]?.messages as Array<{ role?: string; content?: Array<{ text?: string }> }>;
    expect(messages.at(-1)?.role).toBe("user");
    expect(messages.at(-1)?.content?.[0]?.text).toContain("你刚才只描述了计划");
  });

  for (const stream of [true, false]) {
    for (const inline of [false, true]) {
      test(`Browser Use ends in commentary and one ${inline ? "inline" : "recovered"} answer (stream=${stream})`, async () => {
        takeInheritedSpendHome();
        const marker = '::browser-complete{title="Checked the preview"}';
        const answer = "La page affiche le bon prix.";
        mockFetch((send, body) => {
          requestBodies.push(JSON.parse(String(body)) as Record<string, unknown>);
          const text = send > 1 ? answer : inline ? marker + "\n\n" + answer : marker;
          return stream ? sse(textTurn(text.slice(0, 7), text.slice(7))) : Response.json(textMessage(text));
        });
        const log = newLog();
        const response = await responses(config, { log, body: {
          model: "claude-opus-5-5", stream,
          input: [
            { role: "user", content: "Quel prix est affiché ?" },
            { type: "function_call", namespace: "mcp__cua_repl", name: "js", call_id: "call_1", arguments: "{}" },
            { type: "function_call_output", call_id: "call_1", output: "OK" },
          ],
          tools: [{ type: "namespace", name: "mcp__cua_repl", tools: [
            { type: "function", name: "js", description: "Use the browser", parameters: { type: "object" } },
          ] }],
        } });
        const body = await response.text();
        expect(response.status).toBe(200);
        const completed = stream
          ? dataFrames(body).filter(frame => frame.type === "response.completed").map(frame => frame.response!)
          : [JSON.parse(body) as Terminal];
        expect(completed).toHaveLength(1);
        expect(completed[0]!.output).toMatchObject([
          { type: "message", phase: "commentary", content: [{ text: marker }] },
          { type: "message", phase: "final_answer", content: [{ text: answer }] },
        ]);
        expect(calls).toBe(inline ? 1 : 2);
        expect(log.usage?.inputTokens).toBe(10 * calls);
        expect(completed[0]!.usage.input_tokens).toBe(10);
        if (!inline) {
          const messages = requestBodies[1]!.messages as Array<{ content: Array<{ text?: string }> }>;
          expect(messages.at(-2)?.content[0]?.text).toBe(marker);
          expect(messages.at(-1)?.content[0]?.text).toContain("browser");
        }
      });
    }
  }

  for (const stream of [true, false]) {
    test(`${stream ? "streamed" : "buffered"} Responses terminal reports the final leg's usage; the log meters both`, async () => {
      takeInheritedSpendHome();
      if (!stream) mockFetch(send => Response.json(send === 1 ? textMessage() : toolMessage()));
      const log = newLog();
      const response = await responses(config, { log, body: responseBody(stream) });
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(calls).toBe(2);
      const usage = stream ? completedUsage(text) : (JSON.parse(text) as Terminal).usage;
      expect(usage).toMatchObject({ input_tokens: 20, output_tokens: 3, total_tokens: 23 });
      expect(log.usage).toMatchObject({ inputTokens: 30, outputTokens: 5 });
    });
  }

  test.each([
    { metering: "complete", inputTokens: 30, outputTokens: 5, charge: 30 },
    { metering: "missing first usage", inputTokens: 20, outputTokens: 3 },
    { metering: "retry HTTP failure", inputTokens: 10, outputTokens: 2, failed: true },
    { metering: "retry fetch rejection", inputTokens: 10, outputTokens: 2, failed: true },
    { metering: "retry cancelled", inputTokens: 10, outputTokens: 2, failed: true },
  ])("the request log requires a charge from every sent continuation ($metering)", async ({ metering, inputTokens, outputTokens, charge, failed }) => {
    takeInheritedSpendHome();
    const abort = new AbortController();
    if (failed) mockContinuation(() => {
      if (metering === "retry HTTP failure") return new Response("refused", { status: 500 });
      if (metering === "retry cancelled") abort.abort(new Error("fixture cancelled the retry"));
      throw new Error("fixture rejected before response headers");
    });
    const originalResolve = resolver.resolveAdapter;
    const adapterSpy = spyOn(resolver, "resolveAdapter").mockImplementation((...args) => {
      const adapter = originalResolve(...args);
      const parseStream = adapter.parseStream.bind(adapter);
      return {
        ...adapter,
        async *parseStream(...params) {
          for await (const event of parseStream(...params)) {
            if (event.type !== "done" || !event.usage) {
              yield event;
              continue;
            }
            const { inputTokens } = event.usage;
            const usage = metering === "missing first usage" && inputTokens === 10
              ? undefined : { ...event.usage, providerCost: providerCost(inputTokens) };
            yield { ...event, usage };
          }
        },
      };
    });
    try {
      const log = newLog();
      const requestId = crypto.randomUUID();
      const start = Date.now();
      const response = await responses(config, { log, abort });
      const logged = responseWithDeferredRequestLog(response, requestId, start, log);
      expect(await logged.text()).toContain(failed ? "response.failed" : "response.completed");
      expect(calls).toBe(2);
      expect(log.usage).toMatchObject({ inputTokens, outputTokens });
      const expectedCharge = charge === undefined ? undefined : providerCost(charge);
      expect(log.usage?.providerCost).toEqual(expectedCharge);
      const row = readUsageEntries().find(entry => entry.requestId === requestId);
      expect(row?.usage).toMatchObject({ inputTokens, outputTokens });
      expect(row?.usage?.providerCost).toEqual(expectedCharge);
      expect(row?.attempts?.[0]?.usage?.providerCost).toEqual(expectedCharge);
    } finally {
      adapterSpy.mockRestore();
    }
  });

  test("Chat Completions usage reports the final leg's prompt tokens; the log meters both legs", async () => {
    takeInheritedSpendHome();
    const log = newLog();
    const response = await chatCompletions(log);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    const usage = dataFrames(text).findLast(chunk => chunk.usage)?.usage;
    expect(usage).toMatchObject({ prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 });
    expect(log.usage).toMatchObject({ inputTokens: 30, outputTokens: 5 });
  });

  test.each([false, true])("a failed re-ask's metered usage precedes the Chat error frame (directEncoders=%p)", async directEncoders => {
    takeInheritedSpendHome();
    mockContinuation(() => sse(failedContinuation));
    const log = newLog();
    const cfg = { ...config, ...(directEncoders ? { protocols: { rollout: { directEncoders: true } } } : {}) } as OcxConfig;
    const response = await chatCompletions(log, cfg);
    const frames = dataFrames(await response.text());
    expect(calls).toBe(2);
    expect(frames.at(-1)?.error).toBeDefined();
    expect(frames.at(-2)).toMatchObject({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
    expect(log.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
  });

  type RotationOptions = {
    reported: boolean; firstUsageless?: boolean; credits?: number; inconclusive?: boolean; parsedRefusal?: boolean; unsentReask?: boolean;
  };

  function mockOAuthAdapter(opts: RotationOptions, auth: string[]) {
    const originalResolve = resolver.resolveAdapter;
    const withCredits = (event: AdapterEvent): AdapterEvent => opts.credits !== undefined && "usage" in event && event.usage
      ? { ...event, usage: { ...event.usage, providerCredits: opts.credits, providerCost: providerCost(opts.credits) } } as AdapterEvent : event;
    return spyOn(resolver, "resolveAdapter").mockImplementation((...args) => {
      const adapter = originalResolve(...args);
      const parseResponse = adapter.parseResponse?.bind(adapter);
      const buildRequest = adapter.buildRequest.bind(adapter);
      return parseResponse ? {
        ...adapter,
        buildRequest: (...params: Parameters<typeof buildRequest>) => {
          if (opts.unsentReask && auth.length === 1) throw new Error("fixture refused the re-ask before sending");
          return buildRequest(...params);
        },
        parseResponse: async (...params: Parameters<typeof parseResponse>) => (await parseResponse(...params)).map(withCredits),
      } : adapter;
    });
  }

  function mockOAuthFetch(opts: RotationOptions, auth: string[]) {
    globalThis.fetch = (async (input, init) => {
      expect(String(input)).toBe("https://api.anthropic.com/v1/messages");
      auth.push(new Headers(init?.headers).get("authorization") ?? "");
      if (auth.length === 1) return Response.json(textMessage(plan, !opts.firstUsageless));
      if (auth.length === 2 && opts.parsedRefusal) return Response.json({
        type: "error", error: { code: "upstream_response_refused", message: "fixture diagnostic" }, usage: { input_tokens: 20, output_tokens: 3 },
      });
      if (auth.length === 2) return Response.json({
        ...(opts.inconclusive ? { padding: "x".repeat(32_000) } : {}),
        type: "error", error: { type: "rate_limit_error", message: "rate limit exceeded" },
      }, { status: 429, headers: { "retry-after": "120", "anthropic-ratelimit-unified-5h-utilization": "0.91" } });
      return Response.json(toolMessage(opts.reported));
    }) as typeof fetch;
  }

  async function oauthRotation(opts: RotationOptions) {
    const { home, restore } = installHome("ocx-terminal-guard-oauth-usage-");
    const auth: string[] = [];
    const adapterSpy = mockOAuthAdapter(opts, auth);
    try {
      takeInheritedSpendHome();
      clearAnthropicAccountPoolState();
      for (const name of ["a", "b"]) await saveCredential("anthropic", {
        access: `fixture-access-${name}`, refresh: `fixture-refresh-${name}`,
        expires: Date.now() + 3_600_000, accountId: `fixture-account-${name}`, source: "oauth",
      });
      const [firstAccount, replacementAccount] = getAccountSet("anthropic")!.accounts.map(account => account.id);
      await setActiveAccount("anthropic", firstAccount!);
      const model = "claude-sonnet-4-6";
      const oauthConfig: OcxConfig = {
        port: 0, defaultProvider: "anthropic", providers: { anthropic: { ...deriveOAuthProviderConfig("anthropic")!, models: [model] } },
        anthropicAccountPool: { enabled: true },
      };
      saveConfig(oauthConfig);
      mockOAuthFetch(opts, auth);
      const log = newLog();
      const requestId = crypto.randomUUID();
      const start = Date.now();
      const response = await responses(oauthConfig, { log, body: responseBody(false, `anthropic/${model}`) });
      const body = await responseWithDeferredRequestLog(response, requestId, start, log).json();
      const row = readUsageEntries().find(entry => entry.requestId === requestId);
      const journal = Bun.file(join(home, SPEND_LEDGER_JOURNAL_FILENAME));
      const records = await journal.exists() ? (await journal.text()).trim().split("\n").map(parseSpendJournalRecord) : [];
      const dispatched = records.flatMap(record => record?.kind === "dispatch" ? [record.send] : []);
      const ledger = records.flatMap(record => record?.kind === "settle" ? [{ send: dispatched.indexOf(record.send) + 1, tokens: record.tokens }]
        : record?.kind === "lost" ? [{ send: dispatched.indexOf(record.send) + 1, tokens: "lost" as const }] : [])
        .sort((a, b) => a.send - b.send);
      const quota = [firstAccount!, replacementAccount!].map(id => getCachedProviderAccountQuota("anthropic", id)?.fiveHourPercent);
      return { status: response.status, body, auth, row, ledger, quota, accounts: [firstAccount, replacementAccount] };
    } finally {
      adapterSpy.mockRestore();
      releaseSpendHome();
      clearAnthropicAccountPoolState();
      restore();
    }
  }

  test.each([true, false])("buffered OAuth continuation keeps usage on its issuing account (replacement reports usage: %s)", async reported => {
    const { status, body, auth, row, ledger, accounts: [firstAccount, replacementAccount] } = await oauthRotation({ reported });
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "completed", usage: reported
      ? { input_tokens: 20, output_tokens: 3 } : { input_tokens: 10, output_tokens: 2 } });
    expect(auth).toEqual(["Bearer fixture-access-a", "Bearer fixture-access-a", "Bearer fixture-access-b"]);
    expect(row?.attempts?.map(attempt => ({
      provider: attempt.provider, sends: attempt.sendCount, status: attempt.status,
      input: attempt.usage?.inputTokens, output: attempt.usage?.outputTokens,
    }))).toEqual([
      { provider: formatAnthropicProviderForLog("anthropic", firstAccount), sends: 2, status: 429, input: 10, output: 2 },
      { provider: formatAnthropicProviderForLog("anthropic", replacementAccount), sends: 1, status: 200,
        input: reported ? 20 : undefined, output: reported ? 3 : undefined },
    ]);
    expect(ledger).toEqual([{ send: 1, tokens: 12 }, { send: 2, tokens: "lost" }, { send: 3, tokens: reported ? 23 : "lost" }]);
  });

  test("an inconclusive OAuth continuation preserves the issuing account's quota and send settlement", async () => {
    const { body, auth, quota, ledger } = await oauthRotation({ reported: false, inconclusive: true });
    expect(auth).toEqual(["Bearer fixture-access-a", "Bearer fixture-access-a"]);
    expect(quota).toEqual([91, undefined]);
    expect(ledger).toEqual([{ send: 1, tokens: 12 }, { send: 2, tokens: "lost" }]);
    expect(body).toMatchObject({ status: "failed", retryable: false,
      error: { message: "Provider error 429: upstream diagnostic withheld for a non-replayable failure" } });
  });

  test("a metered parsed continuation refusal settles each send and preserves failed-turn usage", async () => {
    const { body, auth, ledger } = await oauthRotation({ reported: false, parsedRefusal: true });
    expect(auth).toEqual(["Bearer fixture-access-a", "Bearer fixture-access-a"]);
    expect(body).toMatchObject({ status: "failed", retryable: false,
      error: { code: "upstream_response_refused", message: REPLAY_REFUSAL_MESSAGE }, usage: { input_tokens: 30, output_tokens: 5 } });
    expect(ledger).toEqual([{ send: 1, tokens: 12 }, { send: 2, tokens: 23 }]);
  });

  // Rotation reuses the attempt object. A's missing reading must leave the request
  // total incomplete without invalidating B's own credits.
  test("a usage-less leg before an OAuth rotation leaves the request credits incomplete and keeps the replacement's own", async () => {
    const { status, row } = await oauthRotation({ reported: true, firstUsageless: true, credits: 3 });
    expect(status).toBe(200);
    expect(row?.attempts?.map(attempt => attempt.usage?.providerCredits)).toEqual([undefined, 3]);
    expect(row?.usage?.providerCredits).toBe(-1);
  });

  test("an OAuth re-ask refused before it sends keeps the first leg's charge", async () => {
    const { auth, row } = await oauthRotation({ reported: true, credits: 3, unsentReask: true });
    expect(auth).toEqual(["Bearer fixture-access-a"]);
    const charged = { inputTokens: 10, outputTokens: 2, providerCredits: 3, providerCost: providerCost(3) };
    expect(row?.usage).toMatchObject(charged);
    expect(row?.attempts).toHaveLength(1);
    expect(row?.attempts?.[0]).toMatchObject({ sendCount: 1, usage: charged });
  });

  // The empty-completion retry runs its own guard. The client keeps the empty
  // attempt and final leg, while the log meters all three.
  test("a re-ask inside the empty-completion retry reports the final leg's usage to the client", async () => {
    takeInheritedSpendHome();
    const emptyTurn = anthropicTurn(5, 0, 0);
    mockFetch(send => sse(send === 1 ? emptyTurn : send === 2 ? firstTurn : continuationTurn));
    const log = newLog();
    const response = await responses({ ...config, emptyCompletionRetry: true } as OcxConfig, { log });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(calls).toBe(3);
    expect(completedUsage(text)).toMatchObject({ input_tokens: 25, output_tokens: 3 });
    expect(log.usage).toMatchObject({ inputTokens: 35, outputTokens: 5 });
  });

  test("terminal-guard continuation 429 replays on the same key before surfacing", async () => {
    takeInheritedSpendHome();
    const bodies: string[] = [];
    mockFetch((send, body) => {
      bodies.push(String(body ?? ""));
      return replayTurn(send);
    });
    await expectToolTurn(await responses(retryConfig()), 3);
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toBe(bodies[2]);
  });

  test.each(["upstream_response_refused", "upstream_reset_replay_refused", "inconclusive", "header"] as const)(
    "terminal-guard continuation stops on a same-key retry with %s", async veto => {
      takeInheritedSpendHome();
      mockFetch(send => {
        if (send !== 3) return replayTurn(send);
        const coded = veto.startsWith("upstream_");
        return Response.json({
          ...(veto === "inconclusive" ? { padding: "x".repeat(70_000) } : {}),
          error: { ...(coded ? { code: veto } : {}), message: "fixture diagnostic" },
        }, { status: 429, headers: { "retry-after": "30", ...(veto === "header" ? { "x-should-retry": "false" } : {}) } });
      });
      const response = await responses(retryConfig(2));
      const frames = dataFrames(await response.text());
      expect(calls).toBe(3);
      const failed = frames.find(frame => frame.type === "response.failed");
      expect(failed?.response!.retryable).toBe(false);
      if (veto.startsWith("upstream_")) {
        expect(failed!.response!.error).toMatchObject({ code: veto, message: REPLAY_REFUSAL_MESSAGE });
      }
    },
  );

  for (const path of ["responses", "chat/completions", "messages"] as const) {
    for (const stream of [true, false]) {
      for (const directEncoders of path === "responses" ? [false] : [false, true]) {
        const verdicts = ["upstream_response_refused", "upstream_reset_replay_refused", "header", "retryable", "inconclusive"];
        const cases = [429, 503, 500, 403, 200].flatMap(status =>
          verdicts.filter(verdict => status !== 200 || verdict !== "inconclusive").map(verdict => ({ status, verdict })));
        const matrix = cases.map(entry => ({ ...entry, anthropic200: false }));
        if (path === "messages") for (const status of [401, 403, 200]) {
          matrix.push({ status, verdict: "typed-auth-or-permission", anthropic200: false },
            { status, verdict: "remote-withheld", anthropic200: false });
        }
        if (path !== "messages") matrix.push(
          ...cases.filter(entry => entry.status === 200).map(entry => ({ ...entry, anthropic200: true })),
          { status: 429, verdict: "ordinary", anthropic200: false },
          { status: 200, verdict: "choice-veto", anthropic200: false },
        );
        if (!stream && path !== "messages") matrix.push({
          status: 200, verdict: path === "responses" ? "malformed" : "unreadable", anthropic200: false,
        });
        if (!stream && path === "responses") matrix.push(
          { status: 503, verdict: "echoed-tool-example", anthropic200: false },
          { status: 200, verdict: "anthropic-status", anthropic200: true },
        );
        test.each(matrix)(
          `${path} stream=${stream} direct=${directEncoders} continuation $status $verdict anthropic200=$anthropic200`,
          async ({ status, verdict, anthropic200 }) => {
            takeInheritedSpendHome();
            const chat = path === "chat/completions";
            const messages = path === "messages";
            const parsedFailure = status === 200;
            const echoedToolExample = verdict === "echoed-tool-example";
            const parseFailure = verdict === "malformed" || verdict === "unreadable";
            const openAiChat = (parsedFailure && !anthropic200) || messages || echoedToolExample;
            const coded = verdict.startsWith("upstream_");
            const typed = verdict === "typed-auth-or-permission";
            const copiedDiagnostic = typed || verdict === "remote-withheld";
            const sourceStatus = status === 401 ? 401 : 403;
            const veto = verdict !== "ordinary" && !echoedToolExample;
            mockFetch(send => {
              if (send === 1) {
                if (openAiChat) return (stream || chat || messages) ? sse(chatFirstTurn.replace(
                  "data: [DONE]", 'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]',
                )) : Response.json({
                  choices: [{ message: { content: plan }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 },
                });
                return (stream || chat) ? sse(firstTurn) : bufferedFirst(false, 2);
              }
              if (echoedToolExample && send === 3) return Response.json({
                choices: [{ message: { tool_calls: [{ id: "call_1", type: "function",
                  function: { name: "exec_command", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 20, completion_tokens: 3 },
              });
              const error = {
                message: copiedDiagnostic
                  ? `Provider error ${sourceStatus}: upstream diagnostic withheld for a non-replayable failure` : "fixture diagnostic",
                ...(typed ? { type: sourceStatus === 401 ? "authentication_error" : "permission_error" } : {}),
                ...(coded ? status === 200 && verdict === "upstream_response_refused"
                  ? { code: verdict } : { last_error: { code: verdict } } : {}),
                ...(verdict === "retryable" || verdict === "anthropic-status" || copiedDiagnostic ? { retryable: false } : {}),
                ...(verdict === "anthropic-status" || (copiedDiagnostic && parsedFailure) ? { status: sourceStatus } : {}),
              };
              const payload = {
                ...(echoedToolExample ? { tools: [{ examples: [{ retryable: false }] }] } : {}),
                ...(verdict === "inconclusive" ? { padding: "x".repeat(32_000) } : {}),
                ...(verdict === "choice-veto" ? { retryable: false, choices: [{ finish_reason: "error", error }] } : { error }),
                ...(parsedFailure ? anthropic200
                  ? { type: "error", usage: { input_tokens: 20, output_tokens: 3 } }
                  : { usage: { prompt_tokens: 20, completion_tokens: 3 } } : {}),
              };
              const headers = new Headers(veto ? { "retry-after": "30" } : {});
              if (verdict === "header" || parseFailure) headers.set("x-should-retry", "false");
              if (verdict === "malformed") return new Response('{"fixture diagnostic":', { headers });
              if (verdict === "unreadable") return new Response(new ReadableStream({
                start(controller) { controller.error(new Error("fixture diagnostic")); },
              }), { headers });
              if (parsedFailure && (stream || chat || messages)) {
                headers.set("content-type", "text/event-stream");
                return new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers });
              }
              return Response.json(payload, { status, headers });
            });
            const routeConfig = openAiChat ? openAiChatConfig(true) : config;
            if (echoedToolExample) routeConfig.providers["glm-gw"]!.transientRetryOn5xx = { attempts: 2 };
            const log = newLog();
            const request = post(path, {
              model: openAiChat ? chatModel : claudeModel, stream,
              ...(chat && openAiChat ? { store: true } : {}),
              ...(chat ? {
                messages: [{ role: "user", content: prompt }], tools: [{ type: "function", function: tool }],
                ...(stream ? { stream_options: { include_usage: true } } : {}),
              } : messages ? {
                messages: [{ role: "user", content: prompt }], max_tokens: 512,
                tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }],
              } : { input: prompt, tools: [{ type: "function", ...tool }] }),
            });
            const handler = chat ? handleChatCompletions : messages ? handleClaudeMessages : handleResponses;
            const response = await handler(request, { ...routeConfig, protocols: { rollout: { directEncoders } } } as OcxConfig, log);
            const body = await response.text();
            const frames = stream ? dataFrames(body) : [];
            const terminal = stream ? chat || messages ? frames.find(frame => frame.error)
              : frames.find(frame => frame.type === "response.failed")?.response : JSON.parse(body) as Terminal;
            if (echoedToolExample) {
              expect(calls).toBe(3);
              expect(response.headers.get("x-should-retry")).toBeNull();
              expect(terminal).toMatchObject({ status: "completed", output: expect.arrayContaining([
                expect.objectContaining({ type: "function_call", name: "exec_command" }),
              ]) });
              expect(log.usage).toMatchObject({ inputTokens: 30, outputTokens: 5 });
              return;
            }
            expect(calls).toBe(2);
            const inputTokens = parsedFailure && !parseFailure ? 30 : 10;
            const outputTokens = parsedFailure && !parseFailure ? 5 : 2;
            expect(log.usage).toMatchObject({ inputTokens, outputTokens });
            if (chat && stream) {
              expect(frames.filter(frame => frame.usage).map(frame => frame.usage))
                .toEqual([expect.objectContaining({ prompt_tokens: inputTokens, completion_tokens: outputTokens })]);
            }
            expect(response.headers.get("retry-after")).toBeNull();
            const errorStatus = coded ? 429 : verdict === "anthropic-status" || copiedDiagnostic ? sourceStatus : parsedFailure ? 502 : status;
            if (coded) expect(terminal?.error).toMatchObject({ code: verdict, message: REPLAY_REFUSAL_MESSAGE });
            else if (typed) expect(terminal?.error).toEqual(sourceStatus === 401
              ? { type: "authentication_error", message: "The provider rejected the configured credentials." }
              : { type: "permission_error", message: "The provider denied access to this request." });
            else if (veto) expect(terminal?.error?.message).toBe(`Provider error ${errorStatus}: upstream diagnostic withheld for a non-replayable failure`);
            else if (chat) expect(terminal?.error).toMatchObject({ code: "rate_limit_exceeded" });
            else if (!messages) expect(terminal?.error?.message).toContain("fixture diagnostic");
            if (veto) expect(body).not.toContain("fixture diagnostic");
            if (!stream) expect(response.headers.get("x-should-retry")).toBe(veto ? "false" : null);
            expect(response.status).toBe((chat || messages) && !stream ? errorStatus : 200);
            if (!chat && !messages) expect(terminal?.retryable).toBe(veto ? false : undefined);
            if (stream && veto && (chat || (messages && !coded))) expect(terminal?.retryable).toBe(false);
          },
        );
      }
    }
  }

  test("terminal-guard continuation retry budget stays per request across key failover", async () => {
    const { restore } = installHome("ocx-terminal-guard-failover-");
    // Acquire after installing the home so the direct dispatch owns its journal.
    const release = acquireOwnedSpendHome();
    clearKeyCooldowns("claude-se");
    const budgetConfig = retryConfig(1, 120, {
      apiKeyPool: [{ id: "k1", key: "sk-test", addedAt: 1 }, { id: "k2", key: "sk-test-2", addedAt: 2 }],
    });
    mockContinuation(rateLimited);
    try {
      saveConfig(budgetConfig);
      const response = await responses(budgetConfig);
      await response.text();
      expect(calls).toBe(4);
    } finally {
      // Release before removing the home so its lease files can be deleted.
      release();
      clearKeyCooldowns("claude-se");
      restore();
    }
  });

  test("terminal-guard continuation shares the request-wide 429 budget with the main loop", async () => {
    takeInheritedSpendHome();
    // The main loop spends the only replay, so the continuation's 429 must surface.
    mockFetch(send => send === 2 ? sse(firstTurn) : rateLimited());
    const response = await responses(retryConfig());
    const text = await response.text();
    expect(calls).toBe(3);
    expect(text).toContain("Provider continuation error 429");
  });

  test("terminal-guard continuation preserves structured cyber_policy semantics", async () => {
    takeInheritedSpendHome();
    const secret = `OpenAI flagged this request for potential high-risk cybersecurity activity. Authorization: ${["Bear", "er"].join("")} continuationsecret123456`;
    mockContinuation(() => Response.json({
      error: { message: secret, type: "server_error", code: "cyber_policy" },
    }, { status: 400, headers: { "retry-after": "120" } }));
    const response = await responses();
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(text.match(/event: response\.failed/g)?.length).toBe(1);
    expect(text).toContain('"type":"server_error"');
    expect(text).toContain('"code":"cyber_policy"');
    expect(text).toContain("Authorization: Bearer [REDACTED]");
    expect(text).not.toContain("continuationsecret123456");
    expect(text).not.toContain("Provider continuation error 400");
  });

  test("terminal-guard continuation abort during the 429 wait yields 499 without replaying", async () => {
    takeInheritedSpendHome();
    mockContinuation(rateLimited);
    const abort = new AbortController();
    const pending = responses(retryConfig(3, 30_000), { abort });
    // Consume the SSE body to drive the continuation into its 429 retry wait.
    const response = await pending;
    const textPromise = response.text();
    for (let i = 0; i < 100 && calls < 2; i += 1) await Bun.sleep(10);
    expect(calls).toBe(2);
    abort.abort(new DOMException("client disconnected", "AbortError"));
    const text = await textPromise;
    expect(text).toContain("client closed request during terminal continuation");
    expect(calls).toBe(2);
  });

  test("a stalled continuation body reports 504 even when cancelling it aborts the client signal", async () => {
    takeInheritedSpendHome();
    // Cancellation can disconnect the client in the same tick. Classify the thrown
    // error first so the upstream stall survives the client abort.
    const abort = new AbortController();
    mockContinuation(() => stalled(true, {
      cancel() { abort.abort(new DOMException("client disconnected", "AbortError")); },
    }));
    const response = await responses(stallConfig(), { abort });
    const text = await response.text();
    expect(calls).toBe(2);
    const failure = failureFrame(text);
    expectStallError(failure.response.error);
    expectLoggedStall(failure);
    expect(text).not.toContain("client closed request during terminal continuation");
  });

  test.each([true, false])("an empty-completion retry body stall preserves 504 classification (stream=%s)", async stream => {
    takeInheritedSpendHome();
    const cfg = stallConfig({ ...config, emptyCompletionRetry: true } as OcxConfig);
    mockContinuation(() => stalled(stream), () => stream ? sse(anthropicTurn(10, 1, 1)) : bufferedFirst(true));
    const response = await responses(cfg, { body: { model: claudeModel, input: "Hi", stream } });
    const text = await response.text();
    const failure = stream ? failureFrame(text).response : JSON.parse(text) as FailedResponse;
    expect(calls).toBe(2);
    expect(response.status).toBe(stream ? 200 : 504);
    expectStallError(failure.error);
    expect(httpStatusFromTerminalError(failure.error)).toBe(504);
    expectStallDetail({ status: 504, upstreamError: failure.error.message });
  });

  test("a stalled buffered continuation returns 504 with the failed response", async () => {
    takeInheritedSpendHome();
    mockContinuation(() => stalled(false), () => bufferedFirst());
    const response = await responses(stallConfig(), { body: responseBody(false) });
    const body = await response.json() as FailedResponse;
    expect(calls).toBe(2);
    expect(response.status).toBe(504);
    expect(body.status).toBe("failed");
    expectStallError(body.error);
    expectStallDetail({ status: response.status, upstreamError: body.error.message });
  });

  test.each(["invalid-body", "provider-timeout-code"] as const)("a buffered continuation %s keeps the existing HTTP 200", async variant => {
    takeInheritedSpendHome();
    const invalid = variant === "invalid-body";
    mockFetch(send => {
      if (send === 1) return invalid ? bufferedFirst()
        : Response.json({ id: "chat_fixture", choices: [{ message: { role: "assistant", content: plan }, finish_reason: "stop" }] });
      return invalid ? Response.json(null)
        : Response.json({ error: { type: "upstream_error", code: "upstream_stall_timeout", message: "provider supplied code" } });
    });
    const response = await responses(invalid ? config : openAiChatConfig(true), { body: responseBody(false, invalid ? claudeModel : "glm-5.2") });
    const body = await response.json() as { status: string; error: { code?: string } };
    expect(calls).toBe(2);
    expect(response.status).toBe(200);
    expect(body.status).toBe("failed");
    if (variant === "provider-timeout-code") expect(body.error.code).toBe("upstream_stall_timeout");
  });

  test("a stalled initial body fails with a 504 upstream error instead of a proxy error", async () => {
    takeInheritedSpendHome();
    // Without a continuation classifier, the bridge catch can turn this timeout into a 500 proxy_error.
    mockFetch(() => stalled(true));
    const response = await responses(stallConfig());
    const text = await response.text();
    expect(text.match(/event: response\.failed/g)?.length).toBe(1);
    const failure = failureFrame(text);
    expectStallError(failure.response.error);
    expect(httpStatusFromTerminalError(failure.response.error)).toBe(504);
    expectLoggedStall(failure);
    expect(text).toContain('"type":"upstream_error"');
    expect(text).not.toContain("proxy_error");
  });

  test("a stalled buffered body preserves 504 and the bounded stall detail", async () => {
    takeInheritedSpendHome();
    mockFetch(() => stalled(false));
    const response = await responses(stallConfig(), { body: { model: claudeModel, input: "Hi", stream: false } });
    expect(response.status).toBe(504);
    const body = await response.json() as { error: { message: string } };
    expectStallDetail({ status: response.status, upstreamError: body.error.message });
  });

  test("terminal-guard 429 wait longer than the stall budget still succeeds (heartbeats)", async () => {
    takeInheritedSpendHome();
    mockFetch(replayTurn);
    const response = await responses(stallConfig(retryConfig(1, 1_500)));
    const text = await response.text();
    // Heartbeats during the 1.5s backoff keep the 1s stall budget from expiring.
    expect(calls).toBe(3);
    expect(text).toContain("response.completed");
    expect(text).not.toContain("upstream_stall_timeout");
  }, 5_000);

  test("openai-chat provider without terminalContinuationGuard does not re-ask", async () => {
    await expectSingleTurn(openAiChatConfig());
  });

  test("openai-chat provider with terminalContinuationGuard false does not re-ask", async () => {
    await expectSingleTurn(openAiChatConfig(false));
  });

  test("openai-chat provider with terminalContinuationGuard re-asks once and forwards the tool call", async () => {
    takeInheritedSpendHome();
    mockTurns(chatFirstTurn, chatContinuationTurn);
    await expectToolTurn(await responses(openAiChatConfig(true), { body: responseBody(true, chatModel) }));
    const messages = requestBodies[1]?.messages as Array<{ role?: string; content?: unknown }>;
    expect(messages.some(m => m.role === "developer" || m.role === "system")).toBe(true);
  });

  test("synthetic Antigravity continuation 401 does not rotate accounts", async () => {
    const { restore } = installHome("ocx-antigravity-continuation-");
    try {
      await saveCredential("google-antigravity", {
        access: "access-a", refresh: "refresh-a", expires: Date.now() + 3_600_000, accountId: "account-a", projectId: "project-a", source: "oauth",
      });
      const a = getAccountSet("google-antigravity")!.activeAccountId;
      await saveCredential("google-antigravity", {
        access: "access-b", refresh: "refresh-b", expires: Date.now() + 3_600_000, accountId: "account-b", projectId: "project-b", source: "oauth",
      }, { addAccount: true });
      await setActiveAccount("google-antigravity", a);
      takeInheritedSpendHome();
      const antigravityConfig = {
        port: 0, defaultProvider: "google-antigravity",
        providers: {
          "google-antigravity": {
            adapter: "google", modelAdapters: { "gemini-3.8-flash": "openai-chat" },
            baseUrl: "https://example.test/v1", authMode: "oauth", googleMode: "cloud-code-assist",
            terminalContinuationGuard: true, models: ["gemini-3.8-flash"],
          },
        },
      } as OcxConfig;
      const auth: string[] = [];
      globalThis.fetch = (async (_input, init) => {
        auth.push(new Headers(init?.headers).get("authorization") ?? "");
        if (auth.length === 1) return sse(chatFirstTurn);
        if (auth.length === 2) return Response.json({ error: { message: "unauthorized" } }, { status: 401 });
        return sse(chatContinuationTurn);
      }) as typeof fetch;
      const response = await responses(antigravityConfig, { body: responseBody(true, "google-antigravity/gemini-3.8-flash", "Please fix the file") });
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain("Provider continuation error 401");
      expect(body).not.toContain("exec_command");
      expect(auth).toEqual(["Bearer access-a", "Bearer access-a"]);
    } finally {
      releaseSpendHome();
      restore();
    }
  });

  test("combo attempts do not run an opted-in openai-chat terminal guard", async () => {
    const comboConfig = {
      ...openAiChatConfig(true),
      combos: { guarded: { strategy: "failover", targets: [{ provider: "glm-gw", model: "glm-5.2" }] } },
    } as OcxConfig;
    await expectSingleTurn(comboConfig, responseBody(true, "combo/guarded"));
  });

  test("routed compaction does not run an opted-in openai-chat terminal guard", async () => {
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "earlier turn" }] },
      { type: "compaction_trigger" },
    ];
    await expectSingleTurn(openAiChatConfig(true), responseBody(true, chatModel, input), true);
  });
});
