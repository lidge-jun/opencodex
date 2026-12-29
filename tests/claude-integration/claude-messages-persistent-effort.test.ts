import { expect } from "bun:test";
import { installEndpointHooks, test, fetch, startServer, serveUpstream, ownCleanup, originalFetch } from "../helpers/claude-endpoint-lifetime";
import { redirectCanonicalCodexTo } from "../helpers/pool-retry-harness";
import { saveConfig } from "../../src/config";
import type { OcxConfig } from "../../src/types";

installEndpointHooks();

function mockChatUpstreamCapturing() {
  const captured: Array<Record<string, unknown>> = [];
  const server = serveUpstream({
    port: 0,
    async fetch(req) {
      captured.push(await req.json() as Record<string, unknown>);
      const frames = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`,
        "data: [DONE]\n\n",
      ];
      return new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return { server, captured };
}

function mockConfig(baseUrl: string): OcxConfig {
  return {
    port: 0,
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl, apiKey: "k", allowPrivateNetwork: true } },
  } as OcxConfig;
}

async function postMessages(serverUrl: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(new URL("/v1/messages", serverUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "placeholder", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
}

test("generated agent Persistent directive reaches an opted-in route as Codex Persistent and lowers elsewhere", async () => {
  const { server: upstream, captured } = mockChatUpstreamCapturing();
  const base = mockConfig(`${upstream.url.toString().replace(/\/$/, "")}/v1`);
  try {
    for (const ladder of [["low", "high", "persistent"], ["low", "high"]]) {
      saveConfig({
        ...base,
        providers: { mock: { ...base.providers.mock!, modelReasoningEfforts: { "test-model": ladder } } },
      } as OcxConfig);
      const server = startServer(0);
      try {
        const response = await postMessages(server.url.toString(), {
          model: "claude-haiku-4-5",
          max_tokens: 32000,
          stream: true,
          system: [
            { type: "text", text: "<!-- ocx-route: ocx-claude-mock--test-model -->" },
            { type: "text", text: "<!-- ocx-effort: persistent -->" },
          ],
          thinking: { type: "enabled", budget_tokens: 31999 },
          messages: [{ role: "user", content: "hi" }],
        });
        expect(response.status).toBe(200);
        await response.text();
      } finally {
        await server.stop(true);
      }
    }
    expect(captured.map(body => body.reasoning_effort)).toEqual(["disabled", "high"]);
  } finally {
    upstream.stop(true);
  }
});

test("a --persistent selector on an opted-in routed model sends Codex Persistent to the base model", async () => {
  const { server: upstream, captured } = mockChatUpstreamCapturing();
  const base = mockConfig(`${upstream.url.toString().replace(/\/$/, "")}/v1`);
  saveConfig({
    ...base,
    providers: { mock: { ...base.providers.mock!, modelReasoningEfforts: { "test-model": ["low", "high", "persistent"] } } },
  } as OcxConfig);
  const server = startServer(0);
  try {
    const response = await postMessages(server.url.toString(), {
      model: "ocx-claude-mock--test-model--persistent",
      max_tokens: 1024,
      stream: true,
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(captured.map(body => ({ model: body.model, effort: body.reasoning_effort }))).toEqual([
      { model: "test-model", effort: "disabled" },
    ]);
  } finally {
    await server.stop(true);
    upstream.stop(true);
  }
});

test("a bare --persistent selector reaches the provider that lists the base model, not the default provider", async () => {
  const { server: upstream, captured } = mockChatUpstreamCapturing();
  const base = mockConfig(`${upstream.url.toString().replace(/\/$/, "")}/v1`);
  saveConfig({
    ...base,
    defaultProvider: "plain",
    providers: {
      plain: { ...base.providers.mock! },
      mock: { ...base.providers.mock!, models: ["test-model"], modelReasoningEfforts: { "test-model": ["low", "high", "persistent"] } },
    },
  } as OcxConfig);
  const server = startServer(0);
  try {
    const response = await postMessages(server.url.toString(), {
      model: "test-model--persistent",
      max_tokens: 1024,
      stream: true,
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      messages: [{ role: "user", content: "hi" }],
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(captured.map(body => ({ model: body.model, effort: body.reasoning_effort }))).toEqual([
      { model: "test-model", effort: "disabled" },
    ]);
  } finally {
    await server.stop(true);
    upstream.stop(true);
  }
});

test("a real model whose id ends in --fast is not rerouted by a model-map entry on the shorter id", async () => {
  const { server: upstream, captured } = mockChatUpstreamCapturing();
  const base = mockConfig(`${upstream.url.toString().replace(/\/$/, "")}/v1`);
  saveConfig({
    ...base,
    providers: { mock: {
      ...base.providers.mock!,
      models: ["opted", "opted--fast", "plain"],
      modelReasoningEfforts: { "opted--fast": ["high", "persistent"], plain: ["high"] },
    } },
    claudeCode: { modelMap: { "mock/opted": "mock/plain" } },
  } as OcxConfig);
  const server = startServer(0);
  try {
    for (const model of ["mock/opted--fast", "mock/opted--fast--persistent"]) {
      const response = await postMessages(server.url.toString(), {
        model,
        max_tokens: 1024,
        stream: true,
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "hi" }],
      });
      const text = await response.text();
      expect(response.status, text).toBe(200);
    }
    expect(captured.map(body => ({ model: body.model, effort: body.reasoning_effort }))).toEqual([
      { model: "opted--fast", effort: "high" },
      { model: "opted--fast", effort: "disabled" },
    ]);
  } finally {
    await server.stop(true);
    upstream.stop(true);
  }
});

function serveResponsesCapture() {
  const bodies: Array<Record<string, any>> = [];
  const upstream = serveUpstream({
    port: 0,
    async fetch(req) {
      bodies.push(await req.json() as Record<string, any>);
      const frames = [
        `event: response.created\ndata: ${JSON.stringify({ response: { id: "resp_1", status: "in_progress" } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ delta: "ok" })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
      ];
      return new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const originalWebSocket = globalThis.WebSocket;
  ownCleanup(() => { globalThis.WebSocket = originalWebSocket; });
  redirectCanonicalCodexTo(upstream.url.toString());
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.origin === "https://chatgpt.com") return originalFetch(new URL("/responses", upstream.url), init);
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({
    port: 0,
    defaultProvider: "native",
    providers: { native: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
  } as OcxConfig);
  return { upstream, bodies };
}

test("native gpt-6.3-astra Persistent carries the Codex instructions whether the selector or the effort asks for it", async () => {
  const { upstream, bodies } = serveResponsesCapture();
  const server = startServer(0);
  try {
    for (const [model, effort] of [["native/gpt-6.3-astra--persistent", "high"], ["native/gpt-6.3-astra", "persistent"]]) {
      const response = await postMessages(server.url.toString(), {
        model,
        max_tokens: 1024,
        system: [{ type: "text", text: "Keep answers brief." }],
        thinking: { type: "adaptive" },
        output_config: { effort },
        messages: [{ role: "user", content: "hi" }],
      });
      const text = await response.text();
      expect(response.status, text).toBe(200);
    }
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.model).toBe("gpt-6.3-astra");
      expect(body.reasoning?.effort).toBe("disabled");
      const texts = body.input.slice(0, 3).map((item: any) => item.content[0].text);
      expect(texts[0]).toBe("Keep answers brief.");
      expect(texts[1]).toStartWith("<persistent_mode>");
      expect(texts[2]).toContain("The task deadline is ");
    }
    expect(bodies[1]!.input.slice(0, 3)).toEqual(bodies[0]!.input.slice(0, 3));
  } finally {
    globalThis.fetch = originalFetch;
    await server.stop(true);
    upstream.stop(true);
  }
});

test("a --fast--persistent selector sends Persistent on the Fast tier with the same Codex instructions", async () => {
  const { upstream, bodies } = serveResponsesCapture();
  const server = startServer(0);
  try {
    for (const suffix of ["--persistent", "--fast--persistent"]) {
      const response = await postMessages(server.url.toString(), {
        model: `native/gpt-6.3-astra${suffix}`,
        max_tokens: 1024,
        system: [{ type: "text", text: "Keep answers brief." }],
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "hi" }],
      });
      const text = await response.text();
      expect(response.status, text).toBe(200);
    }
    expect(bodies.map(body => ({ model: body.model, effort: body.reasoning?.effort, tier: body.service_tier }))).toEqual([
      { model: "gpt-6.3-astra", effort: "disabled", tier: undefined },
      { model: "gpt-6.3-astra", effort: "disabled", tier: "priority" },
    ]);
    expect(bodies[1]!.input.slice(0, 3)).toEqual(bodies[0]!.input.slice(0, 3));
  } finally {
    globalThis.fetch = originalFetch;
    await server.stop(true);
    upstream.stop(true);
  }
});

test("count_tokens counts the Persistent instructions a native Persistent turn will carry", async () => {
  const { upstream } = serveResponsesCapture();
  const server = startServer(0);
  const count = async (model: string): Promise<number> => {
    const response = await fetch(new URL("/v1/messages/count_tokens", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "placeholder", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, system: "Keep answers brief.", messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return (JSON.parse(text) as { input_tokens: number }).input_tokens;
  };
  try {
    const plain = await count("native/gpt-6.3-astra");
    const persistent = await count("native/gpt-6.3-astra--persistent");
    expect(persistent).toBeGreaterThan(plain + 1000);
    expect(await count("native/gpt-6.3-astra--fast--persistent")).toBe(persistent);
  } finally {
    globalThis.fetch = originalFetch;
    await server.stop(true);
    upstream.stop(true);
  }
});
