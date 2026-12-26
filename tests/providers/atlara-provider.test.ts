import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { buildModelsRequest } from "../../src/oauth";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://api.atlara.ai/v1";
// Ids that appear in Atlara's live chat list; routing must keep slash and colon ids unchanged.
const MODELS = ["DeepSeek-V4.1-Flash", "deepseek/deepseek-v4-pro", "qwen3.5:122b"] as const;

// A /v1/models body in Atlara's shape: every row typed by `model_type`, chat rows with
// OpenRouter-style metadata. Non-chat rows are included to prove the filter, in case the
// `type=chat` query is ever ignored.
const DISCOVERY_BODY = JSON.stringify({
  object: "list",
  data: [
    {
      id: "DeepSeek-V4.1-Flash", object: "model", owned_by: "atlara", type: "model", model_type: "chat",
      capabilities: ["chat", "vision", "tool_use", "reasoning"], context_length: 1_000_000, context_window: 1_000_000,
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_parameters: ["max_tokens", "tools", "tool_choice", "reasoning_effort"],
    },
    {
      id: "deepseek/deepseek-v4-pro", object: "model", owned_by: "atlara", type: "model", model_type: "chat",
      capabilities: ["chat", "tool_use", "code"], context_length: 1_048_576, context_window: 1_048_576,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      supported_parameters: ["max_tokens", "tools", "tool_choice"],
    },
    {
      id: "chat-without-tools", object: "model", owned_by: "atlara", type: "model", model_type: "chat",
      capabilities: ["chat"], architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      supported_parameters: ["max_tokens", "temperature"],
    },
    { id: "openai/text-embedding-3-small", object: "model", type: "model", model_type: "embedding", capabilities: ["embedding"] },
    { id: "openai/gpt-image-2", object: "model", type: "model", model_type: "image", capabilities: ["image_generation"], supported_parameters: ["tools"] },
    { id: "whisper-1", object: "model", type: "model", model_type: "transcription", capabilities: ["transcription"] },
  ],
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("atlara");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "atlara");
  if (!row) throw new Error("missing atlara preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "atlara",
    providers: { atlara: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("atlara provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "atlara")).toMatchObject({
      label: "Atlara", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "atlara");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://cloud.atlara.ai" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.atlara?.defaultModel).toBe("DeepSeek-V4.1-Flash");
  });

  test("discovers models live from the typed chat list, keeping registry policy out of config", () => {
    const seeded = config().providers.atlara!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "DeepSeek-V4.1-Flash", liveModels: true });
    expect(entry().models).toBeUndefined();
    expect(entry().modelDiscovery).toEqual({
      path: "models",
      query: { type: "chat" },
      filter: {
        allOf: [
          { path: ["model_type"], equalsAny: ["chat"] },
          { path: ["supported_parameters"], containsAny: ["tools"] },
        ],
      },
    });
    expect(seeded).not.toHaveProperty("modelDiscovery");
    expect(KEY_LOGIN_PROVIDERS.atlara).not.toHaveProperty("modelDiscovery");
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const route = routeModel(config(), `atlara/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("atlara", model, config().providers.atlara!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "atlara/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only tool-capable chat rows from GET /v1/models?type=chat", async () => {
    const atlaraRequests: string[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input).startsWith("https://api.atlara.ai/")) {
        atlaraRequests.push(String(input));
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(DISCOVERY_BODY, { status: 200, headers: { "content-type": "application/json" } });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config({ allowPrivateNetwork: true })))
      .filter(row => row.provider === "atlara");
    expect(atlaraRequests).toEqual(["https://api.atlara.ai/v1/models?type=chat"]);
    expect(models.map(row => row.id).sort()).toEqual(["DeepSeek-V4.1-Flash", "deepseek/deepseek-v4-pro"].sort());
  });

  test("does not request discovery when live models are disabled", async () => {
    const atlaraRequests: string[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input).startsWith("https://api.atlara.ai/")) {
        atlaraRequests.push(String(input));
        return Response.json({ data: [] });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config({ liveModels: false, models: ["DeepSeek-V4.1-Flash"] })))
      .filter(row => row.provider === "atlara");
    expect(atlaraRequests).toEqual([]);
    expect(models.map(row => row.id)).toContain("DeepSeek-V4.1-Flash");
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.atlara!, "test-key", "atlara").url)
      .toBe("https://api.atlara.ai/v1/models?type=chat");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.atlara.ai/v1/models?type=chat");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("atlara", KEY_LOGIN_PROVIDERS.atlara!, "test-key")).toBe(expected);
    }
  });
});
