import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as openAiSidecar from "../../src/providers/openai-sidecar";
import { clearBridgeSearchReplayCacheForTests } from "../../src/responses/bridge-search-replay-cache";
import { reasoningReplayConversationIdFromResponsesRequest } from "../../src/server/request-log-conversation";
import { rememberSidecarSearch } from "../../src/web-search/sidecar-search-replay";
import { createResponsesEffects } from "../../src/server/responses/response-effects";
import { prepareResponsesSidecarAuth } from "../../src/server/responses/request-sidecar-auth";
import type { HandleResponsesOptions } from "../../src/server/responses/core-options";
import { createAnthropicAdapter } from "../../src/adapters/anthropic";
import { createTranslatorBudget, releaseTranslatedEvent, retainTranslatedEvent } from "../../src/lib/translator-budget";
import { guardCompactionSummary } from "../../src/responses/compaction-summary";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { COMPACT_PROMPT, decodeCompactionSummary } from "../../src/responses/compaction";
import { COMPACTION_IMAGE_NOTE } from "../../src/responses/compaction-images";
import type { AdapterEvent, OcxConfig, OcxParsedRequest } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainCompactionResponseState, installCompactionRoutingAclFixture, removeCompactionFixture } from "../helpers/compaction-routing-fixtures";

const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }];
function applyEffects(preserveCompactionPrefix: boolean, hosted = false, toolChoice: unknown = "auto", compactionAdditionalInstructions?: string) {
  const parsed = {
    options: { toolChoice, parallelToolCalls: false },
    context: { tools: structuredClone(tools), systemPrompt: ["stable system"], messages: [] },
    _webSearch: { type: "web_search" },
    ...(hosted ? { _anthropicServerTools: [{ type: "web_search_20250305", name: "web_search" }] } : {}),
  } as unknown as OcxParsedRequest;
  type Args = Parameters<typeof createResponsesEffects>;
  createResponsesEffects(
    { options: {}, req: new Request("http://localhost/v1/responses"), config: { compactionAdditionalInstructions } } as Args[0],
    {} as Args[1], { parsed, route: { provider: {} } } as Args[2],
    { routedCompaction: true, preserveCompactionPrefix } as Args[3],
  );
  return parsed;
}

test("Anthropic compaction preserves client tool and system cache prefixes and tool choice", () => {
  const parsed = applyEffects(true);
  expect(parsed.context.tools).toEqual(tools);
  expect(parsed.context.systemPrompt).toEqual(["stable system"]);
  expect(parsed.options.toolChoice).toBe("auto");
  expect(parsed.options.parallelToolCalls).toBe(false);
  expect(parsed._webSearch).toBeUndefined();
  expect(parsed.context.messages.at(-1)?.content).toContain("Do not call tools");
});

test("Anthropic preserves the exact default on blank and keeps the tool prohibition last with extra instructions", () => {
  const suffix = "\n\nReturn only the handoff summary. Do not call tools or continue the task.";
  const marker = "retain unverified decisions";
  for (const extra of [undefined, " \t", marker]) {
    const parsed = applyEffects(true, true, "required", extra);
    const prompt = parsed.context.messages.at(-1)?.content;
    if (extra !== marker) expect(prompt).toBe(COMPACT_PROMPT + suffix);
    else {
      expect(String(prompt).startsWith(COMPACT_PROMPT)).toBe(true);
      expect(String(prompt).endsWith(suffix)).toBe(true);
      expect(String(prompt).split(marker)).toHaveLength(2);
    }
    expect(parsed.context.tools).toEqual(tools);
    expect(parsed._summaryProhibitsToolCalls).toBe(true);
  }
});

test("hosted server declarations stay cacheable but their execution is explicitly prohibited", () => {
  const parsed = applyEffects(true, true);
  expect(parsed._anthropicServerTools).toEqual([{ type: "web_search_20250305", name: "web_search" }]);
  expect(parsed._summaryProhibitsToolCalls).toBe(true);
  expect(parsed._webSearch).toBeUndefined();
});

for (const choice of ["required", { type: "function", name: "read" }]) test(`a mandatory tool choice cannot force the summary into a tool call: ${JSON.stringify(choice)}`, () => {
  const parsed = applyEffects(true, false, choice);
  expect(parsed.context.tools).toEqual(tools);
  expect(parsed._summaryProhibitsToolCalls).toBe(true);
});

test("other adapters retain the existing compaction deletion behavior", () => {
  const parsed = applyEffects(false, true);
  expect(parsed.context.tools).toBeUndefined();
  expect(parsed.options.toolChoice).toBeUndefined();
  expect(parsed.options.parallelToolCalls).toBeUndefined();
  expect(parsed._anthropicServerTools).toBeUndefined();
  expect(parsed._webSearch).toBeUndefined();
});

test("summary preservation follows the resolved adapter rather than the provider label", async () => {
  type Args = Parameters<typeof prepareResponsesSidecarAuth>;
  for (const name of ["anthropic", "openai-chat", "openai-responses"]) {
    const budget = createTranslatorBudget();
    try {
      const parsed = { modelId: "fixture", _compactionRequest: true,
        context: { tools, messages: [], systemPrompt: [] }, options: {} } as unknown as OcxParsedRequest;
      const provider = { adapter: name === "anthropic" ? "openai-chat" : "anthropic", baseUrl: "https://fixture.invalid", authMode: "key" };
      const state = await prepareResponsesSidecarAuth({ options: {}, req: new Request("http://localhost/v1/responses"),
        config: { providers: { custom: provider } } } as Args[0],
        { parsed, route: { providerName: "custom", modelId: "fixture", provider }, translatorBudget: budget } as Args[1],
        { adapter: { name }, isPassthrough: false } as Args[2]);
      expect(state.routedCompaction).toBe(true);
      expect(state.preserveCompactionPrefix).toBe(name !== "openai-responses");
    } finally { budget.dispose(); }
  }
});

test("hosted tools keep the wire prefix with tool_choice none, prohibiting upstream execution", async () => {
  const provider = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key" as const, apiKey: "synthetic-test-key" };
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "short"));
  const parsed = applyEffects(true, true);
  parsed.modelId = "claude-sonnet-4-6";
  parsed.context.messages.unshift({ role: "user", content: "earlier turn", timestamp: 1 });
  const ordinary = structuredClone(parsed);
  ordinary.options.toolChoice = "auto";
  const before = JSON.parse((await adapter.buildRequest(ordinary)).body as string);
  const after = JSON.parse((await adapter.buildRequest(parsed)).body as string);
  expect(after.tools).toEqual(before.tools);
  expect(after.system).toEqual(before.system);
  expect(after.tools).toContainEqual(expect.objectContaining({ type: "web_search_20250305", name: "web_search" }));
  expect(after.tool_choice).toEqual({ type: "none" });
});

for (const [label, modelId, choice] of [
  ["required allowed tools", "claude-sonnet-4-6", { allowedTools: ["read"], mode: "required" }],
  ["named tool on a model that rejects forced choice", "claude-opus-5-5", { type: "function", name: "read" }],
] as const) test(`a narrowed catalog keeps the same tools and system after prohibiting calls: ${label}`, async () => {
  const provider = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key" as const, apiKey: "synthetic-test-key" };
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "short"));
  const catalog = [...tools, { name: "write", description: "Write a file", parameters: { type: "object", properties: {} } }];
  const ordinary = { modelId, options: { toolChoice: structuredClone(choice), parallelToolCalls: false },
    context: { tools: structuredClone(catalog), systemPrompt: ["stable system"],
      messages: [{ role: "user", content: "earlier turn", timestamp: 1 }] } } as unknown as OcxParsedRequest;
  const summary = structuredClone(ordinary);
  type Args = Parameters<typeof createResponsesEffects>;
  createResponsesEffects(
    { options: {}, req: new Request("http://localhost/v1/responses"), config: {} } as Args[0],
    {} as Args[1], { parsed: summary, route: { provider: {} } } as Args[2],
    { routedCompaction: true, preserveCompactionPrefix: true } as Args[3],
  );
  expect(summary._summaryProhibitsToolCalls).toBe(true);
  const before = JSON.parse((await adapter.buildRequest(ordinary)).body as string);
  const after = JSON.parse((await adapter.buildRequest(summary)).body as string);
  expect(before.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
  expect(after.tools).toEqual(before.tools);
  expect(after.system).toEqual(before.system);
});

for (const [label, modelId, functions, choice] of [
  ["an excluded same-named function still suppresses the hosted tool", "claude-sonnet-4-6", ["read", "web_search"], { allowedTools: ["read"], mode: "auto" }],
  ["a forced-choice downgrade still drops the hosted tool", "claude-opus-5-5", ["read", "write"], { type: "function", name: "read" }],
] as const) test(`hosted declarations keep the ordinary tool prefix: ${label}`, async () => {
  const provider = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key" as const, apiKey: "synthetic-test-key" };
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "short"));
  const ordinary = { modelId, options: { toolChoice: structuredClone(choice), parallelToolCalls: false },
    _anthropicServerTools: [{ type: "web_search_20250305", name: "web_search" }],
    context: { tools: functions.map(name => ({ name, description: name, parameters: { type: "object", properties: {} } })),
      systemPrompt: ["stable system"], messages: [{ role: "user", content: "earlier turn", timestamp: 1 }] } } as unknown as OcxParsedRequest;
  const summary = structuredClone(ordinary);
  type Args = Parameters<typeof createResponsesEffects>;
  createResponsesEffects(
    { options: {}, req: new Request("http://localhost/v1/responses"), config: {} } as Args[0],
    {} as Args[1], { parsed: summary, route: { provider: {} } } as Args[2],
    { routedCompaction: true, preserveCompactionPrefix: true } as Args[3],
  );
  expect(summary._summaryProhibitsToolCalls).toBe(true);
  const before = JSON.parse((await adapter.buildRequest(ordinary)).body as string);
  const after = JSON.parse((await adapter.buildRequest(summary)).body as string);
  expect(before.tools.map((tool: { name: string }) => tool.name)).toEqual(["read"]);
  expect(after.tools).toEqual(before.tools);
  expect(after.system).toEqual(before.system);
  expect(after.tool_choice).toEqual({ type: "none" });
});

for (const [label, auth, escape, hosted] of [
  ["OAuth renames a hosted web_fetch selector", "oauth", false, { type: "web_fetch_20250910", name: "web_fetch" }],
  ["escaped built-in names rename a hosted web_search selector", "key", true, { type: "web_search_20250305", name: "web_search" }],
] as const) test(`provider wire-name transforms keep the ordinary tool prefix: ${label}`, async () => {
  const provider = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: auth, apiKey: "synthetic-test-key",
    ...(auth === "oauth" ? { oauthToken: "synthetic-oauth-token" } : {}), ...(escape ? { escapeBuiltinToolNames: true } : {}) };
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider as never, "short"));
  const ordinary = { modelId: "claude-opus-5-5", options: { toolChoice: { type: "function", name: hosted.name }, parallelToolCalls: false },
    _anthropicServerTools: [hosted],
    context: { tools: structuredClone(tools), systemPrompt: ["stable system"], messages: [{ role: "user", content: "earlier turn", timestamp: 1 }] } } as unknown as OcxParsedRequest;
  const summary = structuredClone(ordinary);
  type Args = Parameters<typeof createResponsesEffects>;
  createResponsesEffects(
    { options: {}, req: new Request("http://localhost/v1/responses"), config: {} } as Args[0],
    {} as Args[1], { parsed: summary, route: { provider: {} } } as Args[2],
    { routedCompaction: true, preserveCompactionPrefix: true } as Args[3],
  );
  const before = JSON.parse((await adapter.buildRequest(ordinary)).body as string);
  const after = JSON.parse((await adapter.buildRequest(summary)).body as string);
  expect(after.tools).toEqual(before.tools);
  expect(after.system).toEqual(before.system);
  expect(after.tool_choice).toEqual({ type: "none" });
});

for (const kind of ["text", "tool", "search", "empty", "progress", "abnormal", "eof", "truncated", "error", "incomplete"] as const) {
  test(`summary guard validates completion and releases discarded event leases: ${kind}`, async () => {
    const budget = createTranslatorBudget();
    budget.chargeRetained(17, { kind: "retained_collectors" });
    const input: AdapterEvent[] = [];
    if (kind === "tool") input.push({ type: "tool_call_start", id: "call-summary", name: "read" },
      { type: "tool_call_delta", arguments: "{}" }, { type: "tool_call_end" });
    if (kind === "search") input.push({ type: "web_search_call_begin", id: "srvtoolu-summary" },
      { type: "web_search_call_end", id: "srvtoolu-summary", queries: ["synthetic"] });
    if (kind !== "empty") input.push({ type: "text_delta", text: "summary",
      ...(kind === "progress" ? { anthropicThinkingSignature: "synthetic-signature", phase: "commentary" as const } : {}) });
    input.push(kind === "error" ? { type: "error", message: "upstream refused" }
      : kind === "incomplete" ? { type: "incomplete", reason: "content_filter", retryable: false }
      : { type: "done", stopReason: kind === "eof" ? undefined : kind === "abnormal" ? "unexpected_stop" : kind === "truncated" ? "max_tokens" : "end_turn", endTurn: true });
    try {
      const output: AdapterEvent[] = [];
      async function* source() {
        for (const event of input) { retainTranslatedEvent(event, budget); yield event; }
      }
      for await (const event of guardCompactionSummary(source(), budget)) {
        output.push(event);
        releaseTranslatedEvent(event, budget);
      }
      expect(output.some(event => event.type.startsWith("tool_call") || event.type.startsWith("web_search_call"))).toBe(false);
      if (["text", "eof", "truncated", "error", "incomplete"].includes(kind)) expect(output.at(-1)?.type).toBe(input.at(-1)?.type);
      else expect(output.at(-1)).toMatchObject({ type: "error", code: "compaction_invalid_summary", retryable: false });
      if (kind === "progress") expect(output.some(event => event.type === "text_delta")).toBe(false);
      expect(budget.snapshot().currentBytes).toBe(17);
    } finally { budget.dispose(); }
  });
}

describe("Anthropic compaction through Responses delivery", () => {
  const originalFetch = globalThis.fetch;
  const originalHome = process.env.OPENCODEX_HOME;
  let home: string;
  let releaseSpendHome: () => void;
  installCompactionRoutingAclFixture();
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-compaction-prefix-"));
    process.env.OPENCODEX_HOME = home;
    releaseSpendHome = acquireOwnedSpendHome();
  });
  afterEach(async () => {
    await drainCompactionResponseState();
    releaseSpendHome();
    await removeCompactionFixture(home);
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
  });

  function config(adapter = "anthropic", modelAdapter?: string): OcxConfig {
    return { defaultProvider: "custom", cacheRetention: "short", providers: {
      custom: { adapter, baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: "synthetic-test-key",
        ...(modelAdapter ? { modelAdapters: { "claude-sonnet-4-6": modelAdapter } } : {}),
      },
    } } as OcxConfig;
  }
  function body(stream: boolean, compact = true) {
    return { model: "custom/claude-sonnet-4-6", stream, store: false, instructions: "stable system",
      tools: [{ type: "function", ...tools[0] }], tool_choice: "auto", parallel_tool_calls: false,
      input: [{ type: "message", role: "user", content: "earlier turn" }, ...(compact ? [{ type: "compaction_trigger" }] : [])],
    };
  }
  async function send(input: ReturnType<typeof body>, cfg = config(), options: HandleResponsesOptions = {}) {
    return handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }), cfg, { model: "", provider: "" }, options);
  }
  function upstream(stream: boolean, tool = false): Response {
    if (!stream) return Response.json({ id: "msg-summary", type: "message", role: "assistant", model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "handoff summary" }, ...(tool ? [{ type: "tool_use", id: "call-summary", name: "read", input: {} }] : [])],
      stop_reason: tool ? "tool_use" : "end_turn", usage: { input_tokens: 10, output_tokens: 5 },
    });
    const events = [
      { type: "message_start", message: { id: "msg-summary", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "handoff summary" } },
      { type: "content_block_stop", index: 0 },
      ...(tool ? [
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call-summary", name: "read", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 1 },
      ] : []),
      { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }

  for (const stream of [false, true]) {
    test(`ordinary and summary requests keep identical tools/system/options (stream=${stream})`, async () => {
      const seen: Record<string, unknown>[] = [];
      globalThis.fetch = (async (_input, init) => {
        seen.push(JSON.parse(String(init?.body)));
        return upstream(stream);
      }) as typeof fetch;
      await (await send(body(stream, false))).text();
      const response = await send(body(stream));
      const text = await response.text();
      expect(seen).toHaveLength(2);
      for (const key of ["tools", "system", "tool_choice"]) {
        expect(seen[1]?.[key]).toEqual(seen[0]?.[key]);
        expect(seen[1]?.[key]).toBeDefined();
      }
      const json = stream
        ? JSON.parse(text.split("\n").find(line => line.startsWith("data: ") && line.includes('"type":"response.completed"'))!.slice(6)).response
        : JSON.parse(text);
      expect(json.status).toBe("completed");
      expect(json.output).toHaveLength(1);
      expect(json.output[0].type).toBe("compaction");
      expect(decodeCompactionSummary(json.output[0].encrypted_content)).toBe("handoff summary");
    });

    test(`summary client tool output is rejected before publication or execution (stream=${stream})`, async () => {
      let sends = 0;
      globalThis.fetch = (async () => { sends++; return upstream(stream, true); }) as typeof fetch;
      const response = await send(body(stream));
      const text = await response.text();
      expect(sends).toBe(1);
      expect(text).not.toContain('"type":"function_call"');
      expect(text).not.toContain('"type":"compaction"');
      expect(text).toContain("compaction_invalid_summary");
      if (stream) expect(text).toContain('"type":"response.failed"');
      else expect(JSON.parse(text).status).toBe("failed");
    });
  }

  test("a summary keeps the ordinary turn's synthetic web_search declaration and replayed searches (#7307)", async () => {
    const cfg = config();
    cfg.webSearchSidecar = { backend: "exa", exaApiKey: "synthetic-search-key" };
    const seen: Array<{ tools: Array<{ name: string }>; system: unknown; tool_choice: unknown; messages: unknown[] }> = [];
    globalThis.fetch = (async (input, init) => {
      if (!String(input).startsWith("https://api.anthropic.com/")) throw new Error("Neither turn may search");
      const wire = JSON.parse(String(init?.body));
      seen.push(wire);
      return upstream(wire.stream === true);
    }) as typeof fetch;
    const history = [
      { type: "message", role: "user", content: "earlier turn" },
      { type: "web_search_call", id: "ws_replayed", status: "completed", action: { type: "search", query: "synthetic query" } },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "searched" }] },
      { type: "message", role: "user", content: "next turn" },
    ];
    const ordinary = { ...body(true, false), tools: [...body(true).tools, { type: "web_search" }], input: history };
    await (await send(ordinary, cfg)).text();
    const text = await (await send({ ...ordinary, input: [...history, { type: "compaction_trigger" }] }, cfg)).text();
    expect(text).toContain('"type":"compaction"');
    expect(seen).toHaveLength(2);
    const [before, after] = seen as [typeof seen[0], typeof seen[0]];
    expect(before.tools.map(tool => tool.name)).toContain("web_search");
    expect(after.tools).toEqual(before.tools);
    expect(after.system).toEqual(before.system);
    expect(after.tool_choice).toEqual(before.tool_choice);
    // Breakpoints move with the new tail, and a breakpoint turns string content into its single text
    // block; Anthropic reads both forms as the same prompt, as consecutive ordinary turns already do.
    const content = (messages: unknown[]) => JSON.parse(JSON.stringify(messages, (key, value) =>
      key === "cache_control" ? undefined
        : key === "content" && typeof value === "string" ? [{ type: "text", text: value }] : value));
    expect(content(after.messages).slice(0, before.messages.length)).toEqual(content(before.messages));
  });

  test("with the default ChatGPT search helper the summary keeps the prefix, recorded searches and the probe lease (#7307)", async () => {
    const cfg = config();
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct" } as OcxConfig["providers"][string];
    const helper = { released: 0, outcomes: 0, dispatches: 0 };
    const resolver = spyOn(openAiSidecar, "resolveFirstUsableOpenAiSidecar").mockImplementation(async (candidates, headers) => ({
      ...candidates[0]!, authContext: { kind: "main", accountId: null }, headers,
      releaseProbeLease: () => { helper.released++; },
      recordOutcome: () => { helper.outcomes++; },
      beforeDispatch: () => { helper.dispatches++; },
    }) as Awaited<ReturnType<typeof openAiSidecar.resolveFirstUsableOpenAiSidecar>>);
    const seen: Array<{ tools: Array<{ name: string }>; system: unknown; tool_choice: unknown; messages: unknown[] }> = [];
    globalThis.fetch = (async (input, init) => {
      if (!String(input).startsWith("https://api.anthropic.com/")) throw new Error("Neither turn may search");
      const wire = JSON.parse(String(init?.body));
      seen.push(wire);
      return upstream(wire.stream === true);
    }) as typeof fetch;
    const principal = { clientPrincipalId: "principal-7307" };
    const clientThreadId = reasoningReplayConversationIdFromResponsesRequest({ threadIdHeader: "thread-7307" })!;
    rememberSidecarSearch({ _reasoningReplayScope: { ...principal, clientThreadId } }, "ws_recorded",
      { id: "toolu_recorded", arguments: { query: "synthetic query" } }, "Recorded result: synthetic answer");
    const history = [
      { type: "message", role: "user", content: "earlier turn" },
      { type: "web_search_call", id: "ws_recorded", status: "completed", action: { type: "search", query: "synthetic query" } },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "searched" }] },
      { type: "message", role: "user", content: "next turn" },
    ];
    const ordinary = { ...body(true, false), tools: [...body(true).tools, { type: "web_search" }], input: history };
    const post = (input: typeof ordinary) => handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "thread-id": "thread-7307" }, body: JSON.stringify(input),
    }), cfg, { model: "", provider: "" }, { replayPrincipal: principal });
    try {
      await (await post(ordinary)).text();
      const beforeSummary = { ...helper };
      const text = await (await post({ ...ordinary, input: [...history, { type: "compaction_trigger" }] })).text();
      expect(text).toContain('"type":"compaction"');
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(helper.released).toBeGreaterThan(beforeSummary.released);
      expect(helper.outcomes).toBe(0);
      expect(helper.dispatches).toBe(0);
    } finally {
      resolver.mockRestore();
      clearBridgeSearchReplayCacheForTests();
    }
    expect(seen).toHaveLength(2);
    const [before, after] = seen as [typeof seen[0], typeof seen[0]];
    expect(before.tools.map(tool => tool.name)).toContain("web_search");
    expect(after.tools).toEqual(before.tools);
    expect(after.system).toEqual(before.system);
    expect(after.tool_choice).toEqual(before.tool_choice);
    expect(JSON.stringify(before.messages)).toContain("Recorded result: synthetic answer");
    const content = (messages: unknown[]) => JSON.parse(JSON.stringify(messages, (key, value) =>
      key === "cache_control" ? undefined
        : key === "content" && typeof value === "string" ? [{ type: "text", text: value }] : value));
    expect(content(after.messages).slice(0, before.messages.length)).toEqual(content(before.messages));
  });

  describe("images before the last final answer (#7307)", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const history = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "inspect" }, { type: "input_image", image_url: "data:image/png;base64," + png }] },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "inspected" }] },
      { type: "message", role: "user", content: "next turn" },
    ];
    function imageConfig(provider: Partial<OcxConfig["providers"][string]>): OcxConfig {
      const cfg = config();
      cfg.providers.custom = { ...cfg.providers.custom!, ...provider };
      return cfg;
    }
    async function wires(cfg: OcxConfig, options: HandleResponsesOptions = {}) {
      const seen: Array<{ messages: unknown[] }> = [];
      globalThis.fetch = (async (_input, init) => {
        seen.push(JSON.parse(String(init?.body)));
        if (cfg.providers.custom!.adapter === "openai-chat") return Response.json({
          choices: [{ message: { role: "assistant", content: "handoff summary" }, finish_reason: "stop" }],
        });
        return upstream(false);
      }) as typeof fetch;
      const ordinary = { ...body(false, false), input: history } as unknown as ReturnType<typeof body>;
      await (await send(ordinary, cfg)).text();
      const summary = { ...ordinary, input: [...history, { type: "compaction_trigger" }] } as unknown as ReturnType<typeof body>;
      expect((await (await send(summary, cfg, options)).json()).output[0].type).toBe("compaction");
      expect(seen).toHaveLength(2);
      // Breakpoints move with the tail, and a breakpoint turns string content into one text block.
      return seen.map(wire => JSON.parse(JSON.stringify(wire.messages, (key, value) =>
        key === "cache_control" ? undefined
          : key === "content" && typeof value === "string" ? [{ type: "text", text: value }] : value)) as unknown[]);
    }

    test("anthropicStableImageHistory: the summary repeats the ordinary turn's messages, images included", async () => {
      const [before, after] = await wires(imageConfig({ anthropicStableImageHistory: true }));
      expect(JSON.stringify(before)).toContain(png);
      expect(after!.slice(0, before!.length)).toEqual(before!);
      expect(JSON.stringify(after)).not.toContain(COMPACTION_IMAGE_NOTE);
    });

    test("Chat retains the ordinary image prefix until a size retry", async () => {
      const cfg = imageConfig({ adapter: "openai-chat" });
      const [before, after] = await wires(cfg);
      expect(JSON.stringify(before)).toContain(png);
      expect(after!.slice(0, before!.length)).toEqual(before!);
      const [, retry] = await wires(cfg, { compactionRecoveryAttempted: true });
      expect(JSON.stringify(retry)).not.toContain(png);
      expect(JSON.stringify(retry)).toContain(COMPACTION_IMAGE_NOTE);
    });

    test("default: the summary still replaces the image with the reopening note", async () => {
      const [before, after] = await wires(imageConfig({}));
      expect(JSON.stringify(before)).toContain(png);
      expect(JSON.stringify(after)).not.toContain(png);
      expect(JSON.stringify(after)).toContain(COMPACTION_IMAGE_NOTE);
    });

    test("anthropicStableImageHistory: an overflow or emergency retry drops the images", async () => {
      const [, after] = await wires(imageConfig({ anthropicStableImageHistory: true }), { compactionRecoveryAttempted: true });
      expect(JSON.stringify(after)).not.toContain(png);
      expect(JSON.stringify(after)).toContain(COMPACTION_IMAGE_NOTE);
    });

    test("anthropicStableImageHistory: a text-only model never pays vision work for them", async () => {
      const [, after] = await wires(imageConfig({ anthropicStableImageHistory: true, noVisionModels: ["claude-sonnet-4-6"] }));
      expect(JSON.stringify(after)).not.toContain(png);
      expect(JSON.stringify(after)).toContain(COMPACTION_IMAGE_NOTE);
    });

    const refusals = {
      overflow: () => Response.json({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 201000 tokens > 200000 maximum" } }, { status: 400 }),
      tooLarge: () => Response.json({ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } }, { status: 413 }),
      other: () => Response.json({ type: "error", error: { type: "invalid_request_error", message: "messages: at least one message is required" } }, { status: 400 }),
    };
    async function refusedSummary(kind: keyof typeof refusals, input: unknown[], refuse: (wire: string) => boolean, extra: Partial<OcxConfig> = {}) {
      const sent: string[] = [];
      globalThis.fetch = (async (_input, init) => {
        const wire = String(init?.body);
        sent.push(wire);
        return refuse(wire) ? refusals[kind]() : upstream(false);
      }) as typeof fetch;
      const summary = { ...body(false, false), input: [...input, { type: "compaction_trigger" }] } as unknown as ReturnType<typeof body>;
      const response = await send(summary, { ...imageConfig({ anthropicStableImageHistory: true }), ...extra });
      return { sent, json: await response.json() };
    }

    // The settings of the other recovery steps must not decide whether the notes form is tried.
    for (const extra of [{}, { compactionOverflowShrink: true }]) {
      for (const kind of ["overflow", "tooLarge"] as const) {
        test(`a summary refused for its size is sent once more with notes (${kind}, ${JSON.stringify(extra)})`, async () => {
          const { sent, json } = await refusedSummary(kind, history, wire => wire.includes(png), extra);
          expect(sent.map(wire => wire.includes(png))).toEqual([true, false]);
          expect(sent[1]).toContain(COMPACTION_IMAGE_NOTE.slice(0, 40));
          expect(json.output.map((item: { type: string }) => item.type)).toEqual(["compaction"]);
          expect(decodeCompactionSummary(json.output[0].encrypted_content)).toBe("handoff summary");
        });
      }
    }

    test("another refusal, or a history without replaceable images, is not sent again", async () => {
      const always = () => true;
      expect((await refusedSummary("other", history, always)).sent).toHaveLength(1);
      expect((await refusedSummary("overflow", history.slice(0, 1), always)).sent).toHaveLength(1);
    });

    test("the notes form is tried once: a second overflow ends the summary", async () => {
      const { sent, json } = await refusedSummary("overflow", history, () => true);
      expect(sent.map(wire => wire.includes(png))).toEqual([true, false]);
      expect(json.error.code).toBe("context_length_exceeded");
    });
  });

  test("additional instructions leave the Anthropic wire prefix and mandatory-tool guard unchanged", async () => {
    const configWithInstructions = config();
    const marker = "retain the unresolved decisions";
    configWithInstructions.compactionAdditionalInstructions = marker;
    const seen: Array<Record<string, any>> = [];
    globalThis.fetch = (async (_input, init) => {
      seen.push(JSON.parse(String(init?.body)));
      return upstream(false);
    }) as typeof fetch;
    await (await send({ ...body(false, false), tool_choice: "required" }, configWithInstructions)).text();
    const response = await send({ ...body(false), tool_choice: "required" }, configWithInstructions);
    expect((await response.json()).status).toBe("completed");
    expect(seen).toHaveLength(2);
    expect(seen[1]!.system).toEqual(seen[0]!.system);
    expect(seen[1]!.tools).toEqual(seen[0]!.tools);
    expect(seen[1]!.tool_choice).toEqual({ type: "none" });
    expect(JSON.stringify(seen[0])).not.toContain(marker);
    expect(JSON.stringify(seen[1]).split(marker)).toHaveLength(2);
    const content = seen[1]!.messages.at(-1).content;
    const prompt = typeof content === "string" ? content : content.find((part: { type: string }) => part.type === "text")?.text;
    expect(prompt).toStartWith(COMPACT_PROMPT);
    expect(prompt).toEndWith(`${marker}\n\nReturn only the handoff summary. Do not call tools or continue the task.`);
  });

  test("hosted search is prohibited upstream, the search sidecar never executes, and the summary keeps the ordinary catalog", async () => {
    const cfg = config();
    cfg.webSearchSidecar = { backend: "exa", exaApiKey: "synthetic-search-key" };
    const wires: Array<{ tools: unknown[]; system: unknown; tool_choice?: unknown }> = [];
    let sidecarSends = 0;
    globalThis.fetch = (async (input, init) => {
      if (!String(input).startsWith("https://api.anthropic.com/")) {
        sidecarSends++;
        throw new Error("Neither turn may dispatch a search sidecar");
      }
      const wire = JSON.parse(String(init?.body));
      wires.push(wire);
      return upstream(wire.stream === true);
    }) as typeof fetch;
    const request = { ...body(false), tools: [...body(false).tools, { type: "web_search", name: "web_search", description: "Search", parameters: {} }] };
    const options = () => ({ inboundWire: "anthropic" as const,
      anthropicServerTools: [{ type: "web_search_20250305", name: "web_search" }] });
    await (await send({ ...request, input: body(false, false).input }, cfg, options())).text();
    const response = await send(request, cfg, options());
    const result = await response.json();
    expect(result).toMatchObject({ status: "completed" });
    expect(result.output).toHaveLength(1);
    expect(result.output[0].type).toBe("compaction");
    expect(wires).toHaveLength(2);
    const [ordinary, summary] = wires as [typeof wires[0], typeof wires[0]];
    expect(ordinary.tools).toContainEqual(expect.objectContaining({ name: "web_search", input_schema: expect.anything() }));
    expect(summary.tools).toEqual(ordinary.tools);
    expect(summary.system).toEqual(ordinary.system);
    expect(summary.tool_choice).toEqual({ type: "none" });
    expect(sidecarSends).toBe(0);
  });

  function chatStream(frames: unknown[], end: string) {
    globalThis.fetch = (async () => new Response(
      frames.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join("") + end,
      { headers: { "content-type": "text/event-stream" } },
    )) as typeof fetch;
  }

  test("routed Chat keeps the ordinary tool catalog but forbids calls while summarizing", async () => {
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { role: "assistant", content: "handoff summary" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }) as typeof fetch;
    const cfg = config("anthropic", "openai-chat");
    await (await send(body(false, false), cfg)).text();
    const response = await send({ ...body(false), tool_choice: "required" }, cfg);
    expect((await response.json()).output[0].type).toBe("compaction");
    const [ordinary, summary] = sent;
    expect(ordinary!.tools).toMatchObject([{ function: { name: "read" } }]);
    expect(summary!.tools).toEqual(ordinary!.tools);
    expect(summary!.tool_choice).toBe("none");
    expect(ordinary!.tool_choice).toBe("auto");

    const limited = config("openai-chat");
    limited.providers.custom!.autoToolChoiceOnlyModels = ["claude-sonnet-4-6"];
    const required = { ...body(false), tool_choice: "required" };
    const summaryOnly = await send(required, limited);
    expect((await summaryOnly.json()).status).toBe("completed");
    expect(sent[2]!.tool_choice).toBe("none");
    const generation = await send({ ...required, input: body(false, false).input }, limited);
    expect(generation.status).toBe(400);
    expect(sent).toHaveLength(3);

    limited.combos = { summary: { targets: [{ provider: "custom", model: "claude-sonnet-4-6" }] } };
    const combo = await send({ ...required, model: "combo/summary" }, limited);
    expect(await combo.json()).toMatchObject({ status: "completed", output: [{ type: "compaction" }] });
    expect(sent[3]!.tool_choice).toBe("none");

    for (const finish_reason of ["length", "content_filter"]) {
      const frames = [{ delta: { content: "partial" }, finish_reason }, { delta: {}, finish_reason: "stop" }];
      for (const end of ["", "data: [DONE]\n\n"]) {
        chatStream(frames, end);
        const text = await (await send({ ...required, stream: true }, limited)).text();
        expect(text).toContain('"type":"response.incomplete"');
        expect(text).not.toContain('"type":"compaction"');
      }
    }
  });

  test("Chat tool calls cannot become a compaction item when the provider ignores none", async () => {
    const call = { name: "read", arguments: "{}" };
    for (const [finish_reason, fields] of [
      ["tool_calls", { tool_calls: [{ type: "function", id: "call-1", index: 0, function: call }] }],
      ["function_call", { function_call: call }],
      ["stop", { function_call: call }],
      ["tool_calls", {}],
      ["function_call", {}],
    ] as const) {
      const message = { role: "assistant", content: "unfinished", ...fields };
      globalThis.fetch = (async () => Response.json({ choices: [{ finish_reason, message }] })) as typeof fetch;
      const response = await send(body(false), config("openai-chat"));
      expect(await response.json()).toMatchObject({ status: "failed", output: [], error: { code: "compaction_invalid_summary" } });

      const compact = await handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body(false, false)),
      }), config("openai-chat"), { model: "", provider: "" });
      expect(compact.status).toBe(502);
      expect(await compact.json()).toMatchObject({ error: { code: "upstream_server_error", message: expect.stringContaining("without tool calls") } });

      const frames = [{ delta: message }, { delta: {}, finish_reason }];
      for (const trailing of ["data: [DONE]\n\n", 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n']) {
        chatStream(frames, trailing);
        const text = await (await send(body(true), config("openai-chat"))).text();
        expect(text).toContain('"type":"response.failed"');
        expect(text).toContain("compaction_invalid_summary");
        expect(text).not.toContain('"type":"compaction"');
        expect(text).not.toContain('"type":"function_call"');
      }
    }
  });
});
