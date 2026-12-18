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
const baseUrl = "https://api.niceai.dev/v1";
// Models listed by a GPT-group test key on 2026-12-18.
const MODELS = [
  "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("niceai");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "niceai");
  if (!row) throw new Error("missing niceai preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "niceai",
    providers: { niceai: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("NiceAI provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "niceai")).toMatchObject({
      label: "NiceAI", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "niceai");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://niceai.dev/keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.niceai?.defaultModel).toBe("gpt-6.2-sol");
  });

  test("seeds the chat models with live discovery on", () => {
    const seeded = config().providers.niceai!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "gpt-6.2-sol", liveModels: true });
    expect(entry().models).toEqual([...MODELS]);
  });

  test.each(MODELS)("%s routes over Chat with its upstream id unchanged", model => {
    const route = routeModel(config(), `niceai/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("niceai", model, config().providers.niceai!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "niceai/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists the models from the authenticated live catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://api.niceai.dev/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      const row = (id: string) => ({ id, object: "model", created: 1788480000, owned_by: "openai", type: "model" });
      return Response.json({ object: "list", data: MODELS.map(row) });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "niceai");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual([...MODELS].sort());
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.niceai!, "test-key", "niceai").url)
      .toBe("https://api.niceai.dev/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.niceai.dev/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("niceai", KEY_LOGIN_PROVIDERS.niceai!, "test-key")).toBe(expected);
    }
  });
});
