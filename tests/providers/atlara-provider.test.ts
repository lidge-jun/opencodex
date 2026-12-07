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
const baseUrl = "https://api.atlara.ai/v1";
// Atlara's curated chat models on 2026-11-30 (https://api.atlara.ai/v1/model-catalogue).
const MODELS = [
  "DeepSeek-V4.1-Flash", "NVIDIA-Nemotron-3-Ultra-550B-A55B", "GLM-5.3", "deepseek/deepseek-v4-pro",
  "moonshotai/kimi-k3.1-pro", "qwen3.5:122b", "gemma4:26b", "meta-llama/llama-4-maverick",
] as const;
const TEXT_ONLY = new Set(["NVIDIA-Nemotron-3-Ultra-550B-A55B", "GLM-5.3", "deepseek/deepseek-v4-pro"]);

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

  test("seeds the curated models with their windows, and marks the text-only ones", () => {
    const seeded = config().providers.atlara!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "DeepSeek-V4.1-Flash" });
    expect(seeded.liveModels).toBeFalsy();
    expect(entry().models).toEqual([...MODELS]);
    expect(seeded.modelContextWindows?.["DeepSeek-V4.1-Flash"]).toBe(1_000_000);
    expect(seeded.modelContextWindows?.["NVIDIA-Nemotron-3-Ultra-550B-A55B"]).toBe(256_000);
    for (const model of MODELS) {
      expect(isModelVisionSidecarConsumer(seeded, model)).toBe(TEXT_ONLY.has(model));
    }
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

  test("lists the seeded models without asking the mixed /v1/models list", async () => {
    // Discovery falls back to the seeds when a request fails, so record requests
    // instead of relying on a throw: zero requests means discovery is disabled.
    const atlaraRequests: string[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input).startsWith("https://api.atlara.ai/")) {
        atlaraRequests.push(String(input));
        throw new Error(`unexpected request ${String(input)}`);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "atlara");
    expect(atlaraRequests).toEqual([]);
    expect(models.map(row => row.id).sort()).toEqual([...MODELS].sort());
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.atlara!, "test-key", "atlara").url)
      .toBe("https://api.atlara.ai/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.atlara.ai/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("atlara", KEY_LOGIN_PROVIDERS.atlara!, "test-key")).toBe(expected);
    }
  });
});
