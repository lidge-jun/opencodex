import { hasOwnProvider } from "../../config/provider-name";
import { getProviderRegistryEntry } from "../../providers/registry";
import { registryOwnsRoutedTransport } from "../../providers/registry/transport";
import { enrichProviderFromRegistry } from "../../providers/derive";
import { reasoningCapabilitiesFromConfig } from "../../providers/reasoning-capabilities";
import { registryInputModalities } from "../../codex/catalog/provider-input-modalities";
import { withoutBlindModelImageInput } from "../../providers/resolved-model-policy-merge";
import { modelRecordValue } from "../../reasoning-effort";
import { configuredReasoningSummarySupport } from "../../codex/catalog/model-hints";
import type { CatalogModel } from "../../codex/catalog";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import {
  knownReasoningSupport,
  knownToolsSupport,
  type EffectiveModelExportMetadata,
} from "../../clients/config-export/contracts";

export function providerDefaultMaxOutputTokens(config: OcxConfig, name: string): number | undefined {
  if (!hasOwnProvider(config.providers, name)) return undefined;
  const provider = config.providers[name]!;
  if (provider.defaultMaxOutputTokens !== undefined) return provider.defaultMaxOutputTokens;
  const entry = getProviderRegistryEntry(name);
  return entry && registryOwnsRoutedTransport(entry, provider) ? entry.defaultMaxOutputTokens : undefined;
}

/** The stored-override fields a custom row carries, exactly as `config.customModels` writes them. */
interface CustomRowOverrideSource {
  provider: string;
  id: string;
  contextWindow?: number;
  inputModalities?: string[];
  /** Explicit ladder; `[]` is a declaration ("no rungs"), not an absence. */
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

/** The chain `declaredModelInputModalities` reads, then the registry default, for a row no gather describes. */
function declaredOrDefaultModalities(row: { provider: string; id: string }, enriched: OcxProviderConfig): readonly string[] | undefined {
  return enriched.modelCapabilities?.[row.id]?.inputModalities
    ?? modelRecordValue(enriched.modelInputModalities, row.id)
    ?? withoutBlindModelImageInput(enriched.inputModalities, enriched.noVisionModels, row.id)
    ?? registryInputModalities(row.provider, enriched, row.id);
}

export function customRowExportMetadata(
  config: OcxConfig,
  source: CustomRowOverrideSource,
  catalogRow: CatalogModel | undefined,
  effectiveReasoningEfforts: string[] | undefined,
): EffectiveModelExportMetadata {
  const provider = config.providers[source.provider];
  // The same registry hydration the other per-model readers at this boundary perform, so a
  // custom row whose provider declares facts only in the registry still inherits them. The
  // per-model records are cloned first because the enrichment fills and folds them in place.
  const enriched = provider === undefined ? undefined : {
    ...provider,
    ...(provider.modelContextWindows ? { modelContextWindows: { ...provider.modelContextWindows } } : {}),
    ...(provider.modelInputModalities ? { modelInputModalities: { ...provider.modelInputModalities } } : {}),
    ...(provider.modelCapabilities ? { modelCapabilities: { ...provider.modelCapabilities } } : {}),
    ...(provider.modelReasoningEfforts ? { modelReasoningEfforts: { ...provider.modelReasoningEfforts } } : {}),
    ...(provider.modelDefaultReasoningEfforts
      ? { modelDefaultReasoningEfforts: { ...provider.modelDefaultReasoningEfforts } }
      : {}),
  };
  if (enriched) enrichProviderFromRegistry(source.provider, enriched);

  const contextWindow = source.contextWindow
    ?? catalogRow?.contextWindow
    ?? modelRecordValue(enriched?.modelContextWindows, source.id)
    ?? enriched?.contextWindow;
  const declaredModalities = enriched && declaredOrDefaultModalities(source, enriched);
  const inputModalities = source.inputModalities ?? catalogRow?.inputModalities ?? declaredModalities;
  // The gathered row carries what the materializer already resolved; for a rosterless row the
  // same reader the materializer uses answers from the provider config, so both paths agree.
  const supportsReasoningSummaries = catalogRow?.supportsReasoningSummaries
    ?? configuredReasoningSummarySupport(provider, source.id);
  // The effective ladder below already includes custom overrides; do not derive new axes
  // from a provider-wide legacy ladder that a custom row may explicitly have cleared.
  const configured = enriched === undefined ? undefined : reasoningCapabilitiesFromConfig({
    ...enriched, modelReasoningEfforts: undefined, reasoningEfforts: undefined,
  }, source.id);
  const supportsThinkingToggle = configured?.supportsThinkingToggle === false ? false
    : catalogRow?.supportsThinkingToggle ?? configured?.supportsThinkingToggle;
  const supportsReasoningEffort = configured?.supportsReasoningEffort === false ? false
    : catalogRow?.supportsReasoningEffort ?? configured?.supportsReasoningEffort;
  const defaultThinkingEnabled = configured?.defaultThinkingEnabled === false ? false
    : catalogRow?.defaultThinkingEnabled ?? configured?.defaultThinkingEnabled;
  const supportsReasoning = configured?.supportsReasoning === false ? false : catalogRow?.supportsReasoning
    ?? configured?.supportsReasoning
    ?? knownReasoningSupport({ reasoningEfforts: effectiveReasoningEfforts, supportsReasoningSummaries,
      supportsThinkingToggle, supportsReasoningEffort });
  const reasoningEfforts = supportsReasoningEffort === false || supportsReasoning === false
    ? (effectiveReasoningEfforts === undefined ? undefined : []) : effectiveReasoningEfforts;
  const defaultReasoningEffort = declaredDefaultWithin(
    reasoningEfforts,
    supportsReasoningEffort === false || supportsReasoning === false ? undefined : defaultEffort(source, catalogRow, provider),
  );
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(catalogRow?.maxInputTokens !== undefined ? { maxInputTokens: catalogRow.maxInputTokens } : {}),
    ...(catalogRow?.maxOutputTokens !== undefined ? { maxTokens: catalogRow.maxOutputTokens } : {}),
    ...(inputModalities !== undefined ? { inputModalities: [...inputModalities] } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts: [...reasoningEfforts] } : {}),
    ...(supportsThinkingToggle !== undefined ? { supportsThinkingToggle } : {}),
    ...(supportsReasoningEffort !== undefined ? { supportsReasoningEffort } : {}),
    ...(defaultThinkingEnabled !== undefined ? { defaultThinkingEnabled } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
    ...(knownToolsSupport({
      capabilities: catalogRow?.capabilities,
      parallelToolCalls: catalogRow?.parallelToolCalls,
    }) === true ? { supportsTools: true } : {}),
    ...(typeof supportsReasoning === "boolean" ? { supportsReasoning } : {}),
    ...(supportsReasoningSummaries !== undefined ? { supportsReasoningSummaries } : {}),
  };
}

/**
 * The declared default, suppressed unless it is a member of the effective ladder. An empty
 * ladder has no rung to default to, and a default the ladder does not contain describes an
 * effort the proxy would never send — the same rule the settings route applies when it
 * rejects a default "not in the declared reasoningEfforts ladder", applied here so an export
 * never ships a default the row cannot act on.
 */
function declaredDefaultWithin(
  effectiveReasoningEfforts: string[] | undefined,
  declared: string | undefined,
): string | undefined {
  if (declared === undefined) return undefined;
  if (effectiveReasoningEfforts === undefined) return declared;
  return effectiveReasoningEfforts.includes(declared) ? declared : undefined;
}

/** The declared default, and nothing else. */
function defaultEffort(
  source: CustomRowOverrideSource,
  catalogRow: CatalogModel | undefined,
  provider: { modelDefaultReasoningEfforts?: Record<string, string> } | undefined,
): string | undefined {
  if (source.defaultReasoningEffort) return source.defaultReasoningEffort;
  if (catalogRow?.defaultReasoningEffort) return catalogRow.defaultReasoningEffort;
  return modelRecordValue(provider?.modelDefaultReasoningEfforts, source.id) ?? undefined;
}
