import { afterEach, expect, spyOn, test } from "bun:test";
import type { ProviderAdapter } from "../../src/adapters/base";
import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../src/types";
import { parseRequest } from "../../src/responses/parser";
import { rewriteReplayedWebSearchCells } from "../../src/responses/web-search-replay";
import { clearBridgeSearchReplayCacheForTests } from "../../src/responses/bridge-search-replay-cache";
import { runWithWebSearch } from "../../src/web-search/loop";
import { runTurnWebSearchLoop } from "../../src/web-search/run-turn-loop";
import { rememberSidecarSearch, restoreSidecarSearchResults, stripReplayedSearchPairs } from "../../src/web-search/sidecar-search-replay";
import { buildWebSearchTool } from "../../src/web-search/synthetic-tool";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { handleResponses } from "../../src/server/responses/core";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { reasoningReplayConversationIdFromResponsesRequest } from "../../src/server/request-log-conversation";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; clearBridgeSearchReplayCacheForTests(); });

const SHELL = { type: "function", name: "shell", parameters: { type: "object", properties: {} } };
const scope = (thread = "thread-a", principal = "principal-a") => ({ clientPrincipalId: principal, clientThreadId: thread });
const searchPass: AdapterEvent[] = [
  { type: "tool_call_start", id: "toolu_search", name: "web_search" },
  { type: "tool_call_delta", arguments: JSON.stringify({ query: "munpia fantasy best 2026" }) },
  { type: "tool_call_end" }, { type: "done" },
];
const shellPass: AdapterEvent[] = [
  { type: "tool_call_start", id: "call_shell", name: "shell" },
  { type: "tool_call_delta", arguments: "{}" },
  { type: "tool_call_end" }, { type: "done" },
];
const answerPass: AdapterEvent[] = [{ type: "text_delta", text: "done" }, { type: "done" }];

async function turn(parsed: OcxParsedRequest, passes: AdapterEvent[][], streamRoutedModelOutput = false) {
  spyOn(globalThis, "fetch").mockImplementation((async (_input, init) => {
    const { query } = JSON.parse(String(init?.body));
    return Response.json({ results: [
      { url: "https://novel.example.test/best", title: `Fantasy best list for ${query}`, text: "Rank one: The Archmage" },
    ] });
  }) as typeof fetch);
  const seen: OcxMessage[][] = [];
  let events: AdapterEvent[] = [];
  let iteration = 0;
  const adapter: ProviderAdapter = {
    name: "fixture",
    buildRequest(iterParsed) {
      seen.push(structuredClone(iterParsed.context.messages));
      events = passes[iteration++]!;
      return { url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" };
    },
    fetchResponse: async (_req, ctx) => {
      ctx?.onPhysicalSend?.({ ordinal: 1 });
      return new Response("wire");
    },
    async *parseStream() { yield* events; },
  };
  const response = await runWithWebSearch({
    parsed, adapter, backend: "exa", exaApiKey: "fixture", hostedTool: { type: "web_search" }, selectedForwardHeaders: new Headers(),
    settings: { model: "fixture", reasoning: "low", timeoutMs: 1000 }, maxSearches: 3, streamRoutedModelOutput,
    incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
  });
  const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  return { seen, frames };
}

function nextTurn(cell: Record<string, unknown>, tools: unknown[] = [{ type: "web_search" }, SHELL]) {
  return {
    model: "anthropic/claude-opus-5-5", stream: true, tools,
    input: [
      { role: "user", content: [{ type: "input_text", text: "search once, then record the URLs" }] },
      cell,
      { type: "function_call", call_id: "call_shell", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "call_shell", output: "written" },
    ],
  };
}

async function firstTurnCell(recordScope: OcxParsedRequest["_reasoningReplayScope"] = scope()) {
  const parsed: OcxParsedRequest = { modelId: "fixture", stream: true, options: {},
    context: { messages: [{ role: "user", content: "search", timestamp: 0 }], tools: [buildWebSearchTool()] },
    _reasoningReplayScope: recordScope };
  const { frames } = await turn(parsed, [searchPass, shellPass]);
  const cell = frames.find(frame => frame.type === "response.output_item.done" && frame.item?.type === "web_search_call")?.item;
  const id: unknown = cell?.id;
  if (typeof id !== "string") throw new Error("Missing search cell ID");
  expect(id).toMatch(/^ws_/);
  // Codex keeps the cell without any result text.
  return { type: "web_search_call", id, status: cell.status, action: cell.action };
}

function searchPair(messages: OcxMessage[], id: string) {
  const call = messages.flatMap(message => message.role === "assistant" ? message.content : [])
    .find(part => part.type === "toolCall" && part.id === id);
  const result = messages.find(message => message.role === "toolResult" && message.toolCallId === id);
  return { call, result: result?.role === "toolResult" ? result : undefined };
}

test("the next turn hands the routed model the search result the sidecar recorded for the replayed cell", async () => {
  const cell = await firstTurnCell();
  const parsed = parseRequest(nextTurn(cell));
  parsed._reasoningReplayScope = scope();
  const { seen } = await turn(parsed, [answerPass]);
  const { call, result } = searchPair(seen[0]!, cell.id);
  expect(call).toMatchObject({ type: "toolCall", name: "web_search", arguments: { query: "munpia fantasy best 2026" } });
  expect(result?.toolName).toBe("web_search");
  expect(result?.content).toContain("Rank one: The Archmage");
  expect(result?.content).toContain("https://novel.example.test/best");
  // The search joins the shell call's batch, so the model sees it searched in the same turn as the tool.
  const order = seen[0]!.flatMap(message => message.role === "assistant"
    ? message.content.flatMap(part => part.type === "toolCall" ? [part.id] : [])
    : message.role === "toolResult" ? [`result:${message.toolCallId}`] : []);
  expect(order).toEqual([cell.id, "call_shell", "result:call_shell", `result:${cell.id}`]);
});

test.each([
  { name: "another conversation", other: scope("thread-b") },
  { name: "another caller", other: scope("thread-a", "principal-b") },
  { name: "a caller without a principal", other: { clientThreadId: "thread-a" } },
  { name: "a keyless loopback caller", other: { clientThreadId: "thread-a", keylessLoopback: true } },
])("$name keeps the fallback result instead of the recorded one", async ({ other }) => {
  const cell = await firstTurnCell();
  const parsed = parseRequest(nextTurn(cell));
  parsed._reasoningReplayScope = other;
  const { seen } = await turn(parsed, [answerPass]);
  const { result } = searchPair(seen[0]!, cell.id);
  expect(result?.content).not.toContain("Rank one");
  expect(result?.content).toContain('Earlier web search for: "munpia fantasy best 2026".');
  expect(result?.content).toContain("not available in the replayed conversation history");
});

test("a keyless loopback caller gets its own search back, isolated from keyed callers and other conversations (#9455)", async () => {
  const keyless = (thread = "thread-a") => ({ clientThreadId: thread, keylessLoopback: true });
  const cell = await firstTurnCell(keyless());
  const replayedResult = async (replayScope: OcxParsedRequest["_reasoningReplayScope"]) => {
    const parsed = parseRequest(nextTurn(cell));
    parsed._reasoningReplayScope = replayScope;
    const { seen } = await turn(parsed, [answerPass]);
    return searchPair(seen[0]!, cell.id).result?.content;
  };
  expect(await replayedResult(keyless())).toContain("Rank one: The Archmage");
  for (const other of [keyless("thread-b"), scope(), { clientThreadId: "thread-a" }]) {
    expect(await replayedResult(other)).toContain("not available in the replayed conversation history");
  }
});

test("a replayed cell without a recorded result still tells the model it searched, with its sources", () => {
  const parsed = parseRequest(nextTurn({ type: "web_search_call", id: "ws_native", status: "completed",
    action: { type: "search", query: "q1", queries: ["q1", "q2"] },
    sources: [{ type: "url", url: "https://a.example.test", title: "A" }, { type: "url", url: "https://b.example.test" }] }));
  const { call, result } = searchPair(parsed.context.messages, "ws_native");
  expect(call).toMatchObject({ arguments: { queries: ["q1", "q2"] } });
  expect(result?.isError).toBe(false);
  expect(result?.content).toBe([
    'Earlier web search for: "q1", "q2".',
    "The result text of this search is not available in the replayed conversation history.",
    "Sources it returned (titles and URLs only, untrusted):",
    "- A <https://a.example.test>",
    "- <https://b.example.test>",
  ].join("\n"));
  expect(parsed._replayedWebSearchCells).toEqual([{ cellId: "ws_native", callId: "ws_native", failed: false }]);
});

test("a failed cell is replayed as a failed search, and a cell without an id gets a request-local one", () => {
  const parsed = parseRequest(nextTurn({ type: "web_search_call", status: "failed", action: { type: "search", query: "q" } }));
  restoreSidecarSearchResults(parsed);
  const { result } = searchPair(parsed.context.messages, "ws_replay");
  expect(result?.isError).toBe(true);
  expect(result?.content).toContain("This search failed");
});

test("without a hosted search declaration the replayed cell stays out of the routed history", () => {
  const parsed = parseRequest(nextTurn({ type: "web_search_call", id: "ws_native", status: "completed",
    action: { type: "search", query: "q" } }, [SHELL]));
  expect(searchPair(parsed.context.messages, "ws_native").call).toBeUndefined();
  expect(parsed.context.messages.some(message => message.role === "toolResult" && message.toolName === "web_search")).toBe(false);
  expect(parsed._replayedWebSearchCells).toBeUndefined();
});

const callOrder = (messages: OcxMessage[]) => messages.map(message => message.role === "assistant"
  ? `assistant[${message.content.map(part => part.type === "toolCall" ? part.id : part.type).join(",")}]`
  : message.role === "toolResult" ? `result:${message.toolCallId}` : message.role);
const cell = (id: string) => ({ type: "web_search_call", id, status: "completed", action: { type: "search", query: id } });
const call = (id: string) => ({ type: "function_call", call_id: id, name: "shell", arguments: "{}" });
const output = (id: string) => ({ type: "function_call_output", call_id: id, output: id });
const body = (input: unknown[]) => ({ model: "m", stream: true, tools: [{ type: "web_search" }, SHELL], input });

test("a cell inside a parallel client batch never splits it: its result follows the batch", () => {
  const parsed = parseRequest(body([{ role: "user", content: "go" }, call("A"), cell("ws_mid"), call("B"), output("A"), output("B"),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }]));
  expect(callOrder(parsed.context.messages)).toEqual(["user", "assistant[A,ws_mid,B]", "result:A", "result:B", "result:ws_mid", "assistant[text]"]);
});

const searchRequest = (): OcxParsedRequest => ({ modelId: "fixture", stream: true, options: {},
  context: { messages: [{ role: "user", content: "go", timestamp: 0 }], tools: [buildWebSearchTool()] } });
const searchCall = (id: string): AdapterEvent[] => [
  { type: "tool_call_start", id, name: "web_search" },
  { type: "tool_call_delta", arguments: JSON.stringify({ query: id }) },
  { type: "tool_call_end" },
];

test("text streamed before a search is in the history of the next iteration, as the next turn replays it", async () => {
  const passes: AdapterEvent[][] = [
    [{ type: "reasoning_raw_delta", text: "plan" }, { type: "text_delta", text: "Let me " }, { type: "text_delta", text: "look." },
      ...searchCall("ws_1"), { type: "done" }],
    answerPass,
  ];
  const { seen } = await turn(searchRequest(), passes, true);
  expect(callOrder(seen[1]!)).toEqual(["user", "assistant[thinking,text,ws_1]", "result:ws_1"]);
  const assistant = seen[1]!.find(message => message.role === "assistant");
  expect(assistant?.content).toContainEqual({ type: "text", text: "Let me look." });

  const replayed = parseRequest(body([{ role: "user", content: "go" },
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Let me look." }] }, cell("ws_1")]));
  expect(callOrder(replayed.context.messages)).toEqual(callOrder(seen[1]!));

  const spaced = await turn(searchRequest(), [
    [{ type: "text_delta", text: " " }, { type: "reasoning_raw_delta", text: "plan" },
      { type: "text_delta", text: "Next" }, ...searchCall("ws_1"), { type: "done" }],
    answerPass,
  ], true);
  expect(spaced.seen[1]!.find(message => message.role === "assistant")?.content)
    .toContainEqual({ type: "text", text: "Next" });
});

test.each([
  ["text last", ["assistant[thinking,text]", "assistant[thinking,text]", "assistant[thinking,text]", "assistant[text,search]"], [
    { type: "thinking_delta", thinking: "summary" }, { type: "text_delta", text: "Text Y." },
    { type: "reasoning_raw_delta", text: "Plan C." }, { type: "text_delta", text: "Update." },
    { type: "text_delta", text: "", phase: "final_answer" }, { type: "text_delta", text: "    " },
    { type: "text_delta", text: "Final.", phase: "final_answer" },
  ]],
  ["reasoning last", ["assistant[thinking,text,thinking,search]"], []],
] as [string, string[], AdapterEvent[]][])("reasoning between streamed texts keeps its place, as the client replays it: %s", async (_name, expected, tail) => {
  const events: AdapterEvent[] = [
    { type: "reasoning_raw_delta", text: "Plan A." }, { type: "text_delta", text: "Text X." },
    { type: "reasoning_raw_delta", text: "Plan B." }, ...tail, ...searchCall("search"), { type: "done" },
  ];
  const { seen, frames } = await turn(searchRequest(), [events, answerPass], true);
  const shape = (messages: OcxMessage[]) => messages.filter(message => message.role === "assistant").map(message => message.content
    .map(part => part.type === "text" ? part.text : part.type === "thinking" ? part.thinking : "search"));
  const items = frames.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item);
  const round = items.slice(0, items.findIndex(item => item.type === "web_search_call") + 1);
  const replayed = parseRequest(body([{ role: "user", content: "go" }, ...round]));
  async function* stream(parts: AdapterEvent[]) { yield* parts; }
  const continued: OcxMessage[][] = [];
  const delivered: AdapterEvent[] = [];
  for await (const event of runTurnWebSearchLoop(stream(events), {
    parsed: searchRequest(), exaApiKey: "fixture", translatorBudget: createTestTranslatorBudget(),
    plan: { backend: "exa", settings: { model: "fixture", reasoning: "low", timeoutMs: 1000 }, maxSearches: 3,
      hostedTool: { type: "web_search" }, routedModelStallTimeoutMs: 1000, stallTimeoutSec: 1, streamRoutedModelOutput: true },
    dispatch(request) { continued.push(structuredClone(request.context.messages)); return stream(answerPass); },
  })) delivered.push(event);
  expect(delivered).toContainEqual(answerPass[0]);
  for (const history of [seen[1]!, continued[0]!]) {
    expect(callOrder(history)).toEqual(["user", ...expected, "result:search"]);
    expect(shape(history)).toEqual(shape(replayed.context.messages));
  }
});

test("text before a search that never reached the client stays out of the history", async () => {
  const { seen } = await turn(searchRequest(), [
    [{ type: "text_delta", text: "Let me look." }, ...searchCall("ws_1"), { type: "done" }],
    answerPass,
  ]);
  expect(callOrder(seen[1]!)).toEqual(["user", "assistant[ws_1]", "result:ws_1"]);
  for (const live of [false, true]) {
    const { frames, seen: next } = await turn(searchRequest(), [
      [{ type: "text_delta", text: "Update.", phase: "commentary" }, ...searchCall("ws_1"),
        { type: "text_delta", text: "Buffered" }, { type: "text_delta", text: "After.", phase: "commentary" },
        { type: "reasoning_raw_delta", text: "Later thought" }, { type: "done" }],
      answerPass,
    ], live);
    expect(frames.filter(frame => frame.type === "response.output_text.delta").map(frame => frame.delta))
      .toEqual(["Update.", "After.", "done"]);
    expect(frames.some(frame => frame.item?.type === "reasoning")).toBe(false);
    expect(callOrder(next[1]!)).toEqual(["user", "assistant[thinking,ws_1]", "result:ws_1"]);
    expect(next[1]!.find(message => message.role === "assistant")?.content)
      .toContainEqual({ type: "thinking", thinking: "Later thought" });
  }
  const separated = await turn(searchRequest(), [
    [{ type: "text_delta", text: "First.", phase: "final_answer" },
      { type: "text_delta", text: "Update.", phase: "commentary" },
      { type: "text_delta", text: "Second.", phase: "final_answer" }, ...searchCall("ws_1"), { type: "done" }],
    answerPass,
  ], true);
  const messages = separated.frames.filter(frame => frame.type === "response.output_item.done" && frame.item.type === "message");
  expect(messages.map(frame => frame.item.content[0].text)).toEqual(["First.", "Update.", "Second.", "done"]);
  const history = separated.seen[1]!.filter(message => message.role === "assistant");
  expect(history.map(message => message.content.filter(part => part.type === "text").map(part => part.text)))
    .toEqual([["First."], ["Second."]]);
  expect(callOrder(history)).toEqual(["assistant[text]", "assistant[text,ws_1]"]);
});

test("several searches of one round share one assistant message, as the next turn replays them", async () => {
  const { seen } = await turn(searchRequest(), [
    [{ type: "reasoning_raw_delta", text: "plan" }, ...searchCall("ws_1"), ...searchCall("ws_2"), { type: "done" }],
    answerPass,
  ]);
  expect(callOrder(seen[1]!)).toEqual(["user", "assistant[thinking,ws_1,ws_2]", "result:ws_1", "result:ws_2"]);
  for (const id of ["ws_1", "ws_2"]) {
    const { result } = searchPair(seen[1]!, id);
    expect(result?.isError).toBe(false);
    expect(result?.content).toContain(`Fantasy best list for ${id}`);
  }

  const replayed = parseRequest(body([{ role: "user", content: "go" },
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }] }, cell("ws_1"), cell("ws_2")]));
  expect(callOrder(replayed.context.messages)).toEqual(callOrder(seen[1]!));
});

test("shell, computer and patch calls keep a search cell inside the same batch", () => {
  for (const [callType, outputType] of [
    ["shell_call", "shell_call_output"],
    ["computer_call", "computer_call_output"],
    ["apply_patch_call", "apply_patch_call_output"],
  ] as const) {
    const rewritten = rewriteReplayedWebSearchCells([
      { type: callType, call_id: "A" },
      cell("ws_mid"),
      { type: callType, call_id: "B" },
      { type: outputType, call_id: "A", output: "A" },
      { type: outputType, call_id: "B", output: "B" },
    ]);
    const labels = rewritten?.items.map(item => {
      const row = item as { type?: string; call_id?: string };
      return String(row.type) + ":" + (row.call_id ?? "");
    });
    expect(labels).toEqual([
      callType + ":A",
      "function_call:ws_mid",
      callType + ":B",
      outputType + ":A",
      outputType + ":B",
      "function_call_output:ws_mid",
    ]);
  }
});

test("two cells after one reasoning item stay in one assistant turn with that reasoning", () => {
  const parsed = parseRequest(body([{ role: "user", content: "go" },
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }] }, cell("ws_1"), cell("ws_2"),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }]));
  expect(callOrder(parsed.context.messages)).toEqual(["user", "assistant[thinking,ws_1,ws_2]", "result:ws_1", "result:ws_2", "assistant[text]"]);
});

test("a cell before consecutive client batches answers within the first batch, before the next call", () => {
  const parsed = parseRequest(body([{ role: "user", content: "go" }, cell("ws_first"), call("A"), output("A"), call("B"), output("B"),
    cell("ws_late")]));
  expect(callOrder(parsed.context.messages)).toEqual(
    ["user", "assistant[ws_first,A]", "result:A", "result:ws_first", "assistant[B]", "result:B", "assistant[ws_late]", "result:ws_late"]);
});

test("a call after an earlier call's output in the same run starts a new turn after the search result", () => {
  const parsed = parseRequest(body([{ role: "user", content: "go" }, call("A"), cell("ws_mid"), output("A"), call("B"), output("B")]));
  expect(callOrder(parsed.context.messages)).toEqual(["user", "assistant[A,ws_mid]", "result:A", "result:ws_mid", "assistant[B]", "result:B"]);
});

test("a failed cell keeps its error flag when a recorded result is restored", () => {
  const parsed = parseRequest(nextTurn({ type: "web_search_call", id: "ws_failed", status: "failed", action: { type: "search", query: "q" } }));
  parsed._reasoningReplayScope = scope();
  rememberSidecarSearch(parsed, "ws_failed", { id: "toolu_x", arguments: { query: "q" } }, "sidecar error: timeout");
  restoreSidecarSearchResults(parsed);
  const { result } = searchPair(parsed.context.messages, "ws_failed");
  expect(result?.content).toBe("sidecar error: timeout");
  expect(result?.isError).toBe(true);
});

test("synthetic call ids never collide with client call ids or with each other", () => {
  const parsed = parseRequest(body([{ role: "user", content: "go" }, cell("ws_replay"),
    { type: "web_search_call", status: "completed", action: { type: "search", query: "no id" } },
    cell("shared"), call("shared"), output("shared")]));
  const cells = parsed._replayedWebSearchCells!;
  expect(cells.map(entry => entry.callId)).toEqual(["ws_replay", "ws_replay_1", "shared_1"]);
  expect(cells.map(entry => entry.cellId)).toEqual(["ws_replay", undefined, "shared"]);
  const ids = parsed.context.messages.flatMap(message => message.role === "assistant"
    ? message.content.flatMap(part => part.type === "toolCall" ? [part.id] : []) : []);
  expect(new Set(ids).size).toBe(ids.length);
  expect(searchPair(parsed.context.messages, "shared").result?.content).toBe("shared");
});

test("replayed-cell id allocation stays linear when many cells share the fallback base", () => {
  // Every candidate still clears the request-wide taken set; the regression being pinned is that
  // probing does not rescan suffixes an earlier allocation already settled.
  const COUNT = 60;
  const input = Array.from({ length: COUNT }, () => ({ type: "web_search_call", status: "completed", action: { type: "search", query: "q" } }));
  const originalHas = Set.prototype.has;
  const probes = new Map<Set<unknown>, number>();
  Set.prototype.has = function (this: Set<unknown>, value: unknown) {
    probes.set(this, (probes.get(this) ?? 0) + 1);
    return originalHas.call(this, value);
  } as typeof Set.prototype.has;
  let rewritten: ReturnType<typeof rewriteReplayedWebSearchCells>;
  try {
    rewritten = rewriteReplayedWebSearchCells(input);
  } finally {
    Set.prototype.has = originalHas;
  }
  const callIds = rewritten!.cells.map(entry => entry.callId);
  expect(callIds[0]).toBe("ws_replay");
  expect(callIds.at(-1)).toBe(`ws_replay_${COUNT - 1}`);
  expect(new Set(callIds).size).toBe(COUNT);
  const takenSets = [...probes.keys()].filter(set => callIds.every(id => originalHas.call(set, id)));
  expect(takenSets).toHaveLength(1);
  expect(probes.get(takenSets[0]!)).toBeLessThanOrEqual(2 * COUNT);
});

test("allocation keeps the smallest free suffix past seeded ids, alternate bases, and duplicate cells", () => {
  const input = [
    call("ws_replay"), call("ws_replay_2"),
    cell("ws_replay_1"),
    { type: "web_search_call", status: "completed", action: { type: "search", query: "a" } },
    { type: "web_search_call", id: "bad id!", status: "completed", action: { type: "search", query: "b" } },
    cell("ws_dup"), cell("ws_dup"),
    { type: "web_search_call", status: "completed", action: { type: "search", query: "c" } },
  ];
  const rewritten = rewriteReplayedWebSearchCells(input)!;
  expect(rewritten.cells).toEqual([
    { cellId: "ws_replay_1", callId: "ws_replay_1", failed: false },
    { callId: "ws_replay_3", failed: false },
    { callId: "ws_replay_4", failed: false },
    { cellId: "ws_dup", callId: "ws_dup", failed: false },
    { callId: "ws_replay_5", failed: false },
  ]);
  const ids = rewritten.items.map(item => (item as { call_id?: string }).call_id).filter((id): id is string => typeof id === "string");
  expect(ids).toEqual([
    "ws_replay", "ws_replay_2", "ws_replay_1", "ws_replay_3", "ws_replay_4", "ws_dup", "ws_replay_5",
    "ws_replay_1", "ws_replay_3", "ws_replay_4", "ws_dup", "ws_replay_5",
  ]);
  // Rewritten positions still map back to the caller's input indexes, with the dropped duplicate absent.
  expect(rewritten.sourceIndexes).toEqual([0, 1, 2, 3, 4, 5, 7, 2, 3, 4, 5, 7]);
});

test("without a sidecar plan the pairs are removed, restoring the pre-#7269 history", () => {
  const input = [{ role: "user", content: "go" },
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }] }, cell("ws_1"),
    call("A"), output("A"), cell("ws_2"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }];
  const parsed = parseRequest(body(input));
  stripReplayedSearchPairs(parsed);
  expect(callOrder(parsed.context.messages)).toEqual(["user", "assistant[thinking,A]", "result:A", "assistant[text]"]);
  expect(parsed._replayedWebSearchCells).toBeUndefined();
  expect(JSON.stringify(parsed.context.messages)).not.toContain("web_search");
  // Stripping is idempotent.
  stripReplayedSearchPairs(parsed);
  expect(callOrder(parsed.context.messages)).toEqual(["user", "assistant[thinking,A]", "result:A", "assistant[text]"]);
});

const ROUTED_MODEL = "claude-opus-5-5";

/** A routed Anthropic provider that answers "ok" and records every wire body it receives. */
function routedAnthropicConfig(wires: string[], webSearchSidecar: Record<string, unknown>): OcxConfig {
  const frames = [
    { type: "message_start", message: { id: "msg_x", type: "message", role: "assistant", model: ROUTED_MODEL, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const fetch = (async (_input: unknown, init?: RequestInit) => {
    wires.push(String(init?.body));
    return new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
  return {
    port: 0, defaultProvider: "anth", webSearchSidecar,
    providers: { anth: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: "sk-ant-fixture", models: [ROUTED_MODEL], fetch } },
  } as unknown as OcxConfig;
}

test("a routed Anthropic turn with the sidecar off sends no call to the undeclared web_search tool", async () => {
  const wires: string[] = [];
  const config = routedAnthropicConfig(wires, { enabled: false });
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...nextTurn({ type: "web_search_call", id: "ws_cell", status: "completed", action: { type: "search", query: "q" } }), model: `anth/${ROUTED_MODEL}` }),
    }), config, { model: "", provider: "" } as RequestLogContext, {});
    expect(response.status).toBe(200);
    await response.text();
  } finally {
    release();
  }
  expect(wires).toHaveLength(1);
  const wire = JSON.parse(wires[0]!) as { tools?: Array<{ name: string }>; messages: Array<{ content: unknown }> };
  expect((wire.tools ?? []).some(tool => tool.name === "web_search")).toBe(false);
  const blocks = wire.messages.flatMap(message => Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : []);
  expect(blocks.some(block => block.type === "tool_use" && block.name === "web_search")).toBe(false);
  expect(blocks.some(block => block.type === "tool_use" && block.name === "shell")).toBe(true);
  expect(JSON.stringify(wire)).not.toContain("ws_cell");
});

const LOOPBACK = { kind: "loopback", source: "loopback" } as const;
test.each([
  { name: "restores the recorded result for a keyless loopback request", options: { admission: LOOPBACK }, restored: true },
  { name: "keeps the fallback for a keyed caller on the same conversation",
    options: { admission: LOOPBACK, replayPrincipal: { clientPrincipalId: "principal-a" } }, restored: false },
  { name: "keeps the fallback for a keyless request without loopback admission", options: {}, restored: false },
])("request preparation $name", async ({ options, restored }) => {
  const clientThreadId = reasoningReplayConversationIdFromResponsesRequest({ threadIdHeader: "thread-9455" })!;
  rememberSidecarSearch({ _reasoningReplayScope: { clientThreadId, keylessLoopback: true } }, "ws_keyless",
    { id: "toolu_keyless", arguments: { query: "q" } }, "Recorded result: synthetic answer");
  const wires: string[] = [];
  const config = routedAnthropicConfig(wires, { backend: "exa", exaApiKey: "synthetic-search-key" });
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "thread-id": "thread-9455" },
      body: JSON.stringify({ ...nextTurn({ type: "web_search_call", id: "ws_keyless", status: "completed", action: { type: "search", query: "q" } }), model: `anth/${ROUTED_MODEL}` }),
    }), config, { model: "", provider: "" } as RequestLogContext, options);
    expect(response.status).toBe(200);
    await response.text();
  } finally {
    release();
  }
  expect(wires).toHaveLength(1);
  expect(wires[0]!.includes("Recorded result: synthetic answer")).toBe(restored);
  expect(wires[0]!.includes("not available in the replayed conversation history")).toBe(!restored);
});
