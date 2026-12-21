import { expect } from "bun:test";
import { installEndpointHooks, test, fetch, startServer, serveUpstream } from "../helpers/claude-endpoint-lifetime";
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
