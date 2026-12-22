import { afterEach, expect, test } from "bun:test";
import { createAnthropicAdapter } from "../../src/adapters/anthropic";
import type { ProviderAdapter } from "../../src/adapters/base";
import type { AdapterEvent, OcxParsedRequest, OcxUsage } from "../../src/types";
import { runWithWebSearch } from "../../src/web-search/loop";
import { createAdvisorSidecarStep } from "../../src/server/responses/advisor-slot";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const usage = (n: number): OcxUsage => ({ inputTokens: n, outputTokens: 1, totalTokens: n + 1 });
const call = (name: string, id: string, incomplete = false): AdapterEvent[] => [
  { type: "tool_call_start", id, name },
  { type: "tool_call_delta", arguments: JSON.stringify(name === "advisor" ? { question: id } : { query: id }) },
  { type: "tool_call_end", ...(incomplete ? { incomplete: true } : {}) },
];
const answer: AdapterEvent[] = [{ type: "text_delta", text: "Final answer" }, { type: "done", usage: usage(30) }];

async function drive(passes: AdapterEvent[][], maxSearches = 1, clientAdvisor = false, toolChoice?: OcxParsedRequest["options"]["toolChoice"], cooling = false) {
  const consultations: string[] = [];
  const searches: string[] = [];
  const requests: OcxParsedRequest[] = [];
  const reported: (OcxUsage | undefined)[] = [];
  const advisor = createAdvisorSidecarStep({
    consult: async (_parsed, _reason, question) => {
      consultations.push(question!);
      if (cooling) return { ok: false, isError: true, blocked: "cooldown" as const, content: "Advisor is unavailable." };
      return { ok: true, isError: false, content: `advice for ${question}` };
    },
    formatUnavailable: () => "Advisor unavailable: request limit",
  });
  globalThis.fetch = (async (_url, init) => {
    searches.push(String(init?.body));
    return Response.json({ results: [] });
  }) as typeof fetch;
  let events: AdapterEvent[] = [];
  const adapter: ProviderAdapter = {
    name: "fixture",
    buildRequest(parsed) {
      requests.push(structuredClone(parsed));
      events = passes[Math.min(requests.length - 1, passes.length - 1)]!;
      return { url: "https://worker.test/v1", method: "POST", headers: {}, body: "{}" };
    },
    fetchResponse: async (_request, ctx) => {
      ctx?.onPhysicalSend?.({ ordinal: 1 });
      return new Response("fixture");
    },
    async *parseStream() { yield* events; },
  };
  const response = await runWithWebSearch({
    parsed: { modelId: "fixture", stream: true, options: { toolChoice }, context: {
      messages: [], tools: [
        { name: "web_search", description: "Search", parameters: {} },
        { name: "advisor", description: "Advisor", parameters: {}, ...(clientAdvisor ? {} : { advisor: true }) },
        { name: "write", description: "Write", parameters: {} },
      ],
    } },
    adapter, ...(clientAdvisor ? {} : { advisor }), backend: "exa", exaApiKey: "fixture", hostedTool: { type: "web_search" },
    settings: { model: "fixture", reasoning: "low", timeoutMs: 1000 }, maxSearches,
    incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
    onUsage: value => reported.push(value),
  });
  const text = await response.text();
  const frames = text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const terminal = frames.find(frame => frame.type === "response.completed" || frame.type === "response.failed");
  return { consultations, searches, requests, reported, text, terminal };
}

const advisorLimitChoices: OcxParsedRequest["options"]["toolChoice"][] = [
  undefined, "required",
  { allowedTools: ["advisor", "web_search"], mode: "required" },
  // Direct-loop controls only: the web-search planner rejects Advisor-only choices.
  { name: "advisor" }, { allowedTools: ["advisor"], mode: "required" },
];
test.each(["stale", "mixed"])("a withdrawn Advisor cannot restart the search worker (%s)", async mode => {
  const stale = call("advisor", "private-stale");
  const next = mode === "mixed" ? [...stale, ...call("write", "real-call"), ...answer] : [...stale, { type: "done", usage: usage(30) } as const];
  const result = await drive([[...call("advisor", "first"), { type: "done", usage: usage(10) }], next], 1, false, undefined, true);
  expect(result.requests).toHaveLength(2);
  expect(result.consultations).toHaveLength(1);
  expect(result.text).not.toContain("private-stale");
  expect(result.text).toContain(mode === "mixed" ? "real-call" : "undeclared_tool_call");
  if (mode === "mixed") expect(result.text).toContain("Final answer");
});

const search = { type: "tool_use", id: "search1", name: "web_search", input: { query: "the search", extra: "preserve" } };
const withdrawn = { type: "tool_use", id: "stale1", name: "advisor", input: { question: "private echo" } };
const thinking = { type: "thinking", thinking: "signed reasoning", signature: "original-signature" };
type Block = Record<string, unknown>;

function anthropicLeg(blocks: Block[]) {
  const frames = [
    { type: "message_start", message: { content: [], usage: { input_tokens: 2 } } },
    ...blocks.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block.type === "text" ? { ...block, text: "" } : block },
      ...(block.type === "text" ? [{ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }] : []),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: blocks.some(block => block.type === "tool_use") ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
}

async function driveAnthropic(blocks: Block[], initiallyCooling = true, following: Block[][] = [[{ type: "text", text: "Final answer" }]]) {
  const first = { ...withdrawn, id: "first", input: { question: "start cooldown" } };
  const legs = [...(initiallyCooling ? [] : [[first]]), blocks, ...following];
  const consultations: string[] = [], searches: string[] = [];
  const bodies: { messages: { role: string; content: Block[] }[] }[] = [];
  const advisor = createAdvisorSidecarStep({
    async consult(_parsed, _reason, question) {
      consultations.push(question!);
      return { ok: false, isError: true, blocked: "cooldown", content: "Unavailable" };
    },
    formatUnavailable: () => "Unavailable",
  }, initiallyCooling);
  const adapter = createAnthropicAdapter({ adapter: "anthropic", apiKey: "fixture", baseUrl: "https://worker.test" }, "none");
  globalThis.fetch = (async (_url, init) => {
    searches.push(JSON.parse(String(init?.body)).query);
    return Response.json({ results: [{ url: "https://source.test", title: "Search result" }] });
  }) as typeof fetch;
  const response = await runWithWebSearch({
    parsed: { modelId: "claude-sonnet-4-6", stream: true, options: {}, context: {
      messages: [{ role: "user", content: "Question", timestamp: 0 }],
      tools: [{ name: "web_search", description: "Search", parameters: {} },
        ...(!initiallyCooling ? [{ name: "advisor", description: "Advisor", parameters: {}, advisor: true }] : [])],
    } },
    advisor, adapter: { ...adapter, async fetchResponse(request, ctx) {
      ctx?.onPhysicalSend?.({ ordinal: 1 });
      bodies.push(JSON.parse(String(request.body)));
      if (bodies.length > legs.length) throw new Error("Unexpected extra worker send");
      return anthropicLeg(legs[bodies.length - 1]!);
    } },
    clientToolCatalogRestriction: { declaredToolNames: new Set(), bareCustomToolNames: new Set() },
    backend: "exa", exaApiKey: "fixture", hostedTool: { type: "web_search" },
    settings: { model: "fixture", reasoning: "low", timeoutMs: 1000 }, maxSearches: 1,
    incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
  });
  return { text: await response.text(), bodies, consultations, searches };
}

test.each([
  { label: "ordinary search", calls: [search], initiallyCooling: true },
  { label: "withdrawal during request", calls: [withdrawn, search], initiallyCooling: false },
  { label: "two stale echoes", calls: [search, withdrawn, { ...withdrawn, id: "stale2" }], initiallyCooling: true },
])("Anthropic cooldown replays exact blocks and pairs every search or withdrawn call ($label)", async ({ calls, initiallyCooling }) => {
  const blocks = [thinking, { type: "redacted_thinking", data: "opaque" }, ...calls];
  const { text, bodies, consultations, searches } = await driveAnthropic(blocks, initiallyCooling);
  expect(consultations).toEqual(initiallyCooling ? [] : ["start cooldown"]);
  expect(searches).toEqual(["the search"]);
  expect(text).toContain("Final answer");
  expect(text).not.toContain("private echo");
  expect(text).not.toContain("stale1");
  expect(bodies).toHaveLength(initiallyCooling ? 2 : 3);
  const messages = bodies.at(-1)!.messages;
  const index = messages.findIndex(message => message.role === "assistant" && message.content.some(block => block.id === search.id));
  expect(messages[index]?.content).toEqual(blocks);
  const results = messages[index + 1]!.content.filter(block => block.type === "tool_result");
  expect(results.map(result => result.tool_use_id)).toEqual(calls.map(call => call.id));
  for (const [i, result] of results.entries()) {
    if (calls[i]!.name === "advisor") expect(result).toMatchObject({ content: "Unavailable", is_error: true });
    else expect(result.content).toContain("https://source.test");
  }
});

test.each([
  [withdrawn],
  [withdrawn, search, { type: "tool_use", id: "unauthorized", name: "illegal", input: {} }],
])("Anthropic cooldown refuses stale-only or undeclared client calls without another worker send", async (...calls) => {
  const { text, bodies, consultations, searches } = await driveAnthropic([thinking, ...calls]);
  expect(text).toContain("undeclared_tool_call");
  expect(text).not.toContain("private echo");
  expect(bodies).toHaveLength(1);
  expect(consultations).toEqual([]);
  expect(searches).toEqual([]);
});

test("an Anthropic worker answer with only a stale Advisor call needs no continuation", async () => {
  const { text, bodies, consultations, searches } = await driveAnthropic([withdrawn, { type: "text", text: "Usable answer" }]);
  expect(text).toContain("Usable answer");
  expect(text).toContain("response.completed");
  expect(text).not.toContain("private echo");
  expect(bodies).toHaveLength(1);
  expect(consultations).toEqual([]);
  expect(searches).toEqual([]);
});

test("withheld Advisor adds no worker allowance to repeated Anthropic searches", async () => {
  const followups = [2, 3, 4, 5].map(i => [{ ...search, id: `search${i}` }, { ...withdrawn, id: `stale${i}` }]);
  const { text, bodies, consultations, searches } = await driveAnthropic([search, withdrawn], true, followups);
  expect(text).toContain("web-search loop exceeded its iteration cap");
  expect(bodies).toHaveLength(4); // one search plus the ordinary final-answer/recovery ceiling
  expect(consultations).toEqual([]);
  expect(searches).toEqual(["the search"]);
});

test.each(advisorLimitChoices)("Advisor limit reports every billed worker leg once (choice=%j)", async toolChoice => {
  const result = await drive(Array.from({ length: 5 }, (_, i) => [
    ...call("advisor", `advisor-${i}`), { type: "done", usage: usage(10) },
  ]), 1, false, toolChoice);
  expect(result.consultations).toHaveLength(3);
  expect(result.requests).toHaveLength(5);
  expect(result.text).toContain("advisor_continuation_limit");
  expect(result.text).not.toContain("advisor-0");
  expect(result.reported).toEqual([expect.objectContaining({ inputTokens: 50, outputTokens: 5, totalTokens: 55 })]);
  expect(result.requests[3]!.context.tools!.some(tool => tool.advisor)).toBe(false);
});

test("Advisor and search preserve separate allowances and worker usage", async () => {
  const result = await drive([
    [...call("advisor", "private-question-1"), { type: "done", usage: usage(10) }],
    [...call("web_search", "search-1"), { type: "done", usage: usage(20) }],
    [...call("advisor", "private-question-2"), { type: "done", usage: usage(25) }],
    answer,
  ]);
  expect(result.consultations).toEqual(["private-question-1", "private-question-2"]);
  expect(result.searches).toHaveLength(1);
  expect(result.requests).toHaveLength(4);
  expect(result.text).not.toContain("private-question");
  expect(result.text).toContain("Final answer");
  expect(result.reported).toEqual([expect.objectContaining({ inputTokens: 85, outputTokens: 4 })]);
  expect(result.terminal.response.usage).toMatchObject({ input_tokens: 30, output_tokens: 1 });
});

test.each([true, false])("real client tools take precedence in either order (advisor first=%s)", async first => {
  const advisor = call("advisor", "private-call");
  const real = call("write", "client-call");
  const result = await drive([[...(first ? [...advisor, ...real] : [...real, ...advisor]), { type: "done", usage: usage(10) }]]);
  expect(result.consultations).toHaveLength(0);
  expect(result.searches).toHaveLength(0);
  expect(result.requests).toHaveLength(1);
  expect(result.text).toContain("client-call");
  expect(result.text).not.toContain("private-call");
});

test("incomplete Advisor calls suppress consultation and search execution", async () => {
  const result = await drive([[
    ...call("web_search", "search-1"), ...call("advisor", "private-incomplete", true),
    { type: "done", stopReason: "max_tokens", usage: usage(10) },
  ]]);
  expect(result.consultations).toHaveLength(0);
  expect(result.searches).toHaveLength(0);
  expect(result.requests).toHaveLength(1);
  expect(result.text).not.toContain("private-incomplete");
  expect(result.reported).toEqual([expect.objectContaining({ inputTokens: 10, outputTokens: 1 })]);
});

test.each([true, false])("empty-answer recovery revokes earlier advisor permission (client=%s)", async clientAdvisor => {
  const result = await drive([
    [...call("web_search", "search-1"), { type: "done", usage: usage(10) }],
    [{ type: "done", usage: usage(20) }],
    [...call("advisor", "recovery-private-call"), { type: "done", usage: usage(30) }],
  ], 1, clientAdvisor);
  expect(result.requests).toHaveLength(3);
  expect(result.requests[0]!.context.tools!.some(tool => tool.name === "advisor")).toBe(true);
  expect(result.requests[2]!.context.tools).toEqual([]);
  expect(result.requests[2]!.options.toolChoice).toBe("none");
  expect(result.text).toContain("undeclared_tool_call");
  expect(result.text).not.toContain("recovery-private-call");
  expect(result.text).not.toContain("response.completed");
  expect(result.consultations).toEqual([]);
  expect(result.searches).toHaveLength(1);
  expect(result.reported).toEqual([expect.objectContaining({ inputTokens: 60, outputTokens: 3 })]);
});
