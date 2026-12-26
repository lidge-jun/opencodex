import { afterEach, describe, expect, test } from "bun:test";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://droprouter.com/v1";
const GPT_MODELS = ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"] as const;
const CHAT_MODELS = [
  "deepseek-v4.1-flash", "glm-5.4", "kimi-k3.2-flash", "claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("droprouter");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "droprouter");
  if (!row) throw new Error("missing droprouter preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "droprouter",
    providers: { droprouter: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("DropRouter provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "droprouter")).toMatchObject({
      label: "DropRouter", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "droprouter");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://droprouter.com/#api-keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.droprouter?.defaultModel).toBe("deepseek-v4.1-flash");
  });

  test("seeds the chat models with live discovery on", () => {
    expect(config().providers.droprouter).toMatchObject({ baseUrl, defaultModel: "deepseek-v4.1-flash", liveModels: true });
    expect(entry().models).toEqual([...CHAT_MODELS, ...GPT_MODELS]);
  });

  test.each([
    ...CHAT_MODELS.map(id => [id, "openai-chat"] as const),
    ...GPT_MODELS.map(id => [id, "openai-responses"] as const),
  ])("%s keeps its upstream id and uses %s", (model, adapter) => {
    const route = routeModel(config(), `droprouter/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider.baseUrl).toBe(baseUrl);
    expect(resolveWireProtocolOverride("droprouter", model, config().providers.droprouter!, "responses").adapter)
      .toBe(adapter);
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "droprouter/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only the chat models marked for Codex", async () => {
    globalThis.fetch = (async input => {
      expect(String(input)).toBe("https://droprouter.com/v1/models");
      return Response.json({ object: "list", data: [
        { id: "deepseek-v4.1-flash", object: "model", type: "chat", capabilities: { agents: { codex: true } } },
        { id: "gpt-6.1-sol", object: "model", type: "chat", capabilities: { agents: { codex: true } } },
        { id: "plain-text-only", object: "model", type: "chat", capabilities: { agents: { codex: false } } },
        { id: "nano-banana", object: "model", type: "image", capabilities: {} },
        { id: "seedance-2.5", object: "model", type: "video", capabilities: {} },
        // Embedding rows carry `kind` and no `type`.
        { id: "bge-m3", object: "model", kind: "embedding", capabilities: { endpoint: "/v1/embeddings" } },
      ] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "droprouter");
    expect(models.map(row => row.id).sort()).toEqual(["deepseek-v4.1-flash", "gpt-6.1-sol"]);
  });

  test("reports an unknown key state without a request, because the model list is public", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return Response.json({ object: "list", data: [] });
    }) as unknown as typeof fetch;
    expect(await validateApiKey("droprouter", KEY_LOGIN_PROVIDERS.droprouter!, "any-key")).toBe("unknown");
    expect(requests).toBe(0);
  });
});
