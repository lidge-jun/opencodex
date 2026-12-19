import { afterEach, describe, expect, test } from "bun:test";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { isModelVisionSidecarConsumer } from "../../src/vision/eligibility";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://nodehelix.io/api/v1";
// The 12 LLM chat models listed in https://nodehelix.io/pricing.json on 2026-12-19.
const MODELS = [
  "deepseek-v4.1-flash-economy",
  "deepseek-v4.1-flash",
  "deepseek-v4-pro",
  "glm-5.4",
  "glm-5.3-flash",
  "glm-5.2",
  "seed-2.1-turbo",
  "seed-2.0-pro",
  "seed-2.0-lite",
  "seed-2.0-mini",
  "deepseek-v4-flash",
  "seed-2.0-code",
] as const;
const TEXT_ONLY: readonly string[] = ["deepseek-v4-pro", "glm-5.2", "deepseek-v4-flash"];

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("nodehelix");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "nodehelix");
  if (!row) throw new Error("missing NodeHelix preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "nodehelix",
    providers: { nodehelix: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("NodeHelix provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker without sponsor status", () => {
    expect(deriveInitProviders().find(row => row.id === "nodehelix")).toMatchObject({
      label: "NodeHelix",
      kind: "key",
      adapter: "openai-chat",
      baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "nodehelix");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://nodehelix.io/dashboard/ai" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.nodehelix?.defaultModel).toBe("deepseek-v4.1-flash");
    expect(KEY_LOGIN_PROVIDERS.nodehelix?.apiKeyValidation).toBe("unknown");
  });

  test("seeds the 12 LLM models with published context windows, 32k output cap, and modalities", () => {
    const seeded = config().providers.nodehelix!;
    expect(seeded).toMatchObject({
      adapter: "openai-chat",
      baseUrl,
      defaultModel: "deepseek-v4.1-flash",
      defaultMaxOutputTokens: 32_768,
      liveModels: false,
    });
    expect(entry().models).toEqual([...MODELS]);
    expect(seeded.modelContextWindows).toEqual({
      "deepseek-v4.1-flash-economy": 1_024_000,
      "deepseek-v4.1-flash": 1_024_000,
      "deepseek-v4-pro": 1_024_000,
      "glm-5.4": 1_024_000,
      "glm-5.3-flash": 1_024_000,
      "glm-5.2": 1_024_000,
      "seed-2.1-turbo": 256_000,
      "seed-2.0-pro": 256_000,
      "seed-2.0-lite": 256_000,
      "seed-2.0-mini": 256_000,
      "deepseek-v4-flash": 1_048_576,
      "seed-2.0-code": 262_144,
    });
    expect(seeded.modelMaxOutputTokens).toEqual(Object.fromEntries(MODELS.map(model => [model, 32_768])));
    for (const model of MODELS) {
      expect(isModelVisionSidecarConsumer(seeded, model), model).toBe(TEXT_ONLY.includes(model));
    }
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged across all inbounds", model => {
    const route = routeModel(config(), `nodehelix/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(
        resolveWireProtocolOverride("nodehelix", model, config().providers.nodehelix!, inbound).adapter,
      ).toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "nodehelix/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only the seeded chat models without fetching the public mixed catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return Response.json({ object: "list", data: [] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "nodehelix");
    expect(requests).toBe(0);
    expect(models.map(row => row.id).sort()).toEqual([...MODELS].sort());
  });

  test("reports a key as unverified instead of probing the public catalog", async () => {
    expect(KEY_LOGIN_PROVIDERS.nodehelix?.apiKeyValidation).toBe("unknown");
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({ object: "list", data: [] });
    }) as unknown as typeof fetch;
    expect(await validateApiKey("nodehelix", KEY_LOGIN_PROVIDERS.nodehelix!, "test-key")).toBe("unknown");
    expect(calls).toBe(0);
  });
});
