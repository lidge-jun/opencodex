import type { OcxConfig } from "../../types";
import { selectorCandidateProviders } from "../../config/schema/agy-acp-references";
import { routeCompactionModel } from "../../router";
import { analyzeCompactionCombo, isAgyDirectRoute, isAgyProviderTarget, resolveCompactionComboId, resolveExactBareModelRoute } from "./compaction-selector";

/** True when `selector` resolves to an `agy-acp` provider directly or through a combo containing an `agy-acp` target. */
export function selectorTargetsAgy(config: OcxConfig, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  const comboId = resolveCompactionComboId(config, trimmed);
  if (comboId) {
    return analyzeCompactionCombo(config, comboId).hasAgy;
  }
  try {
    return isAgyDirectRoute(config, routeCompactionModel(config, trimmed));
  } catch {
    // Unresolved selectors still need the conservative provider check.
    const exactRoute = resolveExactBareModelRoute(config, trimmed);
    if (exactRoute) return isAgyDirectRoute(config, exactRoute);
    if (config.customModels?.some(row => row.modelId === trimmed && isAgyProviderTarget(config, row.provider))) return true;
  }
  const candidates = selectorCandidateProviders(config, trimmed);
  for (const name of candidates) {
    if (isAgyProviderTarget(config, name)) return true;
  }
  return false;
}
