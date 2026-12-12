import { describe, expect, test } from "bun:test";
import { buildCatalogEntries, upstreamNativeEntry } from "../../src/codex/catalog";
import { mergeCatalogEntriesFromObservedState } from "../../src/codex/catalog/build-entries";
import { configuredNativeOpenAiDisplayName, setConfiguredNativeOpenAiModels } from "../../src/codex/catalog/native-models";
import { neutralizeIdentity } from "../../src/adapters/identity";
import type { RawEntry } from "../../src/codex/catalog/parsing";

// Before GPT-6.3 Astra was pinned, a providers.openai.models entry for it borrowed GPT-6.2 Sol's row.
// Sync must promote that unchanged fallback to GPT-6.3 Astra's own pin while keeping any user edit.
const HISTORICAL_DESCRIPTION = "OpenAI native model added through providers.openai.models; uses GPT-6.2-Sol capabilities.";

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

function historicalConfiguredRow(slug: string): RawEntry {
  const temporary = "gpt-6.3-before-registration";
  setConfiguredNativeOpenAiModels([temporary]);
  let built: RawEntry;
  try { built = structuredClone(buildCatalogEntries(null, [temporary], [])[0]!); } finally { setConfiguredNativeOpenAiModels([]); }
  const sol62 = structuredClone(upstreamNativeEntry("gpt-6.2-sol")!);
  delete sol62.prefer_websockets;
  delete sol62.availability_nux;
  const messages = sol62.model_messages as Record<string, unknown>;
  return {
    ...sol62,
    auto_compact_token_limit: built.auto_compact_token_limit,
    shell_type: built.shell_type,
    effective_context_window_percent: built.effective_context_window_percent,
    opencodex_native_source_priority: built.opencodex_native_source_priority,
    slug,
    display_name: configuredNativeOpenAiDisplayName(slug),
    description: HISTORICAL_DESCRIPTION,
    base_instructions: neutralizeIdentity(sol62.base_instructions as string),
    model_messages: { ...messages, instructions_template: neutralizeIdentity(messages.instructions_template as string) },
  };
}

describe("gpt-6.3-astra historical configured fallback", () => {
  const slug = "gpt-6.3-astra";

  test("sync promotes an unchanged GPT-6.2-Sol fallback to GPT-6.3 Astra's pinned metadata", () => {
    const prior = historicalConfiguredRow(slug);
    const own = upstreamNativeEntry(slug)!;
    expect(prior.input_modalities).not.toEqual(own.input_modalities);
    const result = mergeRetained(prior);
    expect(result.input_modalities).toEqual(own.input_modalities);
    expect(result.model_messages).toEqual(own.model_messages);
    expect(result.display_name).toBe(own.display_name);
  });

  test("sync keeps a fallback with any user edit", () => {
    for (const edit of [
      { base_instructions: "User's instructions" },
      { description: "User's description" },
      { input_modalities: ["text"] },
      { operator_note: "kept" },
      { shell_type: "none" },
      { effective_context_window_percent: 12 },
    ]) {
      const result = mergeRetained({ ...historicalConfiguredRow(slug), ...edit });
      for (const [key, value] of Object.entries(edit)) expect(result[key]).toEqual(value);
    }
  });
});
