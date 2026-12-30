import { afterEach, describe, expect, test } from "bun:test";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const baseUrl = "https://open.scenepond.ai/v1";
const originalFetch = globalThis.fetch;
const SEEDED_MODELS = [
  "deepseek-flash",
  "deepseek-v4-pro",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6-astra",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("scenepond");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "scenepond");
  if (!row) throw new Error("missing Scenepond preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return {
    providers: {
      scenepond: {
        ...providerConfigSeed(entry()),
        apiKey: "sk-sp-test",
        ...overrides,
      },
    },
    routing: { defaultProvider: "scenepond" },
  } as OcxConfig;
}

describe("Scenepond provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker without sponsor status", () => {
    const preset = deriveProviderPresets().find(row => row.id === "scenepond");
    expect(deriveInitProviders()).toContainEqual(expect.objectContaining({ id: "scenepond", label: "Scenepond" }));
    expect(preset).toMatchObject({ id: "scenepond", baseUrl, dashboardUrl: "https://open.scenepond.ai/keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.scenepond?.defaultModel).toBe("deepseek-flash");
    expect(KEY_LOGIN_PROVIDERS.scenepond?.apiKeyValidation).toBeUndefined();
  });

  test("seeds verified DeepSeek and GPT-6 chat models with live discovery disabled", () => {
    const seeded = config().providers.scenepond!;
    expect(seeded).toMatchObject({
      adapter: "openai-chat",
      baseUrl,
      defaultModel: "deepseek-flash",
      liveModels: false,
    });
    expect(entry().models).toEqual([...SEEDED_MODELS]);
  });

  test("routes seeded models over Chat Completions across all inbounds", () => {
    const route = routeModel(config(), "scenepond/deepseek-flash");
    expect(route.modelId).toBe("deepseek-flash");
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(
        resolveWireProtocolOverride("scenepond", "gpt-6.1-sol", config().providers.scenepond!, inbound).adapter,
      ).toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "scenepond/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only seeded chat models without fetching the mixed /v1/models catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return Response.json({ object: "list", data: [] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "scenepond");
    expect(requests).toBe(0);
    expect(models.map(row => row.id)).toEqual([...SEEDED_MODELS].sort());
  });

  test("validates Bearer keys against GET /v1/models (200 valid, 401 invalid)", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization");
      seen.push({ url, auth });
      if (auth === "Bearer sk-sp-valid") {
        return Response.json({ object: "list", data: [{ id: "deepseek-flash" }] }, { status: 200 });
      }
      return Response.json({ error: { message: "Invalid token" } }, { status: 401 });
    }) as unknown as typeof fetch;

    expect(await validateApiKey("scenepond", KEY_LOGIN_PROVIDERS.scenepond!, "sk-sp-valid")).toBe(true);
    expect(await validateApiKey("scenepond", KEY_LOGIN_PROVIDERS.scenepond!, "sk-sp-invalid")).toBe(false);
    expect(seen).toEqual([
      { url: "https://open.scenepond.ai/v1/models", auth: "Bearer sk-sp-valid" },
      { url: "https://open.scenepond.ai/v1/models", auth: "Bearer sk-sp-invalid" },
    ]);
  });
});
