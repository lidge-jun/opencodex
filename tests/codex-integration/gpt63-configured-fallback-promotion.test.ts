import { describe, expect, test } from "bun:test";
import { buildCatalogEntries, upstreamNativeEntry } from "../../src/codex/catalog";
import { mergeCatalogEntriesFromObservedState } from "../../src/codex/catalog/build-entries";
import { catalogEntryEfforts, clampCatalogModelsToObservedCodexSupport } from "../../src/codex/catalog/effort";
import { CODEX_NATIVE_ALIAS_CATALOG_KIND } from "../../src/codex/catalog/kinds";
import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../../src/codex/catalog/account-models";
import { COMBO_NAMESPACE } from "../../src/combos";
import { configuredNativeOpenAiDisplayName, setConfiguredNativeOpenAiModels } from "../../src/codex/catalog/native-models";
import type { RawEntry } from "../../src/codex/catalog/parsing";

// Before GPT-6.3 Astra was pinned, a providers.openai.models entry for it borrowed GPT-6.2 Sol's
// row with NATIVE_GPT6_CONTEXT (context_window 272_000, auto_compact_token_limit 244_800). Sync
// must promote that unchanged fallback to GPT-6.3 Astra's own pin while keeping any user edit.
function mergeRetained(row: RawEntry): RawEntry {
  return mergeCatalogEntriesFromObservedState({
    catalogModels: [row], baselineCatalogModels: [], routedEntries: [], baseline: new Map(), featured: [],
    wsEnabled: false, template: null, disabledModels: new Set(), selectedModelsByProvider: new Map(),
    gatheredProviderNames: new Set(), degradedProviderNames: new Set(), legacyCustomModelSlugs: new Set(),
    multiAgentMode: "default", multiAgentV2Enabled: false, exactComboSlugs: new Set(), hasPhysicalComboProvider: false,
    includeNativeOpenAi: true, accountBoundEntries: [],
    policy: { nativeBackfillSlugs: [row.slug as string], unsupportedNativeEntries: "drop", warningPolicy: "suppress" },
  }).find(entry => entry.slug === row.slug)!;
}

/** Exact row shape v2.100.x emitted for a configured gpt-6.3-astra entry before pinning. */
function historicalConfiguredRow(slug: string): RawEntry {
  const temporary = "gpt-6.3-before-registration";
  setConfiguredNativeOpenAiModels([temporary]);
  let built: RawEntry;
  try { built = structuredClone(buildCatalogEntries(null, [temporary], [])[0]!); } finally { setConfiguredNativeOpenAiModels([]); }
  return {
    ...built,
    slug,
    display_name: configuredNativeOpenAiDisplayName(slug),
  };
}

test("a newer runtime restores Persistent on a retained native Astra row after an earlier clamp", () => {
  const original = upstreamNativeEntry("gpt-6.3-astra")!;
  const supported = new Set(catalogEntryEfforts(original));
  const prior = { ...original, default_reasoning_level: "high", description: "Local description" };
  const older = new Set([...supported].filter(effort => effort !== "persistent"));
  expect(clampCatalogModelsToObservedCodexSupport([prior], older).removedEfforts).toEqual(["persistent"]);

  const retained = mergeRetained(prior);
  clampCatalogModelsToObservedCodexSupport([retained], supported);
  clampCatalogModelsToObservedCodexSupport([retained], supported);
  expect(retained.supported_reasoning_levels).toEqual(original.supported_reasoning_levels);
  expect(retained.default_reasoning_level).toBe("high");
  expect(retained.description).toBe(prior.description);
  expect(retained.model_messages).toEqual(original.model_messages);
});

test("Persistent recovery leaves routed, budgetless and customized rows alone", () => {
  const astra = upstreamNativeEntry("gpt-6.3-astra")!;
  const supported = new Set(catalogEntryEfforts(astra));
  clampCatalogModelsToObservedCodexSupport([astra], new Set([...supported].filter(e => e !== "persistent")));
  const rows = [
    { ...astra, slug: "openai/gpt-6.3-astra" },
    { ...astra, opencodex_catalog_kind: CODEX_NATIVE_ALIAS_CATALOG_KIND },
    { ...astra, owned_by: COMBO_NAMESPACE },
    { ...astra, model_messages: {} },
    { ...astra, model_messages: { persistent_turn_budget: { budget_seconds: 60 } } },
    { ...astra, supported_reasoning_levels: [{ effort: "medium", description: "Custom" }] },
  ];
  const before = structuredClone(rows);
  clampCatalogModelsToObservedCodexSupport(rows, supported);
  expect(rows).toEqual(before);
});

test("Persistent recovery accepts structurally valid changed budgets and account rows", () => {
  const pin = upstreamNativeEntry("gpt-6.3-astra")!;
  const supported = new Set(catalogEntryEfforts(pin));
  const messages = { persistent_instructions: "Custom instructions", persistent_turn_budget: {
    instructions: "Work", deadline_template: "Deadline", budget_seconds: 42,
  } };
  const levels = pin.supported_reasoning_levels!.filter(level => level.effort !== "persistent").reverse();
  for (const row of [
    { ...pin, model_messages: messages, supported_reasoning_levels: levels },
    { ...pin, slug: "account/gpt-6.3-astra", opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND, model_messages: messages, supported_reasoning_levels: levels },
  ]) {
    clampCatalogModelsToObservedCodexSupport([row], supported);
    expect(catalogEntryEfforts(row)).toContain("persistent");
    expect(row.model_messages).toEqual(messages);
  }
  for (const budget of [{ instructions: "Work", budget_seconds: 42 }, { instructions: "Work", deadline_template: "Deadline", budget_seconds: 0 }]) {
    const row = { ...pin, model_messages: { ...messages, persistent_turn_budget: budget }, supported_reasoning_levels: levels };
    clampCatalogModelsToObservedCodexSupport([row], supported);
    expect(catalogEntryEfforts(row)).not.toContain("persistent");
  }
});

describe("gpt-6.3-astra historical configured fallback", () => {
  const slug = "gpt-6.3-astra";

  test("sync promotes an unchanged v2.100.x GPT-6.2-Sol fallback (272k context) to GPT-6.3 Astra's pin", () => {
    const prior = historicalConfiguredRow(slug);
    expect(prior.context_window).toBe(272_000);
    expect(prior.auto_compact_token_limit).toBe(244_800);
    const own = upstreamNativeEntry(slug)!;
    expect(prior.input_modalities).not.toEqual(own.input_modalities);
    const result = mergeRetained(prior);
    expect(result.input_modalities).toEqual(own.input_modalities);
    expect(result.model_messages).toEqual(own.model_messages);
    expect(result.display_name).toBe(own.display_name);
  });

  test("sync keeps a fallback with any user edit, including context_window edits", () => {
    for (const edit of [
      { base_instructions: "User's instructions" },
      { description: "User's description" },
      { input_modalities: ["text"] },
      { operator_note: "kept" },
      { shell_type: "none" },
      { effective_context_window_percent: 12 },
    ]) {
      const prior = historicalConfiguredRow(slug);
      const result = mergeRetained({ ...prior, ...edit });
      for (const [key, value] of Object.entries(edit)) expect(result[key]).toEqual(value);
      expect(result.input_modalities).toEqual(edit.input_modalities ?? ["text", "image"]);
    }
    // A user-edited context_window prevents promotion to the pin (even though merge re-normalizes
    // the native context_window field afterwards): the row keeps its historical description/modalities.
    for (const context_window of [128_000, 500_000]) {
      const prior = historicalConfiguredRow(slug);
      const result = mergeRetained({ ...prior, context_window });
      expect(result.description).toBe(prior.description);
      expect(result.input_modalities).toEqual(["text", "image"]);
    }
  });
});
