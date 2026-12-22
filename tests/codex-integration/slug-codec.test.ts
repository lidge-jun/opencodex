// 260718: Codex-facing slug codec for providers whose NATIVE model ids contain "/"
// (zenmux `moonshotai/kimi-k3-free`, openrouter `anthropic/...`, nvidia `moonshotai/...`).
// Codex's models-manager metadata lookup tolerates exactly one "/", so two-slash slugs
// lost tagging; the proxy aliases inner slashes to "_" and decodes bijectively.
// Plan: devlog/_plan/260718_slash_model_id_codec/000_plan.md.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  decodeRoutedModelId,
  resolveSlugSelection,
  decodeRoutedModelIdOrThrow,
  encodeRoutedModelId,
  encodedModelIdCollides,
  routedSlug,
  slugEquals,
  slugEquivalenceKey,
  slugsEquivalent,
} from "../../src/providers/slug-codec";
import { knownModelIdsForProvider, routeModel } from "../../src/router";
import { buildCatalogEntries, resetCatalogRuntimeStateForTests } from "../../src/codex/catalog";
import { clearModelCache, setCached } from "../../src/codex/model-cache";
import { loadConfig, saveConfig } from "../../src/config";
import { MAX_KNOWN_MODELS_PER_PROVIDER, reconcileSuccessfulModelDiscoveries } from "../../src/providers/new-model-policy";
import { NEUTRAL_IDENTITY_LINE } from "../../src/adapters/identity";
import { getModelMetadata } from "../../src/generated/model-metadata";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { registryModelIdKeys } from "../../src/providers/registry/model-ids";
import type { RawEntry } from "../../src/codex/catalog";
import type { OcxConfig } from "../../src/types";
import { createTempHome } from "../helpers/temp-home";

beforeEach(() => {
  clearModelCache();
});

afterEach(() => {
  clearModelCache();
});

function zenmuxConfig(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "zenmux",
    providers: {
      // Bare persisted config, like `ocx init` writes: registry seeds backfill the rest.
      zenmux: { adapter: "openai-chat", baseUrl: "https://zenmux.ai/api/v1", apiKey: "k" },
    },
  };
}

function nativeTemplate(): RawEntry {
  return {
    slug: "gpt-5.5",
    display_name: "gpt-5.5",
    description: "template",
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority: 9,
    base_instructions: "You are Codex, a coding agent based on GPT-5.\n\nBe helpful.",
  } as unknown as RawEntry;
}

describe("slug-codec primitives", () => {
  test("encode is a no-op for plain ids and maps inner slashes", () => {
    expect(encodeRoutedModelId("kimi-k3")).toBe("kimi-k3");
    expect(encodeRoutedModelId("moonshotai/kimi-k3-free")).toBe("moonshotai-kimi-k3-free");
    expect(routedSlug("zenmux", "moonshotai/kimi-k3-free")).toBe("zenmux/moonshotai-kimi-k3-free");
    expect(routedSlug("zenmux", "moonshotai-kimi-k3-free")).toBe("zenmux/moonshotai-kimi-k3-free");
  });

  test("decode precedence: native exact > unique alias > pass-through", () => {
    const known = ["moonshotai/kimi-k3-free", "a-b", "a/b"];
    // Native exact (raw selector back-compat) — wins even over the alias it collides with.
    expect(decodeRoutedModelId("a-b", known)).toBe("a-b");
    expect(decodeRoutedModelId("moonshotai/kimi-k3-free", known)).toBe("moonshotai/kimi-k3-free");
    // Unique alias match decodes.
    expect(decodeRoutedModelId("moonshotai-kimi-k3-free", known)).toBe("moonshotai/kimi-k3-free");
    // Unknown ids pass through unchanged (honest upstream error, never a blind decode).
    expect(decodeRoutedModelId("unknown/model-x", known)).toBe("unknown/model-x");
    expect(decodeRoutedModelId("moonshotai/kimi-k4", known)).toBe("moonshotai/kimi-k4");
  });

  test("ambiguous alias (no native plain form) refuses to guess", () => {
    // Both `x/y/z` and `x/y-z` encode to `x-y-z`; no native `x-y-z` exists.
    const known = ["x/y/z", "x/y-z"];
    expect(decodeRoutedModelId("x-y-z", known)).toBe("x-y-z");
  });

  test("encodedModelIdCollides detects native vs slash custom collisions", () => {
    expect(encodedModelIdCollides("openai/gpt-5.5", ["openai-gpt-5.5"])).toBe(true);
    expect(encodedModelIdCollides("a/b-c", ["a-b/c"])).toBe(true);
    expect(encodedModelIdCollides("openai/gpt-5.5", ["openai/gpt-5.5", "other"])).toBe(false);
  });

  test("decodeRoutedModelIdOrThrow decodes a single-use generator", () => {
    function* ids() { yield "openai/gpt-5.5"; }
    expect(decodeRoutedModelIdOrThrow("openai-gpt-5.5", ids())).toBe("openai/gpt-5.5");
  });

  test("slugEquals / slugsEquivalent tolerate raw and encoded mixes", () => {
    expect(slugEquals("zenmux/moonshotai/kimi-k3-free", "zenmux", "moonshotai/kimi-k3-free")).toBe(true);
    expect(slugEquals("zenmux/moonshotai-kimi-k3-free", "zenmux", "moonshotai/kimi-k3-free")).toBe(true);
    expect(slugEquals("zenmux/moonshotai-kimi-k3", "zenmux", "moonshotai/kimi-k3-free")).toBe(false);
    expect(slugsEquivalent("zenmux/moonshotai/kimi-k3-free", "zenmux/moonshotai-kimi-k3-free")).toBe(true);
    expect(slugsEquivalent("a/b", "c/b")).toBe(false);
    expect(slugsEquivalent("gpt-5.5", "gpt-5.5")).toBe(true);
  });

  test("slugEquivalenceKey indexes exactly the same relation as slugsEquivalent", () => {
    const pairs = [
      ["gpt-5.5", "gpt-5.5"],
      ["gpt-5.5", "gpt-5.4"],
      ["p/org/model", "p/org-model"],
      ["p/a-b", "p/a/b"],
      ["p/model", "q/model"],
      ["/invalid", "/invalid"],
      ["/invalid/a", "/invalid-a"],
    ] as const;

    for (const [left, right] of pairs) {
      expect(slugEquivalenceKey(left) === slugEquivalenceKey(right))
        .toBe(slugsEquivalent(left, right));
    }
  });
});

describe("routeModel decode (proxy layer)", () => {
  const fixtureId = "slug-codec-registry-fixture";
  const fixtureBaseUrl = "https://slug-codec-registry.fixture.example/v1";
  const mutableRegistry = PROVIDER_REGISTRY as unknown as Array<Record<string, unknown>>;

  function withSyntheticRegistryEntry(
    fields: Record<string, unknown>,
    assertion: (config: OcxConfig) => void,
  ): void {
    // A disposable row prevents decode tests from changing any shipped provider metadata.
    mutableRegistry.push({
      id: fixtureId,
      label: "Slug codec registry fixture",
      adapter: "openai-chat",
      baseUrl: fixtureBaseUrl,
      authKind: "key",
      preserveCustomDestination: true,
      ...fields,
    });
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: fixtureId,
      providers: {
        [fixtureId]: {
          adapter: "openai-chat",
          baseUrl: fixtureBaseUrl,
          authMode: "key",
          apiKey: "k",
        },
      },
    };
    try {
      assertion(config);
    } finally {
      const index = mutableRegistry.findIndex(entry => entry.id === fixtureId);
      if (index >= 0) mutableRegistry.splice(index, 1);
    }
  }

  test("encoded zenmux slug decodes to the native id via the registry seed (cold cache)", () => {
    const route = routeModel(zenmuxConfig(), "zenmux/moonshotai-kimi-k3-free");
    expect(route.providerName).toBe("zenmux");
    expect(route.modelId).toBe("moonshotai/kimi-k3-free");
  });

  test("raw full-slash selector keeps working (back-compat)", () => {
    const route = routeModel(zenmuxConfig(), "zenmux/moonshotai/kimi-k3-free");
    expect(route.modelId).toBe("moonshotai/kimi-k3-free");
  });

  test("unknown encoded-looking id passes through unchanged", () => {
    const route = routeModel(zenmuxConfig(), "zenmux/moonshotai-kimi-k9");
    expect(route.modelId).toBe("moonshotai-kimi-k9");
  });

  test("registry model-keyed hint maps seed the decode union (nvidia, no static models list)", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "nvidia",
      providers: {
        nvidia: { adapter: "openai-chat", baseUrl: "https://integrate.api.nvidia.com/v1", apiKey: "k" },
      },
    };
    const route = routeModel(config, "nvidia/moonshotai-kimi-k2.6");
    expect(route.modelId).toBe("moonshotai/kimi-k2.6");
    // And the raw form still routes to the same native id.
    expect(routeModel(config, "nvidia/moonshotai/kimi-k2.6").modelId).toBe("moonshotai/kimi-k2.6");
  });

  test("every classified direct registry map independently seeds selector decoding", () => {
    // All fifteen, not only the ones the old hand-written list omitted. The eight it did carry
    // are now reached through the same classification as the rest, so they belong in the public
    // route-level table too rather than resting on helper-level parity alone.
    const cases = [
      ["modelWireDefaults", "openai-chat"],
      ["modelResponsesUpstreamStreaming", false],
      ["modelResponsesTerminalRepair", { graceMs: 25 }],
      ["modelSupportsServiceTier", true],
      ["modelSupportsReasoningSummaries", false],
      ["modelSupportsVerbosity", true],
      ["modelContextWindows", 100_000],
      ["modelDisplayNames", "Synthetic display name"],
      ["modelInputModalities", ["text"]],
      ["modelMaxOutputTokens", 8_000],
      ["modelReasoningEfforts", ["low"]],
      ["modelDefaultReasoningEfforts", "low"],
      ["modelReasoningEffortMap", { low: "low" }],
      ["virtualModels", { wireModelId: "wire-target", reasoningMode: "pro" }],
      ["modelMaxInputTokens", 100_000],
    ] as const;
    const nativeIds = new Map<string, string>();
    const fields = Object.fromEntries(cases.map(([field, value], index) => {
      const nativeId = `vendor/${field}-${index}`;
      nativeIds.set(field, nativeId);
      return [field, { [nativeId]: value }];
    }));

    withSyntheticRegistryEntry(fields, config => {
      for (const [field] of cases) {
        const nativeId = nativeIds.get(field)!;
        const route = routeModel(config, `${fixtureId}/${encodeRoutedModelId(nativeId)}`);
        expect(route.modelId, field).toBe(nativeId);
      }
    });
  });

  test("the nested key-auth service-tier map seeds selector decoding", () => {
    const nativeId = "vendor/nested-service-tier-model";
    withSyntheticRegistryEntry({
      keyAuthServiceTier: { modelSupportsServiceTier: { [nativeId]: true } },
    }, config => {
      expect(routeModel(config, `${fixtureId}/${encodeRoutedModelId(nativeId)}`).modelId).toBe(nativeId);
    });
  });

  test("the collected ids are frozen and the registry entry is left untouched", () => {
    // The helper documents a frozen result and promises not to mutate registry data. A caller
    // that could push into the returned array, or a helper that sorted the entry's own maps in
    // place, would be editing shared process-wide registry state from a decode path.
    const metaMuse = PROVIDER_REGISTRY.find(entry => entry.id === "meta-muse")!;
    const before = JSON.stringify(metaMuse);
    const ids = registryModelIdKeys(metaMuse);
    expect(Object.isFrozen(ids)).toBe(true);
    expect(() => (ids as string[]).push("vendor/injected")).toThrow();
    expect(JSON.stringify(metaMuse)).toBe(before);
  });

  test("decode hints preserve unknown pass-through and ambiguous-selector rejection", () => {
    withSyntheticRegistryEntry({
      modelWireDefaults: { "a/b-c": "openai-chat" },
      modelDisplayNames: { "a-b/c": "Ambiguous sibling" },
    }, config => {
      expect(routeModel(config, `${fixtureId}/unknown-model`).modelId).toBe("unknown-model");
      expect(() => routeModel(config, `${fixtureId}/a-b-c`)).toThrow(/ambiguous/);
    });
  });

  test("a provider with a mismatched transport inherits no registry decode hints", () => {
    const nativeId = "vendor/transport-guarded-model";
    withSyntheticRegistryEntry({ modelDisplayNames: { [nativeId]: "Transport guarded" } }, config => {
      config.providers[fixtureId]!.baseUrl = "https://unrelated.example/v1";
      expect(routeModel(config, `${fixtureId}/${encodeRoutedModelId(nativeId)}`).modelId)
        .toBe(encodeRoutedModelId(nativeId));
    });
  });

  test("a registry decode hint alone does not publish a catalog row", () => {
    const nativeId = "vendor/decode-hint-only";
    withSyntheticRegistryEntry({ modelDisplayNames: { [nativeId]: "Decode hint only" } }, () => {
      const entries = buildCatalogEntries(nativeTemplate(), [], []);
      expect(entries.some(entry => entry.slug === `${fixtureId}/${encodeRoutedModelId(nativeId)}`)).toBe(false);
    });
  });

  test("defaultModel encoded fallback routes to the native id", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: { adapter: "openai-chat", baseUrl: "https://example.com/v1", apiKey: "k", defaultModel: "vendor/m-1" },
      },
    };
    const route = routeModel(config, "vendor-m-1");
    expect(route.providerName).toBe("other");
    expect(route.modelId).toBe("vendor/m-1");
  });

  test("models-list encoded fallback routes to the native id", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: { adapter: "openai-chat", baseUrl: "https://example.com/v1", apiKey: "k", models: ["vendor/m-2"] },
      },
    };
    const route = routeModel(config, "vendor-m-2");
    expect(route.providerName).toBe("other");
    expect(route.modelId).toBe("vendor/m-2");
  });

  test("modelDisplayNames keys decode a provider-qualified slug with a cold live cache", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          modelDisplayNames: { "vendor/m-3": "Vendor M3" },
        },
      },
    };
    const route = routeModel(config, "other/vendor-m-3");
    expect(route.providerName).toBe("other");
    expect(route.modelId).toBe("vendor/m-3");
  });

  test("a stale modelDisplayNames key does not shadow a configured id", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          models: ["a-b"],
          modelDisplayNames: { "a/b": "Stale A/B" },
        },
      },
    };
    expect(routeModel(config, "other/a-b").modelId).toBe("a-b");
  });

  test("a stale modelDisplayNames key does not shadow a retained id", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          retainModels: ["a-b"],
          modelDisplayNames: { "a/b": "Stale A/B" },
        },
      },
    };
    expect(routeModel(config, "other/a-b").modelId).toBe("a-b");
  });

  test("an encoded slash-valued retained id wins over a stale display-name key", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          retainModels: ["a/b"],
          modelDisplayNames: { "a-b": "Stale A-B" },
        },
      },
    };
    expect(routeModel(config, "other/a-b").modelId).toBe("a/b");
    config.providers.other!.retainModels = ["x/y-z", "x-y/z"];
    config.providers.other!.modelDisplayNames = { "x/y-z": "Stale" };
    expect(routeModel(config, "other/x-y-z").modelId).toBe("x-y-z");
  });

  test("a stale modelDisplayNames key does not break an existing default alias", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "other",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          defaultAliases: true,
          models: ["vendor/claude-opus-5"],
          modelDisplayNames: { "vendor/claude-opus-5-old": "Stale Opus" },
        },
      },
    };
    expect(routeModel(config, "other/opus").modelId).toBe("vendor/claude-opus-5");
  });

  describe("with a cold live cache after a restart (#10017)", () => {
    const gateway = (overrides: Partial<OcxConfig["providers"][string]> = {}): OcxConfig => ({
      port: 10100,
      defaultProvider: "gw",
      providers: { gw: { adapter: "openai-chat", baseUrl: "https://gateway.example/v1", apiKey: "k", ...overrides } },
    });
    const discover = (config: OcxConfig, ids: string[], mode?: "converge" | "discovery") => reconcileSuccessfulModelDiscoveries({
      config, models: ids.map(id => ({ provider: "gw", id })), authoritativeProviders: ["gw"], now: "2026-12-22T00:00:00Z", mode,
    });

    test("the saved model list decodes a slug the provider listed before", () => {
      const home = createTempHome("ocx-saved-slug-decode-");
      try {
        const config = gateway();
        discover(config, ["newvendor/nova-9", "plain"]);
        saveConfig(config);
        const restarted = loadConfig();
        expect(routeModel(restarted, "gw/newvendor-nova-9").modelId).toBe("newvendor/nova-9");
        expect(routeModel(restarted, "gw/newvendor/nova-9").modelId).toBe("newvendor/nova-9");
        expect(routeModel(restarted, "gw/newvendor-nova-10").modelId).toBe("newvendor-nova-10");
        expect(knownModelIdsForProvider("gw", restarted.providers.gw!, restarted)).not.toContain("newvendor/nova-9");
      } finally { home.remove(); }
    });

    test.each(["converge", "discovery"] as const)("an id the provider stopped listing does not claim a listed id's slug (%s)", mode => {
      const config = gateway();
      discover(config, ["a-b", "a/b"], mode);
      discover(config, ["a-b"], mode);
      expect(config.modelDiscovery!.knownModels!.gw!.ids).toEqual(["a-b", "a/b"]);
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
    });

    test("a saved id that starts with the provider's own name routes whole, as it does on a live list", () => {
      const config = gateway();
      discover(config, ["gw/auto"]);
      expect(routeModel(config, "gw/auto").modelId).toBe("gw/auto");
      expect(routeModel(config, "gw/gw-auto").modelId).toBe("gw/auto");
      setCached("gw", [{ provider: "gw", id: "gw/auto" }]);
      expect(routeModel(config, "gw/auto").modelId).toBe("gw/auto");
    });

    test("a list saved from another base URL is not used, before or after the new one is listed", () => {
      const config = gateway();
      discover(config, ["a/b"]);
      config.providers.gw!.baseUrl = "https://gateway.example/v1/";
      expect(routeModel(config, "gw/a-b").modelId).toBe("a/b");
      config.providers.gw!.baseUrl = "https://elsewhere.example/v1";
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
      discover(config, ["a-b"], "discovery");
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
    });

    test("a list an older build saved is used once the provider has been listed again", () => {
      const config = gateway();
      config.modelDiscovery = { knownModels: { gw: { ids: ["a/b"], removed: [], updatedAt: "2026-01-01T00:00:00Z" } } };
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
      expect(discover(config, ["a/b"])).toBe(true);
      expect(routeModel(config, "gw/a-b").modelId).toBe("a/b");
      expect(discover(config, ["a/b"])).toBe(false);
    });

    test("a list too long to save ends use of the one saved before it", () => {
      const config = gateway();
      discover(config, ["a/b"]);
      const tooMany = Array.from({ length: MAX_KNOWN_MODELS_PER_PROVIDER + 1 }, (_, index) => `m${index}`);
      expect(discover(config, tooMany, "discovery")).toBe(true);
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
      expect(discover(config, tooMany, "discovery")).toBe(false);
    });

    test("turning live models off ends use of the saved list", () => {
      const config = gateway();
      discover(config, ["a/b"]);
      config.providers.gw!.liveModels = false;
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
    });

    test("two saved ids that share a slug are refused the way the live list refuses them", () => {
      const config = gateway();
      discover(config, ["a/b", "a-b"]);
      expect(() => routeModel(config, "gw/a-b")).toThrow('ambiguous model id "a-b"');
      expect(routeModel(config, "gw/a/b").modelId).toBe("a/b");
      setCached("gw", [{ provider: "gw", id: "a/b" }, { provider: "gw", id: "a-b" }]);
      expect(() => routeModel(config, "gw/a-b")).toThrow('ambiguous model id "a-b"');
    });

    test.each([{ retainModels: ["a-b"] }, { modelDisplayNames: { "a-b": "A B" } }])("an id the operator declared wins over the saved list: %o", declared => {
      const config = gateway(declared);
      discover(config, ["a/b"]);
      expect(routeModel(config, "gw/a-b").modelId).toBe("a-b");
    });
  });

  test("knownModelIdsForProvider unions config, registry, and hint-map ids", () => {
    const ids = knownModelIdsForProvider("zenmux", zenmuxConfig().providers.zenmux!);
    expect(ids).toContain("moonshotai/kimi-k3-free");
    expect(ids).toContain("moonshotai/kimi-k3");
  });

  test("knownModelIdsForProvider unions customModels for that provider", () => {
    const config = zenmuxConfig();
    config.customModels = [
      { id: "c1", provider: "zenmux", modelId: "openai/gpt-5.5" },
      { id: "c2", provider: "other", modelId: "should-not-appear" },
    ];
    const ids = knownModelIdsForProvider("zenmux", config.providers.zenmux!, config);
    expect(ids).toContain("openai/gpt-5.5");
    expect(ids).not.toContain("should-not-appear");
  });

  test("knownModelIdsForProvider unions defaultModel", () => {
    const config = zenmuxConfig();
    config.providers.zenmux!.defaultModel = "openai-gpt-5.5";
    const ids = knownModelIdsForProvider("zenmux", config.providers.zenmux!, config);
    expect(ids).toContain("openai-gpt-5.5");
  });

  test("routeModel decodes encoded custom slash id back to native id", () => {
    const config = zenmuxConfig();
    config.customModels = [
      { id: "c1", provider: "zenmux", modelId: "openai/gpt-5.5" },
    ];
    const route = routeModel(config, "zenmux/openai-gpt-5.5");
    expect(route.providerName).toBe("zenmux");
    expect(route.modelId).toBe("openai/gpt-5.5");
  });

  test("routeModel prefers native hyphen id over colliding custom slash id", () => {
    const config = zenmuxConfig();
    config.providers.zenmux!.models = ["openai-gpt-5.5"];
    config.customModels = [
      { id: "c1", provider: "zenmux", modelId: "openai/gpt-5.5" },
    ];
    expect(() => routeModel(config, "zenmux/openai-gpt-5.5")).toThrow(/ambiguous/);
  });

  test("routeModel refuses to guess between a/b-c and a-b/c", () => {
    const config = zenmuxConfig();
    config.providers.zenmux!.models = ["a-b/c"];
    config.customModels = [
      { id: "c1", provider: "zenmux", modelId: "a/b-c" },
    ];
    expect(() => routeModel(config, "zenmux/a-b-c")).toThrow(/ambiguous/);
  });

  test("routeModel fails when a later live cache collides with an admitted custom slash id", () => {
    const config = zenmuxConfig();
    config.customModels = [
      { id: "c1", provider: "zenmux", modelId: "openai/gpt-5.5" },
    ];
    const admitted = routeModel(config, "zenmux/openai-gpt-5.5");
    expect(admitted.modelId).toBe("openai/gpt-5.5");
    setCached("zenmux", [{ provider: "zenmux", id: "openai-gpt-5.5" }]);
    expect(() => routeModel(config, "zenmux/openai-gpt-5.5")).toThrow(/ambiguous/);
  });

  test("commandcode API-key preset decodes its native slash ids from the registry effort table", () => {
    // Regression: the `commandcode` (API-key) registry entry must share the official
    // reasoning-facts table with the OAuth `command-code` entry. Without it the router's
    // known-ids source misses `deepseek/deepseek-v4-flash` / `zai-org/GLM-5.3`, so the
    // Codex-facing slugs (`commandcode/deepseek-deepseek-v4-flash`) pass through unchanged
    // and upstream rejects them with `unsupported_model`.
    const prov = {
      adapter: "openai-chat",
      baseUrl: "https://api.commandcode.ai/provider/v1",
      authMode: "key" as const,
      models: ["deepseek/deepseek-v4-flash"],
      liveModels: true,
    };
    const ids = knownModelIdsForProvider("commandcode", prov);
    expect(ids).toContain("deepseek/deepseek-v4-flash");
    expect(ids).toContain("zai-org/GLM-5.3");
    expect(decodeRoutedModelId("deepseek-deepseek-v4-flash", ids)).toBe("deepseek/deepseek-v4-flash");
    expect(decodeRoutedModelId("zai-org-GLM-5.3", ids)).toBe("zai-org/GLM-5.3");
  });
});

describe("catalog emission (Codex-facing)", () => {
  test("slash-id models emit exactly one-slash slugs", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "zenmux", id: "moonshotai/kimi-k3-free" },
    ]);
    const routed = entries.find(e => typeof e.slug === "string" && e.slug.startsWith("zenmux/"));
    expect(routed?.slug).toBe("zenmux/moonshotai-kimi-k3-free");
    expect((routed?.slug as string).split("/")).toHaveLength(2);
    expect(routed?.display_name).toBe("zenmux/moonshotai-kimi-k3-free");
    // #5217: the identity text is model-neutral on disk. Codex replays a stored instruction block
    // into a sub-agent spawned on a DIFFERENT model, so a baked-in id would misname that worker;
    // the destination model is named at request time instead, for the native id and the alias alike.
    expect(String(routed?.base_instructions)).toContain(NEUTRAL_IDENTITY_LINE);
    expect(String(routed?.base_instructions)).not.toContain("powered by the");
  });

  test("jawcode metadata resolves on the native id (template + null-template)", () => {
    const meta = getModelMetadata("openrouter", "anthropic/claude-sonnet-5");
    expect(meta?.contextWindow).toBe(1_000_000);
    const model = { provider: "openrouter", id: "anthropic/claude-sonnet-5" };

    const withTemplate = buildCatalogEntries(nativeTemplate(), [], [model]);
    const encoded = withTemplate.find(e => e.slug === "openrouter/anthropic-claude-sonnet-5");
    expect(encoded?.context_window).toBe(1_000_000);
    expect(encoded?.input_modalities).toEqual(["text", "image"]);

    const withoutTemplate = buildCatalogEntries(null, [], [model]);
    const encodedFallback = withoutTemplate.find(e => e.slug === "openrouter/anthropic-claude-sonnet-5");
    expect(encodedFallback?.context_window).toBe(1_000_000);
    expect(encodedFallback?.input_modalities).toEqual(["text", "image"]);
  });

  test("alias collision: plain-hyphen native wins the slot, loser dropped, one warning across builds", () => {
    resetCatalogRuntimeStateForTests();
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const models = [
        { provider: "p", id: "a/b" },
        { provider: "p", id: "a-b" },
      ];
      const first = buildCatalogEntries(nativeTemplate(), [], models);
      const slugs = first.map(e => e.slug);
      expect(slugs).toEqual(["p/a-b"]);
      expect(warning).toHaveBeenCalledTimes(1);
      // Second build: dedupe holds and the warning does not re-fire.
      const second = buildCatalogEntries(nativeTemplate(), [], models);
      expect(second.map(e => e.slug)).toEqual(["p/a-b"]);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
      resetCatalogRuntimeStateForTests();
    }
  });

  test("featured rank honors both raw (legacy) and encoded stored picks", () => {
    const models = [
      { provider: "zenmux", id: "moonshotai/kimi-k3-free" },
      { provider: "zenmux", id: "moonshotai/kimi-k3" },
    ];
    const rawFeatured = buildCatalogEntries(nativeTemplate(), [], models, ["zenmux/moonshotai/kimi-k3"]);
    expect(rawFeatured.find(e => e.slug === "zenmux/moonshotai-kimi-k3")?.priority).toBe(0);
    const encodedFeatured = buildCatalogEntries(nativeTemplate(), [], models, ["zenmux/moonshotai-kimi-k3"]);
    expect(encodedFeatured.find(e => e.slug === "zenmux/moonshotai-kimi-k3")?.priority).toBe(0);
  });
});

describe("#2491 one selection resolver reports what it actually matched", () => {
  /**
   * The Codex one-slash rule forces `a/b` and `a-b` onto the same encoded form, so the
   * equivalence key cannot separate them. Filtering and persisted sync already share that key;
   * what was missing is any way for a caller to LEARN that a selection was ambiguous instead of
   * silently granting the whole collision class.
   */
  test("an unambiguous selection resolves to exactly one id, marked exact", () => {
    const match = resolveSlugSelection("p", "a-b", ["a-b", "unrelated"]);
    expect(match.matched).toEqual(["a-b"]);
    expect(match.exact).toBe("a-b");
    expect(match.ambiguous).toBe(false);
  });

  test("both spellings present is reported as ambiguous, with the exact one named", () => {
    const both = ["a/b", "a-b"];
    const viaDash = resolveSlugSelection("p", "a-b", both);
    expect(viaDash.ambiguous).toBe(true);
    expect(viaDash.matched.sort()).toEqual(["a-b", "a/b"]);
    // The caller can still prefer the row the operator literally typed.
    expect(viaDash.exact).toBe("a-b");

    const viaSlash = resolveSlugSelection("p", "a/b", both);
    expect(viaSlash.ambiguous).toBe(true);
    expect(viaSlash.exact).toBe("a/b");
  });

  test("a selection written as the full routed slug resolves the same way", () => {
    const match = resolveSlugSelection("p", "p/a-b", ["a/b", "a-b"]);
    expect(match.ambiguous).toBe(true);
    expect(match.matched.sort()).toEqual(["a-b", "a/b"]);
  });

  test("an id absent from an incomplete roster still reports no match rather than guessing", () => {
    // Live discovery can omit a published id; the resolver must not invent one.
    const match = resolveSlugSelection("p", "missing", ["a-b"]);
    expect(match.matched).toEqual([]);
    expect(match.exact).toBeUndefined();
    expect(match.ambiguous).toBe(false);
  });

  test("a nested-slash id resolves through its fully encoded form", () => {
    const match = resolveSlugSelection("p", "x-y-z", ["x/y/z"]);
    expect(match.matched).toEqual(["x/y/z"]);
    // Encoded-only: the operator did not type the native spelling.
    expect(match.exact).toBeUndefined();
  });

  /**
   * A native id may be self-namespaced: provider "acme" publishing `acme/turbo`. Its literal
   * spelling is indistinguishable from the provider-qualified form of a sibling `turbo`, so
   * treating every `<provider>/…` selection as qualified made the published row unreachable
   * and, worse, silently redirected the selection onto the sibling. `ocx models remove` reads
   * its match from this resolver, so the redirect targets a destructive command.
   */
  test("a self-namespaced native id wins over the provider-qualified reading", () => {
    const match = resolveSlugSelection("acme", "acme/turbo", ["acme/turbo", "turbo"]);
    expect(match.matched).toEqual(["acme/turbo"]);
    expect(match.exact).toBe("acme/turbo");
    expect(match.ambiguous).toBe(false);
  });

  test("a self-namespaced native id resolves even when it is the only known id", () => {
    const match = resolveSlugSelection("acme", "acme/turbo", ["acme/turbo"]);
    expect(match.matched).toEqual(["acme/turbo"]);
    expect(match.exact).toBe("acme/turbo");
  });

  test("the sibling is still reachable through its own bare spelling", () => {
    const match = resolveSlugSelection("acme", "turbo", ["acme/turbo", "turbo"]);
    expect(match.matched).toEqual(["turbo"]);
    expect(match.exact).toBe("turbo");
  });

  test("the provider-qualified reading still applies when no native id matches literally", () => {
    // Nothing is spelled `acme/turbo` natively here, so the selection keeps its qualified
    // meaning and resolves against the encoded roster as before.
    const match = resolveSlugSelection("acme", "acme/turbo", ["turbo"]);
    expect(match.matched).toEqual(["turbo"]);
    expect(match.exact).toBe("turbo");
  });
});
