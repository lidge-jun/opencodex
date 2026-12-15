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
const baseUrl = "https://api.notholy.com/v1";
// The active models the public GET https://api.notholy.com/v1/models listed on 2026-12-15.
const MODELS = [
  "notholy-specter", "notholy-pulse", "notholy-vector-1214", "notholy-vector", "notholy-wraith", "notholy-shade",
] as const;
const TEXT_ONLY: readonly string[] = ["notholy-specter"];

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("notholy");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "notholy");
  if (!row) throw new Error("missing NotHoly preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "notholy",
    providers: { notholy: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("NotHoly provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "notholy")).toMatchObject({
      label: "NotHoly", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "notholy");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://notholy.com/console/api-keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.notholy?.defaultModel).toBe("notholy-vector");
  });

  test("seeds the catalog models with their windows and output limits, and notholy-specter as text-only", () => {
    const seeded = config().providers.notholy!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "notholy-vector", liveModels: false });
    expect(entry().models).toEqual([...MODELS]);
    expect(seeded.modelContextWindows).toEqual(Object.fromEntries(MODELS.map(model => [model, 1_048_576])));
    expect(seeded.modelMaxOutputTokens).toEqual(Object.fromEntries(MODELS.map(model => [model, 131_072])));
    for (const model of MODELS) {
      expect(isModelVisionSidecarConsumer(seeded, model), model).toBe(TEXT_ONLY.includes(model));
    }
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const route = routeModel(config(), `notholy/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("notholy", model, config().providers.notholy!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "notholy/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists the seeded models without fetching the public catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async () => { requests++; return Response.json({ object: "list", data: [] }); }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "notholy");
    expect(requests).toBe(0);
    expect(models.map(row => row.id).sort()).toEqual([...MODELS].sort());
  });

  test("reports a key as unverified instead of probing the public catalog", async () => {
    expect(KEY_LOGIN_PROVIDERS.notholy?.apiKeyValidation).toBe("unknown");
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return Response.json({ object: "list", data: [] }); }) as unknown as typeof fetch;
    expect(await validateApiKey("notholy", KEY_LOGIN_PROVIDERS.notholy!, "test-key")).toBe("unknown");
    expect(calls).toBe(0);
  });
});
