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
const baseUrl = "https://api.martllm.com/v1";
const MODELS = [
  "deepseek/deepseek-v4.1-flash", "z-ai/glm-5.4", "z-ai/glm-5.3-flash", "moonshotai/kimi-k3.2-flash",
  "moonshotai/kimi-k3", "google/gemini-4-hydrogen", "x-ai/grok-4.7", "minimax/minimax-m3",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("martllm");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "martllm");
  if (!row) throw new Error("missing martllm preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "martllm",
    providers: { martllm: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("MartLLM provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "martllm")).toMatchObject({
      label: "MartLLM", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "martllm");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://martllm.com/dashboard/keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.martllm?.defaultModel).toBe("deepseek/deepseek-v4.1-flash");
  });

  test("seeds the chat models with live discovery on", () => {
    expect(config().providers.martllm).toMatchObject({
      baseUrl, defaultModel: "deepseek/deepseek-v4.1-flash", liveModels: true,
    });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(MODELS.map(id => [id] as const))("%s keeps its maker/model id and stays on Chat", model => {
    const route = routeModel(config(), `martllm/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider.baseUrl).toBe(baseUrl);
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("martllm", model, config().providers.martllm!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "martllm/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only available tool-calling chat models that are not flagged or named uncensored", async () => {
    globalThis.fetch = (async input => {
      expect(String(input)).toBe("https://api.martllm.com/v1/models");
      return Response.json({ object: "list", data: [
        { id: "deepseek/deepseek-v4.1-flash", object: "model", type: "chat", available: true, supports_tools: true, nsfw: false },
        { id: "z-ai/glm-5.4", object: "model", type: "chat", available: true, supports_tools: true, nsfw: false },
        // No tool calls, so Codex cannot drive it.
        { id: "aion-labs/aion-2.0", object: "model", type: "chat", available: true, supports_tools: false, nsfw: false },
        // Listed but not serving right now.
        { id: "moonshotai/kimi-k3", object: "model", type: "chat", available: false, supports_tools: true, nsfw: false },
        // Flagged NSFW.
        { id: "abliteration-ai/abliteration-abliterated-model-large-flash", object: "model", type: "chat", available: true, supports_tools: true, nsfw: true },
        // Not flagged, but the id names an unrestricted variant.
        { id: "deepseek/deepseek-v4.1-flash-1214-unrestricted", object: "model", type: "chat", available: true, supports_tools: true, nsfw: false },
      ] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "martllm");
    expect(models.map(row => row.id).sort()).toEqual(["deepseek/deepseek-v4.1-flash", "z-ai/glm-5.4"]);
  });

  test("validates Bearer keys against GET /v1/models (200 valid, 401 invalid)", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization");
      seen.push({ url, auth });
      if (auth === "Bearer mart_valid") {
        return Response.json({ object: "list", data: [{ id: "deepseek/deepseek-v4.1-flash" }] }, { status: 200 });
      }
      return Response.json(
        { error: { message: "Invalid, revoked, or expired API key.", type: "authentication_error", code: "invalid_api_key" } },
        { status: 401 },
      );
    }) as unknown as typeof fetch;

    expect(await validateApiKey("martllm", KEY_LOGIN_PROVIDERS.martllm!, "mart_valid")).toBe(true);
    expect(await validateApiKey("martllm", KEY_LOGIN_PROVIDERS.martllm!, "mart_invalid")).toBe(false);
    expect(seen).toEqual([
      { url: "https://api.martllm.com/v1/models", auth: "Bearer mart_valid" },
      { url: "https://api.martllm.com/v1/models", auth: "Bearer mart_invalid" },
    ]);
  });
});
