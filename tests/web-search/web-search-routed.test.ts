import { afterEach, describe, expect, test } from "bun:test";
import { parseRequest } from "../../src/responses/parser";
import { handleSearch } from "../../src/server/search";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { planWebSearch, shouldResolveOpenAiWebSearchSidecar } from "../../src/web-search";
import { runRoutedWebSearch } from "../../src/web-search/routed-executor";
import { runTurnWebSearchLoop } from "../../src/web-search/run-turn-loop";
import type { AdapterEvent, OcxParsedRequest } from "../../src/types";

const azure: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://azure.example/openai/v1", authMode: "key", apiKey: "fixture-secret" };
const worker: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://worker.example/v1", apiKey: "worker-key" };
function config(): OcxConfig {
  return { port: 0, defaultProvider: "worker", providers: { worker, lab: azure }, webSearchSidecar: { backend: "routed", model: "lab/luna" } };
}
function response(search = true): Response {
  const output = [
    ...(search ? [{ type: "web_search_call", id: "ws_1", status: "completed" }] : []),
    { type: "message", content: [{ type: "output_text", text: "A result", annotations: [{ type: "url_citation", url: "https://example.org/", title: "Example" }] }] },
  ];
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
}
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("custom provider web search", () => {
  test("sends the selected model and provider key, parses a search citation, and rejects redirects", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (url, init) => { captured = { url: String(url), init }; return response(); }) as typeof fetch;
    const result = await runRoutedWebSearch("find example", "lab", azure, { model: "luna", reasoning: "low", timeoutMs: 1000 }, { type: "web_search" });
    expect(captured?.url).toBe("https://azure.example/openai/v1/responses");
    expect(new Headers(captured?.init?.headers).get("authorization")).toBe("Bearer fixture-secret");
    expect(captured?.init?.redirect).toBe("manual");
    expect(JSON.parse(String(captured?.init?.body))).toMatchObject({ model: "luna", tools: [{ type: "web_search" }] });
    expect(result).toMatchObject({ text: "A result", sources: [{ url: "https://example.org/", title: "Example" }] });
  });

  test("does not report an ordinary model response as a web search", async () => {
    globalThis.fetch = (async () => response(false)) as typeof fetch;
    const result = await runRoutedWebSearch("find example", "lab", azure, { model: "luna", reasoning: "low", timeoutMs: 1000 }, { type: "web_search" });
    expect(result.error).toBeTruthy();
    expect(result.sources).toEqual([]);
  });

  test("a refused auxiliary budget makes no provider request", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return response(); }) as typeof fetch;
    const result = await runRoutedWebSearch("example", "lab", azure, { model: "luna", reasoning: "low", timeoutMs: 1000 }, { type: "web_search" }, undefined,
      async () => { throw new Error("budget exhausted"); });
    expect(result.error).toBeTruthy();
    expect(calls).toBe(0);
  });

  test("a provider error cannot expose credential material", async () => {
    globalThis.fetch = (async () => new Response("fixture-secret", { status: 401 })) as typeof fetch;
    const result = await runRoutedWebSearch("example", "lab", azure, { model: "luna", reasoning: "low", timeoutMs: 1000 }, { type: "web_search" });
    expect(result.error).toContain("401");
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
  });

  test("runTurn search feeds the provider's answer into the next model turn", async () => {
    let resumed: OcxParsedRequest | undefined;
    globalThis.fetch = (async () => response()) as typeof fetch;
    const parsed = parseRequest({ model: "worker/model", input: "search", stream: true, tools: [{ type: "web_search" }] });
    const plan = planWebSearch(config(), parsed, false, worker, "model")!;
    async function* events(items: AdapterEvent[]) { yield* items; }
    const first: AdapterEvent[] = [
      { type: "tool_call_start", id: "search-1", name: "web_search" },
      { type: "tool_call_delta", arguments: '{"query":"example"}' },
      { type: "tool_call_end" }, { type: "done" },
    ];
    const output: AdapterEvent[] = [];
    for await (const event of runTurnWebSearchLoop(events(first), {
      parsed, plan,
      dispatch: next => { resumed = next; return events([{ type: "text_delta", text: "Final answer" }, { type: "done" }]); },
    })) output.push(event);
    expect(JSON.stringify(resumed?.context.messages)).toContain("A result");
    expect(output).toContainEqual({ type: "text_delta", text: "Final answer" });
  });

  test("planner rejects unavailable providers and scoped callers", () => {
    const cfg = config();
    const parsed = parseRequest({ model: "worker/model", input: "search", tools: [{ type: "web_search" }] });
    expect(planWebSearch(cfg, parsed, false, worker, "model")?.settings.model).toBe("luna");
    cfg.providers.lab = { ...azure, disabled: true };
    expect(planWebSearch(cfg, parsed, false, worker, "model")).toBeUndefined();
    cfg.providers.lab = azure;
    cfg.apiKeys = [{ id: "scoped", name: "scoped", key: "fixture", createdAt: "2026-01-01", allowedProviders: ["worker"] }];
    expect(planWebSearch(cfg, parsed, false, worker, "model", undefined, { admission: { kind: "configured", keyId: "scoped", source: "bearer" } })).toBeUndefined();
  });

  test("provider-native mode disables the configured search override", () => {
    const cfg = config();
    cfg.webSearchSidecar!.useProviderSearch = true;
    const parsed = parseRequest({ model: "worker/model", input: "search", tools: [{ type: "web_search" }] });
    expect(planWebSearch(cfg, parsed, false, worker, "model")).toBeUndefined();
    expect(shouldResolveOpenAiWebSearchSidecar(cfg, parsed, false)).toBe(false);
  });

  test("provider-native standalone search never silently spends another provider", async () => {
    const cfg = config();
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
    cfg.webSearchSidecar!.useProviderSearch = true;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return response(); }) as typeof fetch;
    for (const body of [{ query: "example" }, { model: "worker/model", query: "example" }]) {
      const req = new Request("http://localhost/v1/alpha/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const result = await handleSearch(req, cfg, { provider: "unknown", model: "" } as RequestLogContext);
      expect(result.status).toBe(400);
    }
    expect(calls).toBe(0);
  });

  test("Codex alpha search uses the selected custom provider even when a forward provider is configured", async () => {
    const cfg = config();
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
    const destinations: string[] = [];
    globalThis.fetch = (async input => { destinations.push(String(input)); return response(); }) as typeof fetch;
    const req = new Request("http://localhost/v1/alpha/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commands: { search_query: [{ q: "example" }] } }) });
    const result = await handleSearch(req, cfg, { provider: "unknown", model: "" } as RequestLogContext);
    expect(result.status).toBe(200);
    expect(destinations).toEqual(["https://azure.example/openai/v1/responses"]);
    expect(await result.json()).toMatchObject({ output: "A result", results: [{ url: "https://example.org/", title: "Example" }] });
  });

  test("Codex alpha search enforces the caller's provider scope before dispatch", async () => {
    const cfg = config();
    cfg.apiKeys = [{ id: "scoped", name: "scoped", key: "fixture", createdAt: "2026-01-01", allowedProviders: ["worker"] }];
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return response(); }) as typeof fetch;
    const req = new Request("http://localhost/v1/alpha/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "example" }) });
    const result = await handleSearch(req, cfg, { provider: "unknown", model: "" } as RequestLogContext, undefined, { kind: "configured", keyId: "scoped", source: "bearer" });
    expect(result.status).toBe(403);
    expect(calls).toBe(0);
  });

  test("an unavailable selected provider never falls back to ChatGPT", async () => {
    const cfg = config();
    cfg.providers.lab = { ...azure, disabled: true };
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return response(); }) as typeof fetch;
    const req = new Request("http://localhost/v1/alpha/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "example" }) });
    const result = await handleSearch(req, cfg, { provider: "unknown", model: "" } as RequestLogContext);
    expect(result.status).toBe(400);
    expect(calls).toBe(0);
  });
});
