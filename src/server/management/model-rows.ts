import { modelCapabilitySourceResolver, type ModelCapabilitySourceFields } from "./model-capability-sources";
import type { CatalogModel } from "../../codex/catalog";
import { antigravityFamilyDisabled } from "../../providers/antigravity-effort-families";
import { expireModelCache, getProviderDiscoveryStatus, observeModelCacheRevision } from "../../codex/model-cache";
import { isPassiveRead } from "../../lib/passive-read";
import {
  captureExportConfigAdmission,
  detachedConfigSnapshot,
  isExportConfigAdmissionCurrent,
  type ExportConfigAdmission,
} from "../../config/admitted-identity";
import {
  catalogModelSlug,
  filterCatalogVisibleModels,
  accountBoundNativeOpenAiSlugsBySelector,
  nativeDefaultReasoningEffort,
  NATIVE_OPENAI_MODELS,
  nativeInputModalities,
  nativeModelRows,
  nativeReasoningEfforts,
  uniqueCatalogModelsForPublicList,
  isNativeOpenAiProviderEnabled,
  shouldIncludeAccountBoundNativeOpenAi,
  catalogModelEfforts,
} from "../../codex/catalog";
import { SUPPORTED_NATIVE_OPENAI_SLUGS } from "../../codex/catalog/native-models";
import {
  exportRequestDefault,
  knownReasoningSupport,
  knownToolsSupport,
  type EffectiveModelExportMetadata,
  type ExportModel,
} from "../../clients/config-export/contracts";
import { customRowExportMetadata, providerDefaultMaxOutputTokens } from "./model-row-export-metadata";
import { attachExportAliasSelectors } from "../../clients/config-export/alias-selectors";
import { attachNestedSelectors } from "../../clients/config-export/nested-selectors";
import { resolveExportReasoningAxes } from "../../clients/config-export/reasoning-metadata";
import { providerContextCap } from "../../providers/context-cap";
import { isVisionReasoningEffort, keepReasoningLevels, modelRecordValue } from "../../reasoning-effort";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import type { OcxConfig } from "../../types";
import { enrichProviderFromRegistry } from "../../providers/derive";
import { withoutBlindModelImageInput } from "../../providers/resolved-model-policy-merge";
import { ensureCodexEntitlementFreshness } from "../../codex/model-entitlements";
import { fetchAllModels } from "./model-discovery";
import { CatalogGatherBusyError, gatherRoutedModels, type GatherRoutedModelsOptions } from "../../codex/catalog/routed-gather";
import { agyCatalogSelection } from "../../adapters/agy-acp/profiles";
import { isProviderDiscoveryInFlight, withProviderDiscoveryInFlight } from "../../codex/catalog/provider-models";
import { captureModelDiscoveryBaseline, finalizeModelDiscovery } from "../../providers/new-model-policy-runtime";
import { reconcileSuccessfulModelDiscoveries } from "../../providers/new-model-policy";
import { initialModelSelectionPending, pendingModelSelectionProviders } from "../../providers/initial-model-selection";
import { captureInitialSelectionBaseline, finalizeInitialModelSelection } from "../../providers/initial-model-selection-runtime";
import { catalogFastRowEligible, fastRowId } from "../fast-row";
import { knownEffortRowIds } from "../effort-row";
import { visionSidecarConsumerClassifier } from "../../vision/eligibility";
import { hasOwnProvider } from "../../config/provider-name";
import { preservesPhysicalComboProvider } from "../../combos/identifiers";
import { knownModelIdsForProvider, routeConcreteModel, routedCatalogAuthority } from "../../router";
import { isKimiCodingCatalogProvider } from "../../providers/kimi-catalog-authority";
import { modelRowPrice, type ModelRowPrice } from "./model-row-price";

/** Admit one manual discovery without joining work started by any caller. */
export async function refreshProviderDiscovery(config: OcxConfig, name: string) {
  const provider = config.providers[name];
  if (!provider || provider.disabled || provider.adapter === "jev-decision") return undefined;
  if (isProviderDiscoveryInFlight(name)) return "in-progress" as const;
  const kimiCoding = isKimiCodingCatalogProvider(name, provider.baseUrl);
  let authority = provider.adapter === "agy-acp" ? agyCatalogSelection()?.authority : undefined;
  if (authority === undefined && kimiCoding) {
    // Compare scoped cooldowns against the current Kimi identity, not provider scope.
    try { authority = routedCatalogAuthority(name, provider); } catch { authority = undefined; }
  }
  // An unresolved Kimi identity (expired or reauth-required account) must not match a stored
  // scoped failure; keep the gather path so it can refresh the credential.
  if (!expireModelCache(name, authority, kimiCoding && authority === undefined)) {
    return getProviderDiscoveryStatus(name);
  }
  return withProviderDiscoveryInFlight(name, async () => {
    if (name === "kiro" && provider.adapter === "kiro" && provider.liveModels === true) {
      const { refreshKiroRoster } = await import("../../providers/kiro-model-catalog");
      await refreshKiroRoster(provider, true);
    }
    const baseline = captureModelDiscoveryBaseline(config);
    const initial = initialModelSelectionPending(provider) ? captureInitialSelectionBaseline(config) : null;
    const outcomes: NonNullable<GatherRoutedModelsOptions["providerModelOutcomes"]> = [];
    const revisions = new Map<string, string>();
    const models = await gatherRoutedModels(config, {
      onlyProvider: name, providerModelOutcomes: outcomes, providerContentRevisions: revisions,
    });
    // A later full gather can start while this action runs. Its publication is not this action's receipt.
    if (observeModelCacheRevision(name) !== revisions.get(name)) return undefined;
    const discovery = getProviderDiscoveryStatus(name);
    if (discovery?.status === "ok" && outcomes.some(outcome => outcome.state === "authoritative")) {
      if (initial) finalizeInitialModelSelection(config, { ...initial, providers: [name] },
        uniqueCatalogModelsForPublicList(models), [name]);
      if (!finalizeModelDiscovery(config, baseline, models, [name], revisions)) throw new CatalogGatherBusyError();
    }
    return discovery;
  });
}

export type ManagementModelRow = Partial<CatalogModel> & {
  provider: string;
  id: string;
  namespaced: string;
  disabled: boolean;
  /** The selector crosses a provider boundary through a configured blocked-model redirect. */
  compactionRecoveryRedirected?: true;
  initialSelectionPending?: boolean;
  native?: boolean;
  custom?: boolean;
  customId?: string;
  manualPricing?: boolean;
  /** Effective price and its source; absent when no tier can price the model. Never set on combos. */
  price?: ModelRowPrice;
  fastRowAvailable?: boolean;
  displayNameOverride?: string;
  displayNameSource?: "operator" | "provider" | "fallback";
  /**
   * The modality declaration a per-model editor writes, read from the same sources the runtime
   * consults. It is separate from the row's own `inputModalities` because that one is the
   * CATALOG value: an editor that pre-fills from the catalog while writing the declaration shows
   * one thing and saves another, so its own writes never appear to take.
   */
  inputModalitiesDeclared?: string[];
  // The runtime's verdict on whether the Vision Sidecar describes this model's images, from the same
  // predicate the request path consults (legacy `noVisionModels`, registry enrichment, explicit
  // declarations, custom rows).
  visionSidecarConsumer?: boolean;
  /** Output budget ocx requests from this provider when a client names none; not a model limit. */
  defaultMaxOutputTokens?: number;
  /** Exact stored context override, distinct from the effective catalog window. */
  contextWindowDeclared?: number;
  reasoningOverridden?: boolean;
  /** Per-axis provenance and same-name estimates (`model-capability-sources.ts`); routed rows only. */
  capabilitySources?: ModelCapabilitySourceFields["capabilitySources"];
  inferredCapabilities?: ModelCapabilitySourceFields["inferredCapabilities"];
  supportsTools?: boolean;
  /**
   * A canonical source's explicit capability, or positive evidence from reasoning efforts
   * or delivered summaries. Absent means unknown; an empty ladder alone says only that
   * effort is not adjustable, not that the model cannot reason.
   */
  supportsReasoning?: boolean;
  // Additive on `/api/models`, and its PRESENCE is the authority signal: an absent field inside it
  // means "no declared value", never "fall back to the row".
  exportMetadata?: EffectiveModelExportMetadata;
};

export function effectiveManagementDisplayName(
  config: Pick<OcxConfig, "providers">,
  model: CatalogModel,
): Pick<ManagementModelRow, "displayName" | "displayNameOverride" | "displayNameSource"> {
  const provider = config.providers[model.provider];
  const configured = provider?.modelDisplayNames;
  if (configured && Object.hasOwn(configured, model.id)) {
    const displayName = configured[model.id]?.trim();
    if (displayName) {
      return { displayName, displayNameOverride: displayName, displayNameSource: "operator" };
    }
  }
  const providerDisplayName = model.displayName?.trim();
  if (providerDisplayName) return { displayName: providerDisplayName, displayNameSource: "provider" };
  return { displayName: catalogModelSlug(model), displayNameSource: "fallback" };
}

/**
 * The modality declaration an editor writes, resolved the way the runtime resolves it: an exact
 * `modelCapabilities` entry first, then the legacy `modelInputModalities` record, both after the
 * registry has filled in whatever the saved config predates, then the operator's provider-wide list.
 */
export function declaredModelInputModalities(
  config: OcxConfig,
  providerName: string,
  modelId: string,
): string[] | undefined {
  const provider = config.providers[providerName];
  if (!provider) return undefined;
  const enriched = {
    ...provider,
    ...(provider.modelInputModalities ? { modelInputModalities: { ...provider.modelInputModalities } } : {}),
    ...(provider.modelCapabilities ? { modelCapabilities: { ...provider.modelCapabilities } } : {}),
  };
  enrichProviderFromRegistry(providerName, enriched);
  const declared = enriched.modelCapabilities?.[modelId]?.inputModalities
    ?? modelRecordValue(enriched.modelInputModalities, modelId)
    ?? withoutBlindModelImageInput(provider.inputModalities, enriched.noVisionModels, modelId);
  return Array.isArray(declared) && declared.length > 0 ? [...declared] : undefined;
}

// The ladder that actually applies to this model: an explicit declaration wins, then the
// registry-enriched provider map, then the pinned native OpenAI table for a resold native id, then
// the catalog's own effort hints.
export type CatalogLadderLookup = ReadonlyMap<string, string[]>;

/** Catalog entries for routed rows carry the Codex-facing `provider/model` slug, never the bare id. */
function catalogLadder(ladders: CatalogLadderLookup | undefined, providerName: string, modelId: string): string[] | undefined {
  const slug = routedSlug(providerName, modelId);
  return ladders ? ladders.get(slug) : catalogModelEfforts([slug]).get(slug);
}

export function effectiveModelReasoningEfforts(config: OcxConfig, providerName: string, modelId: string, declaredEfforts?: string[], catalogLadders?: CatalogLadderLookup): string[] | undefined {
  if (Array.isArray(declaredEfforts)) return declaredEfforts;
  const provider = config.providers[providerName];
  if (provider) {
    const enriched = {
      ...provider,
      ...(provider.modelReasoningEfforts ? { modelReasoningEfforts: { ...provider.modelReasoningEfforts } } : {}),
    };
    enrichProviderFromRegistry(providerName, enriched);
    const raw = modelRecordValue(enriched.modelReasoningEfforts, modelId) ?? enriched.reasoningEfforts;
    // Mirrors `configuredReasoningEfforts`, the reader the wire actually uses: a stored array is a
    // declaration even when it sanitizes down to nothing, and only a missing entry inherits.
    if (Array.isArray(raw)) return keepReasoningLevels(raw) ?? [];
  }
  // A provider reselling a native OpenAI id inherits that model's pinned ladder.
  if (SUPPORTED_NATIVE_OPENAI_SLUGS.has(modelId)) {
    const native = nativeReasoningEfforts(modelId);
    if (native.length > 0) return native;
  }
  const hits = catalogLadder(catalogLadders, providerName, modelId);
  if (hits && hits.length > 0) return hits;
  return undefined;
}

export function effectiveModelDefaultReasoningEffort(config: OcxConfig, providerName: string, modelId: string, declaredDefault?: string, efforts?: string[]): string | undefined {
  if (declaredDefault) return declaredDefault;
  const provider = config.providers[providerName];
  if (provider) {
    const stored = modelRecordValue(provider.modelDefaultReasoningEfforts, modelId);
    if (stored) return stored;
  }
  if (efforts && efforts.length > 0) {
    if (efforts.includes("medium")) return "medium";
    if (efforts.includes("low")) return "low";
    return efforts[0];
  }
  return undefined;
}

// Whether the saved config really overrides reasoning for this model, decided by VALUE rather than
// by key presence.
export function reasoningOverrideFor(config: OcxConfig, providerName: string, modelId: string, catalogLadders?: CatalogLadderLookup): boolean {
  const provider = config.providers[providerName];
  if (!provider) return false;
  const owns = (record: Record<string, unknown> | undefined) =>
    !!record && Object.prototype.hasOwnProperty.call(record, modelId);
  const ownsEfforts = owns(provider.modelReasoningEfforts as Record<string, unknown> | undefined);
  const ownsDefault = owns(provider.modelDefaultReasoningEfforts as Record<string, unknown> | undefined);
  if (!ownsEfforts && !ownsDefault) return false;
  if (ownsEfforts) {
    // `undefined` (nothing known) and `[]` (pinned to no rungs) are different facts, and joining
    // both to "" would report a pinned-empty ladder as no override at all.
    const ladderKey = (values: string[] | undefined) => (values === undefined ? null : values.join(","));
    const effective = effectiveModelReasoningEfforts(config, providerName, modelId, undefined, catalogLadders);
    const inherited = inheritedModelReasoningEfforts(config, providerName, modelId, catalogLadders);
    if (ladderKey(effective) !== ladderKey(inherited)) return true;
  }
  if (ownsDefault) {
    const effective = effectiveModelDefaultReasoningEffort(config, providerName, modelId);
    const inherited = inheritedModelDefaultReasoningEffort(config, providerName, modelId, catalogLadders);
    if (effective !== inherited) return true;
  }
  return false;
}

/** The ladder this model inherits when no per-model override exists. */
export function inheritedModelReasoningEfforts(config: OcxConfig, providerName: string, modelId: string, catalogLadders?: CatalogLadderLookup): string[] | undefined {
  const provider = config.providers[providerName];
  if (!provider) return undefined;
  const record = provider.modelReasoningEfforts;
  if (!record || !Object.prototype.hasOwnProperty.call(record, modelId)) {
    return effectiveModelReasoningEfforts(config, providerName, modelId, undefined, catalogLadders);
  }
  const next = { ...record };
  delete next[modelId];
  const stripped = { ...provider, modelReasoningEfforts: next };
  const view = { ...config, providers: { ...config.providers, [providerName]: stripped } };
  return effectiveModelReasoningEfforts(view, providerName, modelId, undefined, catalogLadders);
}

export function inheritedModelDefaultReasoningEffort(config: OcxConfig, providerName: string, modelId: string, catalogLadders?: CatalogLadderLookup): string | undefined {
  const provider = config.providers[providerName];
  if (!provider) return undefined;
  const record = provider.modelDefaultReasoningEfforts;
  if (!record || !Object.prototype.hasOwnProperty.call(record, modelId)) {
    return effectiveModelDefaultReasoningEffort(
      config, providerName, modelId, undefined, effectiveModelReasoningEfforts(config, providerName, modelId, undefined, catalogLadders),
    );
  }
  const next = { ...record };
  delete next[modelId];
  const stripped = { ...provider, modelDefaultReasoningEfforts: next };
  const view = { ...config, providers: { ...config.providers, [providerName]: stripped } };
  return effectiveModelDefaultReasoningEffort(
    view, providerName, modelId, undefined, effectiveModelReasoningEfforts(view, providerName, modelId, undefined, catalogLadders),
  );
}

/**
 * The exact row list `/api/models` returns. Extracted so `/api/client-config` exports the
 * models the GUI's Models tab shows — including this function's `disabled` computation,
 * which the export core (src/clients/config-export.ts) deliberately does not perform.
 */
export async function listManagementModelRows(
  config: OcxConfig,
  options: {
    entitlementWaitMs?: number;
    models?: readonly CatalogModel[];
    allowSuperseded?: boolean;
    /** Filled with each provider's content revision as of the moment its rows were chosen. */
    providerContentRevisions?: Map<string, string>;
  } = {},
): Promise<ManagementModelRow[]> {
  // A supplied roster skips the gather, and that is the point rather than an optimization.
  // A passive read (#6959) also skips the entitlement refresh, which reaches the Codex accounts.
  const models = options.models === undefined
    ? isPassiveRead() ? [] : (await Promise.all([
      fetchAllModels(config, {
        providerContentRevisions: options.providerContentRevisions,
        allowSuperseded: options.allowSuperseded,
        publishProjection: projection => { config = projection; },
      }),
      ensureCodexEntitlementFreshness(config, {
        waitMs: options.entitlementWaitMs ?? 3_000,
      }),
    ]))[0]
    : [...options.models];
  const disabled = new Set(config.disabledModels ?? []);
  // Native GPT passthrough rows lead (provider "openai", bare-slug namespaced ids): sourced
  // from the static supported set so a disabled model stays listed and re-enableable.
  const nativeRows = nativeModelRows(config).map(row => ({ ...row, metadataSlug: row.slug }));
  const accountNativeRows = shouldIncludeAccountBoundNativeOpenAi(config)
    ? [...accountBoundNativeOpenAiSlugsBySelector(config).entries()].flatMap(([selector, slugs]) =>
      slugs
        .filter(slug => !NATIVE_OPENAI_MODELS.includes(slug))
        .map(slug => ({
          slug: `${selector}/${slug}`,
          metadataSlug: slug,
          disabled: disabled.has(`${selector}/${slug}`) || disabled.has(slug),
          contextWindow: undefined,
          maxInputTokens: undefined,
          autoCompactTokenLimit: undefined,
        })))
    : [];
  // Price lookups match exact model ids, so an account-qualified native row prices as its model.
  const accountNativePriceIds = new Map(accountNativeRows.map(row => [row.slug, row.metadataSlug]));
  const native: ManagementModelRow[] = [...nativeRows, ...accountNativeRows].map(row => {
    const reasoningEfforts = nativeReasoningEfforts(row.metadataSlug).filter(isVisionReasoningEffort);
    const defaultReasoningEffort = nativeDefaultReasoningEffort(row.metadataSlug);
    const labels = config.providers.openai?.modelDisplayNames;
    const displayName = row.slug === row.metadataSlug && labels && Object.hasOwn(labels, row.slug)
      ? labels[row.slug]?.trim() : undefined;
    return {
      provider: "openai",
      id: row.slug,
      namespaced: row.slug,
      disabled: row.disabled,
      native: true,
      ...(displayName ? { displayName, displayNameOverride: displayName, displayNameSource: "operator" as const } : {}),
      reasoningEfforts,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      inputModalities: nativeInputModalities(row.slug),
      ...(row.contextWindow !== undefined ? { contextWindow: row.contextWindow } : {}),
      ...(row.maxInputTokens !== undefined ? { maxInputTokens: row.maxInputTokens } : {}),
      ...(row.autoCompactTokenLimit !== undefined
        ? { autoCompactTokenLimit: row.autoCompactTokenLimit }
        : {}),
      // The pinned default above IS the declared default for a native row — no heuristic
      // touches it — so the authoritative projection carries it verbatim and exists even
      // when empty, which is what tells an export consumer "absence means no default"
      // rather than "fall back to the row".
      exportMetadata: {
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      },
    };
  });
  const customModels: ManagementModelRow[] = (config.customModels ?? []).map(cm => {
    const namespaced = routedSlug(cm.provider, cm.modelId);
    return {
      provider: cm.provider,
      id: cm.modelId,
      namespaced,
      disabled: [...disabled].some(stored => slugEquals(stored, cm.provider, cm.modelId)),
      custom: true,
      customId: cm.id,
      displayName: cm.displayName,
      ...(cm.contextWindow ? { contextWindow: cm.contextWindow } : {}),
      ...(cm.inputModalities ? { inputModalities: cm.inputModalities } : {}),
      // Stored override, not the inherited ladder: the edit dialog must show what the user
      // set (including an explicit empty "no reasoning" ladder), not what the provider row
      // happens to advertise today.
      ...(Array.isArray(cm.reasoningEfforts) ? { reasoningEfforts: [...cm.reasoningEfforts] } : {}),
      // The stored default rides along so a client reloading /api/models can restore the
      // full edit state; the GUI has no default-effort control today, but dropping it here
      // would make any future PUT-based edit lose it silently.
      ...(cm.defaultReasoningEffort ? { defaultReasoningEffort: cm.defaultReasoningEffort } : {}),
    };
  });
  const publicModels = uniqueCatalogModelsForPublicList(models);
  // Custom rows below are REBUILT from config.customModels rather than spread from a
  // CatalogModel, so every field gather computed for the same slug has to be carried across by
  // hand. Without this a custom model whose provider is out of credit would be the one row on
  // the page that never shows as inactive (#1711), because the gather-derived row it replaces
  // is dropped by the slug dedup below.
  const quotaInactiveByNamespaced = new Map(
    publicModels
      .filter(model => model.quotaInactiveReason !== undefined)
      .map(model => [catalogModelSlug(model), model.quotaInactiveReason!] as const),
  );
  const comboNamespaced = new Set(
    publicModels.filter(model => model.provider === "combo").map(catalogModelSlug),
  );
  const visibleCustomModels = customModels
    .filter(model => !comboNamespaced.has(model.namespaced))
    .map(model => {
      const quotaInactiveReason = quotaInactiveByNamespaced.get(model.namespaced);
      return quotaInactiveReason ? { ...model, quotaInactiveReason } : model;
    });
  // Custom metadata wins when a physical live/static row resolves to the same Codex-facing
  // slug, while a combo keeps the same precedence it has in routing and /v1/models.
  const customNamespaced = new Set(visibleCustomModels.map(c => c.namespaced));
  const routedSlugs = publicModels.filter(m => m.provider !== "combo").map(m => routedSlug(m.provider, m.id));
  const catalogLadders = catalogModelEfforts([...new Set(routedSlugs)]);
  // The gathered roster, keyed once by Codex-facing slug. A custom row looks itself up here —
  // the gather materializes custom rows with the provider/native inheritance the catalog
  // publishes, so this is the canonical resolved metadata the export must preserve, and no
  // per-model fetch ever happens to obtain it.
  const rosterByNamespaced = new Map(publicModels.map(model => [catalogModelSlug(model), model] as const));
  const customRowsWithExportMetadata = visibleCustomModels.map(model => {
    const catalogRow = rosterByNamespaced.get(model.namespaced);
    // The gathered materialization's ladder is authoritative when it has one: it already
    // folded the explicit override in and then applied the canonical bounds (the native
    // clamp for a capability-backed id, learned refusals), so re-declaring the raw override
    // here would undo a bound. Two raw values still win: the explicit empty ladder — "no
    // rungs" is an operator statement no normalization may fill in, even against a stale
    // gathered row — and any override with no gathered ladder behind it.
    const declaredEfforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length === 0
      ? model.reasoningEfforts
      : catalogRow?.reasoningEfforts !== undefined
        ? catalogRow.reasoningEfforts
        : model.reasoningEfforts;
    return {
      ...model,
      exportMetadata: customRowExportMetadata(
        config,
        model,
        catalogRow,
        effectiveModelReasoningEfforts(config, model.provider, model.id, declaredEfforts, catalogLadders),
      ),
    };
  });
  const capabilitySources = modelCapabilitySourceResolver(config);
  const dedupedRouted = publicModels.map((m): ManagementModelRow | null => {
    // Codex-facing slug (one "/", slug-codec); disabledModels compares tolerate both forms.
    const namespaced = catalogModelSlug(m);
    if (m.provider !== "combo" && customNamespaced.has(namespaced)) return null;
    const contextCap = providerContextCap(config, m.provider);
    const nativeAlias = m.provider === "combo" && m.nativeAlias === true;
    const displayName = effectiveManagementDisplayName(config, m);
    const routed = m.provider !== "combo";
    const reasoningEfforts = routed
      ? m.supportsReasoningEffort === false || m.supportsReasoning === false ? []
        : effectiveModelReasoningEfforts(config, m.provider, m.id, m.reasoningEfforts, catalogLadders)
      : undefined;
    const defaultReasoningEffort = routed
      && m.supportsReasoningEffort !== false && m.supportsReasoning !== false
      ? effectiveModelDefaultReasoningEffort(config, m.provider, m.id, m.defaultReasoningEffort, reasoningEfforts)
      : undefined;
    const inputModalitiesDeclared = routed ? declaredModelInputModalities(config, m.provider, m.id) : undefined;
    const savedProvider = routed ? config.providers[m.provider] : undefined;
    const savedInputModalities = savedProvider
      ? (savedProvider.modelCapabilities?.[m.id]?.inputModalities
        ?? modelRecordValue(savedProvider.modelInputModalities, m.id))
      : undefined;
    const inputModalitiesManual = Array.isArray(savedInputModalities) && savedInputModalities.length > 0
      ? savedInputModalities
      : undefined;
    const contextWindowDeclared = routed ? config.providers[m.provider]?.modelContextWindows?.[m.id] : undefined;
    const reasoningOverridden = routed ? reasoningOverrideFor(config, m.provider, m.id, catalogLadders) : undefined;
    return {
      ...m,
      ...displayName,
      namespaced,
      disabled: antigravityFamilyDisabled(config, m, models) || [...disabled].some(stored => (
        (!nativeAlias && stored === namespaced) || slugEquals(stored, m.provider, m.id)
      )),
      ...(contextCap !== undefined ? { contextCap, contextCapped: m.contextCapped === true } : {}),
      // A routed row inherits nothing about reasoning or modalities from the row spread above:
      // the catalog only carries what discovery reported, so the effective answers are resolved
      // here, where the config and the registry are both in hand.
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(routed ? { reasoningOverridden } : {}),
      ...(routed ? capabilitySources(m, { contextWindowDeclared, inputModalitiesDeclared: inputModalitiesManual, reasoningOverridden, reasoningEfforts }) : {}),
      ...(inputModalitiesDeclared !== undefined ? { inputModalitiesDeclared } : {}),
      ...(contextWindowDeclared !== undefined ? { contextWindowDeclared } : {}),
      // The authoritative export default is the GATHERED row's own declared default — never
      // the picker value above, whose medium → low → first fallback invents a default no
      // source declared. The object exists even when empty: its presence is what tells
      // `toExportModel` and the CLI that an absent default means "no default", not "fall
      // back to the row". A default outside the effective ladder is dropped for the same
      // reason the settings route rejects one: the proxy would never send it.
      exportMetadata: {
        ...(m.defaultReasoningEffort !== undefined
          && (reasoningEfforts === undefined || reasoningEfforts.includes(m.defaultReasoningEffort))
          ? { defaultReasoningEffort: m.defaultReasoningEffort }
          : {}),
      },
    };
  }).filter((row): row is ManagementModelRow => row !== null);
  // Manual OpenAI rows retain their routed selector but replace the bare dashboard row.
  // Account-qualified rows remain distinct, explicitly selected routes.
  const visibleNative = native.filter(model => model.id.includes("/")
    || !customNamespaced.has(routedSlug(model.provider, model.id)));
  const rows = [...visibleNative, ...dedupedRouted, ...customRowsWithExportMetadata];
  // Include disabled rows and configured aliases before the export visibility filter:
  // a hidden real `x--fast` must never become a synthetic selector for another model.
  const knownIds = config.fastRows === false ? new Set<string>() : knownEffortRowIds(config);
  for (const row of rows) knownIds.add(row.namespaced);
  const isVisionSidecarConsumer = visionSidecarConsumerClassifier(config);
  const redirectSources = new Set(Object.entries(config.blockedModelRedirects ?? {})
    .filter(([, target]) => target.includes("/")).map(([source]) => source));
  const knownRedirectModelIds = new Map<string, Set<string>>();
  const physicalComboProvider = preservesPhysicalComboProvider(config);
  const crossesProvider = (row: ManagementModelRow) => {
    if (redirectSources.size === 0 || row.native || row.disabled || (row.provider === "combo" && !physicalComboProvider)) return false;
    try {
      if (hasOwnProvider(config.providers, row.provider) && row.namespaced === routedSlug(row.provider, row.id)
        && !redirectSources.has(row.id) && !redirectSources.has(`${row.provider}/${row.id}`)
        && !redirectSources.has(row.namespaced) && !redirectSources.has(`${row.provider}/${row.namespaced}`)) {
        let known = knownRedirectModelIds.get(row.provider);
        if (!known) {
          known = new Set(knownModelIdsForProvider(row.provider, config.providers[row.provider], config));
          knownRedirectModelIds.set(row.provider, known);
        }
        // Known explicit ids resolve before aliases. A stale catalog row can still
        // resolve as an alias, so leave it to the full router.
        if (known.has(row.id) || known.has(row.namespaced)) return false;
      }
      return routeConcreteModel(config, row.namespaced).credentialDomainRewrite === true;
    } catch {
      return false;
    }
  };
  return rows.map(row => {
    const defaultMaxOutputTokens = row.native || (row.provider === "combo" && !physicalComboProvider)
      ? undefined
      : providerDefaultMaxOutputTokens(config, row.provider);
    const pending = initialModelSelectionPending(config.providers[row.provider]);
    const modelCosts = Object.hasOwn(config.providers, row.provider)
      ? config.providers[row.provider]?.modelCosts : undefined;
    // Derived once here so the wire row carries the same booleans the export projection
    // serializes; the CLI reads /api/models and cannot re-derive them without duplicating
    // this policy. Custom rows read their effective view from `exportMetadata`; routed and
    // native rows read their own evidence.
    const supportsTools = row.exportMetadata?.supportsTools
      ?? row.supportsTools
      ?? knownToolsSupport(row);
    const supportsReasoning = row.exportMetadata?.supportsReasoning
      ?? row.supportsReasoning
      ?? knownReasoningSupport(row);
    const priceId = row.native ? accountNativePriceIds.get(row.id) ?? row.id : row.id;
    const price = row.provider !== "combo" ? modelRowPrice(row.provider, priceId) : undefined;
    return {
      ...row,
      ...(crossesProvider(row) ? { compactionRecoveryRedirected: true as const } : {}),
      // One shared definition with the request path: the GUI must not re-derive consumer
      // status from declared-vs-advertised modalities (see the field doc above).
      visionSidecarConsumer: isVisionSidecarConsumer(row.provider, row.id),
      ...(!row.native && modelCosts !== undefined && Object.hasOwn(modelCosts, row.id)
        ? { manualPricing: true } : {}),
      ...(row.provider !== "combo" && price ? { price } : {}),
      ...(defaultMaxOutputTokens !== undefined ? { defaultMaxOutputTokens } : {}),
      ...(pending ? { disabled: true, initialSelectionPending: true } : {}),
      fastRowAvailable: !row.disabled && !pending
        && !knownIds.has(fastRowId(row.namespaced)) && catalogFastRowEligible(config, row),
      ...(typeof supportsTools === "boolean" ? { supportsTools } : {}),
      ...(typeof supportsReasoning === "boolean" ? { supportsReasoning } : {}),
    };
  });
}

/** `/api/models` row → the narrower input the client-config serializers accept. */
export function toExportModel(row: ManagementModelRow): ExportModel {
  const effective = row.exportMetadata;
  const contextWindow = effective?.contextWindow ?? row.contextWindow;
  const maxTokens = effective?.maxTokens ?? row.maxOutputTokens;
  const maxInputTokens = effective?.maxInputTokens ?? row.maxInputTokens;
  const inputModalities = effective?.inputModalities ?? row.inputModalities;
  const { supportsThinkingToggle, supportsReasoningEffort, defaultThinkingEnabled,
    reasoningEfforts, defaultReasoningEffort } = resolveExportReasoningAxes(effective, row);
  const supportsReasoningSummaries = effective?.supportsReasoningSummaries ?? row.supportsReasoningSummaries;
  // Projection first, then the row's own explicit boolean (an external producer may state
  // false, which is evidence), and only then derivation from positive evidence.
  const supportsTools = effective?.supportsTools ?? row.supportsTools ?? knownToolsSupport(row);
  const supportsReasoning = effective?.supportsReasoning
    ?? row.supportsReasoning
    ?? knownReasoningSupport({ ...row, supportsThinkingToggle, supportsReasoningEffort,
      reasoningEfforts, supportsReasoningSummaries });
  return {
    namespaced: row.namespaced,
    provider: row.provider,
    id: row.id,
    fastRowAvailable: row.fastRowAvailable === true,
    ...(row.native ? { native: true } : {}),
    ...(row.displayName && row.displayNameSource !== "fallback" ? { displayName: row.displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...exportRequestDefault(row.defaultMaxOutputTokens),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    ...(typeof supportsThinkingToggle === "boolean" ? { supportsThinkingToggle } : {}),
    ...(typeof supportsReasoningEffort === "boolean" ? { supportsReasoningEffort } : {}),
    ...(typeof defaultThinkingEnabled === "boolean" ? { defaultThinkingEnabled } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(typeof supportsTools === "boolean" ? { supportsTools } : {}),
    ...(typeof supportsReasoning === "boolean" ? { supportsReasoning } : {}),
    ...(supportsReasoningSummaries !== undefined ? { supportsReasoningSummaries } : {}),
  };
}

// Visible (non-disabled) rows as export models — the ONE loader both `/api/client-config` and the
// integration routes use, so the two can never disagree about which models a client is told about.
export async function loadExportModels(
  config: OcxConfig,
  models?: readonly CatalogModel[],
): Promise<ExportModel[]> {
  if (models === undefined && pendingModelSelectionProviders(config).size > 0) {
    const { resolvePendingInitialModelSelection } = await import("../../providers/initial-model-selection-runtime");
    await resolvePendingInitialModelSelection(config);
  }
  // The configuration this pass will use from beginning to end, proved to be the one on disk.
  // Without it there is nothing that may be retained, and the caller still gets its rows: only the
  // preview authority is withheld.
  let admission = captureExportConfigAdmission(config);
  let admitted = admission?.config ?? config;
  const discoveryBaseline = models === undefined ? captureModelDiscoveryBaseline(admitted) : null;
  const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
  // The gather stamps each provider as it chooses its rows, so the roster and the revisions that
  // vouch for it come from the same moment. Sampling afterwards would let a concurrent flight's
  // publication be recorded against rows it never produced.
  const gathered = new Map<string, string>();
  // Gathering here rather than through the shared fetch is what keeps the detached copy out of the
  // initial-selection finalizer: the projection below takes a roster, and that branch performs no
  // discovery and no configuration write. The entitlement refresh keeps the budget it has always
  // had, and runs alongside as it did inside the projection.
  const roster = models === undefined
    ? (await Promise.all([
      (await import("../../codex/catalog")).gatherRoutedModels(admitted, {
        providerContentRevisions: gathered, providerModelOutcomes: outcomes,
      }),
      ensureCodexEntitlementFreshness(admitted, { waitMs: 3_000 }),
    ]))[0]
    : models;
  if (discoveryBaseline !== null) {
    const authoritative = outcomes.filter(outcome => outcome.state === "authoritative").map(outcome => outcome.provider);
    if (admission !== null && isExportConfigAdmissionCurrent(admission, config)
      && [...gathered].every(([provider, revision]) => observeModelCacheRevision(provider) === revision)) {
      if (!finalizeModelDiscovery(config, discoveryBaseline, roster, authoritative, gathered)) {
        lastExportSnapshot = null;
        throw new CatalogGatherBusyError();
      }
      // Only our scoped discovery decision moved: bind the projection to the committed state.
      admission = captureExportConfigAdmission(config);
      admitted = admission?.config ?? config;
    } else {
      // Preserve the old-response contract after a race, without persisting stale evidence or
      // retaining it as a current preview. Apply visibility policy only to a detached projection.
      const projection = detachedConfigSnapshot(admitted);
      if (projection === null) throw new CatalogGatherBusyError();
      reconcileSuccessfulModelDiscoveries({ config: projection, models: roster,
        authoritativeProviders: authoritative, now: new Date().toISOString(), mode: "discovery" });
      admitted = projection;
      admission = null;
    }
  }
  const rows = await listManagementModelRows(admitted, { models: roster });
  // Management deliberately lists the full roster so hidden models can be enabled.
  // A client picker must also honor the provider selection, not just its blocklist.
  const visibleRouted = new Set(filterCatalogVisibleModels(rows.filter(row => !row.native), admitted));
  const nativeRoutable = isNativeOpenAiProviderEnabled(admitted);
  const projected = attachNestedSelectors(admitted, attachExportAliasSelectors(admitted, rows.map(toExportModel)));
  const exported = projected.filter((_, index) => !rows[index]!.disabled
    && (rows[index]!.native ? nativeRoutable : visibleRouted.has(rows[index]!)));
  // Retain the FINAL projection, not an input to it. A preview that rebuilt from raw provider
  // caches would miss static and forward providers, which never populate one, and would skip the
  // retention, metadata, combo and filtering this function applies afterwards.
  // A deep clone, not a frozen view of the caller's array. Freezing the array alone left the model
  // objects shared, so a caller mutating one in place would have silently rewritten the roster a
  // later preview plans against, and the fingerprint would have moved with it.
  // Still the configuration these rows were chosen under, on disk and in hand alike. Revalidating
  // rather than re-reading an identity is what makes this fail closed: a configuration that moved
  // during the load leaves no snapshot rather than one recorded under a state its rows never had.
  if (admission === null || !isExportConfigAdmissionCurrent(admission, config)) {
    lastExportSnapshot = null;
    return exported;
  }
  // Prefer the revisions the gather stamped; fall back to observing only when the roster was
  // supplied and no gather happened, where there is nothing tighter to use.
  const cacheStamp = gathered.size > 0 ? stampFrom(admitted, gathered) : modelCacheStamp(admitted);
  const retained = lastExportSnapshot;
  // An identical roster keeps the identity it already had.
  const projection = Object.freeze(structuredClone(exported));
  if (retained !== null
    && retained.cacheStamp === cacheStamp
    && isExportConfigAdmissionCurrent(retained.admission, config)
    && JSON.stringify(retained.models) === JSON.stringify(projection)) {
    return exported;
  }
  lastExportSnapshot = { admission, cacheStamp, generation: ++exportSnapshotGeneration, models: projection };
  return exported;
}

/** The completed export roster from the last ordinary load, if it still describes this config. */
let lastExportSnapshot:
  | { admission: ExportConfigAdmission; cacheStamp: string; generation: number; models: readonly ExportModel[] }
  | null = null;
let exportSnapshotGeneration = 0;

const rosterIdentityPrefix = `r${Math.trunc(Math.random() * 0xffffffff).toString(36)}`;

function rosterIdentity(generation: number): string {
  return `${rosterIdentityPrefix}:${generation}`;
}

/** Where the gathered half of the roster stands, observed without changing it. */
function modelCacheStamp(config: OcxConfig): string {
  return Object.keys(config.providers ?? {})
    .sort()
    .map(provider => `${provider}=${observeModelCacheRevision(provider)}`)
    .join(",");
}

/**
 * The same stamp shape, built from revisions the gather recorded rather than from observation.
 *
 * A provider the gather did not report falls back to observation so the stamp stays total; that
 * happens for a provider configured after the rows were chosen, and it retires the snapshot on
 * the next read rather than pretending the roster covered it.
 */
function stampFrom(config: OcxConfig, gathered: ReadonlyMap<string, string>): string {
  return Object.keys(config.providers ?? {})
    .sort()
    .map(provider => `${provider}=${gathered.get(provider) ?? observeModelCacheRevision(provider)}`)
    .join(",");
}

/** Opaque identity of the snapshot a caller is holding, or null when there is none for this config. */
export function exportSnapshotIdentity(config: OcxConfig): string | null {
  const snapshot = lastExportSnapshot;
  if (snapshot === null) return null;
  if (!isExportConfigAdmissionCurrent(snapshot.admission, config)) return null;
  if (snapshot.cacheStamp !== modelCacheStamp(config)) return null;
  return rosterIdentity(snapshot.generation);
}

/** Test seam: a fresh process has no snapshot, and suites must be able to reproduce that. */
export function resetExportSnapshotForTests(): void {
  lastExportSnapshot = null;
}

/** The export roster for a read that must change nothing at all, or null when there is not one. */
export function previewExportSnapshot(
  config: OcxConfig,
): { models: readonly ExportModel[]; identity: string } | null {
  // One synchronous read of one const. Taking the roster and its identity in two steps let a
  // concurrent load publish a new snapshot between them, so a caller could hold one roster while
  // believing it held the identity of another.
  const snapshot = lastExportSnapshot;
  if (snapshot === null) return null;
  // The roster was built from a configuration proved to be the one on disk; this asks whether both
  // are still that same configuration, and reads nothing but the file to answer.
  if (!isExportConfigAdmissionCurrent(snapshot.admission, config)) return null;
  // A completed discovery retires the snapshot: the configuration is unchanged, but the models it
  // resolves to are not the ones this roster was built from.
  if (snapshot.cacheStamp !== modelCacheStamp(config)) return null;
  // Cloned on the way out as well as on the way in. The retained copy is the authority, and a
  // reader holding its objects could edit the roster every later preview plans against without
  // going anywhere near this module.
  return {
    models: structuredClone(snapshot.models) as readonly ExportModel[],
    identity: rosterIdentity(snapshot.generation),
  };
}

export function previewExportModels(config: OcxConfig): readonly ExportModel[] | null {
  return previewExportSnapshot(config)?.models ?? null;
}
