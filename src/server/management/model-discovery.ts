import { captureInitialSelectionBaseline, finalizeInitialModelSelection } from "../../providers/initial-model-selection-runtime";
import { captureModelDiscoveryBaseline, finalizeModelDiscovery, projectSupersededModelDiscovery } from "../../providers/new-model-policy-runtime";
import { CatalogGatherBusyError } from "../../codex/catalog/routed-gather";
import { observeModelCacheRevision, readableSupersededModelDiscovery } from "../../codex/model-cache";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { isPassiveRead } from "../../lib/passive-read";
import type { CatalogModel } from "../../codex/catalog";
import { uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import type { OcxConfig } from "../../types";

/**
 * Live routed-provider models for the proxy's /api/* and /v1/models endpoints. Delegates to the
 * canonical, TTL-cached `gatherRoutedModels` (single source of truth) — so the GUI/codex endpoints
 * share the same fetch, the same per-provider cache (dedups Codex's frequent /v1/models polling),
 * and the same stale fallback when a provider blips, instead of a parallel uncached copy.
 */
export async function fetchAllModels(
  config: OcxConfig,
  options: {
    /** Filled with each provider's content revision as of the moment its rows were chosen. */
    providerContentRevisions?: Map<string, string>;
    publishProjection?: (projection: OcxConfig) => void;
    allowSuperseded?: boolean;
    /** Optional owner fence for callers whose discovery may outlive their publication turn. */
    isCurrent?: () => boolean;
    /** Keep an unmanaged provider refresh from starting the optional Codex bundled probe. */
    skipCodexRuntimeProbe?: boolean;
  } = {},
): Promise<CatalogModel[]> {
  // A Remote Link read: no upstream, no initial selection, no write (#6959).
  if (isPassiveRead()) return [];
  const { gatherRoutedModels } = await import("../../codex/catalog");
  const baseline = captureInitialSelectionBaseline(config);
  const discoveryBaseline = captureModelDiscoveryBaseline(config);
  const revisions = options.providerContentRevisions ?? new Map<string, string>();
  const isCurrent = options.isCurrent ?? (() => true);
  const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
  const models = await gatherRoutedModels(config, {
    providerModelOutcomes: outcomes,
    providerContentRevisions: revisions,
    skipCodexRuntimeProbe: options.skipCodexRuntimeProbe,
  });
  const authoritative = new Set(outcomes.filter(outcome => outcome.state === "authoritative").map(outcome => outcome.provider));
  const superseded = [...revisions].filter(([provider, revision]) => observeModelCacheRevision(provider) !== revision);
  if (superseded.length > 0) {
    if (!isCurrent()) return models;
    const { allowSuperseded, publishProjection } = options;
    if (!allowSuperseded || !publishProjection) throw new CatalogGatherBusyError();
    for (const [provider, revision] of superseded) {
      const readable = readableSupersededModelDiscovery(provider, revision);
      if (readable === null) throw new CatalogGatherBusyError();
      if (readable === "caller-local") authoritative.add(provider);
    }
    const projection = projectSupersededModelDiscovery(config, discoveryBaseline, models,
      [...authoritative]);
    if (!projection) throw new CatalogGatherBusyError();
    if (!isCurrent()) return models;
    publishProjection(projection);
    return models;
  }
  if (!isCurrent()) return models;
  finalizeInitialModelSelection(config, baseline, uniqueCatalogModelsForPublicList(models), [...authoritative], isCurrent);
  if (!isCurrent()) return models;
  let publicationConfig = config;
  if (!finalizeModelDiscovery(config, discoveryBaseline, models, [...authoritative], revisions,
    projection => { publicationConfig = projection; options.publishProjection?.(projection); }, isCurrent)) {
    throw new CatalogGatherBusyError();
  }
  if (publicationConfig !== config && !options.publishProjection) {
    // Other consumers keep their live config, so only return rows visible under the projection.
    const { filterCatalogVisibleModels } = await import("../../codex/catalog");
    return filterCatalogVisibleModels(models, publicationConfig);
  }
  return models;
}

export interface GrokCandidateModel {
  id: string;
  contextWindow?: number;
  native: boolean;
}

/** Configuration pickers may retain disabled choices, but never offer provisional models. */
export async function fetchInitializedModels(config: OcxConfig): Promise<CatalogModel[]> {
  return (await fetchAllModels(config)).filter(model => !initialModelSelectionPending(config.providers[model.provider]));
}

/**
 * The model list `syncGrokConfig` would inject, BEFORE the user's exclusions. The Grok
 * page needs this to show a switch for a model the user has already excluded — such a
 * model is absent from the fence, so readGrokStatus alone could never list it. Built
 * from the same two sources as the sync so the two can never disagree.
 */
export async function fetchGrokCandidateModels(config: OcxConfig): Promise<GrokCandidateModel[]> {
  const { filterCatalogVisibleModels, nativeContextLimits, nativeOpenAiContextWindow, visibleNativeSlugs } = await import("../../codex/catalog");
  const routed = filterCatalogVisibleModels(await fetchAllModels(config), config);
  return [
    ...visibleNativeSlugs(config).map(id => {
      const contextWindow = nativeOpenAiContextWindow(id, nativeContextLimits(config));
      return { id, native: true, ...(contextWindow !== undefined ? { contextWindow } : {}) };
    }),
    ...routed.map(m => ({
      id: m.alias ?? `${m.provider}/${m.id}`,
      native: false,
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    })),
  ];
}
