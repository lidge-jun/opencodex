import { describe, expect, test } from "bun:test";
import { buildCatalogEntries, upstreamNativeEntry } from "../../src/codex/catalog";
import { mergeCatalogEntriesFromObservedState } from "../../src/codex/catalog/build-entries";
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
