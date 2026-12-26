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
const baseUrl = "https://api.openlux.ai/v1";
const dashboardUrl = "https://www.openlux.ai/console/token";

// Each seed streamed a function tool call on Chat Completions on 2026-12-23.
const MODELS = [
  "deepseek-v4.1-flash",
  "claude-sonnet-5-6",
  "claude-opus-5-6",
  "gpt-6.2-sol",
  "gemini-3.5-flash",
  "glm-5.3",
  "qwen3.8-max",
  "kimi-k3",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("openlux");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "openlux");
  if (!row) throw new Error("missing OpenLux preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "openlux",
    providers: { openlux: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("OpenLux provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker without sponsor status or referral params", () => {
    expect(deriveInitProviders().find(row => row.id === "openlux")).toMatchObject({
      label: "OpenLux",
      kind: "key",
      adapter: "openai-chat",
      baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "openlux");
    expect(preset).toMatchObject({ auth: "key", adapter: "openai-chat", baseUrl, dashboardUrl });
    expect(new URL(preset!.dashboardUrl!).search).toBe("");
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.openlux?.defaultModel).toBe("deepseek-v4.1-flash");
  });

  test("seeds the verified models with live discovery on", () => {
    const seeded = config().providers.openlux!;
    expect(seeded).toMatchObject({
      adapter: "openai-chat",
      baseUrl,
      defaultModel: "deepseek-v4.1-flash",
      liveModels: true,
    });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged across all inbounds", model => {
    const cfg = config();
    const route = routeModel(cfg, `openlux/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("openlux", model, cfg.providers.openlux!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "openlux/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only tool-capable Chat Completions models from the authenticated live catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://api.openlux.ai/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      // Row shape of the live catalog: supported_endpoint_types array plus a comma-separated tags string.
      const row = (id: string, types: string[], modelType: string, tags: string) => ({
        id,
        object: "model",
        created: 1626777600,
        owned_by: "custom",
        supported_endpoint_types: types,
        model_type: modelType,
        tags,
      });
      return Response.json({
        object: "list",
        data: [
          row("claude-sonnet-5-6", ["anthropic", "openai"], "对话", "对话,识图,工具,1M"),
          row("deepseek-v4.1-flash", ["openai"], "对话", "对话,工具,思考,1M"),
          row("gpt-6.2-sol", ["openai", "openai-response"], "对话", "对话,识图,工具,思考,400K"),
          row("gemini-3.5-flash", ["gemini", "openai"], "对话", "对话,识图,工具,1M"),
          row("gemini-native-only", ["gemini"], "对话", "对话,识图,工具"),
          row("gpt-4o", ["openai"], "对话", "对话,识图"),
          row("text-embedding-3-small", ["Embedding"], "检索", "文本嵌入"),
          row("doubao-seedream-4-0-250828", ["image-generation"], "图像", "绘画"),
          row("doubao-seedance-2-6-261215", ["Doubao video"], "音视频", "视频,异步"),
          row("gpt-image-2", ["openai", "OpenAI image edit"], "图像", "绘画,识图"),
        ],
      });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "openlux");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual([
      "claude-sonnet-5-6",
      "deepseek-v4.1-flash",
      "gemini-3.5-flash",
      "gpt-6.2-sol",
    ]);
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.openlux!, "test-key", "openlux").url)
      .toBe("https://api.openlux.ai/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.openlux.ai/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("openlux", KEY_LOGIN_PROVIDERS.openlux!, "test-key")).toBe(expected);
    }
  });
});
