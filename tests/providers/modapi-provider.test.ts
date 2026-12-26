import { afterEach, describe, expect, test } from "bun:test";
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
const baseUrl = "https://modapi.ai/v1";
// Each seeded model answered a Chat Completions request on 2026-12-15.
const MODELS = [
  "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5-6", "claude-opus-5-6",
  "claude-haiku-5-5", "gemini-4-hydrogen", "deepseek-v4.1-flash", "glm-5.3", "kimi-k3", "grok-4.7",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("modapi");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "modapi");
  if (!row) throw new Error("missing modapi preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "modapi",
    providers: { modapi: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("ModAPI provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "modapi")).toMatchObject({
      label: "ModAPI", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "modapi");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://modapi.ai/keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.modapi?.defaultModel).toBe("claude-sonnet-5-5");
  });

  test("seeds the chat models with live discovery on", () => {
    const seeded = config().providers.modapi!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "claude-sonnet-5-5", liveModels: true });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const route = routeModel(config(), `modapi/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("modapi", model, config().providers.modapi!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "modapi/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only chat models from the authenticated live catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://modapi.ai/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      const row = (id: string, types: string[]) => ({ id, object: "model", created: 1626777600, owned_by: "custom", supported_endpoint_types: types });
      return Response.json({ object: "list", data: [
        row("gpt-6.2-sol", ["openai", "openai-response"]),
        row("claude-haiku-5-5", ["openai", "anthropic"]),
        row("gemini-4-hydrogen", ["gemini", "openai"]),
        row("text-embedding-3-small", ["openai", "embedding"]),
        row("qwen3-rerank", ["openai", "rerank"]),
        row("gpt-image-2", ["openai-image-editing", "image-generation"]),
        row("gemini-3.1-flash-image", ["gemini-3-1-flash-image-generatecontent", "openai"]),
        row("gemini-3.1-flash-tts-preview", ["gemini"]),
        row("Seedance-2.5", ["openai-video"]),
      ] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "modapi");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual(["claude-haiku-5-5", "gemini-4-hydrogen", "gpt-6.2-sol"]);
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.modapi!, "test-key", "modapi").url)
      .toBe("https://modapi.ai/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://modapi.ai/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("modapi", KEY_LOGIN_PROVIDERS.modapi!, "test-key")).toBe(expected);
    }
  });
});
