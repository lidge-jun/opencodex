import { afterEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { buildModelsRequest } from "../../src/oauth";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const originalFetch = globalThis.fetch;
const baseUrl = "https://aigrow.gg/v1";
// Every seeded id is in the public GET /v1/models list, read 2026-12-24.
const MODELS = [
  "claude-sonnet-5.5", "claude-opus-5.5", "claude-haiku-5.5", "claude-sonnet-5.6", "claude-opus-5.6",
  "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gemini-4-hydrogen", "grok-4.7",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("aigrow");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "aigrow");
  if (!row) throw new Error("missing aigrow preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "aigrow",
    providers: { aigrow: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

/** The Chat body the preset sends for a turn that uses every setting some Claude models refuse. */
function chatBody(model: string, reasoning?: string): Record<string, unknown> {
  const route = routeModel(config(), `aigrow/${model}`);
  const parsed: OcxParsedRequest = {
    modelId: route.modelId,
    context: {
      messages: [{ role: "user", content: "hi", timestamp: 0 }],
      tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: {} } }],
    },
    stream: false,
    options: {
      temperature: 0.2,
      topP: 0.9,
      toolChoice: { name: "read_file" },
      textFormat: { type: "json_schema", name: "answer", schema: { type: "object" }, strict: true },
      ...(reasoning === undefined ? {} : { reasoning }),
    },
  };
  const request = withTestTranslatorBudget(createOpenAIChatAdapter(route.provider)).buildRequest(parsed);
  return JSON.parse(String((request as { body: unknown }).body)) as Record<string, unknown>;
}

describe("AIGROW provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "aigrow")).toMatchObject({
      label: "AIGROW", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "aigrow");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://aigrow.gg/dashboard" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.aigrow?.defaultModel).toBe("claude-sonnet-5.5");
  });

  test("seeds the chat models with live discovery on", () => {
    const seeded = config().providers.aigrow!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "claude-sonnet-5.5", liveModels: true });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const route = routeModel(config(), `aigrow/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("aigrow", model, config().providers.aigrow!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("leaves out the settings each model answers with 400, and sends them to the others", () => {
    const forced = { type: "function", function: { name: "read_file" } };
    for (const model of ["claude-opus-5.6", "claude-sonnet-5.6"]) {
      const body = chatBody(model);
      expect(body.temperature).toBeUndefined();
      expect(body.top_p).toBeUndefined();
      expect(body.tool_choice).toBe("auto");
      expect(body.response_format).toBeUndefined();
      expect(body.tools).toHaveLength(1);
    }
    expect(chatBody("claude-sonnet-5.5")).toMatchObject({ temperature: 0.2, top_p: 0.9, tool_choice: forced });
    expect(chatBody("claude-sonnet-5.5").response_format).toBeUndefined();
    expect(chatBody("grok-4.7")).toMatchObject({
      temperature: 0.2, top_p: 0.9, tool_choice: forced, response_format: { type: "json_schema" },
    });
  });

  test("clamps unsupported reasoning efforts for both seeded and discovered restricted-ladder models", async () => {
    globalThis.fetch = (async () => Response.json({
      object: "list",
      data: [
        {
          id: "gemini-4-carbon",
          object: "model",
          owned_by: "aigrow",
          context_length: 1_048_576,
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high"] },
        },
        {
          id: "qwen3.8-max",
          object: "model",
          owned_by: "aigrow",
          context_length: 1_000_000,
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          reasoning: { mandatory: true, supported_efforts: ["low", "medium", "xhigh"] },
        },
      ],
    })) as typeof fetch;

    const discovered = (await gatherRoutedModels(config())).filter(row => row.provider === "aigrow");
    expect(discovered.find(row => row.id === "gemini-4-carbon")?.reasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(discovered.find(row => row.id === "qwen3.8-max")?.reasoningEfforts).toEqual(["low", "medium", "xhigh"]);

    // Discovered Gemini 4 Carbon and seeded Gemini 4 Hydrogen do not support xhigh/max; both clamp to high.
    for (const model of ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon", "gemini-3.8-flash"]) {
      expect(chatBody(model, "xhigh").reasoning_effort).toBe("high");
      expect(chatBody(model, "max").reasoning_effort).toBe("high");
      expect(chatBody(model, "medium").reasoning_effort).toBe("medium");
    }
    expect(chatBody("grok-4.7", "max").reasoning_effort).toBe("xhigh");
    expect(chatBody("gemini-4-neon", "max").reasoning_effort).toBe("xhigh");
    expect(chatBody("qwen3.8-max", "high").reasoning_effort).toBe("medium");
    expect(chatBody("kimi-k3.1-pro", "xhigh").reasoning_effort).toBe("high");
    expect(chatBody("glm-5.4", "medium").reasoning_effort).toBe("low");
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "aigrow/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only the models that answer with text, with their context window", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://aigrow.gg/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      const row = (id: string, output: string[], context_length: number) => ({
        id, object: "model", owned_by: "aigrow", context_length,
        architecture: { input_modalities: ["text", "image"], output_modalities: output },
      });
      return Response.json({ object: "list", data: [
        row("claude-sonnet-5.5", ["text"], 1_000_000),
        row("grok-4.7", ["text"], 500_000),
        row("gpt-image-2.6-flare", ["image"], 32_000),
      ] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "aigrow");
    expect(requests).toBe(1);
    expect(models.map(row => [row.id, row.contextWindow]).sort())
      .toEqual([["claude-sonnet-5.5", 1_000_000], ["grok-4.7", 500_000]]);
  });

  test("validates a key against the model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.aigrow!, "test-key", "aigrow").url)
      .toBe("https://aigrow.gg/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://aigrow.gg/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("aigrow", KEY_LOGIN_PROVIDERS.aigrow!, "test-key")).toBe(expected);
    }
  });
});
