import { expect, test } from "bun:test";
import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../../src/codex/catalog/account-models";
import { buildCatalogEntriesFromObservedState } from "../../src/codex/catalog/build-entries";
import { nativeEffortClamp } from "../../src/codex/catalog/effort";
import {
  DOCUMENTED_NATIVE_OPENAI_ADDITIONS,
  nativeDefaultReasoningEffort,
  nativeInputModalities,
  nativeOpenAiContextTier,
  nativeReasoningEfforts,
  upstreamNativeEntry,
} from "../../src/codex/catalog/metadata";
import {
  ACCOUNT_GATED_NATIVE_OPENAI_MODELS,
  NATIVE_GPT63_ASTRA_MODEL,
  NATIVE_MAIN_DRAIN_SENTINEL_MODELS,
  NATIVE_OPENAI_MODELS,
  SELF_DESCRIBED_NATIVE_OPENAI_MODELS,
  isEligibleConfiguredNativeOpenAiModel,
} from "../../src/codex/catalog/native-models";
import { applyNativeUltraFastTier, NATIVE_ULTRAFAST_MODELS } from "../../src/codex/catalog/native-ultrafast";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import { pinnedNativeModelRows } from "../../src/codex/catalog/pinned-models";
import { getProviderRegistryEntry, PROVIDER_REGISTRY } from "../../src/providers/registry";
import {
  CONTEXT_TIERS,
  EXPECTED_PRICE_OVERLAYS,
  PRIORITY_PRICING_RULES,
  ultrafastPriceMultiplier,
} from "../../src/usage/expected-prices";

const ASTRA63 = NATIVE_GPT63_ASTRA_MODEL;
const API_LADDER = ["low", "medium", "high", "xhigh", "max"];
const COST4 = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };

test("gpt-6.3-astra retains its native windows, modalities, ladder and distinct public API limits", () => {
  expect(ASTRA63).toBe("gpt-6.3-astra");
  expect(upstreamNativeEntry(ASTRA63)).toMatchObject({
    slug: ASTRA63,
    display_name: "GPT-6.3-Astra",
    priority: 1,
    context_window: 272_000,
    max_context_window: 872_000,
    default_reasoning_level: "low",
    multi_agent_version: "v2",
  });
  const pin = pinnedNativeModelRows().find(row => row.slug === ASTRA63);
  expect(pin?.minimal_client_version).toBe("0.177.0");
  expect((pin?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
    .toEqual([...API_LADDER, "ultra", "persistent"]);
  expect(nativeReasoningEfforts(ASTRA63)).toEqual([...API_LADDER, "ultra", "persistent"]);
  expect(nativeDefaultReasoningEffort(ASTRA63)).toBe("low");
  expect(nativeInputModalities(ASTRA63)).toEqual(["text", "image", "audio"]);

  expect(DOCUMENTED_NATIVE_OPENAI_ADDITIONS).toContain(ASTRA63);
  expect(SELF_DESCRIBED_NATIVE_OPENAI_MODELS.has(ASTRA63)).toBe(true);
  expect(ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(ASTRA63)).toBe(false);
  expect(NATIVE_MAIN_DRAIN_SENTINEL_MODELS.has(ASTRA63)).toBe(true);
  expect(isEligibleConfiguredNativeOpenAiModel(ASTRA63)).toBe(false);
  expect(nativeOpenAiContextTier(ASTRA63)).toEqual({ defaultWindow: 272_000, longWindow: 872_000 });

  const entries = buildCatalogEntriesFromObservedState({
    template: null, gptSlugs: [ASTRA63], goModels: [], wsEnabled: false,
    multiAgentMode: "default", multiAgentV2Enabled: false, exactComboSlugs: new Set(),
    accountSelectors: [], suppressedBareNativeSlugs: new Set(), disabledNativeAccountSlugs: new Set(),
    openaiContextCap: { modelWindows: { [ASTRA63]: 1_000_000 } },
  });
  expect(entries.find(entry => entry.slug === ASTRA63)).toMatchObject({
    context_window: 872_000,
    max_context_window: 872_000,
  });

  expect(nativeEffortClamp(ASTRA63, "ultra")).toBe("max");
  expect(nativeEffortClamp(ASTRA63, "none")).toBe("low");
  expect(nativeEffortClamp(ASTRA63, "max")).toBeNull();

  const api = getProviderRegistryEntry("openai-apikey")!;
  expect(api.models).toContain(ASTRA63);
  expect(api.modelInputModalities?.[ASTRA63]).toEqual(["text", "image", "audio"]);
  expect(api.modelInputModalities?.["gpt-6.2-astra"]).toEqual(["text", "image"]);
  expect(api.modelContextWindows?.[ASTRA63]).toBe(1_050_000);
  expect(api.modelMaxInputTokens?.[ASTRA63]).toBe(922_000);
  expect(api.modelMaxOutputTokens?.[ASTRA63]).toBe(128_000);
  expect(api.modelReasoningEfforts?.[ASTRA63]).toEqual(API_LADDER);

  const openRouterSlug = `openai/${ASTRA63}`;
  const openRouter = getProviderRegistryEntry("openrouter")!;
  expect(openRouter.models).toContain(openRouterSlug);
  expect(openRouter.modelContextWindows?.[openRouterSlug]).toBe(1_050_000);

  for (const [provider, modelId, inclusive] of [
    ["openai", ASTRA63, false],
    ["openai-apikey", ASTRA63, false],
    ["openrouter", openRouterSlug, true],
  ] as const) {
    expect(EXPECTED_PRICE_OVERLAYS.find(row => row.provider === provider && row.modelId === modelId)?.cost4).toEqual(COST4);
    expect(CONTEXT_TIERS.find(row => row.provider === provider && row.modelId === modelId)).toMatchObject({
      thresholdInputTokens: 272_000,
      inclusive,
      multiplier: { input: 2, output: 1.5, cacheRead: 2, cacheWrite: 2 },
    });
  }
  expect(PRIORITY_PRICING_RULES.find(row => row.provider === "openai-apikey" && row.modelId === ASTRA63)?.multiplier).toBe(2);
  expect(PRIORITY_PRICING_RULES.find(row => row.provider === "openai" && row.modelId === ASTRA63)?.multiplier).toBe(2);
});

test.each([ASTRA63, `personal/${ASTRA63}`])("%s never gains Ultrafast even when enabled", slug => {
  expect(NATIVE_ULTRAFAST_MODELS.has(ASTRA63)).toBe(false);
  expect(ultrafastPriceMultiplier("openai", ASTRA63, Date.UTC(2026, 11, 12))).toBeUndefined();
  expect(ultrafastPriceMultiplier("openai-apikey", ASTRA63, Date.UTC(2026, 11, 12))).toBeUndefined();
  const row: RawEntry = {
    ...structuredClone(upstreamNativeEntry(ASTRA63)),
    slug,
    ...(slug.includes("/") ? { opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND } : {}),
  };
  applyNativeUltraFastTier(row, true);
  expect(row.service_tiers).toEqual([{ id: "priority", name: "Fast", description: "2x speed, increased usage" }]);
  expect(row.additional_speed_tiers).toEqual(["fast"]);
});

test("no sibling GPT-6.3 Sol or Luna exists anywhere in the registry or native list", () => {
  const ids = [
    ...NATIVE_OPENAI_MODELS,
    ...PROVIDER_REGISTRY.flatMap(entry => entry.models ?? []),
  ];
  expect(ids.filter(id => /6[.-]3-(sol|luna|terra|mini)/.test(id))).toEqual([]);
});
