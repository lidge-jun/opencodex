import { describe, expect, spyOn, test } from "bun:test";
import { buildCatalogEntries } from "../../src/codex/catalog";
import { CURSOR_NO_VISION_MODELS } from "../../src/adapters/cursor/discovery";
import { getModelMetadata, resolveMetadataProvider } from "../../src/generated/model-metadata";
import { buildInitProviders } from "../../src/cli/init";
import { OAUTH_PROVIDERS } from "../../src/oauth";
import { enrichProviderFromCatalog, KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import {
  deriveFeaturedProviderIds,
  deriveInitProviders,
  deriveJawcodeAliases,
  deriveKeyLoginMap,
  deriveProviderPresets,
  enrichProviderFromRegistry,
  providerConfigSeed,
} from "../../src/providers/derive";
import { PROVIDER_REGISTRY, registryEntryForProviderDestination } from "../../src/providers/registry";
import {
  REGISTRY_FIELD_MODEL_ID_ROLES,
  registryModelIdKeys,
} from "../../src/providers/registry/model-ids";
import type { ProviderRegistryEntry } from "../../src/providers/registry/types";
import { META_MODEL_API_MODELS } from "../../src/providers/registry/model-seeds";
import { FREE_PROVIDER_DIRECTORY } from "../../src/providers/free-directory";
import { applyProviderConfigHints } from "../../src/codex/catalog";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import type { AdapterRequest } from "../../src/adapters/base";
import { configuredReasoningEfforts, REASONING_EFFORT_OMIT_SENTINEL } from "../../src/reasoning-effort";
import { routeModel } from "../../src/router";
import { resolveAdapter } from "../../src/server";
import { isModelVisionSidecarConsumer } from "../../src/vision/eligibility";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

function nativeTemplate(): Record<string, unknown> {
  return {
    slug: "gpt-5.5",
    display_name: "gpt-5.5",
    priority: 1,
    visibility: "list",
    supports_websockets: true,
  };
}

const EXPECTED_KEY_PROVIDER_IDS = PROVIDER_REGISTRY
  .filter(entry => entry.authKind === "key" && !entry.deprecated && entry.id !== "antigravity-acp" && entry.id !== "mistral-vibe-acp" && entry.id !== "codex-app-server")
  .map(entry => entry.id);

describe("provider registry parity", () => {
  test("CodeBuddy static catalogs cover every official CLI-agent model in the bundled 2.143.0 manifest", () => {
    const global = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "codebuddy")!);
    const cn = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "codebuddy-cn")!);
    expect(global.models).toContain("gemini-3.5-flash");
    expect(cn.models).toEqual(expect.arrayContaining([
      "glm-5.0", "glm-5.0-turbo", "glm-5v-turbo", "glm-4.7", "kimi-k2.5", "deepseek-v3-2-volc",
    ]));
  });

  test("registry ids are unique", () => {
    const ids = PROVIDER_REGISTRY.map(entry => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("deprecated entries stay resolvable but are hidden from every new-provider surface", () => {
    const deprecated = PROVIDER_REGISTRY.filter(entry => entry.deprecated);
    expect(deprecated.length).toBeGreaterThan(0);
    const presets = deriveProviderPresets();
    const featured = deriveFeaturedProviderIds();
    const keyLogins = Object.keys(deriveKeyLoginMap());
    const initProviders = buildInitProviders();
    for (const entry of deprecated) {
      expect(providerConfigSeed(entry).adapter).toBe(entry.adapter);
      expect(presets.find(preset => preset.id === entry.id)).toBeUndefined();
      expect(featured).not.toContain(entry.id);
      expect(keyLogins).not.toContain(entry.id);
      expect(initProviders.find(provider => provider.id === entry.id)).toBeUndefined();
    }
  });

  test("every field carried by the shipped registry has a model-id role classification", () => {
    // This is the runtime half. The module's satisfies clause is the compile-time half, so
    // together they catch both a new interface field and a shipped entry carrying an unclassified field.
    const classifiedFields = new Set(Object.keys(REGISTRY_FIELD_MODEL_ID_ROLES));
    for (const entry of PROVIDER_REGISTRY) {
      for (const field of Object.keys(entry)) {
        expect(classifiedFields.has(field), `${entry.id}.${field}`).toBe(true);
      }
    }
  });

  test("every direct model-id map is collected independently", () => {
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
      ["modelMaxInputTokens", 90_000],
    ] as const;

    for (const [field, value] of cases) {
      const modelId = `vendor/${field}`;
      const entry = {
        id: `fixture-${field}`,
        label: `Fixture ${field}`,
        adapter: "openai-chat",
        baseUrl: "https://registry-model-id.fixture.example/v1",
        authKind: "key",
        [field]: { [modelId]: value },
      } as ProviderRegistryEntry;
      expect(registryModelIdKeys(entry), field).toEqual([modelId]);
    }
  });

  test("non-model records contribute no selector identities", () => {
    const entry = {
      id: "fixture-non-model-records",
      label: "Fixture non-model records",
      adapter: "openai-chat",
      baseUrl: "https://registry-model-id.fixture.example/v1",
      authKind: "key",
      staticHeaders: { "x-model/header": "value" },
      reasoningEffortMap: { "effort/label": "high" },
      responsesItemIdRepair: {
        message: ["message/value"],
        reasoning: ["reasoning/value"],
        repairMissingTerminalIds: true,
      },
    } as ProviderRegistryEntry;
    expect(registryModelIdKeys(entry)).toEqual([]);
  });

  test("virtual models contribute selectable keys but never wire target values", () => {
    const entry = {
      id: "fixture-virtual-model",
      label: "Fixture virtual model",
      adapter: "openai-chat",
      baseUrl: "https://registry-model-id.fixture.example/v1",
      authKind: "key",
      virtualModels: {
        "client/selectable": { wireModelId: "wire/target", reasoningMode: "pro" },
      },
    } as ProviderRegistryEntry;
    expect(registryModelIdKeys(entry)).toEqual(["client/selectable"]);
    expect(registryModelIdKeys(entry)).not.toContain("wire/target");
  });

  test("deduplication keeps registry-field order and the first occurrence", () => {
    const entry = {
      id: "fixture-stable-deduplication",
      label: "Fixture stable deduplication",
      adapter: "openai-chat",
      baseUrl: "https://registry-model-id.fixture.example/v1",
      authKind: "key",
      modelWireDefaults: {
        "first/model": "openai-chat",
        "shared/model": "openai-chat",
      },
      modelResponsesUpstreamStreaming: {
        "shared/model": false,
        "second/model": false,
      },
      modelContextWindows: {
        "third/model": 100_000,
        "shared/model": 100_000,
      },
    } as ProviderRegistryEntry;
    expect(registryModelIdKeys(entry)).toEqual([
      "first/model",
      "shared/model",
      "second/model",
      "third/model",
    ]);
  });

  test("a shipped entry's ids are recovered from its classified maps, not its models list", () => {
    const metaMuse = PROVIDER_REGISTRY.find(entry => entry.id === "meta-muse")!;
    // meta-muse declares these ids in BOTH its models list and its context-window, modality and
    // effort maps. The helper never reads models, so recovering them here is evidence the maps
    // were read. Compared against the seed the entry is built from rather than a copied literal,
    // so adding a Muse model does not fail this case for the wrong reason.
    expect(registryModelIdKeys(metaMuse)).toEqual([...META_MODEL_API_MODELS]);
  });

  test("key-login export is derived from the registry", () => {
    expect(KEY_LOGIN_PROVIDERS).toEqual(deriveKeyLoginMap());
    expect(Object.keys(KEY_LOGIN_PROVIDERS)).toEqual(EXPECTED_KEY_PROVIDER_IDS);
    expect(Object.keys(deriveKeyLoginMap())).toEqual(EXPECTED_KEY_PROVIDER_IDS);
    expect(KEY_LOGIN_PROVIDERS.minimax.defaultModel).toBe("MiniMax-M3.1-Flash");
    expect(KEY_LOGIN_PROVIDERS.umans).toMatchObject({
      label: "Umans AI Coding Plan",
      adapter: "anthropic",
      baseUrl: "https://api.code.umans.ai",
      defaultModel: "umans-coder",
      escapeBuiltinToolNames: true,
    });
    expect(KEY_LOGIN_PROVIDERS.umans.noVisionModels).toContain("umans-glm-5.2");
    // Zen Go text-only models are vision-sidecar covered; Kimi K2.7 Code is multimodal and must NOT
    // be listed. deepseek-v4.1-flash was removed on 2026-09-19 after it was probed natively
    // multimodal on this gateway; its sibling deepseek-v4-flash still rejects image_url upstream.
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].noVisionModels).toEqual([
      "glm-5.3",
      "glm-5.2", "glm-5", "glm-5.1",
      "deepseek-v4-flash",
      "deepseek-v4-pro",
      "mimo-v2-pro", "mimo-v2.5-pro",
      "mimo-v2.6-pro", "mimo-v2.6-flash",
      "minimax-m2.5", "minimax-m2.7",
      "qwen3.7-max",
    ]);
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].noVisionModels).not.toContain("deepseek-v4.1-flash");
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].modelInputModalities?.["deepseek-v4.1-flash"])
      .toEqual(["text", "image"]);
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].noVisionModels).not.toContain("kimi-k2.7-code");
    // #1338 / #1415: the Zen gateway rejects json_schema on its DeepSeek routes. The three
    // presets that share that gateway carry the narrow opt-out as a registry-only seed, so
    // an operator no longer has to disable structured output by hand. Registry-only means
    // it is asserted here against the raw entry, not the derived key-login map.
    const zenDeepseekJsonSchema: Record<string, string[]> = {
      "opencode-go": ["deepseek-v4.1-flash", "deepseek-v4-flash", "deepseek-v4-pro"],
      "opencode-zen": ["deepseek-v4.1-flash", "deepseek-v4-flash", "deepseek-v4-flash-free"],
    };
    for (const [id, expected] of Object.entries(zenDeepseekJsonSchema)) {
      expect(PROVIDER_REGISTRY.find(entry => entry.id === id)?.noJsonSchemaModels).toEqual(expected);
    }
    /*
     * DeepSeek's V4.1 transition (2026-09-10) split the spelling by who serves the route:
     * the first-party API answers to `deepseek-flash`, the Zen gateway exposes
     * `deepseek-v4.1-flash`. A single shared list cannot express that, and the earlier
     * draft that tried it would have leaked the gateway spelling into the native preset.
     * Pin both directions, including the negatives — a future edit that collapses the two
     * constants back together fails here rather than in a user's request.
     */
    const nativeDeepseek = PROVIDER_REGISTRY.find(entry => entry.id === "deepseek");
    expect(nativeDeepseek?.defaultModel).toBe("deepseek-flash");
    expect(nativeDeepseek?.models).toContain("deepseek-flash");
    for (const map of [
      nativeDeepseek?.modelReasoningEfforts,
      nativeDeepseek?.modelReasoningEffortMap,
      nativeDeepseek?.modelSupportsReasoningSummaries,
      nativeDeepseek?.modelContextWindows,
    ]) {
      expect(Object.keys(map ?? {})).toContain("deepseek-flash");
    }
    expect(nativeDeepseek?.preserveReasoningContentModels).toContain("deepseek-flash");
    expect(nativeDeepseek?.noVisionModels).not.toContain("deepseek-flash");
    // The new id keeps the Flash ladder, not the Pro one, through isDeepseekFlashModel.
    expect(nativeDeepseek?.modelReasoningEfforts?.["deepseek-flash"])
      .toEqual(nativeDeepseek?.modelReasoningEfforts?.["deepseek-v4-flash"]);

    const zenGo = PROVIDER_REGISTRY.find(entry => entry.id === "opencode-go");
    expect(zenGo?.preserveReasoningContentModels).toContain("deepseek-v4.1-flash");
    // Reclassified 2026-09-19: this route reads images natively on the Zen Go gateway, so it left
    // the sidecar list and gained a positive image declaration. Its sibling stays behind.
    expect(zenGo?.noVisionModels).not.toContain("deepseek-v4.1-flash");
    expect(zenGo?.noVisionModels).toContain("deepseek-v4-flash");
    expect(zenGo?.modelInputModalities?.["deepseek-v4.1-flash"]).toEqual(["text", "image"]);
    expect(Object.keys(zenGo?.modelReasoningEfforts ?? {})).toContain("deepseek-v4.1-flash");
    expect(zenGo?.modelContextWindows?.["deepseek-v4.1-flash"]).toBe(1_048_576);

    // Negatives: neither spelling crosses into the other side.
    expect(JSON.stringify(nativeDeepseek)).not.toContain("deepseek-v4.1-flash");
    for (const id of ["opencode-go", "opencode-zen"]) {
      expect(JSON.stringify(PROVIDER_REGISTRY.find(entry => entry.id === id)))
        .not.toContain("\"deepseek-flash\"");
    }
    // Vendor-hosted rosters publish on their own schedule and keep the legacy set.
    expect(PROVIDER_REGISTRY.find(entry => entry.id === "volcengine-coding-plan")?.preserveReasoningContentModels)
      .toEqual(["deepseek-v4-flash"]);
    // A model can only be gated onto the thinking-budget or thinking-toggle wire if the same
    // preset also gives it an effort ladder — otherwise the adapter translates effort into a
    // wire field for a model whose picker is empty. opencode-go carried the shared budget list
    // while seeding only its own four ladders, so a live roster serving qwen3.5-397b armed the
    // budget path with nothing to advertise.
    for (const id of ["opencode-go", "opencode-zen"]) {
      const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === id);
      const ladders = Object.keys(entry?.modelReasoningEfforts ?? {});
      const gated = [...entry?.thinkingBudgetModels ?? [], ...entry?.thinkingToggleModels ?? []];
      expect({ id, ungated: gated.filter(model => !ladders.includes(model)) })
        .toEqual({ id, ungated: [] });
    }
    // Issue #78 / #950: a DeepSeek route that advertises a thinking ladder must also replay
    // reasoning_content on tool-call continuations, or the gateway answers 400 on the second
    // turn. The three Zen presets seed those two tables by hand, so this pins the pairing
    // instead of trusting that whoever adds the next route remembers both.
    for (const id of ["opencode-go", "opencode-zen"]) {
      const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === id);
      const replayed = entry?.preserveReasoningContentModels ?? [];
      const thinkingDeepseek = Object.keys(entry?.modelReasoningEfforts ?? {})
        .filter(model => model.startsWith("deepseek-"));
      expect({ id, unreplayed: thinkingDeepseek.filter(model => !replayed.includes(model)) })
        .toEqual({ id, unreplayed: [] });
    }
    expect(KEY_LOGIN_PROVIDERS.mimo.noVisionModels).toEqual(["mimo-v2.5-pro"]);
    expect(KEY_LOGIN_PROVIDERS.mimo.noVisionModels).not.toContain("mimo-v2.5");
    expect(KEY_LOGIN_PROVIDERS["opencode-go"]).toMatchObject({
      modelContextWindows: { "kimi-k3": 262_144 },
      modelInputModalities: { "kimi-k3": ["text", "image"] },
      modelReasoningEfforts: { "kimi-k3": ["low", "high", "max"] },
      modelDefaultReasoningEfforts: { "kimi-k3": "max" },
      modelReasoningEffortMap: {
        "kimi-k3": { none: "none", low: "low", medium: "high", high: "high", xhigh: "max", max: "max" },
      },
    });
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].modelReasoningEfforts?.["gpt-5.6-luna"])
      .toEqual(KEY_LOGIN_PROVIDERS["openai-apikey"].modelReasoningEfforts?.["gpt-5.6-luna"]);
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].modelReasoningEfforts?.["qwen3.8-max"])
      .toEqual(KEY_LOGIN_PROVIDERS["alibaba-token-plan"].modelReasoningEfforts?.["qwen3.8-max"]);
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].noTemperatureModels).toContain("kimi-k3");
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].noTopPModels).toContain("kimi-k3");
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].noPenaltyModels).toContain("kimi-k3");
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].preserveReasoningContentModels).toContain("kimi-k3");
    expect(KEY_LOGIN_PROVIDERS["opencode-go"].openaiChatEofTolerance).toBe(true);
    expect(KEY_LOGIN_PROVIDERS.moonshot.foldDeveloperRoleToSystem).toBe(true);
    expect(KEY_LOGIN_PROVIDERS.umans.modelContextWindows?.["umans-coder"]).toBe(262_144);
    expect(KEY_LOGIN_PROVIDERS.umans.modelContextWindows?.["umans-glm-5.2"]).toBe(405_504);
    expect(KEY_LOGIN_PROVIDERS.umans.modelInputModalities?.["umans-coder"]).toEqual(["text", "image"]);
    expect(KEY_LOGIN_PROVIDERS.umans.modelInputModalities?.["umans-glm-5.2"]).toEqual(["text"]);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].models).toEqual(["gpt-5.5", "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.6-sol-pro", "gpt-5.6-terra-pro", "gpt-5.6-luna-pro", "daybreak-red-latest", "daybreak-blue-latest", "gpt-6-astra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"]);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["gpt-6-astra"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelMaxInputTokens?.["gpt-6-astra"]).toBe(922_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelMaxOutputTokens?.["gpt-6-astra"]).toBe(128_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["gpt-5.6-sol"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["gpt-5.6-terra"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["gpt-5.6-luna"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["gpt-5.6-sol-pro"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelMaxInputTokens?.["gpt-5.6-sol"]).toBe(922_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelInputModalities?.["gpt-5.5"]).toEqual(["text", "image"]);
    expect((KEY_LOGIN_PROVIDERS["openai-apikey"] as unknown as { virtualModels?: unknown }).virtualModels).toBeUndefined();
    const apiRegistry = PROVIDER_REGISTRY.find(entry => entry.id === "openai-apikey")!;
    expect(apiRegistry.models).toEqual(KEY_LOGIN_PROVIDERS["openai-apikey"].models);
    expect(Object.keys(apiRegistry.virtualModels ?? {}).sort()).toEqual([
      "gpt-5.6-luna-pro", "gpt-5.6-sol-pro", "gpt-5.6-terra-pro",
    ]);
    expect(apiRegistry.models).not.toContain("gpt-5.6-pro");
    // Daybreak aliases: the `-latest` alias is the stable id OpenAI repoints, so the
    // snapshot ids must NOT appear. Red tracks gpt-5.6-cyber (400k/272k), Blue tracks
    // gpt-5.6-sol (1.05M/922k). Verified 2026-08-11 against the official model pages.
    expect(apiRegistry.models).not.toContain("gpt-5.6-cyber");
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["daybreak-red-latest"]).toBe(400_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelMaxInputTokens?.["daybreak-red-latest"]).toBe(272_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelContextWindows?.["daybreak-blue-latest"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelMaxInputTokens?.["daybreak-blue-latest"]).toBe(922_000);
    for (const alias of ["daybreak-red-latest", "daybreak-blue-latest"]) {
      expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelInputModalities?.[alias]).toEqual(["text", "image"]);
      // Explicit [] means "expose no effort control". An UNDEFINED entry would instead fall
      // back to the full routed ladder, advertising efforts neither page documents.
      expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelReasoningEfforts?.[alias]).toEqual([]);
    }
    expect(KEY_LOGIN_PROVIDERS["openai-apikey"].modelReasoningEfforts?.["gpt-5.6-sol"]).toEqual(["low", "medium", "high", "xhigh", "max"]);
    const derived = deriveKeyLoginMap()["openai-apikey"];
    expect(derived.modelMaxInputTokens).not.toBe(apiRegistry.modelMaxInputTokens);
    expect(KEY_LOGIN_PROVIDERS.openrouter.models).toContain("anthropic/claude-sonnet-5");
    expect(KEY_LOGIN_PROVIDERS.openrouter.models).toContain("openai/gpt-5.6-sol");
    expect(KEY_LOGIN_PROVIDERS.openrouter.models).toContain("openai/gpt-5.6-terra");
    expect(KEY_LOGIN_PROVIDERS.openrouter.models).toContain("openai/gpt-5.6-luna");
    expect(KEY_LOGIN_PROVIDERS.openrouter.modelContextWindows?.["anthropic/claude-sonnet-5"]).toBe(1_000_000);
    expect(KEY_LOGIN_PROVIDERS.openrouter.modelContextWindows?.["openai/gpt-5.6-sol"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS.openrouter.modelContextWindows?.["openai/gpt-5.6-terra"]).toBe(1_050_000);
    expect(KEY_LOGIN_PROVIDERS.openrouter.modelContextWindows?.["openai/gpt-5.6-luna"]).toBe(1_050_000);
    // The official retirement plan was withdrawn; Pro remains a separate text-only model.
    expect(KEY_LOGIN_PROVIDERS.deepseek.models).toContain("deepseek-v4-pro");
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelContextWindows?.["deepseek-v4-pro"]).toBe(1_048_576);
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEfforts?.["deepseek-v4-pro"]).toEqual(["low", "high", "max"]);
    expect(KEY_LOGIN_PROVIDERS.deepseek.models).toContain("deepseek-flash");
    // The current Thinking Mode guide declares low/high/max; aliases stay in the wire map.
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEfforts?.["deepseek-flash"]).toEqual(["low", "high", "max"]);
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEfforts?.["deepseek-v4-flash"]).toEqual(["low", "high", "max"]);
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEffortMap?.["deepseek-flash"]?.low).toBe("low");
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEffortMap?.["deepseek-flash"]?.xhigh).toBe("high");
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEffortMap?.["deepseek-flash"]?.max).toBe("max");
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEffortMap?.["deepseek-v4-flash"]?.low).toBe("low");
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEffortMap?.["deepseek-v4-flash"]?.xhigh).toBe("high");
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelReasoningEffortMap?.["deepseek-v4-flash"]?.max).toBe("max");
    // Pro and Flash both retain reasoning on tool-call continuations (#5421).
    expect(KEY_LOGIN_PROVIDERS.deepseek.preserveReasoningContentModels)
      .toEqual(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"]);
    // #4436: first-party Flash accepts images; unprobed compatibility aliases keep the sidecar.
    expect(KEY_LOGIN_PROVIDERS.deepseek.noVisionModels).toEqual([
      "deepseek-chat", "deepseek-reasoner", "deepseek-v4-flash", "deepseek-v4-pro",
    ]);
  });

  test("OpenAI API route max-input metadata is trusted and user values only lower it", () => {
    const makeConfig = (value: number, context = 2_000_000): OcxConfig => ({
      port: 10100,
      defaultProvider: "openai-apikey",
      providers: {
        "openai-apikey": {
          adapter: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          modelMaxInputTokens: { "gpt-5.6-sol": value },
          modelContextWindows: { "gpt-5.6-sol": context },
        },
      },
    });
    expect(routeModel(makeConfig(1_000_000), "openai-apikey/gpt-5.6-sol").provider.modelMaxInputTokens?.["gpt-5.6-sol"]).toBe(922_000);
    expect(routeModel(makeConfig(300_000), "openai-apikey/gpt-5.6-sol").provider.modelMaxInputTokens?.["gpt-5.6-sol"]).toBe(300_000);
    expect(routeModel(makeConfig(922_000), "openai-apikey/gpt-5.6-sol").provider.modelContextWindows?.["gpt-5.6-sol"]).toBe(1_050_000);
    expect(routeModel(makeConfig(922_000, 350_000), "openai-apikey/gpt-5.6-sol").provider.modelContextWindows?.["gpt-5.6-sol"]).toBe(350_000);
    expect((routeModel(makeConfig(300_000), "openai-apikey/gpt-5.6-sol").provider as unknown as { virtualModels?: unknown }).virtualModels).toBeUndefined();
  });

  test("non-API route max-input metadata keeps user overrides and fills registry defaults", () => {
    const registryEntry = PROVIDER_REGISTRY.find(entry => entry.id === "zai")!;
    const originalMaxInputTokens = registryEntry.modelMaxInputTokens;
    try {
      registryEntry.modelMaxInputTokens = {
        "glm-5.2": 100_000,
        "glm-5.2[1m]": 800_000,
      };
      const config: OcxConfig = {
        port: 10100,
        defaultProvider: "zai",
        providers: {
          zai: {
            adapter: "openai-chat",
            baseUrl: "https://api.z.ai/api/coding/paas/v4",
            modelMaxInputTokens: { "glm-5.2": 200_000 },
          },
        },
      };

      expect(routeModel(config, "zai/glm-5.2").provider.modelMaxInputTokens).toEqual({
        "glm-5.2": 200_000,
        "glm-5.2[1m]": 800_000,
      });
    } finally {
      if (originalMaxInputTokens === undefined) delete registryEntry.modelMaxInputTokens;
      else registryEntry.modelMaxInputTokens = originalMaxInputTokens;
    }
  });

  test("registry output-token defaults hydrate stale provider configs and keep user overrides", () => {
    const registryEntry = PROVIDER_REGISTRY.find(entry => entry.id === "zai")!;
    const originalDefaultMaxOutputTokens = registryEntry.defaultMaxOutputTokens;
    const originalModelMaxOutputTokens = registryEntry.modelMaxOutputTokens;
    try {
      registryEntry.defaultMaxOutputTokens = 32_000;
      registryEntry.modelMaxOutputTokens = {
        "glm-5.2": 128_000,
        "glm-5.2[1m]": 128_000,
      };
      const config: OcxConfig = {
        port: 10100,
        defaultProvider: "zai",
        providers: {
          zai: {
            adapter: "openai-chat",
            baseUrl: "https://api.z.ai/api/coding/paas/v4",
            defaultMaxOutputTokens: 16_000,
            modelMaxOutputTokens: { "glm-5.2": 64_000 },
          },
        },
      };

      const routed = routeModel(config, "zai/glm-5.2");

      expect(routed.provider.defaultMaxOutputTokens).toBe(16_000);
      expect(routed.provider.modelMaxOutputTokens).toEqual({
        "glm-5.2": 64_000,
        "glm-5.2[1m]": 128_000,
      });
      expect(providerConfigSeed(registryEntry).modelMaxOutputTokens?.["glm-5.2"]).toBe(128_000);
      expect(deriveKeyLoginMap().zai.modelMaxOutputTokens?.["glm-5.2"]).toBe(128_000);
    } finally {
      if (originalDefaultMaxOutputTokens === undefined) delete registryEntry.defaultMaxOutputTokens;
      else registryEntry.defaultMaxOutputTokens = originalDefaultMaxOutputTokens;
      if (originalModelMaxOutputTokens === undefined) delete registryEntry.modelMaxOutputTokens;
      else registryEntry.modelMaxOutputTokens = originalModelMaxOutputTokens;
    }
  });

  test("providerConfigSeed preserves the registry auth kind, including local", () => {
    const local = PROVIDER_REGISTRY.find(entry => entry.authKind === "local");
    expect(local).toBeDefined();
    expect(providerConfigSeed(local!).authMode).toBe("local");
    const key = PROVIDER_REGISTRY.find(entry => entry.id === "deepseek");
    expect(key).toBeDefined();
    expect(providerConfigSeed(key!).authMode).toBe("key");
  });

  test("CN provider defaults and context windows match the audited registry refresh", () => {
    const deepseek = PROVIDER_REGISTRY.find(entry => entry.id === "deepseek");
    expect(deepseek).toMatchObject({
      adapter: "openai-chat",
      baseUrl: "https://api.deepseek.com",
      defaultModel: "deepseek-flash",
      modelContextWindows: {
        "deepseek-v4-flash": 1_048_576,
      },
    });

    const minimaxModels = [
      "MiniMax-M3.1-Flash", "DeepSeek-Flash", "MiniMax-M4",
      "MiniMax-M3",
      "MiniMax-M2.7", "MiniMax-M2.7-highspeed",
      "MiniMax-M2.5", "MiniMax-M2.5-highspeed",
      "MiniMax-M2.1", "MiniMax-M2.1-highspeed",
      "MiniMax-M2",
    ];
    const splitModels = minimaxModels.slice(3);
    for (const providerId of ["minimax", "minimax-cn"]) {
      const entry = PROVIDER_REGISTRY.find(provider => provider.id === providerId);
      expect(entry?.adapter).toBe("openai-chat");
      expect(entry?.baseUrl).toBe(providerId === "minimax" ? "https://api.minimax.io/v1" : "https://api.minimaxi.com/v1");
      expect(entry?.defaultModel).toBe("MiniMax-M3.1-Flash");
      expect(entry?.models).toEqual(minimaxModels);
      expect(entry?.modelContextWindows?.["MiniMax-M3"]).toBe(1_000_000);
      expect(entry?.modelContextWindows?.["MiniMax-M3.1-Flash"]).toBe(1_000_000);
      expect(entry?.modelReasoningEfforts?.["MiniMax-M3"]).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(entry?.modelReasoningEfforts?.["MiniMax-M3.1-Flash"]).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(entry?.modelDefaultReasoningEfforts?.["MiniMax-M3"]).toBe("medium");
      expect(entry?.modelDefaultReasoningEfforts?.["MiniMax-M3.1-Flash"]).toBe("max");
      expect(entry?.modelReasoningEffortMap?.["MiniMax-M3"]).toMatchObject({ low: "disabled", medium: "adaptive", high: "adaptive" });
      expect(entry?.modelReasoningEffortMap?.["MiniMax-M3.1-Flash"]).toBeUndefined();
      expect(entry?.preserveReasoningContentModels).toEqual(minimaxModels);
      expect(entry?.reasoningSplitModels).toEqual(splitModels);
      expect(entry?.reasoningDetailsModels).toEqual(splitModels);
      expect(entry?.thinkingToggleModels).toEqual(["MiniMax-M3"]);
      for (const modelId of minimaxModels.slice(4)) {
        expect(entry?.modelContextWindows?.[modelId]).toBe(204_800);
      }
    }
  });

  test("Alibaba Token Plan exposes the official Beijing model contract separately from Coding Plan", () => {
    expect(KEY_LOGIN_PROVIDERS.alibaba).toMatchObject({
      label: "Alibaba Coding Plan",
      baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    });
    expect(PROVIDER_REGISTRY.find(entry => entry.id === "alibaba")?.baseUrlChoices).toEqual([
      { id: "intl", label: "International", baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1" },
      { id: "china", label: "China", baseUrl: "https://coding.dashscope.aliyuncs.com/v1" },
      { id: "custom", label: "Custom" },
    ]);
    expect(KEY_LOGIN_PROVIDERS["alibaba-token-plan"]).toMatchObject({
      label: "Alibaba Token Plan (Beijing)",
      adapter: "openai-chat",
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      defaultModel: "qwen3.8-max",
      liveModels: false,
      models: [
        "qwen4-max", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash",
        "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash-0731", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "glm-5.2", "glm-5.3",
      ],
      modelInputModalities: {
        "qwen3.8-max": ["text", "image"],
        "qwen3.7-max": ["text"],
      },
      modelReasoningEfforts: {
        "qwen3.8-max": ["low", "medium", "xhigh"],
        "qwen3.8-flash": ["low", "medium", "xhigh"],
      },
      modelDefaultReasoningEfforts: { "qwen3.8-max": "xhigh", "qwen3.8-flash": "xhigh" },
      modelContextWindows: {
        "qwen3.8-max": 1_000_000,
        "qwen3.7-max": 1_000_000,
      },
      modelMaxOutputTokens: {
        "qwen3.8-max": 131_072,
        "deepseek-v4-pro": 393_216,
      },
      noVisionModels: expect.arrayContaining(["qwen3.7-max", "deepseek-v4-pro", "glm-5.2"]),
      // Beijing retains Personal curation; 0813 is now listed on Personal too.
      // The still-phantom glm-5.3-flash stays out of this preset.
      // glm-5.3 itself joined the plan on 260917 and is Personal-entitled (probed 260918).

      preserveReasoningContentModels: expect.arrayContaining(["qwen3.8-max", "qwen3.7-max", "qwen3.7-plus"]),
    });
    expect(PROVIDER_REGISTRY.find(entry => entry.id === "alibaba-token-plan")?.directReasoningEffortModels)
      .toEqual(["qwen3.8-max", "qwen3.8-flash", "qwen4-max"]);
    expect(KEY_LOGIN_PROVIDERS["alibaba-token-plan"].thinkingBudgetModels)
      .not.toContain("qwen3.8-max");
    expect(KEY_LOGIN_PROVIDERS["alibaba-token-plan"].thinkingBudgetModels)
      .not.toContain("qwen3.8-flash");
    expect(KEY_LOGIN_PROVIDERS["alibaba-token-plan"].thinkingBudgetModels)
      .toContain("qwen3.7-max");
  });

  test("aggregator defaults and Neuralwatt seeds match the audited live catalogs", () => {
    const cerebras = PROVIDER_REGISTRY.find(entry => entry.id === "cerebras");
    expect(cerebras?.defaultModel).toBe("gpt-oss-120b");

    const neuralwatt = PROVIDER_REGISTRY.find(entry => entry.id === "neuralwatt");
    expect(neuralwatt?.models).toEqual([
      "glm-5.3", "glm-5.3-flex", "glm-5.3-flash", "glm-5.3-flash-flex",
      "deepseek-v4.1-flash", "deepseek-v4.1-flash-flex", "deepseek-v4.1-flash-speed", "nw-flash", "nw-flash-flex",
      "kimi-k3.1-pro", "kimi-k3.1-pro-flex", "nw-large", "nw-large-flex", "mimo-v2.6-pro", "mimo-v2.6-pro-flex",
      "qwen-3.8-27b", "qwen-3.8-27b-flex", "nw-small", "nw-small-flex",
      "qwen3.6-35b", "qwen3.6-35b-flex", "qwen3.6-35b-fast", "gemma-4-31b",
    ]);
    expect(neuralwatt?.modelReasoningEfforts?.["nw-flash"]).toEqual(["none", "low", "high", "xhigh", "max"]);
    expect(neuralwatt?.modelDefaultReasoningEfforts?.["nw-flash"]).toBe("high");
    expect(neuralwatt?.modelContextWindows?.["deepseek-v4.1-flash"]).toBe(1_048_560);
    expect(neuralwatt?.modelMaxOutputTokens?.["deepseek-v4.1-flash"]).toBe(393_216);
    expect(neuralwatt?.modelInputModalities?.["glm-5.3"]).toEqual(["text"]);
    expect(neuralwatt?.modelInputModalities?.["glm-5.3-flash"]).toEqual(["text", "image"]);
    expect(neuralwatt?.noReasoningModels).toEqual(["qwen3.6-35b-fast"]);
    expect(neuralwatt?.preserveReasoningContentModels).toContain("glm-5.2-short");
  });

  test("first-party DeepSeek Flash advertises native images without widening gateway aliases (#4436)", () => {
    const provider = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "deepseek")!);
    expect(KEY_LOGIN_PROVIDERS.deepseek.modelInputModalities?.["deepseek-flash"]).toEqual(["text", "image"]);
    expect(provider.modelInputModalities?.["deepseek-flash"]).toEqual(["text", "image"]);
    expect(isModelVisionSidecarConsumer(provider, "deepseek-flash")).toBe(false);
    expect(isModelVisionSidecarConsumer(provider, "deepseek-v4-flash-vision-exp")).toBe(false);
    for (const model of ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-flash"]) {
      expect(isModelVisionSidecarConsumer(provider, model)).toBe(true);
    }
    // Only the Go tier was probed (2026-09-19) and only for deepseek-v4.1-flash. The sibling
    // id on the same tier still rejects image_url, and the Zen tiers could not be measured at
    // all (HTTP 402), so an unverified tier keeps its existing classification.
    const goGateway = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "opencode-go")!);
    expect(isModelVisionSidecarConsumer(goGateway, "deepseek-v4.1-flash")).toBe(false);
    expect(isModelVisionSidecarConsumer(goGateway, "deepseek-v4-flash")).toBe(true);
    const zenGateway = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "opencode-zen")!);
    expect(isModelVisionSidecarConsumer(zenGateway, "deepseek-v4.1-flash")).toBe(true);
    expect(isModelVisionSidecarConsumer(zenGateway, "deepseek-v4-flash")).toBe(true);
    // Saved providers without explicit modality overrides inherit the fix during routing.
    const config: OcxConfig = {
      port: 0, defaultProvider: "deepseek",
      providers: { deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", authMode: "key" } },
    };
    const route = routeModel(config, "deepseek/deepseek-flash");
    expect(isModelVisionSidecarConsumer(route.provider, route.modelId)).toBe(false);
    const model = applyProviderConfigHints("deepseek", route.provider, { provider: "deepseek", id: route.modelId });
    expect(model.inputModalities).toEqual(["text", "image"]);
    const catalog = buildCatalogEntries(nativeTemplate(), [], [model]);
    expect(catalog.find(entry => entry.slug === "deepseek/deepseek-flash")?.input_modalities).toEqual(["text", "image"]);

    // Existing saved providers that previously persisted the old seed continue using the sidecar
    // until deepseek-flash is removed from their saved noVisionModels list.
    const legacyConfig: OcxConfig = {
      port: 0, defaultProvider: "deepseek",
      providers: {
        deepseek: {
          adapter: "openai-chat", baseUrl: "https://api.deepseek.com", authMode: "key",
          noVisionModels: ["deepseek-chat", "deepseek-reasoner", "deepseek-flash", "deepseek-v4-flash"],
        },
      },
    };
    const legacyRoute = routeModel(legacyConfig, "deepseek/deepseek-flash");
    expect(isModelVisionSidecarConsumer(legacyRoute.provider, legacyRoute.modelId)).toBe(true);
    // Once deepseek-flash is removed from saved config, native vision is unlocked.
    legacyConfig.providers.deepseek.noVisionModels = ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-flash"];
    const upgradedRoute = routeModel(legacyConfig, "deepseek/deepseek-flash");
    expect(isModelVisionSidecarConsumer(upgradedRoute.provider, upgradedRoute.modelId)).toBe(false);
  });

  test("Z.AI and Kimi context aliases route with bracket-suffix stripping", () => {
    const zai = PROVIDER_REGISTRY.find(entry => entry.id === "zai");
    const optedInProviders = PROVIDER_REGISTRY
      .filter(entry => entry.modelSuffixBracketStrip)
      .map(entry => entry.id);
    // The 5.3 family carries the number its own catalog reports, 1_048_576, which is what the
    // domestic Responses row already used. 5.2 keeps the round figure it was seeded with.
    expect(zai?.modelContextWindows).toEqual({ "glm-5.4": 1_048_576, "glm-5.4[1m]": 1_048_576, "glm-5.3": 1_048_576, "glm-5.3[1m]": 1_048_576, "glm-5.3-flash": 1_048_576, "glm-5.2": 1_000_000, "glm-5.2[1m]": 1_000_000 });
    // BUG-R5: glm-5.3-flash is a native VLM (docs.z.ai/guides/vlm/glm-5.3-flash), so it
    // must never sit in noVisionModels - that list routes a model's images through the
    // proxy's vision sidecar, which hands the model a text description of a picture it
    // can read itself. The seeding pass classified it from the family name; the
    // correction pass fixed the Alibaba entries and missed eight other providers.
    //
    // Asserted across the WHOLE registry rather than per provider, because the defect
    // was not one entry being wrong - it was a set of entries drifting apart, and only
    // a global assertion catches the next provider to seed it.
    for (const entry of PROVIDER_REGISTRY) {
      const flashIds = (entry.models ?? []).filter(id => String(id).includes("glm-5.3-flash"));
      for (const id of flashIds) {
        expect(entry.noVisionModels ?? []).not.toContain(id);
        // An explicit modality declaration must include image. Absent is allowed: an
        // unclassified model falls through to native passthrough, which is correct here.
        const declared = entry.modelInputModalities?.[id];
        if (declared) expect(declared).toContain("image");
      }
    }
    // The sibling it is most often confused with stays text-only, so the assertion above
    // cannot pass by making every GLM row a VLM.
    expect(zai?.noVisionModels ?? []).toContain("glm-5.3");
    // The global loop above accepts an ABSENT declaration, which is exactly how the Chat
    // rows shipped: Flash was kept out of the sidecar but never told the catalog it could
    // read an image, so `configuredInputModalities` returned undefined and every client
    // export listed a native VLM as text-only. Pin the positive declaration so the two
    // Chat rows cannot drift back to describing Flash only by what it is not.
    for (const id of ["zai", "zhipu-bigmodel-coding"] as const) {
      const row = PROVIDER_REGISTRY.find(entry => entry.id === id);
      expect(row?.modelInputModalities?.["glm-5.3-flash"]).toEqual(["text", "image"]);
      expect(row?.modelInputModalities?.["glm-5.3"]).toEqual(["text"]);
      // The bracketed aliases are looked up by their exact catalog id, not a stripped one,
      // so they need their own text-only entries.
      expect(row?.modelInputModalities?.["glm-5.3[1m]"]).toEqual(["text"]);
      expect(row?.modelInputModalities?.["glm-5.2[1m]"]).toEqual(["text"]);
      expect(row?.noVisionModels ?? []).not.toContain("glm-5.3-flash");
    }
    // `glm-5.3-flash` belongs in all three maps. It was seeded into the model list
    // and the context map alone, so it advertised a 1M window with no effort ladder,
    // no default effort and no output cap - and this assertion pinned that gap in
    // place rather than catching it, because it was written from the incomplete
    // state instead of from the family definition.
    expect(zai?.modelDefaultReasoningEfforts).toEqual({ "glm-5.4": "max", "glm-5.4[1m]": "max", "glm-5.3": "max", "glm-5.3[1m]": "max", "glm-5.3-flash": "max" });
    expect(zai?.modelMaxOutputTokens).toEqual({ "glm-5.4": 131_072, "glm-5.4[1m]": 131_072, "glm-5.3": 131_072, "glm-5.3[1m]": 131_072, "glm-5.3-flash": 131_072 });
    // Every 5.3 row carries the same three-tier ladder. Asserted per member rather
    // than as one object literal so adding a member cannot quietly skip it.
    for (const id of ["glm-5.3", "glm-5.3[1m]", "glm-5.3-flash"]) {
      expect(zai?.modelReasoningEfforts?.[id]).toEqual(["low", "high", "max"]);
      expect(zai?.modelDefaultReasoningEfforts?.[id]).toBe("max");
      expect(zai?.modelMaxOutputTokens?.[id]).toBe(131_072);
    }
    expect(providerConfigSeed(zai!).modelSuffixBracketStrip).toBe(true);
    // Responses is the default wire and Chat stays reachable per model. The two live under
    // different prefixes on one host, so each carries its own relative send path; a wire
    // override swaps the adapter and leaves baseUrl alone.
    expect(zai?.adapter).toBe("openai-responses");
    expect(zai?.baseUrl).toBe("https://api.z.ai");
    expect(zai?.responsesPath).toBe("/api/v1/responses");
    expect(zai?.chatCompletionsPath).toBe("/api/coding/paas/v4/chat/completions");
    expect(providerConfigSeed(zai!).responsesPath).toBe("/api/v1/responses");
    expect(providerConfigSeed(zai!).chatCompletionsPath).toBe("/api/coding/paas/v4/chat/completions");
    // A config saved against the address this row used to occupy still resolves to it,
    // so an existing custom provider does not quietly lose its metadata (#1100).
    expect(registryEntryForProviderDestination({
      adapter: "openai-chat",
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
      authMode: "key",
    })?.id).toBe("zai");
    expect(registryEntryForProviderDestination({
      adapter: "openai-responses",
      baseUrl: "https://api.z.ai",
      authMode: "key",
    })?.id).toBe("zai");
    expect(providerConfigSeed(zai!).modelDefaultReasoningEfforts?.["glm-5.3"]).toBe("max");
    expect(deriveKeyLoginMap().zai.modelMaxOutputTokens?.["glm-5.3[1m]"]).toBe(131_072);
    // `zhipu-bigmodel-coding` opts in for the same reason `zai` does: it serves the same
    // bracketed GLM ids, and that vendor's OpenAI path returns 400 code 1211 for them.
    expect(optedInProviders).toEqual(["kimi", "kimi-responses", "zai", "zhipu-bigmodel-coding", "kimi-code"]);

    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "zai",
      providers: {
        zai: {
          adapter: "openai-chat",
          baseUrl: "https://api.z.ai/api/coding/paas/v4",
        },
      },
    };
    const routed53 = routeModel(config, "zai/glm-5.3");
    expect(routed53.provider.modelDefaultReasoningEfforts?.["glm-5.3"]).toBe("max");
    expect(routed53.provider.modelMaxOutputTokens?.["glm-5.3"]).toBe(131_072);
    expect(routeModel(config, "zai/glm-5.2[1m]").provider.modelSuffixBracketStrip).toBe(true);

    const glm53Model = applyProviderConfigHints("zai", providerConfigSeed(zai!), {
      provider: "zai",
      id: "glm-5.3",
    });
    const glm53Entry = buildCatalogEntries(nativeTemplate(), [], [glm53Model])
      .find(entry => entry.slug === "zai/glm-5.3");
    expect(glm53Entry?.default_reasoning_level).toBe("max");
  });

  test("BigModel Responses exports the documented Coding Plan roster for the Codex endpoint", () => {
    // Independent oracle, all checked 2026-09-11 and none of them an authenticated /models
    // response. The earlier version of this test read the models.json sample on
    // https://docs.bigmodel.cn/cn/coding-plan/tool/codex.md as the endpoint's whole roster and
    // hard-locked two models. It is a starter catalog, and three other upstream pages contradict
    // that reading (#4201):
    //   - coding-plan/latest-model.md binds Codex to https://open.bigmodel.cn/api/v1 and states
    //     GLM-5.3 and GLM-5.3-Flash are available to every plan tier.
    //   - coding-plan/overview.md states GLM-5-Turbo calls are auto-switched to GLM-5.3-Flash,
    //     so this preset was already reaching Flash through the Turbo id it does list.
    //   - guide/models/vlm/glm-5.3-flash.md gives native multimodal input, a 1M window, and text
    //     parameters "consistent with GLM-5.3".
    // What stays locked is the part no document supports: there is still no HTTP /models
    // contract here, so liveModels and apiKeyValidation must not drift.
    const id = "zhipu-bigmodel-responses";
    const registry = PROVIDER_REGISTRY.find(entry => entry.id === id)!;
    expect(registry).toMatchObject({
      adapter: "openai-responses",
      baseUrl: "https://open.bigmodel.cn/api/v1",
      authKind: "key",
      defaultModel: "glm-5.3",
      models: ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5-turbo"],
      liveModels: false,
      preserveCustomDestination: true,
      preserveResponsesReasoningContent: true,
    });
    expect(registry.modelDiscovery).toBeUndefined();
    expect(registry.preserveReasoningContentModels).toBeUndefined();
    // Flash is the one row upstream documents as natively multimodal; the other two are text.
    // Pinned separately from the global VLM rule above so that copying glm-5.3's ["text"] onto
    // Flash fails here, naming this preset, rather than only in a loop over every provider.
    const upstreamModalities = {
      "glm-5.4": ["text", "image"], "glm-5.3": ["text"], "glm-5.3-flash": ["text", "image"], "glm-5-turbo": ["text"],
    };
    expect(registry.modelInputModalities).toEqual(upstreamModalities);
    expect(registry.modelInputModalities?.["glm-5.3-flash"]).toContain("image");
    expect(registry.noVisionModels ?? []).not.toContain("glm-5.3-flash");
    expect(KEY_LOGIN_PROVIDERS[id]).toMatchObject({
      models: ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5-turbo"], liveModels: false, apiKeyValidation: "unknown",
    });
    const provider = providerConfigSeed(registry);
    enrichProviderFromRegistry(id, provider);
    expect(provider.liveModels).toBe(false);
    expect(provider.preserveResponsesReasoningContent).toBe(true);
    const models = provider.models!.map(modelId => applyProviderConfigHints(id, provider, {
      provider: id, id: modelId,
    }));
    // glm-5.3 and glm-5-turbo stay text-only upstream and get image back from the existing
    // vision sidecar (vision/eligibility.ts). Flash already declares image, so its catalog
    // modality is the model's own capability rather than a sidecar detour — the rows look
    // alike below, and this assertion is what keeps the reason for them different.
    expect(provider.modelInputModalities).toEqual(upstreamModalities);
    expect(models).toMatchObject([
      { id: "glm-5.4", contextWindow: 1_048_576, reasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "max", supportsReasoningSummaries: true, inputModalities: ["text", "image"] },
      { id: "glm-5.3", contextWindow: 1_048_576, reasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "max", supportsReasoningSummaries: true, inputModalities: ["text", "image"] },
      { id: "glm-5.3-flash", contextWindow: 1_048_576, reasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "max", supportsReasoningSummaries: true, inputModalities: ["text", "image"] },
      { id: "glm-5-turbo", contextWindow: 204_800, reasoningEfforts: [],
        defaultReasoningEffort: "max", supportsReasoningSummaries: true, inputModalities: ["text", "image"] },
    ]);
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    for (const [modelId, window, efforts] of [
      ["glm-5.4", 1_048_576, ["low", "high", "max", "ultra"]],
      ["glm-5.3", 1_048_576, ["low", "high", "max", "ultra"]],
      ["glm-5.3-flash", 1_048_576, ["low", "high", "max", "ultra"]],
      ["glm-5-turbo", 204_800, []],
    ] as const) {
      const entry = entries.find(row => row.slug === `${id}/${modelId}`);
      expect(entry).toMatchObject({
        context_window: window, supports_reasoning_summaries: true,
        input_modalities: ["text", "image"],
      });
      // Existing export policy adds a compatibility ultra tier and omits the default
      // for empty ladders. The provider/CatalogModel defaults above remain official max.
      expect(entry?.default_reasoning_level).toBe(modelId === "glm-5-turbo" ? undefined : "max");
      expect((entry?.supported_reasoning_levels as Array<{ effort: string }>).map(row => row.effort))
        .toEqual(efforts.length === 0 ? [...efforts] : [...efforts, "persistent"]);
    }
    // The reported gap: Flash reaches the exported catalog for this preset, once, under its
    // own slug rather than only as the Turbo alias upstream silently redirects.
    expect(entries.filter(entry => String(entry.slug) === `${id}/glm-5.3-flash`)).toHaveLength(1);
  });

  test("BigModel Responses key login does not probe an undocumented models endpoint", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 403 }));
    try {
      const id = "zhipu-bigmodel-responses";
      expect(await validateApiKey(id, KEY_LOGIN_PROVIDERS[id], "test-bigmodel-key")).toBe("unknown");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("BigModel Responses name collisions preserve custom transport and metadata", () => {
    const id = "zhipu-bigmodel-responses";
    // Exercise both a different destination on the same wire and the canonical URL on
    // another wire. Neither may acquire this preset's transport or per-model defaults.
    for (const transport of [
      { adapter: "openai-responses", baseUrl: "https://custom.example.test/api/v1" },
      { adapter: "openai-chat", baseUrl: "https://open.bigmodel.cn/api/v1" },
    ]) {
      const provider: OcxProviderConfig = {
        ...transport, authMode: "key", apiKey: "test-custom-key", liveModels: true,
        models: ["glm-5.3"], modelContextWindows: { "glm-5.3": 32_768 },
        modelReasoningEfforts: { "glm-5.3": ["medium"] },
        modelDefaultReasoningEfforts: { "glm-5.3": "medium" },
        modelSupportsReasoningSummaries: { "glm-5.3": false },
      };
      const enriched = structuredClone(provider);
      enrichProviderFromRegistry(id, enriched);
      expect(enriched).toEqual(provider);
      const config: OcxConfig = { port: 10100, defaultProvider: id, providers: { [id]: provider } };
      const routed = routeModel(config, `${id}/glm-5.3`);
      expect(routed.provider).toMatchObject(provider);
      expect(routed.provider.modelContextWindows).toEqual({ "glm-5.3": 32_768 });
      expect(routed.provider.modelReasoningEfforts).toEqual({ "glm-5.3": ["medium"] });
      expect(routed.provider.modelDefaultReasoningEfforts).toEqual({ "glm-5.3": "medium" });
      expect(routed.provider.modelSupportsReasoningSummaries).toEqual({ "glm-5.3": false });
      expect(routed.provider.preserveResponsesReasoningContent).toBeUndefined();
      expect(routed.modelId).toBe("glm-5.3");
    }
  });

  test("Anthropic API-key provider mirrors the OAuth entry's models on the key flow", () => {
    const anthropicOauth = PROVIDER_REGISTRY.find(entry => entry.id === "anthropic");
    expect(KEY_LOGIN_PROVIDERS["anthropic-apikey"]).toMatchObject({
      label: "Anthropic (API key)",
      adapter: "anthropic",
      baseUrl: "https://api.anthropic.com",
      dashboardUrl: "https://console.anthropic.com/settings/keys",
      defaultModel: "claude-sonnet-5",
      liveModels: true,
    });
    expect(KEY_LOGIN_PROVIDERS["anthropic-apikey"].models).toEqual(anthropicOauth?.models);
    expect(KEY_LOGIN_PROVIDERS["anthropic-apikey"].modelContextWindows).toEqual(anthropicOauth?.modelContextWindows);
  });

  test("Anthropic providers seed image input while preserving explicit model overrides", () => {
    for (const id of ["anthropic", "anthropic-apikey"]) {
      const entry = PROVIDER_REGISTRY.find(entry => entry.id === id)!;
      const seed = providerConfigSeed(entry);
      expect(entry.models!.length).toBeGreaterThan(0);
      for (const model of entry.models!) {
        expect(seed.modelInputModalities?.[model]).toEqual(["text", "image"]);
      }

      const provider: OcxProviderConfig = {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com",
        modelInputModalities: { "claude-sonnet-5": ["text"] },
      };
      enrichProviderFromRegistry(id, provider);
      expect(provider.modelInputModalities?.["claude-sonnet-5"]).toEqual(["text"]);
      expect(provider.modelInputModalities?.["claude-fable-5-1"]).toEqual(["text", "image"]);
      expect(provider.modelInputModalities?.["unknown-model"]).toBeUndefined();
    }
  });

  test("Anthropic providers advertise an effort ladder for every model on both auth flows", () => {
    const anthropicOauth = PROVIDER_REGISTRY.find(entry => entry.id === "anthropic");
    const apiKey = KEY_LOGIN_PROVIDERS["anthropic-apikey"];
    // The ladder is what every client keys its effort control off. Without it Aside and the
    // other Pi-shaped exports wrote these models with no control at all, while the same
    // Claude models routed through cursor/google-antigravity had one.
    for (const modelId of anthropicOauth?.models ?? []) {
      expect(anthropicOauth?.modelReasoningEfforts?.[modelId]).toEqual(["low", "medium", "high", "xhigh", "max"]);
    }
    // Both entries or neither: the effort control must not depend on whether the user signed
    // in with OAuth or an API key.
    expect(apiKey.modelReasoningEfforts).toEqual(anthropicOauth?.modelReasoningEfforts);
  });

  test("case-varied Anthropic effort overrides replace registry defaults", () => {
    const provider: OcxProviderConfig = {
      adapter: "anthropic",
      baseUrl: "https://api.anthropic.com",
      authMode: "oauth",
      modelReasoningEfforts: { "Claude-Opus-5": [] },
    };

    const enriched = structuredClone(provider);
    enrichProviderFromRegistry("anthropic", enriched);
    expect(enriched.modelReasoningEfforts).not.toHaveProperty("claude-opus-5");
    expect(enriched.modelReasoningEfforts?.["Claude-Opus-5"]).toEqual([]);

    const config: OcxConfig = { port: 10100, defaultProvider: "anthropic", providers: { anthropic: provider } };
    const routed = routeModel(config, "anthropic/claude-opus-5");
    expect(routed.provider.modelReasoningEfforts).not.toHaveProperty("claude-opus-5");
    expect(routed.provider.modelReasoningEfforts?.["Claude-Opus-5"]).toEqual([]);

    // A renamed row reaches the same fill through the destination fallback
    // (fillRecordOfArrays), which must claim registry keys case-insensitively too.
    const customNamed: OcxProviderConfig = {
      adapter: "anthropic",
      baseUrl: "https://api.anthropic.com",
      authMode: "key",
      modelReasoningEfforts: { "Claude-Opus-5": [] },
    };
    enrichProviderFromRegistry("my-claude", customNamed);
    expect(customNamed.modelReasoningEfforts).not.toHaveProperty("claude-opus-5");
    expect(customNamed.modelReasoningEfforts?.["Claude-Opus-5"]).toEqual([]);
  });

  test("the Anthropic ladder omits rungs the adapter cannot honor distinctly", () => {
    const anthropicOauth = PROVIDER_REGISTRY.find(entry => entry.id === "anthropic");
    for (const efforts of Object.values(anthropicOauth?.modelReasoningEfforts ?? {})) {
      // minimal is rewritten to low by adaptiveEffort (the adaptive wire 400s on it), none is
      // only accepted by sonnet>=5 and rejected outright by Fable, and ultra is degraded to
      // max at the request boundary. Advertising any of them offers a control that does not
      // do what it says.
      expect(efforts).not.toContain("minimal");
      expect(efforts).not.toContain("none");
      expect(efforts).not.toContain("ultra");
    }
  });

  test("Kimi coding aliases preserve model context and capability parity", () => {
    // 260921: the picker AND every preset metadata list seed only ids the subscription
    // endpoint still serves (live /coding/v1/models: kimi-for-coding[-highspeed], k3,
    // k3-256k, and since 261024 k3.1-pro[-highspeed]). Seeding a retired id in a metadata list would re-arm the model-rename
    // migration on every boot (#5066); saved rows still naming one are repaired by
    // MODEL_RENAMES instead.
    const codingModels = ["k3", "k3[1m]", "k3-256k", "k3.1-pro", "k3.1-pro-highspeed", "kimi-for-coding"];
    const parityLists = [
      "noReasoningModels",
      "noTemperatureModels",
      "noTopPModels",
      "noPenaltyModels",
      "autoToolChoiceOnlyModels",
      "preserveReasoningContentModels",
    ] as const;

    for (const providerId of ["kimi", "kimi-code", "kimi-responses"]) {
      const entry = PROVIDER_REGISTRY.find(provider => provider.id === providerId);
      expect(entry?.models).toEqual(codingModels);
      // Every Coding preset defaults to the live alias. A
      // registry rollback to the retired default would silently pass without this.
      expect(entry?.defaultModel).toBe("kimi-for-coding");
      expect(entry?.models).not.toContain("kimi-k2.7-code");
      for (const modelId of codingModels) {
        // 260921: kimi-for-coding (K2.8 Preview) shares the verified 1M ceiling with k3[1m];
        // all other ids stay at the 256K standard window.
        // 261024: k3.1-pro[-highspeed] list context_length 1048576 live (flat 1M).
        expect(entry?.modelContextWindows?.[modelId]).toBe(["k3[1m]", "k3.1-pro", "k3.1-pro-highspeed", "kimi-for-coding"].includes(modelId) ? 1_048_576 : 262_144);
      }
      for (const field of parityLists) {
        // Every preset list is live-id only: kimi-for-coding must be there, the retired
        // k2.x ids must not (a stale k2.7 row would leak the dead id back into the picker).
        if (field !== "noReasoningModels") expect(entry?.[field]).toContain("kimi-for-coding");
        expect(entry?.[field] ?? []).not.toContain("kimi-k2.7-code");
      }
      // kimi-for-coding left noReasoningModels when K2.8 added the adjustable ladder.
      expect(entry?.noReasoningModels ?? []).not.toContain("kimi-for-coding");
      expect(entry?.modelReasoningEfforts?.["kimi-for-coding"]).toEqual(["low", "high", "max"]);
      expect(entry?.modelDefaultReasoningEfforts?.["kimi-for-coding"]).toBe("max");
      expect(entry?.modelSuffixBracketStrip).toBe(true);
      expect(entry?.promptCacheKey).toBe(true);
      // Key-pool 429 rotation rebuilds the provider from the persisted config (not the routed
      // one), so the flag must survive seeding/enrichment, not just the router's registry backfill.
      expect(providerConfigSeed(entry!).promptCacheKey).toBe(true);
      const enriched: OcxProviderConfig = { adapter: entry!.adapter, baseUrl: entry!.baseUrl };
      enrichProviderFromCatalog(providerId, enriched);
      expect(enriched.promptCacheKey).toBe(true);
      expect(entry?.noReasoningModels).not.toContain("k3");
      expect(entry?.noReasoningModels).not.toContain("k3[1m]");
      expect(entry?.modelReasoningEfforts?.k3).toEqual(["low", "high", "max"]);
      expect(entry?.modelReasoningEfforts?.["k3[1m]"]).toEqual(["low", "high", "max"]);
      // K3.1 Pro is thinking-only and shares K3's low/high/max ladder (default max).
      for (const modelId of ["k3", "k3[1m]", "k3-256k", "k3.1-pro", "k3.1-pro-highspeed"]) {
        expect(entry?.noReasoningModels).not.toContain(modelId);
        expect(entry?.modelReasoningEfforts?.[modelId]).toEqual(["low", "high", "max"]);
        expect(entry?.modelDefaultReasoningEfforts?.[modelId]).toBe("max");
        expect(entry?.modelInputModalities?.[modelId]).toEqual(["text", "image"]);
        for (const field of ["noTemperatureModels", "noTopPModels", "noPenaltyModels", "preserveReasoningContentModels"] as const) {
          expect(entry?.[field]).toContain(modelId);
        }
        expect(entry?.autoToolChoiceOnlyModels).not.toContain(modelId);
        expect(entry?.modelReasoningEffortMap?.[modelId]).toEqual({
          none: "none",
          low: "low",
          medium: "high",
          high: "high",
          xhigh: "max",
          max: "max",
        });
      }
      expect(entry?.modelInputModalities?.k3).toEqual(["text", "image"]);
      expect(entry?.modelInputModalities?.["k3[1m]"]).toEqual(["text", "image"]);
      expect(entry?.noTemperatureModels).toContain("k3");
      expect(entry?.noTemperatureModels).toContain("k3[1m]");
      expect(entry?.noTopPModels).toContain("k3");
      expect(entry?.noPenaltyModels).toContain("k3");
      expect(entry?.preserveReasoningContentModels).toContain("k3");
      expect(entry?.preserveReasoningContentModels).toContain("k3[1m]");
      // 260921: K2.8 gave kimi-for-coding the same adjustable low/high/max ladder as k3.
      expect(entry?.modelReasoningEfforts?.["kimi-for-coding"]).toEqual(["low", "high", "max"]);
    }

    // The Responses preset shares the kimi OAuth account (same oauthId, no second login)
    // and carries identical model metadata; the wire is the only difference.
    const kimiResp = PROVIDER_REGISTRY.find(provider => provider.id === "kimi-responses");
    expect(kimiResp).toBeDefined();
    expect(kimiResp?.adapter).toBe("openai-responses");
    expect(kimiResp?.authKind).toBe("oauth");
    expect(kimiResp?.oauthId).toBe("kimi");
    expect(kimiResp?.requiresAdjacentResponsesToolResults).toBe(true);
    expect(kimiResp?.models).toEqual(codingModels);
    expect(kimiResp?.defaultModel).toBe("kimi-for-coding");
    expect(kimiResp?.modelContextWindows?.["kimi-for-coding"]).toBe(1_048_576);
    expect(kimiResp?.modelReasoningEfforts?.["kimi-for-coding"]).toEqual(["low", "high", "max"]);
    expect(kimiResp?.modelDefaultReasoningEfforts?.["kimi-for-coding"]).toBe("max");
    expect(kimiResp?.modelInputModalities?.["kimi-for-coding"]).toEqual(["text", "image"]);
    expect(kimiResp?.featured).toBe(false);
    expect(kimiResp?.baseUrl).toBe(PROVIDER_REGISTRY.find(provider => provider.id === "kimi")?.baseUrl);
    expect(resolveMetadataProvider("kimi-responses")).toBe("moonshot");

    const kimi = PROVIDER_REGISTRY.find(provider => provider.id === "kimi")!;
    const kimiModel = applyProviderConfigHints("kimi", providerConfigSeed(kimi), { provider: "kimi", id: "k3" });
    const kimiEntry = buildCatalogEntries(nativeTemplate(), [], [kimiModel]).find(entry => entry.slug === "kimi/k3");
    expect(kimiEntry?.default_reasoning_level).toBe("max");

    const moonshot = PROVIDER_REGISTRY.find(provider => provider.id === "moonshot");
    expect(moonshot?.baseUrl).toBe("https://api.moonshot.ai/v1");
    expect(moonshot?.allowBaseUrlOverride).toBe(true);
    expect(moonshot?.baseUrlChoices?.map(c => c.id)).toEqual(["international", "china", "custom"]);
    expect(moonshot?.baseUrlChoices?.find(c => c.id === "china")?.baseUrl).toBe("https://api.moonshot.cn/v1");
    // 261028 (#7653): the vendor recommends K3.1 Pro; only the discontinued K2.5 leaves now.
    expect(moonshot?.models).toEqual([
      "kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed",
      "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6",
    ]);
    expect(moonshot?.defaultModel).toBe("kimi-k3.1-pro");
    expect(moonshot?.models).not.toContain("k3");
    expect(moonshot?.models).not.toContain("kimi-for-coding");
    expect(moonshot?.modelContextWindows).toEqual({
      "kimi-k3": 1_048_576,
      "kimi-k3.1-pro": 1_048_576,
      "kimi-k3.1-pro-highspeed": 1_048_576,
      "kimi-k2.7-code": 262_144,
      "kimi-k2.7-code-highspeed": 262_144,
      "kimi-k2.6": 262_144,
    });
    // Kimi's vision guide lists video input for kimi-k3 and kimi-k3.1-pro (read 2026-11-25).
    expect(moonshot?.modelInputModalities?.["kimi-k3"]).toEqual(["text", "image", "video"]);
    expect(moonshot?.noReasoningModels).not.toContain("kimi-k3");
    expect(moonshot?.noReasoningModels).toEqual(["kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6"]);
    for (const field of ["noTemperatureModels", "noTopPModels", "noPenaltyModels", "preserveReasoningContentModels"] as const) {
      expect(moonshot?.[field]).toEqual(moonshot?.models);
    }
    expect(moonshot?.modelReasoningEfforts).not.toHaveProperty("kimi-k2.5");
    // kimi-k3 keeps its launch-time max-only list; no default or wire map is seeded for it.
    expect(moonshot?.modelReasoningEfforts?.["kimi-k3"]).toEqual(["max"]);
    expect(moonshot?.modelDefaultReasoningEfforts?.["kimi-k3"]).toBeUndefined();
    expect(moonshot?.modelReasoningEffortMap?.["kimi-k3"]).toBeUndefined();
    expect(moonshot?.preserveReasoningContentModels).toContain("kimi-k3");
    // K3.1 Pro shares kimi-k3's parameter constraints (api/models-overview.md): always thinking,
    // low/high/max with default max, fixed sampling, vision, tool_choice "required" supported.
    for (const modelId of ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"]) {
      expect(moonshot?.noReasoningModels).not.toContain(modelId);
      expect(moonshot?.modelReasoningEfforts?.[modelId]).toEqual(["low", "high", "max"]);
      expect(moonshot?.modelDefaultReasoningEfforts?.[modelId]).toBe("max");
      expect(moonshot?.modelInputModalities?.[modelId]).toEqual(modelId === "kimi-k3.1-pro" ? ["text", "image", "video"] : ["text", "image"]);
      for (const field of ["noTemperatureModels", "noTopPModels", "noPenaltyModels", "preserveReasoningContentModels"] as const) {
        expect(moonshot?.[field]).toContain(modelId);
      }
      expect(moonshot?.autoToolChoiceOnlyModels).not.toContain(modelId);
      // Thinking cannot be disabled, so an explicit "none" omits the field instead of sending it.
      expect(moonshot?.modelReasoningEffortMap?.[modelId]).toEqual({
        none: REASONING_EFFORT_OMIT_SENTINEL,
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      });
    }
    const moonshotModel = applyProviderConfigHints("moonshot", providerConfigSeed(moonshot!), { provider: "moonshot", id: "kimi-k3.1-pro" });
    const moonshotEntry = buildCatalogEntries(nativeTemplate(), [], [moonshotModel]).find(entry => entry.slug === "moonshot/kimi-k3.1-pro");
    expect(moonshotEntry?.default_reasoning_level).toBe("max");
  });

  test("a saved Moonshot row from the previous seed routes K3.1 Pro with the documented effort wire", () => {
    // The row a pre-K3.1 install persisted: old roster and per-model records without the new ids.
    // The router's registry backfill must still supply the ladder, map, and fixed-sampling lists.
    const config = {
      port: 10100,
      defaultProvider: "moonshot",
      providers: {
        moonshot: {
          adapter: "openai-chat",
          baseUrl: "https://api.moonshot.ai/v1",
          apiKey: "k",
          models: ["kimi-k3", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6", "kimi-k2.5"],
          modelContextWindows: { "kimi-k3": 1_048_576, "kimi-k2.7-code": 262_144 },
          modelReasoningEfforts: { "kimi-k3": ["max"], "kimi-k2.7-code": [] },
        },
      },
    } as unknown as OcxConfig;
    for (const modelId of ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"]) {
      const route = routeModel(config, `moonshot/${modelId}`);
      expect(route.modelId).toBe(modelId);
      expect(configuredReasoningEfforts(route.provider, route.modelId)).toEqual(["low", "high", "max"]);
      for (const [requested, wire] of Object.entries({
        none: undefined,
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
        ultra: "max",
      })) {
        const request = createOpenAIChatAdapter(route.provider).buildRequest({
          modelId: route.modelId,
          context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          stream: false,
          options: { reasoning: requested, temperature: 0.2, topP: 0.7, presencePenalty: 1, frequencyPenalty: 1 },
        }) as AdapterRequest;
        const body = JSON.parse(request.body as string) as Record<string, unknown>;
        expect(body.reasoning_effort).toBe(wire);
        expect(body).not.toHaveProperty("thinking");
        expect(body).not.toHaveProperty("temperature");
        expect(body).not.toHaveProperty("top_p");
        expect(body).not.toHaveProperty("presence_penalty");
        expect(body).not.toHaveProperty("frequency_penalty");
      }
    }
  });

  test("LiteLLM is the only registry seed with optional key authentication", () => {
    const litellm = PROVIDER_REGISTRY.find(entry => entry.id === "litellm");
    const optionalKeyProviders = PROVIDER_REGISTRY.filter(entry => entry.keyOptional).map(entry => entry.id);

    expect(litellm?.authKind).toBe("key");
    expect(providerConfigSeed(litellm!).keyOptional).toBe(true);
    // claude-cli joins them as the first CLI-backed member: its row is `key` because the turn
    // leaves this machine, and keyless because the Claude Code CLI reads the operator's sign-in.
    // mistral-vibe-acp, antigravity-acp and cursor-acp follow claude-cli for the same reason: the official CLI owns sign-in.
    expect(optionalKeyProviders).toEqual(["litellm", "mistral-vibe-acp", "mimo-free", "step-cli", "claude-cli", "antigravity-acp", "cursor-acp", "codex-app-server", "grok-acp"]);
  });

  test("NVIDIA NIM is free-tier priced but still requires an API key", () => {
    const nvidia = PROVIDER_REGISTRY.find(entry => entry.id === "nvidia");
    const freeTierProviders = PROVIDER_REGISTRY.filter(entry => entry.freeTier).map(entry => entry.id);

    expect(nvidia?.freeTier).toBe(true);
    expect(nvidia?.authKind).toBe("key");
    expect(nvidia?.keyOptional).toBeUndefined();
    // nous is a MIXED free/paid provider: the free tier is per-model (the
    // `:free` slugs), not a property of the whole provider, so it is not in
    // the provider-level freeTier list (see review feedback on PR #1397).
    expect(freeTierProviders).toEqual(["scaleway", "nvidia", "cloudflare-workers-ai"]);
  });

  test("nous exposes free models at model level, not provider level", () => {
    const nous = PROVIDER_REGISTRY.find(entry => entry.id === "nous");
    expect(nous?.freeTier).toBe(false);
    const freeSlugs = (nous?.models ?? []).filter(m => m.endsWith(":free"));
    expect(freeSlugs).toEqual([
      "tencent/hy3:free",
      "poolside/laguna-s-2.1:free",
      "stepfun/step-3.7-flash:free",
      "poolside/laguna-xs-2.1:free",
    ]);
  });

  test("freeTier propagates through config seed, enrich backfill, and presets without overwriting user config", async () => {
    const { enrichProviderFromRegistry } = await import("../../src/providers/derive");
    const nvidia = PROVIDER_REGISTRY.find(entry => entry.id === "nvidia")!;

    // Seed propagation.
    expect(providerConfigSeed(nvidia).freeTier).toBe(true);

    // Enrich backfills only when the user config leaves freeTier unset.
    const unset: OcxProviderConfig = { adapter: nvidia.adapter, baseUrl: nvidia.baseUrl };
    enrichProviderFromRegistry("nvidia", unset);
    expect(unset.freeTier).toBe(true);

    // A user-set explicit false is preserved.
    const optedOut: OcxProviderConfig = { adapter: nvidia.adapter, baseUrl: nvidia.baseUrl, freeTier: false };
    enrichProviderFromRegistry("nvidia", optedOut);
    expect(optedOut.freeTier).toBe(false);

    // Preset propagation.
    const preset = deriveProviderPresets().find(p => p.id === "nvidia");
    expect(preset?.freeTier).toBe(true);

    // Providers without the registry flag stay unset.
    const venice = PROVIDER_REGISTRY.find(entry => entry.id === "venice")!;
    expect(providerConfigSeed(venice)).not.toHaveProperty("freeTier");
    expect(deriveProviderPresets().find(p => p.id === "venice")).not.toHaveProperty("freeTier");
  });

  test("Rapid-MLX uses the local Chat Completions preset with private-network access", () => {
    expect(PROVIDER_REGISTRY.find(entry => entry.id === "rapid-mlx")).toMatchObject({
      adapter: "openai-chat", baseUrl: "http://localhost:8000/v1", authKind: "local",
      allowPrivateNetworkByDefault: true, allowBaseUrlOverride: true,
    });
  });

  test("base URL override permission is registry-only and limited to opted-in providers", () => {
    const optedIn = PROVIDER_REGISTRY.filter(entry => entry.allowBaseUrlOverride);

    // Registry order. OAuth entries, including both Anthropic instances, are gated by
    // providerSecureTransportConfigError; the rest are key/local providers that never send a
    // subscription bearer to the override.
    expect(optedIn.map(entry => entry.id)).toEqual(["orcarouter-oauth", "anthropic", "anthropic2", "google-antigravity", "ollama", "vllm", "lm-studio", "omlx", "rapid-mlx", "moonshot", "qwen-cloud", "alibaba", "alibaba-token-plan-intl", "litellm"]);
    for (const entry of optedIn) {
      expect(providerConfigSeed(entry)).not.toHaveProperty("allowBaseUrlOverride");
    }
  });

  test("Ollama Cloud uses the three live tagged IDs without retaining bare aliases", () => {
    const ollamaCloud = PROVIDER_REGISTRY.find(entry => entry.id === "ollama-cloud");

    expect(ollamaCloud?.models).toEqual([
      "glm-5.3", "glm-5.3-flash", "glm-5.2", "qwen3-coder:480b", "gpt-oss:120b",
      "kimi-k2.6", "minimax-m3", "qwen3.5:397b", "gemma4:31b",
    ]);
    expect(ollamaCloud?.models).not.toContain("qwen3-coder");
    expect(ollamaCloud?.models).not.toContain("qwen3.5");
    expect(ollamaCloud?.models).not.toContain("gemma4");
    expect(ollamaCloud?.noVisionModels).toContain("qwen3-coder:480b");
    expect(ollamaCloud?.noVisionModels).not.toContain("qwen3-coder");
  });

  test("Fire Pass model data is explicitly frozen pending entitlement proof", () => {
    const firepass = PROVIDER_REGISTRY.find(entry => entry.id === "firepass");

    expect(firepass?.note).toContain("Tier-2 entitlement proof");
  });

  test("CLI init providers are derived from the registry", () => {
    expect(buildInitProviders()).toEqual(deriveInitProviders());
    expect(buildInitProviders().find(p => p.id === "azure-openai")?.adapter).toBe("azure-openai");
  });

  test("Cursor registry exposure is dashboard/oauth with live native exec and model discovery", () => {
    const cursor = PROVIDER_REGISTRY.find(entry => entry.id === "cursor");

    expect(cursor).toMatchObject({
      id: "cursor",
      adapter: "cursor",
      authKind: "oauth",
      featured: false,
      dashboardPreset: true,
      defaultModel: "auto",
      liveModels: true,
    });
    expect(cursor?.note).toContain("Live transport");
    expect(cursor?.note).toContain("live model discovery");
    expect(cursor?.note).toContain("unsafeAllowNativeLocalExec");
    expect(cursor?.note).toContain("~/.opencodex/config.json");
    expect(cursor?.note).toContain("Providers → Cursor → Edit JSON");
    expect(cursor?.models).toContain("auto");
    expect(cursor?.models?.length).toBeGreaterThanOrEqual(38);
    expect(cursor?.models).toContain("claude-sonnet-5");
    expect(cursor?.models).toContain("composer-2.5");
    expect(cursor?.models).toContain("gemini-3-pro-image-preview");
    expect(cursor?.models).toContain("gemini-3.5-flash");
    expect(cursor?.models).toContain("gpt-5-codex");
    expect(cursor?.models).toContain("gpt-5.6-sol");
    expect(cursor?.models).toContain("gpt-5.6-terra");
    expect(cursor?.models).toContain("gpt-5.6-luna");
    expect(cursor?.models).toContain("glm-5.2");
    expect(cursor?.models).toContain("kimi-k2.7-code");
    expect(cursor?.models).not.toContain("grok-4.3");
    expect(deriveFeaturedProviderIds()).not.toContain("cursor");
    expect(Object.keys(deriveKeyLoginMap())).not.toContain("cursor");
    expect(deriveProviderPresets().find(preset => preset.id === "cursor")).toMatchObject({
      id: "cursor",
      adapter: "cursor",
      auth: "oauth",
      defaultModel: "auto",
    });
    const seed = providerConfigSeed(cursor!);
    expect(seed).toMatchObject({
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      liveModels: true,
      defaultModel: "auto",
    });
    expect(seed.models).toContain("auto");
    expect(seed.models).toContain("composer-2.5");
    expect(seed.models).toContain("gemini-3-pro-image-preview");
    expect(seed.models).toContain("gpt-5-codex");
    expect(seed.models).toContain("gpt-5.5");
    expect(seed.models).toContain("gpt-5.6-sol");
    expect(seed.models).toContain("gpt-5.6-terra");
    expect(seed.models).toContain("gpt-5.6-luna");
    expect(seed.models).toContain("kimi-k2.7-code");
    expect(seed.modelContextWindows?.auto).toBe(200_000);
    expect(seed.modelContextWindows?.["gemini-3.5-flash"]).toBe(200_000);
    expect(seed.modelContextWindows?.["gpt-5.6-sol"]).toBe(1_000_000);
    expect(seed.modelContextWindows?.["gpt-5.6-terra"]).toBe(1_000_000);
    expect(seed.modelContextWindows?.["gpt-5.6-luna"]).toBe(1_000_000);
    expect(seed.modelReasoningEfforts?.["gpt-5.5"]).toEqual(["low", "medium", "high"]);
    expect(seed.modelReasoningEfforts?.["gpt-5.6-sol"]).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(cursor?.noVisionModels).toEqual([...CURSOR_NO_VISION_MODELS]);
    expect(seed.noVisionModels).toEqual([...CURSOR_NO_VISION_MODELS]);
    expect(seed.noVisionModels).toContain("composer-2.5");
    expect(seed.noVisionModels).toContain("glm-5.3");
    expect(seed.noVisionModels).not.toContain("grok-4.5");
    expect(seed.modelInputModalities?.auto).toEqual(["text", "image"]);
    expect(seed.modelInputModalities?.["composer-2.5"]).toEqual(["text", "image"]);

    const savedCursor: OcxProviderConfig = { adapter: "cursor", baseUrl: "https://api2.cursor.sh" };
    enrichProviderFromCatalog("cursor", savedCursor);
    expect(savedCursor).toMatchObject({
      liveModels: true,
      defaultModel: "auto",
    });
    expect(savedCursor.models).toContain("auto");
    expect(savedCursor.models).toContain("composer-2.5");
    expect(savedCursor.models).toContain("kimi-k2.7-code");

    const initCursor = buildInitProviders().find(provider => provider.id === "cursor");
    expect(initCursor).toMatchObject({
      id: "cursor",
      adapter: "cursor",
      kind: "oauth",
      defaultModel: "auto",
    });
    expect(initCursor?.label.toLowerCase()).toContain("experimental");
    expect(resolveAdapter({
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
    }).name).toBe("cursor");
  });

  test("OAuth provider configs use canonical registry values", () => {
    expect(OAUTH_PROVIDERS.kimi.providerConfig.baseUrl).toBe("https://api.kimi.com/coding/v1");
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.defaultModel).toBe("claude-sonnet-5");
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.models).toContain("claude-sonnet-5");
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.models).toContain("claude-fable-5");
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.models).toContain("claude-fable-5-1");
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.modelContextWindows?.["claude-sonnet-5"]).toBe(1_000_000);
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.modelContextWindows?.["claude-opus-4-7"]).toBe(1_000_000);
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.modelContextWindows?.["claude-opus-4-6"]).toBe(1_000_000);
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.modelContextWindows?.["claude-sonnet-4-6"]).toBe(1_000_000);
    for (const model of OAUTH_PROVIDERS.anthropic.providerConfig.models ?? []) {
      expect(OAUTH_PROVIDERS.anthropic.providerConfig.modelContextWindows?.[model]).toBeGreaterThan(0);
    }
    expect(OAUTH_PROVIDERS.xai.providerConfig.defaultModel).toBe("grok-4.5");
    expect(OAUTH_PROVIDERS.xai.providerConfig.liveModels).toBe(true);
    expect(OAUTH_PROVIDERS.xai.providerConfig.models?.[0]).toBe("grok-4.7");
    expect(OAUTH_PROVIDERS.xai.providerConfig.models).toContain("grok-4.6");
    expect(OAUTH_PROVIDERS.xai.providerConfig.models).toContain("grok-4.5");
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelContextWindows?.["grok-4.7"]).toBe(500_000);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelContextWindows?.["grok-4.6"]).toBe(500_000);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelContextWindows?.["grok-4.5"]).toBe(500_000);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelReasoningEfforts?.["grok-4.7"]).toEqual(["low", "medium", "high", "xhigh"]);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelReasoningEfforts?.["grok-4.6"]).toEqual(["low", "medium", "high", "xhigh"]);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelReasoningEfforts?.["grok-4.5"]).toEqual(["low", "medium", "high"]);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelDefaultReasoningEfforts).toEqual({ "grok-4.7": "high", "grok-4.7-build-fast": "high", "grok-4.6": "high" });
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelInputModalities?.["grok-4.7"]).toEqual(["text", "image"]);
    expect(OAUTH_PROVIDERS.xai.providerConfig.modelReasoningEffortMap).toBeUndefined();
    expect(OAUTH_PROVIDERS.xai.providerConfig.noVisionModels).toContain("grok-build-0.1");
    const antigravityRegistry = PROVIDER_REGISTRY.find(entry => entry.id === "google-antigravity");
    expect(antigravityRegistry?.liveModels).toBe(true);
    expect(providerConfigSeed(antigravityRegistry!).liveModels).toBe(true);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.liveModels).toBe(true);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.defaultModel).toBe("gemini-3.8-flash");
    // Collapsed picker: base models only, no effort-suffix variants.
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.models).toEqual([
      "gemini-3.8-flash", "gemini-4-argon", "claude-opus-5-5", "claude-sonnet-5-5",
    ]);
    // Effort ladders on collapsed base models.
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelReasoningEfforts?.["gemini-3.8-flash"]).toEqual(["low", "medium", "high"]);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelReasoningEfforts?.["gemini-3.7-flash"]).toEqual(["low", "medium", "high"]);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelReasoningEfforts?.["gemini-3.1-pro"]).toEqual(["low", "high"]);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelReasoningEfforts?.["claude-opus-4-6-thinking"]).toEqual(["low", "medium", "high", "max"]);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelReasoningEfforts?.["claude-sonnet-4-6"]).toEqual(["low", "medium", "high", "max"]);
    // Context windows on collapsed base models.
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelContextWindows?.["gemini-3.8-flash"]).toBe(1_048_576);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelContextWindows?.["gemini-3.7-flash"]).toBe(1_048_576);
    expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.modelContextWindows?.["gemini-3.1-pro"]).toBe(1_048_576);
    // Suffix and compat IDs are NOT in the picker list.
    for (const hidden of [
      "gemini-3.6-flash",
      "gemini-3.6-flash-low",
      "gemini-3.6-flash-medium",
      "gemini-3.6-flash-high",
      "gemini-3.1-pro-low",
      "gemini-pro-agent",
      "gemini-3.1-pro-high",
      "gemini-3.1-pro-preview",
      "gemini-3.5-flash-extra-low",
      "gemini-3.5-flash-low",
      "gemini-3.5-flash-mid",
      "gemini-3.5-flash-high",
      "gemini-3-flash-agent",
    ]) {
      expect(OAUTH_PROVIDERS["google-antigravity"].providerConfig.models).not.toContain(hidden);
    }
  });

  test("unknown Claude numeric variants inherit the nearest configured family context window", () => {
    const anthropic = PROVIDER_REGISTRY.find(entry => entry.id === "anthropic");
    const seed = providerConfigSeed(anthropic!);
    const contextWindow = (id: string) => applyProviderConfigHints("anthropic", seed, {
      id,
      provider: "anthropic",
    }).contextWindow;

    expect(contextWindow("claude-fable-5-2")).toBe(1_000_000);
    expect(contextWindow("Claude-fable-5-2")).toBe(1_000_000);
    expect(contextWindow("claude-haiku-4-5-20251001")).toBe(200_000);
    expect(contextWindow("CLAUDE-HAIKU-4-5-20251001")).toBe(200_000);
    expect(contextWindow("claude-opus-4-1-20250805")).toBeUndefined();
    expect(contextWindow("claude-3-7-sonnet-20250219")).toBeUndefined();
  });

  test("context-window family inheritance stays scoped to the Anthropic adapter", () => {
    const minimax = PROVIDER_REGISTRY.find(entry => entry.id === "minimax");
    const seed = {
      ...providerConfigSeed(minimax!),
      modelContextWindows: { "claude-fable-5": 1_000_000 },
    };
    const model = applyProviderConfigHints("minimax", seed, {
      id: "claude-fable-5-2",
      provider: "minimax",
    });

    expect(model.contextWindow).toBeUndefined();
  });

  test("GUI preset projection preserves current featured set plus key catalog and custom", () => {
    const featured = deriveFeaturedProviderIds();
    expect(featured).toEqual([
      "openai", "xai", "command-code", "orcarouter-oauth", "anthropic", "anthropic2", "anthropic-apikey", "kimi", "nous", "openai-apikey", "umans", "opencode-go", "openrouter",
      "groq", "google", "azure-openai", "ollama", "vllm", "lm-studio", "omlx", "rapid-mlx",
    ]);

    const presets = deriveProviderPresets();
    expect(presets.filter(p => p.id === "chatgpt" || p.id === "openai" || p.id.startsWith("openai-")).map(p => p.id))
      .toEqual(["openai", "openai-apikey"]);
    expect(presets.find(p => p.id === "openai")).toMatchObject({ label: "OpenAI (Codex login)", codexAccountMode: "pool" });
    expect(presets.find(p => p.id === "openai-multi")).toBeUndefined();
    expect(presets.find(p => p.id === "openai-apikey")?.label).toBe("OpenAI API");
    expect(presets.at(-1)?.id).toBe("custom");
    expect(presets.find(p => p.id === "cursor")).toMatchObject({
      adapter: "cursor",
      auth: "oauth",
      defaultModel: "auto",
    });
    expect(presets.find(p => p.id === "kimi")?.baseUrl).toBe("https://api.kimi.com/coding/v1");
    expect(presets.find(p => p.id === "anthropic")?.defaultModel).toBe("claude-sonnet-5");
    expect(presets.find(p => p.id === "umans")).toMatchObject({
      adapter: "anthropic",
      baseUrl: "https://api.code.umans.ai",
      auth: "key",
      defaultModel: "umans-coder",
    });
    expect(presets.find(p => p.id === "azure-openai")?.adapter).toBe("azure-openai");

    const nextPresets = deriveProviderPresets();
    const directSeed = presets.find(p => p.id === "openai")!.provider!;
    directSeed.baseUrl = "https://mutated.example.test";
    expect(nextPresets.find(p => p.id === "openai")!.provider).toEqual(
      providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "openai")!),
    );
    expect(presets.find(p => p.id === "openai-apikey")?.provider).toBeUndefined();
  });

  test("Umans registry metadata reaches routed Codex catalog entries", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      {
        provider: "umans",
        id: "umans-coder",
        contextWindow: KEY_LOGIN_PROVIDERS.umans.modelContextWindows?.["umans-coder"],
        inputModalities: KEY_LOGIN_PROVIDERS.umans.modelInputModalities?.["umans-coder"],
        reasoningEfforts: KEY_LOGIN_PROVIDERS.umans.modelReasoningEfforts?.["umans-coder"],
      },
      {
        provider: "umans",
        id: "umans-glm-5.2",
        contextWindow: KEY_LOGIN_PROVIDERS.umans.modelContextWindows?.["umans-glm-5.2"],
        inputModalities: KEY_LOGIN_PROVIDERS.umans.modelInputModalities?.["umans-glm-5.2"],
        reasoningEfforts: KEY_LOGIN_PROVIDERS.umans.modelReasoningEfforts?.["umans-glm-5.2"],
      },
    ]);
    const coder = entries.find(e => e.slug === "umans/umans-coder");
    const glm = entries.find(e => e.slug === "umans/umans-glm-5.2");

    expect(coder?.context_window).toBe(262_144);
    expect(coder?.input_modalities).toEqual(["text", "image"]);
    expect(glm?.context_window).toBe(405_504);
    expect(glm?.input_modalities).toEqual(["text"]);
    expect(glm?.default_reasoning_level).toBe("high");
  });

  test("jawcode metadata aliases are derived from the registry", () => {
    expect(deriveJawcodeAliases()).toEqual({
      xai: "xai",
      anthropic: "anthropic",
      anthropic2: "anthropic",
      "anthropic-apikey": "anthropic",
      "anthropic-key": "anthropic",
      kimi: "moonshot",
      "kimi-responses": "moonshot",
      "opencode-go": "opencode-go",
      openrouter: "openrouter",
      google: "google",
      gemini: "google",
      "google-vertex": "google",
      "gemini-vertex": "google",
      "google-antigravity": "google",
      "antigravity": "google",
      "gemini-antigravity": "google",
      deepseek: "deepseek",
      moonshot: "moonshot",
      minimax: "minimax",
      "minimax-cn": "minimax",
      "zhipu-bigmodel": "zai",
      "zhipu-bigmodel-coding": "zai",
      "zhipu-bigmodel-responses": "zai",
      xiaomi: "xiaomi",
      "xiaomi-mimo": "xiaomi",
    });
    expect(resolveMetadataProvider("gemini")).toBe("google");
    expect(resolveMetadataProvider("minimax-cn")).toBe("minimax");
    expect(resolveMetadataProvider("deepseek")).toBe("deepseek");
    // User-saved provider keys can be title-cased ("DeepSeek"); alias lookup folds case.
    expect(resolveMetadataProvider("DeepSeek")).toBe("deepseek");
  });

  test("legacy azure adapter spelling remains accepted", () => {
    const adapter = resolveAdapter({
      adapter: "azure",
      baseUrl: "https://example.openai.azure.com/openai/deployments/demo",
      apiKey: "key",
      defaultModel: "deployment",
    });
    expect("passthrough" in adapter && adapter.passthrough).toBe(true);
  });

  test("MiniMax metadata lookup tolerates routed lowercase ids", () => {
    expect(getModelMetadata("minimax", "MiniMax-M2.5")?.contextWindow).toBe(204_800);
    expect(getModelMetadata("minimax", "minimax-m2.5")).toBeUndefined();

    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "minimax", id: "minimax-m2.5" },
    ]);
    const routed = entries.find(e => e.slug === "minimax/minimax-m2.5");
    expect(routed?.context_window).toBe(204_800);
    expect(routed?.max_context_window).toBe(204_800);
  });

  test("grok-4.5 flows from the xai registry seed into a built catalog entry (260709 refresh)", () => {
    const xai = PROVIDER_REGISTRY.find(entry => entry.id === "xai");
    const seed = providerConfigSeed(xai!);
    const model = applyProviderConfigHints("xai", seed, { id: "grok-4.5", provider: "xai" });
    expect(model.contextWindow).toBe(500_000);
    expect(model.reasoningEfforts).toEqual(["low", "medium", "high"]);

    const entries = buildCatalogEntries(nativeTemplate() as never, [], [model]);
    const entry = entries.find(e => e.slug === "xai/grok-4.5");
    expect(entry).toBeTruthy();
    expect(entry?.context_window).toBe(500_000);
    expect((entry?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "max", "ultra", "persistent"]);
  });

  test("grok-4.6 advertises the documented xhigh rung from the xai registry seed", () => {
    const xai = PROVIDER_REGISTRY.find(entry => entry.id === "xai");
    const seed = providerConfigSeed(xai!);
    const model = applyProviderConfigHints("xai", seed, { id: "grok-4.6", provider: "xai" });
    expect(model.contextWindow).toBe(500_000);
    expect(model.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);

    const entries = buildCatalogEntries(nativeTemplate() as never, [], [model]);
    const entry = entries.find(e => e.slug === "xai/grok-4.6");
    expect(entry).toBeTruthy();
    expect(entry?.context_window).toBe(500_000);
    expect((entry?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect(entry?.default_reasoning_level).toBe("high");
  });

  test("grok-4.7 carries measured context and the four-rung picker ladder", () => {
    const xai = PROVIDER_REGISTRY.find(entry => entry.id === "xai");
    const seed = providerConfigSeed(xai!);
    const model = applyProviderConfigHints("xai", seed, { id: "grok-4.7", provider: "xai" });
    expect(model.contextWindow).toBe(500_000);
    expect(model.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(model.inputModalities).toEqual(["text", "image"]);

    const entries = buildCatalogEntries(nativeTemplate() as never, [], [model]);
    const entry = entries.find(e => e.slug === "xai/grok-4.7");
    expect(entry?.context_window).toBe(500_000);
    expect((entry?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect(entry?.default_reasoning_level).toBe("high");
  });

  test("Devin grok-4-7 degraded-mode seed carries its catalog window and ladder", () => {
    const devin = PROVIDER_REGISTRY.find(entry => entry.id === "devin");
    expect(devin?.models).toContain("grok-4-7");
    expect(devin?.modelContextWindows?.["grok-4-7"]).toBe(500_000);
    expect(devin?.modelReasoningEfforts?.["grok-4-7"])
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  // The id-list assertion above only proves the preset exists. Pin the contract a user actually
  // depends on: which endpoint the key is sent to, which adapter parses the stream, and that the
  // vendor-namespaced seed models survive into a real catalog entry.
  test("the BizRouter preset seeds a usable OpenAI-compatible provider", () => {
    const bizrouter = PROVIDER_REGISTRY.find(entry => entry.id === "bizrouter");
    expect(bizrouter).toBeTruthy();
    expect(bizrouter?.adapter).toBe("openai-chat");
    expect(bizrouter?.authKind).toBe("key");
    expect(bizrouter?.baseUrl).toBe("https://api.bizrouter.ai/v1");
    // A default the picker can actually route to, and it must be one of the seeded ids.
    expect(bizrouter?.models).toContain(bizrouter?.defaultModel);

    const seed = providerConfigSeed(bizrouter!);
    expect(seed.baseUrl).toBe("https://api.bizrouter.ai/v1");
    expect(seed.adapter).toBe("openai-chat");

    // Vendor-namespaced ids pass through unchanged: rewriting them would break upstream routing.
    const model = applyProviderConfigHints("bizrouter", seed, {
      id: "openai/gpt-5.6-sol",
      provider: "bizrouter",
    });
    expect(model.id).toBe("openai/gpt-5.6-sol");

    const entries = buildCatalogEntries(nativeTemplate() as never, [], [model]);
    // The catalog slug flattens the vendor separator, but the routed model id itself is untouched,
    // so the request still reaches BizRouter as `openai/gpt-5.6-sol`.
    expect(entries.find(e => e.slug === "bizrouter/openai-gpt-5.6-sol")).toBeTruthy();
  });

  test("the Command Code preset seeds a usable live-discovery provider", () => {
    const commandcode = PROVIDER_REGISTRY.find(entry => entry.id === "commandcode");
    expect(commandcode).toBeTruthy();
    expect(commandcode?.adapter).toBe("openai-chat");
    expect(commandcode?.authKind).toBe("key");
    expect(commandcode?.baseUrl).toBe("https://api.commandcode.ai/provider/v1");
    expect(commandcode?.liveModels).toBe(true);
    // The default must be a real id in the public catalog that live discovery can return.
    expect(commandcode?.defaultModel).toBe("deepseek/deepseek-v4-flash");
    // The public /models endpoint is unauthenticated, so key validation must stay honest.
    expect(commandcode?.apiKeyValidation).toBe("unknown");

    const seed = providerConfigSeed(commandcode!);
    expect(seed.baseUrl).toBe("https://api.commandcode.ai/provider/v1");
    expect(seed.adapter).toBe("openai-chat");
    expect(seed.defaultModel).toBe("deepseek/deepseek-v4-flash");
    expect(seed).not.toHaveProperty("apiKeyValidation");

    // Vendor-namespaced ids pass through unchanged: rewriting them would break upstream routing.
    const model = applyProviderConfigHints("commandcode", seed, {
      id: "deepseek/deepseek-v4-flash",
      provider: "commandcode",
    });
    expect(model.id).toBe("deepseek/deepseek-v4-flash");

    const entries = buildCatalogEntries(nativeTemplate() as never, [], [model]);
    // The catalog slug flattens the vendor separator, but the routed model id itself is untouched,
    // so the request still reaches Command Code as `deepseek/deepseek-v4-flash`.
    expect(entries.find(e => e.slug === "commandcode/deepseek-deepseek-v4-flash")).toBeTruthy();
  });

  /*
   * #2883, at the surface the reporter actually saw. A live-discovered model with no
   * row in the effort table falls through `configuredReasoningEfforts` to the
   * provider-level `reasoningEfforts: []`, which `applyProviderConfigHints` then
   * writes onto the model — so the Codex App picker renders empty and the request
   * carries `requestedEffort: "none"`. Asserting the catalog entry rather than just
   * the table is what makes this a regression test for the symptom.
   */
  test("the Command Code GLM-5.3-Flash route reaches the catalog with a selectable ladder", () => {
    const commandcode = PROVIDER_REGISTRY.find(entry => entry.id === "commandcode");
    const seed = providerConfigSeed(commandcode!);
    const model = applyProviderConfigHints("commandcode", seed, {
      id: "z-ai/glm-5.3-flash",
      provider: "commandcode",
    });
    expect(model.id).toBe("z-ai/glm-5.3-flash");
    expect(model.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);

    const entries = buildCatalogEntries(nativeTemplate() as never, [], [model]);
    const entry = entries.find(e => e.slug === "commandcode/z-ai-glm-5.3-flash");
    expect(entry).toBeTruthy();
    // The empty ladder is exactly the reported symptom: an empty picker in the app.
    expect(entry?.supported_reasoning_levels).not.toEqual([]);
    // Routed catalogs append the synthetic top rung, as every other routed row above does.
    expect((entry?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  });
  /*
   * #1043. Zen publishes no modality metadata, so the classification below is an
   * empirical list measured against the live endpoint on 2026-08-05, not something
   * derived from provider data.
   *
   * The negative half is the part that matters. `mimo-v2.5-free` and
   * `longcat-2.0-free` accept images; listing them would silently swap a working
   * image for a caption, which is a worse failure than the loud 400 this fixes
   * because nothing surfaces it. This test exists so a future "classify all the
   * free models" patch fails here instead of shipping.
   */
  test("Zen text-only classification covers the measured models and excludes the vision ones", () => {
    const measuredTextOnly = [
      "big-pickle",
      "nemotron-3-ultra-free",
      "ling-3.0-flash-free",
      "north-mini-code-free",
      "laguna-s-2.1-free",
      "deepseek-v4-flash-free",
    ];
    // Measured as ACCEPTING images. Never add these to a noVisionModels list.
    const measuredVisionCapable = ["mimo-v2.5-free", "longcat-2.0-free"];

    for (const providerId of ["opencode-zen"]) {
      const entry = PROVIDER_REGISTRY.find(p => p.id === providerId);
      expect(entry, `registry entry ${providerId} is missing`).toBeTruthy();
      expect(entry?.baseUrl, `${providerId} should serve the Zen roster`)
        .toBe("https://opencode.ai/zen/v1");

      const listed = entry?.noVisionModels ?? [];
      for (const model of measuredTextOnly) {
        expect(listed, `${providerId} must strip images for text-only ${model}`)
          .toContain(model);
      }
      for (const model of measuredVisionCapable) {
        expect(listed, `${providerId} must NOT strip images for vision-capable ${model}`)
          .not.toContain(model);
      }
    }
  });

});

describe("free-provider directory isolation", () => {
  test("directory metadata never becomes a canonical runtime provider", () => {
    // The directory is a catalog of endpoints we have not adopted. If its ids reached
    // PROVIDER_REGISTRY, routedProviderConfig() would canonicalize a user's same-named provider
    // onto the directory's adapter and baseUrl, so the request could lose its destination.
    const directoryOnlyIds = FREE_PROVIDER_DIRECTORY
      .filter(entry => entry.supportLevel === "reference")
      .map(entry => entry.id);
    expect(directoryOnlyIds.length).toBeGreaterThan(0);
    expect(directoryOnlyIds).not.toContain("qoder");
    expect(directoryOnlyIds).not.toContain("qoder-cn");

    const registryIds = new Set(PROVIDER_REGISTRY.map(entry => entry.id));
    for (const id of directoryOnlyIds) {
      expect(registryIds.has(id)).toBe(false);
    }
  });

  test("an id shared by both lists must resolve to the same endpoint", () => {
    // The rule above only covers `reference` rows, so a CONNECTABLE directory id could be
    // re-registered against a different host and stay green — that is exactly what #536 proposed
    // for `glm` (directory: api.z.ai, proposed registry: open.bigmodel.cn). routedProviderConfig()
    // canonicalizes a saved provider onto the registry baseUrl, so the user's key would have gone
    // to the other vendor on the next request. Sharing an id is fine; disagreeing on where it
    // points is not.
    const registryById = new Map(PROVIDER_REGISTRY.map(entry => [entry.id, entry]));
    const shared = FREE_PROVIDER_DIRECTORY.filter(row => registryById.has(row.id));
    expect(shared.length).toBeGreaterThan(0);

    for (const row of shared) {
      const registryEntry = registryById.get(row.id)!;
      expect(`${row.id} -> ${registryEntry.baseUrl}`).toBe(`${row.id} -> ${row.baseUrl}`);
    }
  });

  test("a custom provider named after a directory entry keeps its own destination", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "qoder",
      providers: {
        qoder: {
          adapter: "openai-chat",
          baseUrl: "https://custom.example.test/v1",
          apiKey: "test-key",
          liveModels: true,
        },
      },
    };

    const routed = routeModel(config, "qoder/custom-model");
    expect(routed.provider).toMatchObject({
      adapter: "openai-chat",
      baseUrl: "https://custom.example.test/v1",
      liveModels: true,
    });
    expect(routed.provider.adapter).not.toBe("qoder");
    expect(routed.provider.baseUrl).not.toBe("https://qoder.com");
    expect(routed.modelId).toBe("custom-model");
  });

  test("a custom provider named codebuddy keeps its own destination (preserveCustomDestination)", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "codebuddy",
      providers: {
        codebuddy: {
          adapter: "openai-chat",
          baseUrl: "https://custom.codebuddy.example.test/v1",
          apiKey: "test-key",
          liveModels: true,
        },
      },
    };

    const routed = routeModel(config, "codebuddy/custom-model");
    expect(routed.provider).toMatchObject({
      adapter: "openai-chat",
      baseUrl: "https://custom.codebuddy.example.test/v1",
      liveModels: true,
    });
    expect(routed.provider.adapter).not.toBe("codebuddy");
    expect(routed.provider.baseUrl).not.toBe("https://www.codebuddy.ai");
    expect(routed.modelId).toBe("custom-model");
  });

  test("only rows with checked provenance claim a verification date", () => {
    for (const entry of FREE_PROVIDER_DIRECTORY) {
      if (entry.verification === "unverified") {
        expect(entry.lastVerified).toBeUndefined();
      } else {
        expect(entry.lastVerified).toBeTruthy();
        expect(entry.documentationUrl ?? entry.modelsUrl ?? entry.dashboardUrl).toBeTruthy();
      }
    }
  });

  test("Perch is listed as a reference row with no runtime destination", () => {
    const perch = FREE_PROVIDER_DIRECTORY.find(entry => entry.id === "perch");
    expect(perch).toMatchObject({ supportLevel: "reference", verification: "unverified", baseUrl: "", discovery: "unsupported", liveModels: false });
    expect(perch?.lastVerified).toBeUndefined();
  });

  /*
   * #1057. The registry classifies DeepSeek V4 ids Flash-versus-Pro with a substring
   * test, which is correct for every id shipped today but is exactly the kind of
   * thing that misfires on a future name. This enumerates every provider/model pair
   * that actually receives the shared metadata, so a misclassification cannot land
   * silently — it fails here with the offending id named.
   *
   * Ladders: since the V4 Pro GA (DeepSeek-V4-Pro-0813) both models get low/high/max —
   * the vendor's updated thinking-mode table is now identical for Flash and Pro.
   * Neither advertises `xhigh` — it is an alias, kept in the wire map only
   * (api-docs.deepseek.com/guides/thinking_mode, verified 2026-08-13).
   */
  test("every DeepSeek V4 entry advertises its own ladder and alias mapping", () => {
    const flashLadder = ["low", "high", "max"];
    const proLadder = ["low", "high", "max"];
    const cases: Array<{ provider: string; model: string; flash: boolean }> = [
      { provider: "deepseek", model: "deepseek-flash", flash: true },
      { provider: "deepseek", model: "deepseek-v4-flash", flash: true },
      { provider: "opencode-go", model: "deepseek-v4.1-flash", flash: true },
      { provider: "opencode-go", model: "deepseek-v4-flash", flash: true },
      { provider: "volcengine-coding-plan", model: "deepseek-v4-flash", flash: true },
      { provider: "alibaba-token-plan-intl", model: "deepseek-v4.1-flash-1017", flash: true },
    ];

    for (const { provider, model, flash } of cases) {
      const entry = PROVIDER_REGISTRY.find(p => p.id === provider);
      expect(entry, `registry entry ${provider} is missing`).toBeTruthy();

      const ladder = entry?.modelReasoningEfforts?.[model];
      expect(ladder, `${provider}/${model} advertises no ladder`).toBeTruthy();
      expect(ladder, `${provider}/${model} ladder`).toEqual(flash ? flashLadder : proLadder);
      expect(ladder, `${provider}/${model} must not advertise the xhigh alias`)
        .not.toContain("xhigh");

      const map = entry?.modelReasoningEffortMap?.[model];
      expect(map, `${provider}/${model} has no effort map`).toBeTruthy();
      expect(map?.xhigh, `${provider}/${model} xhigh alias`).toBe("high");
      expect(map?.low, `${provider}/${model} low resolution`).toBe("low");
      expect(map?.max, `${provider}/${model} max`).toBe("max");
    }
  });
});


describe("renamed fixed-key destination reasoning metadata", () => {
  const known = "deepseek/deepseek-v4-flash";
  const newer = "deepseek/deepseek-v4.1-flash";
  const make = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
    adapter: "openai-chat", authMode: "key", baseUrl: "https://api.commandcode.ai/provider/v1", ...overrides,
  });
  test("fills known model tables and unknown-model default for CommandCode", () => {
    const provider = make();
    enrichProviderFromRegistry("CommandCode", provider);
    expect(configuredReasoningEfforts(provider, known)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(configuredReasoningEfforts(provider, newer)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(configuredReasoningEfforts(provider, "unknown-model")).toEqual([]);
  });
  test("preserves explicit entries and clones arrays without losing other table rows", () => {
    const caller = ["low"];
    const provider = make({ reasoningEfforts: ["medium"], modelReasoningEfforts: { [known]: caller, custom: [] } });
    const registry = registryEntryForProviderDestination(provider)!;
    const registryBefore = structuredClone(registry.modelReasoningEfforts);
    enrichProviderFromRegistry("CommandCode", provider);
    const once = structuredClone(provider);
    enrichProviderFromRegistry("CommandCode", provider);
    expect(provider).toEqual(once);
    expect(configuredReasoningEfforts(provider, known)).toEqual(["low"]);
    expect(configuredReasoningEfforts(provider, newer)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(configuredReasoningEfforts(provider, "custom")).toEqual([]);
    expect(configuredReasoningEfforts(provider, "unknown-model")).toEqual(["medium"]);
    provider.modelReasoningEfforts![known]!.push("high");
    provider.modelReasoningEfforts![newer]!.push("low");
    expect(caller).toEqual(["low"]);
    expect(registry.modelReasoningEfforts).toEqual(registryBefore);
  });
  test("explicit empty model declaration overrides a seeded ladder", () => {
    const provider = make({ modelReasoningEfforts: { [known]: [] } });
    enrichProviderFromRegistry("CommandCode", provider);
    expect(configuredReasoningEfforts(provider, known)).toEqual([]);
    expect(configuredReasoningEfforts(provider, newer)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
  test("does not infer metadata for a different adapter, OAuth, or unrelated endpoint", () => {
    for (const override of [{ adapter: "openai-responses" }, { authMode: "oauth" as const }, { baseUrl: "https://example.test/v1" }]) {
      const provider = make(override);
      enrichProviderFromRegistry("CommandCode", provider);
      expect(provider.modelReasoningEfforts).toBeUndefined();
      expect(provider.reasoningEfforts).toBeUndefined();
    }
  });
});
