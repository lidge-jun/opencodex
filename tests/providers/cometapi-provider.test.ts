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
const baseUrl = "https://api.cometapi.com/v1";
const sponsorUrl =
  "https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main";

// Verified live with streamed function tool calls on 2026-12-21.
const RESPONSES_MODELS = [
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.4",
] as const;

const CHAT_MODELS = [
  "deepseek-v4.1-flash",
  "gemini-4-hydrogen",
  "grok-4.7",
] as const;

const MODELS = [...RESPONSES_MODELS, ...CHAT_MODELS] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("cometapi");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "cometapi");
  if (!row) throw new Error("missing cometapi preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "cometapi",
    providers: { cometapi: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("CometAPI provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker as a Standard sponsor", () => {
    expect(deriveInitProviders().find(row => row.id === "cometapi")).toMatchObject({
      label: "CometAPI",
      kind: "key",
      adapter: "openai-chat",
      baseUrl,
    });
    expect(deriveProviderPresets().find(row => row.id === "cometapi")).toMatchObject({
      label: "CometAPI",
      auth: "key",
      adapter: "openai-chat",
      baseUrl,
      dashboardUrl: sponsorUrl,
      sponsor: "standard",
      sponsorUrl,
    });
    expect(KEY_LOGIN_PROVIDERS.cometapi?.defaultModel).toBe("gpt-6.2-sol");
  });

  test("seeds the verified models with live discovery on", () => {
    const seeded = config().providers.cometapi!;
    expect(seeded).toMatchObject({
      adapter: "openai-chat",
      baseUrl,
      defaultModel: "gpt-6.2-sol",
      liveModels: true,
    });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(RESPONSES_MODELS)("%s defaults to openai-responses across inbounds and honors explicit overrides", model => {
    const cfg = config();
    const route = routeModel(cfg, `cometapi/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider.baseUrl).toBe(baseUrl);
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("cometapi", model, cfg.providers.cometapi!, inbound).adapter)
        .toBe("openai-responses");
    }
    const overridden = config({ modelAdapters: { [model]: "openai-chat" } });
    expect(resolveWireProtocolOverride("cometapi", model, overridden.providers.cometapi!, "responses").adapter)
      .toBe("openai-chat");
  });

  test.each(CHAT_MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const cfg = config();
    const route = routeModel(cfg, `cometapi/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("cometapi", model, cfg.providers.cometapi!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "cometapi/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
    expect(resolveWireProtocolOverride("cometapi", "gpt-6.2-sol", custom.providers.cometapi!, "responses").adapter)
      .toBe("openai-chat");
  });

  test("preserves GPT Responses routing when the CometAPI preset is saved under another name", () => {
    const renamed = { ...providerConfigSeed(entry()), apiKey: "test-key" };
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("comet-work", "gpt-6.2-sol", renamed, inbound).adapter)
        .toBe("openai-responses");
      expect(resolveWireProtocolOverride("comet-work", "deepseek-v4.1-flash", renamed, inbound).adapter)
        .toBe("openai-chat");
    }
    expect(
      resolveWireProtocolOverride(
        "comet-work",
        "gpt-6.2-sol",
        { ...renamed, modelAdapters: { "gpt-6.2-sol": "openai-chat" } },
        "responses",
      ).adapter,
    ).toBe("openai-chat");
    expect(
      resolveWireProtocolOverride(
        "comet-work",
        "gpt-6.2-sol",
        { ...renamed, baseUrl: "https://relay.example.test/v1" },
        "responses",
      ).adapter,
    ).toBe("openai-chat");
  });

  test("lists only chat models from the authenticated live catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://api.cometapi.com/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      const row = (id: string, types: string[]) => ({
        id,
        object: "model",
        created: 1626777600,
        owned_by: "custom",
        supported_endpoint_types: types,
      });
      return Response.json({
        object: "list",
        data: [
          row("gpt-6.2-sol", ["openai"]),
          row("claude-sonnet-5-5", ["anthropic", "openai", "openai-chat", "anthropic-messages"]),
          row("deepseek-v4.1-flash", ["openai", "openai-chat", "openai-response"]),
          row("gemini-4-hydrogen", ["gemini", "openai"]),
          row("grok-4.7", ["openai"]),
          row("text-embedding-3-small", ["openai"]),
          row("qwen3-rerank", ["openai", "rerank"]),
          row("gpt-image-2.6-sunburst", ["openai", "openai-image", "openai-image-edit"]),
          row("gemini-3.1-flash-image", ["gemini", "openai"]),
          row("flux-2-pro", ["image-generation", "openai"]),
          row("eleven_v4", ["openai", "text_to_speech"]),
          row("seedance-2-5", ["openai", "openai-video", "openai-video-result"]),
          row("doubao-seedream-5-5-261028", ["openai"]),
          row("chirp-auk", ["openai"]),
          row("act_two", ["openai", "primary"]),
        ],
      });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "cometapi");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual([
      "claude-sonnet-5-5",
      "deepseek-v4.1-flash",
      "gemini-4-hydrogen",
      "gpt-6.2-sol",
      "grok-4.7",
    ]);
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.cometapi!, "test-key", "cometapi").url)
      .toBe("https://api.cometapi.com/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.cometapi.com/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("cometapi", KEY_LOGIN_PROVIDERS.cometapi!, "test-key")).toBe(expected);
    }
  });
});
