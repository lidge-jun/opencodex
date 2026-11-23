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
import { isModelVisionSidecarConsumer } from "../../src/vision/eligibility";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://inference-api.worldrouter.ai/v1";
// Seeded ids as the WorldRouter models page listed them on 2026-11-23.
const MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "gpt-5.4", "gemini-4-neon", "deepseek-v4-flash"] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("worldrouter");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "worldrouter");
  if (!row) throw new Error("missing WorldRouter preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "worldrouter",
    providers: { worldrouter: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("WorldRouter provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "worldrouter")).toMatchObject({
      label: "WorldRouter", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "worldrouter");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://www.worldrouter.ai/dashboard/api-keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.worldrouter?.defaultModel).toBe("claude-sonnet-5-5");
  });

  test("seeds the catalog models with their windows, and only deepseek-v4-flash as text-only", () => {
    const seeded = config().providers.worldrouter!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "claude-sonnet-5-5", liveModels: true });
    expect(entry().models).toEqual([...MODELS]);
    expect(seeded.modelContextWindows).toEqual(Object.fromEntries(MODELS.map(model => [model, 1_000_000])));
    for (const model of MODELS) {
      expect(isModelVisionSidecarConsumer(seeded, model)).toBe(model === "deepseek-v4-flash");
    }
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const route = routeModel(config(), `worldrouter/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("worldrouter", model, config().providers.worldrouter!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "worldrouter/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists models from the authenticated live catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://inference-api.worldrouter.ai/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      return Response.json({ object: "list", data: [
        { id: "claude-sonnet-5-5", object: "model", created: 1626777600, owned_by: "custom" },
        { id: "deepseek-v4-flash", object: "model", created: 1626777600, owned_by: "custom" },
      ] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "worldrouter");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual(["claude-sonnet-5-5", "deepseek-v4-flash"]);
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.worldrouter!, "test-key", "worldrouter").url)
      .toBe("https://inference-api.worldrouter.ai/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://inference-api.worldrouter.ai/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("worldrouter", KEY_LOGIN_PROVIDERS.worldrouter!, "test-key")).toBe(expected);
    }
  });
});
