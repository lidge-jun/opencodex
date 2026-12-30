import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { adapterDefinitions } from "../../src/adapters/registry";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { buildModelsRequest } from "../../src/oauth";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { isCanonicalOpenRouterTarget } from "../../src/providers/openrouter-routing-contract";
import * as registry from "../../src/providers/registry";
import { REGISTRY_FIELD_MODEL_ID_ROLES } from "../../src/providers/registry/model-ids";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";
import { repoPath } from "../helpers/repo-root";

const read = (file: string) => readFileSync(repoPath("data/providers", file), "utf8");
const document = () => JSON.parse(read("registry.v1.json"));
const digest = (value: unknown) => Bun.SHA256.hash(JSON.stringify(value, (_, v) =>
  v === isCanonicalOpenRouterTarget ? "openrouter-canonical" : v), "hex");

test("registry, dashboard and config seeds retain every ordered field and canonical guard", () => {
  expect(digest(registry.PROVIDER_REGISTRY)).toBe("099ddc47a294c169b589dd8e55685241c0d5ba131249dd2fcfa8531927749c37");
  expect(digest(deriveProviderPresets())).toBe("d2538ebd40d605dcb22d3d4d908a84941cc8d83c49bc366638267d9a92d872df");
  expect(digest(registry.PROVIDER_REGISTRY.map(providerConfigSeed))).toBe("6394020beefa8f80c5d18369fd4e3777fc3ab231db9ea84f9d114b58da3e398b");
  expect(registry.getProviderRegistryEntry("openrouter")?.modelServiceTierCapabilityBaseUrlGuard).toBe(isCanonicalOpenRouterTarget);
  expect(deriveProviderPresets().filter(p => p.sponsor).map(p => p.id)).toEqual(["cometapi"]);
});

test("the shipped registry is completely supported and its hash covers the actual bytes", async () => {
  const { loadProviderRegistry, SUPPORTED_ADAPTERS } = await import("../../src/providers/registry/load");
  expect(Object.keys(SUPPORTED_ADAPTERS).sort()).toEqual(adapterDefinitions().map(([id]) => id).sort());
  expect(registry.PROVIDER_REGISTRY_SHA256).toBe(Bun.SHA256.hash(read("registry.v1.json"), "hex"));
  const data = document();
  expect(loadProviderRegistry(data).unavailable.size).toBe(0);
  expect(registry.PROVIDER_REGISTRY.map(row => row.id)).toEqual(data.providers.map(row => row.id));
  expect(Object.keys(JSON.parse(read("capability-map.json"))).sort()).toEqual(Object.keys(REGISTRY_FIELD_MODEL_ID_ROLES).sort());
  expect(data.providers.find(row => row.id === "nanogpt").evidence.join(" ")).toContain("nano-gpt.com/docs");
});

test("invalid versions, rows, nested behavior, guards and duplicate identities reject the entire document", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const row = document().providers.find(row => row.id === "openrouter");
  const load = (changes: object) => loadProviderRegistry({ schemaVersion: 1, providers: [{ ...row, ...changes }] });
  for (const bad of [null, {}, { schemaVersion: 2, providers: [row] }, { schemaVersion: 1, providers: [] },
    { schemaVersion: 1, providers: [row, row] }, { schemaVersion: 1, providers: [row, null] }]) {
    expect(() => loadProviderRegistry(bad)).toThrow();
  }
  for (const bad of [{ baseUrl: "https://user@invalid.test" }, { baseUrl: "https://example.test:abc" }, { authKind: "secret" }, { adapter: "" }, { id: "__proto__" }, { models: [3] },
    { modelDiscovery: { path: "models", extraRule: true } }, { modelServiceTierCapabilityBaseUrlGuard: "constructor" },
    { enablePaidFallback: true }, { requires: [] }, { evidence: 7 }]) expect(() => load(bad)).toThrow();
  expect(load({ metadata: { futureDescription: "ignored" } }).entries[0]).toEqual(registry.getProviderRegistryEntry("openrouter")!);
});

test("an absent or substituted field mapping cannot silently lower requirements", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const map = JSON.parse(read("capability-map.json"));
  delete map.foldDeveloperRoleToSystem;
  expect(() => loadProviderRegistry(document(), map)).toThrow(/foldDeveloperRoleToSystem/);
  map.foldDeveloperRoleToSystem = map.adapter;
  expect(() => loadProviderRegistry(document(), map)).toThrow(/foldDeveloperRoleToSystem/);
});

test("future capabilities and adapters isolate one row without disturbing available order", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const { providers } = document();
  const [before, row, after] = providers;
  for (const edit of [{ adapter: "future-wire" }, { requires: [...row.requires, "future-capability"] }]) {
    const loaded = loadProviderRegistry({ schemaVersion: 1, providers: [before, { ...row, ...edit }, after] });
    expect(loaded.entries.map(r => r.id)).toEqual([before.id, after.id]);
    expect([...loaded.unavailable.keys()]).toEqual([row.id]);
    expect(loaded.unavailable.get(row.id)?.code).toBe("provider_capability_unsupported");
  }
});

test("internal model-variant fast wires are invalid even on unavailable presets", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const data = document();
  const cursor = data.providers.find(row => row.id === "cursor");
  cursor.fastWire.kind = "model-variant";
  cursor.adapter = "future-wire";
  expect(() => loadProviderRegistry(data)).toThrow();
});

describe("Ainestra Cloud provider", () => {
  const originalFetch = globalThis.fetch;
  const baseUrl = "https://api.ainestracloud.com/v1";
  const dashboardUrl = "https://ainestracloud.com";
  const models = ["deepseek-v4-pro", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "glm-5.2", "kimi-k3"] as const;

  const entry = () => {
    const row = registry.PROVIDER_REGISTRY.find(candidate => candidate.id === "ainestra");
    if (!row) throw new Error("missing Ainestra Cloud preset");
    return row;
  };
  const config = (overrides: Partial<OcxProviderConfig> = {}): OcxConfig => withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "ainestra",
    providers: { ainestra: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearModelCache("ainestra");
  });

  test("is offered by ocx provider add, ocx init and the dashboard picker without sponsor status or referral params", () => {
    expect(deriveInitProviders().find(row => row.id === "ainestra")).toMatchObject({
      label: "Ainestra Cloud", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "ainestra");
    expect(preset).toMatchObject({ auth: "key", adapter: "openai-chat", baseUrl, dashboardUrl });
    expect(new URL(preset!.dashboardUrl!).search).toBe("");
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.ainestra?.defaultModel).toBe("deepseek-v4-pro");
  });

  test("seeds the OpenAI-compatible chat models with live discovery on", () => {
    expect(config().providers.ainestra!).toMatchObject({
      adapter: "openai-chat", baseUrl, defaultModel: "deepseek-v4-pro", liveModels: true,
    });
    expect(entry().models).toEqual([...models]);
  });

  test.each(models)("%s routes over Chat with its upstream id unchanged across all inbounds", model => {
    const cfg = config();
    const route = routeModel(cfg, `ainestra/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("ainestra", model, cfg.providers.ainestra!, inbound).adapter).toBe("openai-chat");
    }
  });

  test("preserves multi-group <route_slug>/<model> identifiers and custom destinations unchanged", () => {
    const route = routeModel(config(), "ainestra/glm/glm-5.2");
    expect(route.modelId).toBe("glm/glm-5.2");
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "ainestra/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists single-group and multi-group chat models while filtering out non-chat media and embedding rows", async () => {
    let requests = 0;
    const ids = [
      "deepseek-v4-pro", "glm/glm-5.2", "gpt-5.6-sol", "3d/deepseek-v4-pro", "tts/gpt-5.6-sol",
      "image-25-sr/gpt-image-2.6-sunburst", "video/kling-v3-pro", "music/flowmusic-v1",
      "3d/tripo-h-v3.1-text-to-3d", "3d/trellis", "audio/gpt-4o-mini-tts", "tts-1", "text-embedding-3-large",
    ];
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe(`${baseUrl}/models`);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model", owned_by: "ainestra" })) });
    }) as typeof fetch;
    const routed = (await gatherRoutedModels(config())).filter(row => row.provider === "ainestra");
    expect(requests).toBe(1);
    expect(routed.map(row => row.id).sort()).toEqual([
      "3d/deepseek-v4-pro", "deepseek-v4-pro", "glm/glm-5.2", "gpt-5.6-sol", "tts/gpt-5.6-sol",
    ]);
  });

  test("validates a key against the authenticated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.ainestra!, "test-key", "ainestra").url).toBe(`${baseUrl}/models`);
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe(`${baseUrl}/models`);
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("ainestra", KEY_LOGIN_PROVIDERS.ainestra!, "test-key")).toBe(expected);
    }
  });
});
