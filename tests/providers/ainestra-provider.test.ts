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
const baseUrl = "https://api.ainestracloud.com/v1";
const dashboardUrl = "https://ainestracloud.com";

// Live-verified platform=openai chat models from GET https://api.ainestracloud.com/api/v1/pricing/public (2026-12-27).
const MODELS = [
  "deepseek-v4-pro",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "glm-5.2",
  "kimi-k3",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("ainestra");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "ainestra");
  if (!row) throw new Error("missing Ainestra Cloud preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "ainestra",
    providers: { ainestra: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("Ainestra Cloud provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker without sponsor status or referral params", () => {
    expect(deriveInitProviders().find(row => row.id === "ainestra")).toMatchObject({
      label: "Ainestra Cloud",
      kind: "key",
      adapter: "openai-chat",
      baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "ainestra");
    expect(preset).toMatchObject({ auth: "key", adapter: "openai-chat", baseUrl, dashboardUrl });
    expect(new URL(preset!.dashboardUrl!).search).toBe("");
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.ainestra?.defaultModel).toBe("deepseek-v4-pro");
  });

  test("seeds the OpenAI-compatible chat models with live discovery on", () => {
    const seeded = config().providers.ainestra!;
    expect(seeded).toMatchObject({
      adapter: "openai-chat",
      baseUrl,
      defaultModel: "deepseek-v4-pro",
      liveModels: true,
    });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged across all inbounds", model => {
    const cfg = config();
    const route = routeModel(cfg, `ainestra/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("ainestra", model, cfg.providers.ainestra!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("preserves multi-group <route_slug>/<model> identifiers unchanged", () => {
    const route = routeModel(config(), "ainestra/glm/glm-5.2");
    expect(route.modelId).toBe("glm/glm-5.2");
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "ainestra/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists single-group and multi-group chat models while filtering out non-chat media and embedding rows", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://api.ainestracloud.com/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      return Response.json({
        object: "list",
        data: [
          { id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" },
          { id: "glm/glm-5.2", object: "model", owned_by: "zai" },
          { id: "gpt-5.6-sol", object: "model", owned_by: "openai" },
          { id: "3d/deepseek-v4-pro", object: "model", owned_by: "deepseek" },
          { id: "tts/gpt-5.6-sol", object: "model", owned_by: "openai" },
          { id: "image-25-sr/gpt-image-2.6-sunburst", object: "model", owned_by: "openai" },
          { id: "video/kling-v3-pro", object: "model", owned_by: "kling" },
          { id: "music/flowmusic-v1", object: "model", owned_by: "flowmusic" },
          { id: "3d/tripo-h-v3.1-text-to-3d", object: "model", owned_by: "tripo" },
          { id: "3d/trellis", object: "model", owned_by: "trellis" },
          { id: "audio/gpt-4o-mini-tts", object: "model", owned_by: "openai" },
          { id: "tts-1", object: "model", owned_by: "openai" },
          { id: "text-embedding-3-large", object: "model", owned_by: "openai" },
        ],
      });
    }) as typeof fetch;

    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "ainestra");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual([
      "3d/deepseek-v4-pro",
      "deepseek-v4-pro",
      "glm/glm-5.2",
      "gpt-5.6-sol",
      "tts/gpt-5.6-sol",
    ]);
  });

  test("validates a key against the authenticated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.ainestra!, "test-key", "ainestra").url)
      .toBe("https://api.ainestracloud.com/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.ainestracloud.com/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("ainestra", KEY_LOGIN_PROVIDERS.ainestra!, "test-key")).toBe(expected);
    }
  });
});
