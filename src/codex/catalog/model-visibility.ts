import { isDeclaredEmbeddingModel } from "../../providers/embedding-models";
import {
  antigravityFamilyDisabled,
  collapseAntigravityPublicModels,
  projectAntigravitySelectedModels,
} from "../../providers/antigravity-effort-families";
import { XAI_OAUTH_FAST_VARIANT_IDS } from "../../providers/xai-fast-model";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { modelInList } from "../../types";
import { hasRoutedSlug, routedSlug, slugEquivalenceKey } from "../../providers/slug-codec";
import { COMBO_NAMESPACE } from "../../combos";
import { catalogModelSlug } from "./parsing";
import type { CatalogModel } from "./parsing";
import { CALLABLE_CONFIGURED_COMPATIBILITY_MODELS, applyProviderConfigHints, copyReasoningHintSource } from "./model-hints";
import { filterClientVisibleModels, readCodexModelVisibility } from "../../config/client-model-visibility";

const DATED_VARIANT_YYYYMMDD = /^(\d{4})(\d{2})(\d{2})$/;
const DATED_VARIANT_YYMMDD = /^(2\d)(\d{2})(\d{2})$/;
const DATED_VARIANT_MMDD_OR_YYMM = /^(\d{2})(\d{2})$/;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * Whether a month/day pair exists in the given year. Without a year, February 29th is
 * accepted because it occurs in at least one calendar year.
 */
function isValidCalendarDate(year: number | undefined, month: number, day: number): boolean {
  if (year !== undefined && (year < 1 || year > 9999)) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = [
    31, year === undefined || isLeapYear(year) ? 29 : 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31,
  ];
  return day <= daysInMonth[month - 1]!;
}

// Release-date suffixes providers actually publish: `YYYYMMDD` (`-20251001`), `YYMMDD` (`-260806`),
// `MMDD` (`-0813`) and `YYMM` (`-2512`).
function isDatedVariantSuffix(suffix: string): boolean {
  const yyyyMmDd = DATED_VARIANT_YYYYMMDD.exec(suffix);
  if (yyyyMmDd) {
    return isValidCalendarDate(
      Number(yyyyMmDd[1]), Number(yyyyMmDd[2]), Number(yyyyMmDd[3]),
    );
  }

  const yyMmDd = DATED_VARIANT_YYMMDD.exec(suffix);
  if (yyMmDd) {
    return isValidCalendarDate(
      2000 + Number(yyMmDd[1]), Number(yyMmDd[2]), Number(yyMmDd[3]),
    );
  }

  const mmDdOrYyMm = DATED_VARIANT_MMDD_OR_YYMM.exec(suffix);
  if (!mmDdOrYyMm) return false;
  const first = Number(mmDdOrYyMm[1]);
  const second = Number(mmDdOrYyMm[2]);
  return isValidCalendarDate(undefined, first, second)
    || (first >= 20 && first <= 29 && second >= 1 && second <= 12);
}

export function isDatedVariantId(liveId: string, configuredId: string): boolean {
  if (!liveId.startsWith(`${configuredId}-`)) return false;
  return isDatedVariantSuffix(liveId.slice(configuredId.length + 1));
}

export const lastDropWarnSignature = new Map<string, string>();
let lastWarningReconciledGeneration = 0;

export function reconcileProviderFetchWarnings(generation: number): number {
  if (generation <= lastWarningReconciledGeneration) return 0;
  const removed = lastDropWarnSignature.size;
  lastDropWarnSignature.clear();
  lastWarningReconciledGeneration = generation;
  return removed;
}
export function warnDroppedConfiguredIdsOnce(name: string, droppedConfiguredIds: string[]): void {
  const signature = [...droppedConfiguredIds].sort().join(",");
  if (lastDropWarnSignature.get(name) === signature) return;
  lastDropWarnSignature.set(name, signature);
  console.warn(
    `[opencodex] Provider model discovery for "${name}" omitted configured model ids; dropping them from the authoritative live catalog: ${droppedConfiguredIds.join(", ")}.`,
  );
}
export function shouldExposeProviderModel(providerName: string, modelId: string): boolean {
  // xAI /models advertises both the dated deployment and this floating alias.
  // Keep only grok-4.20-multi-agent-0309; the alias is the same server-side id.
  if (providerName === "xai" && modelId === "grok-4.20-multi-agent-beta-latest") return false;
  // grok-4.7-build-fast is grok-4.7 on a faster serving lane; it is reached through grok-4.7's Fast
  // selection on OAuth (xai-fast-model.ts), so the lane id is not published as a second model.
  if (providerName === "xai" && XAI_OAUTH_FAST_VARIANT_IDS.has(modelId)) return false;
  return true;
}

export function shouldRetainConfiguredProviderModel(
  providerName: string,
  modelId: string,
  prov?: OcxProviderConfig,
): boolean {
  if (CALLABLE_CONFIGURED_COMPATIBILITY_MODELS[providerName]?.has(modelId)) return true;
  if (modelInList(prov?.retainModels, modelId)) return true;
  return false;
}

// Fold dated-release aliases and retain configured rows that must survive an authoritative live
// roster (compatibility allow-list, combo targets, Vertex default).
export function mergeConfiguredModelsIntoLiveCatalog(opts: {
  name: string;
  provider: OcxProviderConfig;
  models: readonly CatalogModel[];
  configured: readonly CatalogModel[];
  retainConfiguredModelIds?: ReadonlySet<string>;
  contextCap?: number;
  seedVertexDefault?: boolean;
  retainComboTargets?: boolean;
  metadataModelIdCaseFold?: boolean;
  metadataConfigDir?: string;
  includeVisionSidecar?: boolean;
}): { models: CatalogModel[]; droppedConfiguredIds: string[] } {
  const {
    name,
    provider: prov,
    configured,
    retainConfiguredModelIds,
    contextCap,
    seedVertexDefault,
    retainComboTargets = true,
    metadataModelIdCaseFold,
    metadataConfigDir,
    includeVisionSidecar,
  } = opts;
  const out = opts.models.filter(model => !isDeclaredEmbeddingModel(prov, model.id));
  const present = new Set(out.map(model => model.id));
  const droppedConfiguredIds: string[] = [];
  for (const candidate of configured) {
    if (isDeclaredEmbeddingModel(prov, candidate.id)) {
      droppedConfiguredIds.push(candidate.id);
      continue;
    }
    if (present.has(candidate.id)) continue;
    const dated = out.find(live => isDatedVariantId(live.id, candidate.id));
    if (dated) {
      const alias = copyReasoningHintSource(dated, { ...dated, id: candidate.id });
      out.push(applyProviderConfigHints(name, prov, alias, contextCap, metadataModelIdCaseFold, undefined, metadataConfigDir, includeVisionSidecar));
      present.add(candidate.id);
      continue;
    }
    if (
      seedVertexDefault === true
      || shouldRetainConfiguredProviderModel(name, candidate.id, prov)
      || (retainComboTargets && retainConfiguredModelIds?.has(candidate.id) === true)
    ) {
      out.push(candidate);
      present.add(candidate.id);
      continue;
    }
    droppedConfiguredIds.push(candidate.id);
  }
  return { models: out, droppedConfiguredIds };
}

export function projectedSelections(
  providers: [string, OcxProviderConfig][],
  models: CatalogModel[],
  key: (provider: string, id: string) => string = (_, id) => id,
): ReadonlyMap<string, ReadonlySet<string>> {
  const selections = new Map<string, ReadonlySet<string>>();
  for (const [name, { selectedModels }] of providers) {
    if (!Array.isArray(selectedModels) || selectedModels.length === 0) continue;
    const ids = projectAntigravitySelectedModels(name, selectedModels, models);
    selections.set(name, new Set(ids.map(id => key(name, id))));
  }
  return selections;
}

export function filterCatalogVisibleModels(
  models: CatalogModel[],
  config: Pick<OcxConfig, "disabledModels" | "providers" | "modelDiscovery">,
): CatalogModel[] {
  const disabled = new Set(config.disabledModels ?? []);
  const allowByProvider = projectedSelections(Object.entries(config.providers), models,
    (name, id) => slugEquivalenceKey(routedSlug(name, id)));
  return collapseAntigravityPublicModels(models).filter(m => {
    if (initialModelSelectionPending(config.providers[m.provider])) return false;
    if (config.providers[m.provider]?.disabled === true) return false;
    if (antigravityFamilyDisabled(config, m, models)) return false;
    const nativeAlias = m.provider === COMBO_NAMESPACE && m.nativeAlias === true;
    // disabledModels may be stored raw (canonical) or encoded (legacy UI writes).
    // Keep both the public combo alias and the canonical combo/<id> exclusion.
    if (m.alias !== undefined && !nativeAlias && disabled.has(catalogModelSlug(m))) return false;
    if (hasRoutedSlug(disabled, m.provider, m.id)) return false;
    const allow = allowByProvider.get(m.provider);
    return !allow || allow.has(slugEquivalenceKey(routedSlug(m.provider, m.id)));
  });
}

export function filterCodexCatalogVisibleModels(
  models: CatalogModel[],
  config: Pick<OcxConfig, "disabledModels" | "providers" | "modelDiscovery" | "codexModelVisibility">,
): CatalogModel[] {
  const globallyVisible = filterCatalogVisibleModels(models, config);
  return filterClientVisibleModels(globallyVisible, readCodexModelVisibility(config));
}
