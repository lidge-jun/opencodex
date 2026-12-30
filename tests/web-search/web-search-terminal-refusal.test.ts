import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildResponseJSON } from "../../src/bridge";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import { guardTerminalEventStream } from "../../src/server/responses/terminal-guard";
import type { AdapterEvent, OcxConfig, OcxUsage } from "../../src/types";
import type { ProviderAdapter } from "../../src/adapters/base";
import { parseRequest } from "../../src/responses/parser";
import { runWithWebSearch } from "../../src/web-search/loop";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

/**
 * #7148: a refusal that ends an iteration carrying a complete web_search call must end the turn.
 * Running the search and re-asking would send the refused context back to the model, the same
 * re-send the Responses bridge's terminal `response.failed` exists to prevent.
 */
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const cases = [true, false, undefined].flatMap(terminalRefusalAsFailed =>
  ["direct", "hidden", "rotated"].map(path => ({ terminalRefusalAsFailed, path, reason: "content_filter", unfinished: false })))
  .concat([{ terminalRefusalAsFailed: false, path: "direct", reason: "max_output_tokens", unfinished: true },
    { terminalRefusalAsFailed: false, path: "direct", reason: "max_output_tokens", unfinished: false }]);
test.each(cases)("a refused web_search iteration stops and meters usage: %j", async ({ terminalRefusalAsFailed, path, reason, unfinished }) => {
  const hasPrior = path !== "direct";
  const reported: (OcxUsage | undefined)[] = [];
  const rotated: OcxUsage[] = [];
  let searchFetches = 0;
  globalThis.fetch = (async () => {
    searchFetches++;
    return Response.json({ results: [{ title: "Fixture", url: "https://example.test/r", content: "result" }] });
  }) as typeof fetch;
  let routedSends = 0;
  const adapter: ProviderAdapter = {
    name: "mock-refusal",
    buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
    fetchResponse: async (_req, ctx) => {
      ctx?.onPhysicalSend?.({ ordinal: 1 });
      routedSends++;
      return new Response("ok", { status: path === "rotated" && routedSends === 2 ? 429 : 200 });
    },
    async *parseStream() {
      yield { type: "tool_call_start", id: "search-1", name: "web_search" } satisfies AdapterEvent;
      yield { type: "tool_call_delta", arguments: JSON.stringify({ query: "fixture query" }) } satisfies AdapterEvent;
      yield { type: "tool_call_end", ...(unfinished && !(hasPrior && routedSends === 1) ? { incomplete: true as const } : {}) } satisfies AdapterEvent;
      if (hasPrior && routedSends === 1) {
        yield { type: "done", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } satisfies AdapterEvent;
        return;
      }
      yield {
        type: "incomplete", reason, ...(reason === "content_filter" ? { retryable: false } : {}),
        message: 'upstream ended the turn with stop_reason "refusal"',
        usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      } satisfies AdapterEvent;
    },
    async parseResponse() { throw new Error("parseResponse must be unreachable"); },
  };

  const response = await runWithWebSearch({
    parsed: parseRequest({ model: "routed/model", input: "hi", stream: true, tools: [{ type: "web_search" }] }),
    adapter,
    incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
    backend: "exa",
    exaApiKey: "synthetic-exa-key",
    hostedTool: { type: "web_search" },
    selectedForwardHeaders: new Headers(),
    settings: { model: "exa-fixture-model", reasoning: "low", timeoutMs: 30_000 },
    maxSearches: 2,
    terminalRefusalAsFailed,
    on429: async () => ({ adapter, recoveryKind: "oauth-account-429" }),
    onRotatedUsage: usage => { rotated.push(usage); return true; },
    onUsage: usage => reported.push(usage),
  });
  const text = await response.text();

  expect(routedSends).toBe(path === "rotated" ? 3 : hasPrior ? 2 : 1);
  expect(searchFetches).toBe(hasPrior ? 1 : 0);
  expect(reported).toEqual([expect.objectContaining({
    inputTokens: path === "hidden" ? 110 : 10, outputTokens: path === "hidden" ? 23 : 3,
    totalTokens: path === "hidden" ? 133 : 13,
  })]);
  expect(rotated).toEqual(path === "rotated" ? [expect.objectContaining({ inputTokens: 100, outputTokens: 20 })] : []);
  const terminal = text.split("\n").filter(line => line.startsWith("data: {"))
    .map(line => JSON.parse(line.slice(6))).find(frame => frame.type === `response.${terminalRefusalAsFailed ? "failed" : "incomplete"}`);
  expect(terminal.response.usage).toMatchObject({ input_tokens: 10, output_tokens: 3, total_tokens: 13 });
  expect(text).toContain(`event: response.${terminalRefusalAsFailed ? "failed" : "incomplete"}`);
  if (terminalRefusalAsFailed) expect(text).toContain('"code":"invalid_prompt"');
  else expect(text).toContain(`"reason":"${reason}"`);
  expect(text).not.toContain("event: response.completed");
});

// The hosted search and image loops deliver Anthropic turns themselves, so they handle the Browser Use marker too.
describe("a Browser Use marker in a hosted loop", () => {
  const marker = '::browser-complete{title="Checked the preview"}';
  const answer = "The page shows the right price.";
  const progress = "Reading the page.";
  type Reply = { text?: string; thinkingAt?: number; thinking?: string; search?: string; tool?: boolean; toolFirst?: boolean; stop?: string };
  type Wire = { messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>; tools: Array<{ name: string }> };

  let release = () => {};
  let bodies: Wire[];
  let searches: number;
  beforeEach(() => { release = acquireOwnedSpendHome(); });
  afterEach(() => release());

  function sse(reply: Reply, turn: number): Response {
    const blocks: Array<{ start: object; deltas: object[] }> = [];
    const thinkingBlock = (thinking: string) => blocks.push({ start: { type: "thinking", thinking: "" }, deltas: [
      { type: "thinking_delta", thinking }, { type: "signature_delta", signature: Buffer.from("s".repeat(96)).toString("base64") } ] });
    const textBlock = (text: string) => text && blocks.push({ start: { type: "text", text: "" }, deltas: [{ type: "text_delta", text }] });
    const toolBlock = (id: string, name: string, input: object) => blocks.push({ start: { type: "tool_use", id, name, input: {} },
      deltas: [{ type: "input_json_delta", partial_json: JSON.stringify(input) }] });
    if (reply.thinking) thinkingBlock(reply.thinking);
    if (reply.text !== undefined && reply.thinkingAt !== undefined) {
      textBlock(reply.text.slice(0, reply.thinkingAt));
      thinkingBlock(progress);
      textBlock(reply.text.slice(reply.thinkingAt));
    // Splitting inside the marker proves that it is recognized across deltas.
    } else if (reply.text !== undefined) blocks.push({ start: { type: "text", text: "" },
      deltas: [reply.text.slice(0, 7), reply.text.slice(7)].map(text => ({ type: "text_delta", text })) });
    if (reply.search) toolBlock(`toolu_search_${turn}`, "web_search", { query: reply.search });
    if (reply.tool) toolBlock(`toolu_${turn}`, "read_page", {});
    if (reply.toolFirst) blocks.reverse();
    const frames: Array<{ type: string } & Record<string, unknown>> = [
      { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } },
      ...blocks.flatMap((block, index) => [
        { type: "content_block_start", index, content_block: block.start },
        ...block.deltas.map(delta => ({ type: "content_block_delta", index, delta })),
        { type: "content_block_stop", index },
      ]),
      { type: "message_delta", delta: { stop_reason: reply.stop ?? (reply.search || reply.tool ? "tool_use" : "end_turn") }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  }

  type Hosted = "web_search" | "image_generation";
  async function run(replies: Reply[], { hosted = "web_search" as Hosted, stream = true, live = false, browser = true, maxSearches = 3, baseUrl = "https://example.test" } = {}) {
    bodies = [];
    searches = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input) === "https://api.exa.ai/search") {
        searches++;
        return Response.json({ results: [{ title: "Fixture", url: "https://example.invalid/fixture", text: "Gathered result" }] });
      }
      expect(String(input)).toStartWith(`${baseUrl}/`);
      bodies.push(JSON.parse(String(init?.body)) as Wire);
      const reply = replies[bodies.length - 1];
      if (!reply) throw new Error("unexpected extra send");
      return sse(reply, bodies.length);
    }) as typeof fetch;
    const config = {
      port: 0, defaultProvider: "claude-se",
      providers: {
        "claude-se": { adapter: "anthropic", baseUrl, apiKey: "synthetic-not-a-key" },
        xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", apiKey: "synthetic-not-a-key" },
      },
      images: { bridgeEnabled: true },
      webSearchSidecar: { enabled: true, backend: "exa", exaApiKey: "synthetic-not-a-key", maxSearchesPerTurn: maxSearches, streamRoutedModelOutput: live },
    } as unknown as OcxConfig;
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-5-5", stream,
        input: [
          { role: "user", content: "Which price is shown?" },
          ...(browser ? [
            { type: "function_call", namespace: "mcp__cua_repl", name: "js", call_id: "call_1", arguments: "{}" },
            { type: "function_call_output", call_id: "call_1", output: "OK" },
          ] : []),
        ],
        tools: [
          { type: "namespace", name: "mcp__cua_repl", tools: [{ type: "function", name: "js", description: "Use the browser", parameters: { type: "object" } }] },
          { type: "function", name: "read_page", description: "Read a page", parameters: { type: "object" } },
          { type: hosted },
        ],
      }),
    }), config, log);
    const body = await response.text();
    const frames = stream ? body.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6))) : [];
    const terminals = frames.filter(frame => /^response\.(completed|incomplete|failed)$/.test(frame.type));
    if (stream) expect(terminals).toHaveLength(1);
    const final = stream ? terminals[0].response : JSON.parse(body);
    const items = ((final.output ?? []) as Array<{ type: string; phase?: string; content?: Array<{ text: string; annotations?: Array<{ url: string }> }> }>)
      .filter(item => item.type === "message");
    const messages = items.map(item => [item.phase, item.content?.[0]?.text]);
    const sources = items.map(item => (item.content?.[0]?.annotations ?? []).map(source => source.url));
    const deltas = frames.filter(frame => frame.type === "response.output_text.delta").map(frame => frame.delta).join("");
    return { final, messages, sources, deltas, log };
  }

  const shown = [["commentary", marker], ["final_answer", answer]];
  const variants = [false, true].flatMap(live => [true, false].map(stream => ({ live, stream })));
  const loops = [
    ...variants.map(variant => ({ hosted: "web_search" as const, ...variant })),
    // The image bridge refuses requests that are not streamed.
    { hosted: "image_generation" as const, live: false, stream: true },
  ];

  test("an inline answer follows the marker without another send", async () => {
    for (const { hosted, live, stream } of loops) {
      const { final, messages, deltas } = await run([{ text: `${marker}\n\n${answer}` }], { hosted, live, stream });
      expect(bodies[0]!.tools.map(entry => entry.name)).toContain(hosted === "web_search" ? "web_search" : "image_gen");
      expect([final.status, messages]).toEqual(["completed", shown]);
      if (stream) expect(deltas).toBe(marker + answer);
      expect(bodies).toHaveLength(1);
    }
  });

  test("a marker on its own asks for the answer once", async () => {
    for (const { hosted, live, stream } of loops) {
      const { final, messages, deltas, log } = await run([{ thinking: "Looked at it.", text: marker }, { text: answer }], { hosted, live, stream });
      expect([final.status, messages]).toEqual(["completed", shown]);
      if (stream) expect(deltas).toBe(marker + answer);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
      const [reply, nudge] = bodies[1]!.messages.slice(-2);
      expect(reply).toMatchObject({ role: "assistant", content: [{ type: "thinking" }, { type: "text", text: marker }] });
      expect(nudge!.content[0]!.text).toContain("browser completion marker");
      // The log meters both sends. The client reads the last one, except after the image loop, which reports the whole turn.
      expect(log.usage?.inputTokens).toBe(20);
      expect(final.usage.input_tokens).toBe(hosted === "web_search" ? 10 : 20);
    }
  });

  test("a marker with a long title asks for the answer too", async () => {
    for (const { hosted, live, stream } of loops) {
      const long = marker.replace("Checked", "Checked ".repeat(60).trim());
      const { final, messages } = await run([{ text: long }, { text: answer }], { hosted, live, stream });
      expect(final.status).toBe("completed");
      expect(messages).toEqual([["commentary", long], ["final_answer", answer]]);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!.messages.at(-2)).toMatchObject({ role: "assistant", content: [{ type: "text", text: long }] });
    }
  });

  test("a second marker or an empty reply fails the turn", async () => {
    for (const { hosted, live, stream } of loops) for (const text of [marker, ""]) {
      const { final, log } = await run([{ text: marker }, { text }], { hosted, live, stream });
      expect([final.status, final.error.code]).toEqual(["failed", "terminal_continuation_failed"]);
      expect(bodies).toHaveLength(2);
      expect(log.usage?.inputTokens).toBe(20);
    }
  });

  test("an upstream failure after the re-ask reports the usage of both sends", async () => {
    for (const { hosted, live, stream } of loops) {
      const { final, log } = await run([{ text: marker }, { thinking: "Hm.", stop: "error" }], { hosted, live, stream });
      expect(final.status).toBe("failed");
      expect(final.error.code).not.toBe("terminal_continuation_failed");
      expect(bodies).toHaveLength(2);
      expect([final.usage?.input_tokens, log.usage?.inputTokens]).toEqual([20, 20]);
    }
  });

  test("a tool call, another stop reason or a turn without Browser Use is left alone", async () => {
    for (const { hosted, live, stream } of loops) {
      expect((await run([{ text: marker, tool: true }], { hosted, live, stream })).final.output.at(-1)).toMatchObject({ type: "function_call", name: "read_page" });
      expect(bodies).toHaveLength(1);
      const late = await run([{ text: `${marker}\n\n${answer}`, tool: true, toolFirst: true }], { hosted, live, stream });
      expect(late.messages.map(([, text]) => text)).toEqual([`${marker}\n\n${answer}`]);
      expect((await run([{ text: marker, stop: "max_tokens" }], { hosted, live, stream })).final.status).toBe("incomplete");
      expect(bodies).toHaveLength(1);
      expect((await run([{ text: marker }], { hosted, live, stream, browser: false })).messages).toEqual([["final_answer", marker]]);
      expect(bodies).toHaveLength(1);
    }
  });

  test("the sources of a search belong to the answer, not to the marker", async () => {
    for (const { live, stream } of variants) {
      for (const replies of [[{ text: `${marker}\n\n${answer}` }], [{ text: marker }, { text: answer }]]) {
        const { final, messages, sources } = await run([{ search: "price" }, ...replies], { live, stream });
        expect([final.status, messages]).toEqual(["completed", shown]);
        expect(sources).toEqual([[], ["https://example.invalid/fixture"]]);
      }
    }
  });

  test("gathered search results stay in the history of the re-ask", async () => {
    for (const live of [false, true]) {
      const { final, messages } = await run([{ search: "price" }, { text: marker }, { text: answer }], { live });
      expect([final.status, messages]).toEqual(["completed", shown]);
      expect(searches).toBe(1);
      expect(JSON.stringify(bodies[2]!.messages)).toContain("Gathered result");
      expect(JSON.stringify(bodies[2]!.messages.slice(0, 4).map(message => message.role)))
        .toBe(JSON.stringify(bodies[1]!.messages.slice(0, 4).map(message => message.role)));
    }
  });

  test("a search after the re-ask does not earn a second one", async () => {
    for (const live of [false, true]) {
      const { final } = await run([{ text: marker }, { search: "price" }, { text: marker }], { live });
      expect([final.status, final.error.code]).toEqual(["failed", "terminal_continuation_failed"]);
      expect(searches).toBe(1);
      expect(bodies).toHaveLength(3);
    }
  });

  test("the re-ask still works once the search allowance is used up", async () => {
    for (const live of [false, true]) {
      const { final, messages } = await run([{ search: "price" }, { text: marker }, { text: answer }], { live, maxSearches: 1 });
      expect([final.status, messages]).toEqual(["completed", shown]);
      const text = JSON.stringify(bodies[2]!.messages);
      expect(text.split("using the web search results already gathered above").length - 1).toBe(1);
      expect(text.indexOf("using the web search results already gathered above")).toBeLessThan(text.indexOf("browser completion marker"));
    }
  });

  // Only Anthropic's own endpoint sends progress updates. Elsewhere the same blocks are ordinary thinking.
  for (const [kind, baseUrl] of [["a progress update", "https://api.anthropic.com"], ["thinking", "https://example.test"]] as const) {
    test(`${kind} before or inside the marker leaves the sources to the answer`, async () => {
      for (const { live, stream } of variants) {
        for (const [lead, thinkingAt] of [["\n\n", 2], ["", 9]] as const) {
          const { final, messages, sources } = await run([{ search: "price" }, { text: `${lead}${marker}\n\n${answer}`, thinkingAt }], { live, stream, baseUrl });
          expect(messages.some(([, text]) => text === progress)).toBe(kind === "a progress update");
          expect([final.status, messages.at(-1)]).toEqual(["completed", ["final_answer", answer]]);
          expect(sources.at(-1)).toEqual(["https://example.invalid/fixture"]);
          expect(sources.slice(0, -1).flat()).toEqual([]);
        }
        // A reply that is not the marker, or never completes it, keeps its sources when no answer follows.
        for (const reply of [{ text: ":)" }, { text: marker.slice(0, 30), stop: "max_tokens" }]) {
          const { sources } = await run([{ search: "price" }, { ...reply, thinkingAt: reply.text.length }], { live, stream, baseUrl });
          expect(sources[0]).toEqual(["https://example.invalid/fixture"]);
        }
        // Live reasoning that waited for more text is not lost when the reply breaks off or a search follows.
        const cut = { text: marker.slice(0, 30), thinkingAt: 30 };
        if (live) for (const replies of [[{ ...cut, stop: "error" }], [{ ...cut, search: "price" }, { text: answer }]]) {
          const { final } = await run(replies, { live, stream, baseUrl });
          expect(JSON.stringify(final.output)).toContain(kind === "a progress update" ? progress : '"type":"reasoning"');
        }
      }
    });
  }

  test("a buffered JSON response keeps the sources for the message after the marker only", () => {
    const url = "https://example.invalid/fixture";
    const sources = (boundary: { keepSources?: true }) => (buildResponseJSON([
      { type: "web_search_call_end", id: "ws_1", queries: ["price"], sources: [{ url }] },
      { type: "text_delta", text: marker },
      { type: "assistant_boundary", ...boundary },
      { type: "text_delta", text: answer },
      { type: "done" },
    ], "routed/model").output as Array<{ type: string; content: Array<{ annotations: Array<{ url: string }> }> }>)
      .filter(item => item.type === "message").map(item => item.content[0]!.annotations.map(source => source.url));
    expect(sources({ keepSources: true })).toEqual([[], [url]]);
    expect(sources({})).toEqual([[url], []]);
  });

  const delta = (text: string): AdapterEvent => ({ type: "text_delta", text });
  const done: AdapterEvent = { type: "done", stopReason: "end_turn" };
  const head = delta(marker.slice(0, 9));
  const reasoning: AdapterEvent[] = [{ type: "thinking_delta", thinking: "Hm." }, { type: "thinking_signature", signature: "sig" }];
  const guarded = (source: () => AsyncGenerator<AdapterEvent>) => guardTerminalEventStream({
    parsed: { modelId: "claude", stream: true, options: {}, context: { messages: [
      { role: "user", content: "Which price is shown?", timestamp: 1 },
      { role: "toolResult", toolCallId: "call_1", toolName: "mcp__cua_repl__js", content: "ok", isError: false, timestamp: 2 },
    ] } },
    adapterName: "anthropic", firstEvents: source(),
    continuation: () => { throw new Error("no continuation expected"); },
  });

  test("reasoning inside a possible marker leaves the sources to the text after it, if any", async () => {
    const boundary: AdapterEvent = { type: "assistant_boundary", keepSources: true };
    const visible = (events: AdapterEvent[]) => events.filter(event => event.type !== "heartbeat" && (event.type !== "text_delta" || event.text));
    const output = async (events: AdapterEvent[]) => visible(await Array.fromAsync(guarded(async function* () { yield* events; })));
    const rest = delta(marker.slice(9));
    expect(await output([head, ...reasoning, rest, delta(answer), done])).toEqual([head, boundary, ...reasoning, rest, boundary, delta(answer), done]);
    const tool: AdapterEvent = { type: "tool_call_start", name: "exec_command", id: "call_2" };
    for (const end of [[done], [delta(""), done], [{ ...done, stopReason: "max_tokens" }], [tool, { type: "tool_call_end" }, done], []] as AdapterEvent[][]) {
      expect(await output([head, ...reasoning, ...end])).toEqual(visible([head, ...reasoning, ...end]));
    }
    // Long reasoning is not held back until the turn ends, be it many parts or a few large ones.
    for (const [length, thinking] of [[1_100, "Hm."], [3, "x".repeat(40_000)]] as const) {
      const long = Array.from({ length }, (): AdapterEvent => ({ type: "thinking_delta", thinking }));
      expect(await output([head, ...long, done])).toEqual([head, boundary, ...long, done]);
    }
  });

  test("reasoning that waits for more text shows the provider is alive and survives a failed read", async () => {
    const failure = new Error("source read failed");
    const source = async function* () { try { yield head; yield* reasoning; } finally { throw failure; } };
    const output: AdapterEvent[] = [];
    await expect((async () => { for await (const event of guarded(source)) output.push(event); })()).rejects.toBe(failure);
    expect(output).toEqual([head, { type: "heartbeat" }, { type: "heartbeat" }, ...reasoning]);
    // A client that leaves meanwhile still learns that the source could not be closed.
    const left = guarded(source);
    for (let i = 0; i < 2; i++) await left.next();
    await expect(left.return(undefined)).rejects.toBe(failure);
  });
});
