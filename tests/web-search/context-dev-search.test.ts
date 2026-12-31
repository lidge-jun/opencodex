import { afterEach, expect, spyOn, test } from "bun:test";
import { runContextDevWebSearch } from "../../src/web-search/context-dev-executor";
import { MAX_SIDECAR_RESPONSE_BYTES } from "../../src/web-search/parse";

import { parseRequest } from "../../src/responses/parser";
import { planWebSearch } from "../../src/web-search";
import { runTurnWebSearchLoop } from "../../src/web-search/run-turn-loop";
import { runWithWebSearch } from "../../src/web-search/loop";
import type { AdapterEvent, OcxConfig } from "../../src/types";
import type { ProviderAdapter } from "../../src/adapters/base";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const key = "synthetic-context-credential";
const query = "synthetic search terms";
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("Context.dev runs only admitted model turns with explicit selection and a service credential", async () => {
  const previous = process.env.CONTEXT_DEV_API_KEY;
  const routed = { adapter: "openai-chat", baseUrl: "https://routed.test" } as const;
  const config: OcxConfig = { port: 10100, defaultProvider: "routed", providers: { routed },
    apiKeys: [{ id: "client", name: "client", key: "synthetic-client", createdAt: "2026-01-01", allowedProviders: ["routed"] }] };
  const parsed = parseRequest({ model: "routed/model", input: "search", stream: true, tools: [{ type: "web_search" }] });
  const plan = (admissionScope?: { providers: string[]; models: string[] }) =>
    planWebSearch(config, parsed, false, routed, "model", undefined,
      { admission: { kind: "configured", keyId: "client", source: "dedicated" }, admissionScope });
  const first: AdapterEvent[] = [{ type: "tool_call_start", id: "ws", name: "web_search" },
    { type: "tool_call_delta", arguments: JSON.stringify({ query }) }, { type: "tool_call_end" }, { type: "done" }];
  const last: AdapterEvent[] = [{ type: "text_delta", text: "answer" }, { type: "done" }];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    results: [{ url: "https://example.org/reference", description: "public reference" }],
  }));
  try {
    process.env.CONTEXT_DEV_API_KEY = key;
    expect(plan()).toBeUndefined();
    config.webSearchSidecar = { backend: "context-dev" };
    expect(plan()).toBeUndefined();
    config.apiKeys![0]!.allowedProviders = ["context-dev", "routed"];
    config.webSearchSidecar.enabled = false;
    expect(plan()).toBeUndefined();
    config.webSearchSidecar.enabled = true;
    delete process.env.CONTEXT_DEV_API_KEY;
    expect(plan()).toBeUndefined();
    process.env.CONTEXT_DEV_API_KEY = key;
    expect(planWebSearch(config, parsed, false, routed, "model")).toBeUndefined();
    expect(plan({ providers: ["routed"], models: [] })).toBeUndefined();
    expect(plan({ providers: ["context-dev", "routed"], models: ["routed/model"] })).toBeUndefined();
    const ready = plan();
    expect(ready?.backend).toBe("context-dev");
    expect(JSON.stringify(ready)).not.toContain(key);
    expect(upstream.mock.calls.length).toBe(0);
    if (!ready) throw new Error("expected admitted turn");
    let runTurnMessages = "";
    const runTurnEvents = runTurnWebSearchLoop((async function* () { yield* first; })(), {
      parsed, plan: ready, async *dispatch(next) { runTurnMessages = JSON.stringify(next.context.messages); yield* last; },
    });
    for await (const event of runTurnEvents) expect(event.type).not.toBe("error");
    expect(runTurnMessages).toContain("public reference");
    let httpMessages = "";
    let pass = 0;
    const adapter: ProviderAdapter = { name: "model-turn", buildRequest(next) {
      httpMessages = JSON.stringify(next.context.messages);
      return { url: "https://routed.test", method: "POST", headers: {}, body: "{}" };
    }, async fetchResponse() { return new Response("wire"); }, async *parseStream() { yield* pass++ === 0 ? first : last; },
    async parseResponse() { throw new Error("streaming only"); } };
    const response = await runWithWebSearch({ ...ready, parsed, adapter, selectedForwardHeaders: new Headers(),
      incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() } });
    await response.text();
    expect(httpMessages).toContain("public reference");
    expect(upstream.mock.calls.map(([url]) => String(url))).toEqual(Array(2).fill("https://api.context.dev/v1/search"));
  } finally {
    if (previous === undefined) delete process.env.CONTEXT_DEV_API_KEY;
    else process.env.CONTEXT_DEV_API_KEY = previous;
  }
});

test("Context.dev sends one authenticated web query and returns bounded ranked citations", async () => {
  const prefix = "a".repeat(999);
  const first = { url: "https://example.org/1", title: "One", description: prefix + "🚀", published_at: "2026-12-01T00:00:00Z" };
  const extra = Array.from({ length: 8 }, (_, i) => ({ url: "https://example.org/extra/" + i }));
  const upstream = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    results: [null, { url: "file:///tmp" }, first, first, ...extra], key_metadata: { extra: key },
  }));
  expect((await runContextDevWebSearch(query, "", 500)).error).toBeDefined();
  expect((await runContextDevWebSearch("x".repeat(501), key, 500)).error).toBeDefined();
  expect((await runContextDevWebSearch(query, key, 500, AbortSignal.abort())).error).toContain("canceled");
  expect(upstream.mock.calls.length).toBe(0);
  const result = await runContextDevWebSearch(query, key, 500);
  expect(upstream.mock.calls.length).toBe(1);
  const [url, init] = upstream.mock.calls[0]!;
  expect(url).toBe("https://api.context.dev/v1/search");
  expect(init?.method).toBe("POST");
  expect(init?.redirect).toBe("manual");
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
    authorization: "Bearer " + key, "content-type": "application/json",
  });
  expect(JSON.parse(String(init?.body))).toEqual({ query, limit: 5, index: { id: "web" } });
  expect(result.sources).toEqual([{ url: first.url, title: first.title }, ...extra.slice(0, 4)]);
  expect(result.text).toContain("One (2026-12-01): " + prefix + " [");
  expect(JSON.stringify(result)).not.toContain(key);
});

test("Context.dev upstream failures return sanitized outcomes without retrying or dropping authentication", async () => {
  const upstream = spyOn(globalThis, "fetch");
  const cases: Array<[number, string, string]> = [
    [302, "", "302"], [401, "UNAUTHORIZED", "credential"], [402, "USAGE_EXCEEDED", "credits"],
    [403, "INSUFFICIENT_PERMISSIONS", "data:execute"], [403, "ACCESS_POLICY_DENIED", "policy"],
    [429, "RATE_LIMITED", "15 seconds"], [429, "KEYLESS_LIMIT_REACHED", "00:00 UTC"], [503, "", "503"],
  ];
  for (const [status, code, expected] of cases) {
    upstream.mockResolvedValueOnce(Response.json({ error_code: code, message: query + key }, {
      status, headers: { "Retry-After": "15", Location: "https://example.org" },
    }));
    const result = await runContextDevWebSearch(query, key, 500);
    expect(result.error).toContain(expected);
    expect(result.sources).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(JSON.stringify(result)).not.toContain(query);
  }
  upstream.mockRejectedValueOnce(new Error(query + key));
  expect((await runContextDevWebSearch(query, key, 500)).error).toBe("Context.dev search: network or response read failure");
  expect(upstream.mock.calls.length).toBe(cases.length + 1);
});

test("Context.dev rejects malformed, empty and oversized upstream results", async () => {
  const upstream = spyOn(globalThis, "fetch");
  for (const body of ["{", "{}", '{"results": []}', JSON.stringify({ results: [{ url: "https://example.org", title: key }] })]) {
    upstream.mockResolvedValueOnce(new Response(body));
    const result = await runContextDevWebSearch(query, key, 500);
    expect(result.error).toBeDefined();
    expect(result.sources).toEqual([]);
    expect(result.text).toBe("");
  }
  let canceled = false;
  upstream.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(MAX_SIDECAR_RESPONSE_BYTES + 1)); },
    cancel() { canceled = true; },
  })));
  expect((await runContextDevWebSearch(query, key, 500)).error).toContain("byte bound");
  expect(canceled).toBe(true);
});

test("Context.dev interrupts a pending body read on deadline or caller cancellation", async () => {
  const upstream = spyOn(globalThis, "fetch");
  for (const timeout of [false, true]) {
    const parent = new AbortController();
    let canceled = false;
    upstream.mockResolvedValueOnce(new Response(new ReadableStream({
      pull() { if (!timeout) queueMicrotask(() => parent.abort(new Error(query))); },
      cancel() { canceled = true; },
    }, { highWaterMark: 0 })));
    const result = await runContextDevWebSearch(query, key, timeout ? 15 : 500, parent.signal);
    expect(result.error).toContain(timeout ? "timed out" : "canceled");
    expect(canceled).toBe(true);
  }
});
