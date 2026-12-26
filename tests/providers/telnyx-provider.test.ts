import { afterEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://api.telnyx.com/v2/ai/openai";

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("telnyx");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "telnyx");
  if (!row) throw new Error("missing Telnyx preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "telnyx",
    providers: { telnyx: { ...providerConfigSeed(entry()), apiKey: "telnyx-test-key", ...overrides } },
  });
}

function request(modelId: string, reasoning?: string): Record<string, any> {
  const route = routeModel(config(), `telnyx/${modelId}`);
  const built = createOpenAIChatAdapter(route.provider).buildRequest({
    modelId: route.modelId,
    context: { messages: [{ role: "developer", content: "Be brief.", timestamp: 0 }, { role: "user", content: "hi", timestamp: 1 }] },
    stream: true,
    options: reasoning === undefined ? {} : { reasoning },
  }) as { url: string; body: string };
  return { url: built.url, ...JSON.parse(built.body) };
}

describe("Telnyx provider", () => {
  test("is offered by ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "telnyx")).toMatchObject({
      label: "Telnyx",
      kind: "key",
      adapter: "openai-chat",
      baseUrl,
    });
    expect(deriveProviderPresets().find(row => row.id === "telnyx")).toMatchObject({
      auth: "key",
      dashboardUrl: "https://portal.telnyx.com/#/app/api-keys",
    });
    expect(KEY_LOGIN_PROVIDERS.telnyx?.defaultModel).toBe("zai-org/GLM-5.3");
  });

  test("lists Telnyx-hosted chat models and drops proxied, fine-tuned, speech and tierless rows", async () => {
    const row = (id: string, owned_by: string, task: string, extra: Record<string, unknown> = {}) =>
      ({ id, object: "model", owned_by, task, context_length: 1_000_000, ...extra });
    const seen: { url: string; auth: string | null }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get("Authorization") });
      return Response.json({
        object: "list",
        data: [
          row("moonshotai/Kimi-K3", "Telnyx", "text-generation", { max_completion_tokens: 64_000 }),
          row("google/gemma-4-26B-A4B-it", "Telnyx", "text-to-text", { context_length: 262_144 }),
          row("google/gemma-4-31B-it", "Telnyx", "text-generation"),
          row("openai/gpt-5.4", "openai", "text generation"),
          row("acme/fine-tune", "org-123", "text-generation"),
          row("nvidia/NVIDIA-NemotronLabs-VoiceChat-11B", "Telnyx", "speech-to-speech"),
        ],
      });
    }) as typeof fetch;

    const models = (await gatherRoutedModels(config())).filter(model => model.provider === "telnyx");

    expect(seen).toEqual([{ url: `${baseUrl}/models`, auth: "Bearer telnyx-test-key" }]);
    expect(models.map(model => model.id).sort()).toEqual(["google/gemma-4-26B-A4B-it", "moonshotai/Kimi-K3"]);
    expect(models.find(model => model.id === "moonshotai/Kimi-K3")).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "high", "max"],
    });
  });

  test("sends the developer role as system, which Kimi-K3 requires", () => {
    const body = request("moonshotai/Kimi-K3");
    expect(body.url).toBe(`${baseUrl}/chat/completions`);
    expect(body.model).toBe("moonshotai/Kimi-K3");
    expect(body.messages.map((message: { role: string }) => message.role)).not.toContain("developer");
  });

  test("never sends an effort level that a limited-ladder model rejects", () => {
    for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) {
      for (const modelId of ["moonshotai/Kimi-K3", "deepseek-ai/DeepSeek-V4.1-Flash-1214"]) {
        expect(["low", "high", "max"]).toContain(request(modelId, effort).reasoning_effort);
      }
      expect(["low", "medium", "xhigh"]).toContain(request("Qwen/Qwen3.8-27B", effort).reasoning_effort);
      expect(["low", "medium", "high"]).toContain(request("openai/gpt-oss-120b", effort).reasoning_effort);
    }
  });

  test("replays reasoning_content on a tool-result turn for thinking models only", () => {
    const assistantTurn = (modelId: string, thinking: boolean) => {
      const route = routeModel(config(), `telnyx/${modelId}`);
      const built = createOpenAIChatAdapter(route.provider).buildRequest({
        modelId: route.modelId,
        context: {
          messages: [
            { role: "user", content: "weather in Paris?", timestamp: 0 },
            {
              role: "assistant",
              content: [
                ...(thinking ? [{ type: "thinking", thinking: "I need the tool." }] : []),
                { type: "toolCall", id: "call_1", name: "get_weather", arguments: { city: "Paris" } },
              ],
              model: route.modelId,
              timestamp: 1,
            },
            { role: "toolResult", toolCallId: "call_1", toolName: "get_weather", content: "18C", isError: false, timestamp: 2 },
          ],
        },
        stream: true,
        options: {},
      }) as { body: string };
      return JSON.parse(built.body).messages.find((message: { role: string }) => message.role === "assistant");
    };

    for (const modelId of ["moonshotai/Kimi-K3", "zai-org/GLM-5.3", "deepseek-ai/DeepSeek-V4.1-Flash-1214"]) {
      expect(assistantTurn(modelId, true).reasoning_content).toBe("I need the tool.");
      expect(assistantTurn(modelId, false).reasoning_content).toBeUndefined();
    }
    expect(assistantTurn("openai/gpt-oss-120b", true).reasoning_content).toBeUndefined();
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "telnyx/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("validates Bearer keys against GET /models", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`${baseUrl}/models`);
      return new Headers(init?.headers).get("Authorization") === "Bearer valid"
        ? Response.json({ object: "list", data: [] })
        : Response.json({ errors: [{ code: "10009", title: "Authentication failed" }] }, { status: 401 });
    }) as typeof fetch;

    expect(await validateApiKey("telnyx", KEY_LOGIN_PROVIDERS.telnyx!, "valid")).toBe(true);
    expect(await validateApiKey("telnyx", KEY_LOGIN_PROVIDERS.telnyx!, "invalid")).toBe(false);
  });
});
