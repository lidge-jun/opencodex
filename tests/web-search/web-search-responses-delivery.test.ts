import { afterAll, expect, mock, test } from "bun:test";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const providers = await import("../../src/web-search/sidecar-providers");
const originalProviders = { ...providers };
mock.module("../../src/web-search/sidecar-providers", () => ({ ...providers,
  findGeminiSidecarProvider: (config: OcxConfig) => ({ providerName: "google-antigravity", provider: config.providers["google-antigravity"]! }),
}));
let searches = 0;
const gemini = await import("../../src/web-search/gemini-executor");
const originalGemini = { ...gemini };
mock.module("../../src/web-search/gemini-executor", () => ({ ...gemini,
  runGeminiWebSearch: async () => { searches++; return { text: "Found it", sources: [{ url: "https://example.org/", title: "Example" }] }; },
}));
const { handleResponses } = await import("../../src/server/responses/core");
const { extractHostedWebSearch } = await import("../../src/web-search/synthetic-tool");
afterAll(() => {
  mock.module("../../src/web-search/sidecar-providers", () => originalProviders);
  mock.module("../../src/web-search/gemini-executor", () => originalGemini);
});

test("both hosted search spellings retain the original declaration", () => {
  for (const type of ["web_search", "web_search_preview"]) {
    const tool = { type, search_context_size: "high" };
    expect(extractHostedWebSearch([tool])).toBe(tool);
  }
});

for (const alias of ["web_search", "web_search_preview"]) for (const stream of [false, true]) for (const live of [false, true]) {
  test(`${alias} stream=${stream} live=${live}`, async () => {
    let sends = 0;
    searches = 0;
    const provider = {
      adapter: "openai-chat", baseUrl: "https://routed.test/v1", apiKey: "fixture", models: ["model"],
      fetch: async (_input: unknown, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body));
        expect(request.tools.some((tool: { function?: { name?: string } }) => tool.function?.name === "web_search")).toBe(true);
        sends++;
        const delta = sends === 1
          ? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "web_search", arguments: '{"query":"example"}' } }] }
          : { content: "Found it." };
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: sends === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      },
    } satisfies OcxProviderConfig & { fetch: typeof fetch };
    const config = { port: 0, defaultProvider: "routed", providers: { routed: provider, "google-antigravity": { adapter: "google-antigravity", baseUrl: "https://example.invalid", authMode: "oauth" } }, webSearchSidecar: { enabled: true, backend: "gemini", streamRoutedModelOutput: live } } as OcxConfig;
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "routed/model", input: "search", stream, tools: [{ type: alias }] }) }), config, { model: "", provider: "" });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(stream ? "text/event-stream" : "application/json");
      const text = await response.text();
      const terminal = stream ? JSON.parse(text.split("\n").find(line => line.startsWith("data: ") && line.includes('"type":"response.completed"'))!.slice(6)).response : JSON.parse(text);
      expect(terminal.status).toBe("completed");
      expect(JSON.stringify(terminal.output)).toContain("url_citation");
      expect(searches).toBe(1);
      expect(sends).toBe(2);
    } finally { release(); }
  });
}
