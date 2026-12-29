/** Repair vision classifications a saved config inherited from a stale registry seed. */
import { PROVIDER_REGISTRY, providerMatchesRegistryTransport } from "./registry";
import type { OcxConfig } from "../types";

export interface StaleVisionClassification {
  /** Registry provider id whose saved rows may carry the wrong classification. */
  provider: string;
  model: string;
  /** The stale saved modalities this migration is allowed to replace, and nothing else. */
  fromModalities: string[];
  toModalities: string[];
}

export interface StaleVisionClassificationProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

export const STALE_VISION_CLASSIFICATIONS: readonly StaleVisionClassification[] = [
  {
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    fromModalities: ["text"],
    toModalities: ["text", "image"],
  },
];

/** Whether the registry still owns the row whose saved values would be rewritten. */
function providerStillMatchesRegistry(id: string, prov: OcxConfig["providers"][string]): boolean {
  const entry = PROVIDER_REGISTRY.find(row => row.id === id);
  if (entry === undefined || entry.adapter !== prov.adapter) return false;
  return providerMatchesRegistryTransport(id, prov);
}

function sameModalities(current: unknown, expected: readonly string[]): boolean {
  return Array.isArray(current)
    && current.length === expected.length
    && current.every((value, index) => value === expected[index]);
}

/** Pure projection. The caller decides whether to persist. */
export function projectStaleVisionClassifications(
  config: OcxConfig,
  entries: readonly StaleVisionClassification[] = STALE_VISION_CLASSIFICATIONS,
): StaleVisionClassificationProjection {
  const warnings: string[] = [];
  const repaired = new Map<string, string[]>();

  for (const entry of entries) {
    const prov = config.providers?.[entry.provider];
    if (!prov) continue;
    if (!providerStillMatchesRegistry(entry.provider, prov)) continue;
    const modalities = prov.modelInputModalities;
    if (!modalities) continue;
    // The paired modalities value is the guard, and it decides which of the two states above this
    // row is in. Anything else is a declaration this file does not own.
    const saved = modalities[entry.model];
    const stale = sameModalities(saved, entry.fromModalities);
    const alreadyMigrated = sameModalities(saved, entry.toModalities);
    if (!stale && !alreadyMigrated) continue;
    const visionList = Array.isArray(prov.noVisionModels) ? prov.noVisionModels : undefined;
    const listed = visionList !== undefined && visionList.includes(entry.model);
    // Half-repaired rows have nothing left to do once the name is gone; the full pair is rewritten
    // whether or not the name was ever listed, because `derive.ts` fills the two fields
    // independently and a per-key modality fill can land without the all-or-nothing list.
    if (!stale && !listed) continue;
    if (stale) modalities[entry.model] = [...entry.toModalities];
    if (visionList !== undefined && listed) {
      prov.noVisionModels = visionList.filter(id => id !== entry.model);
    }
    const repairedList = repaired.get(entry.provider) ?? [];
    repairedList.push(stale
      ? `${entry.model} ${entry.fromModalities.join("+")} -> ${entry.toModalities.join("+")}`
      : `${entry.model} dropped from noVisionModels (modalities already ${entry.toModalities.join("+")})`);
    repaired.set(entry.provider, repairedList);
  }

  for (const [provider, list] of repaired) {
    warnings.push(
      `repaired the stale registry vision seed for ${list.length} model(s) on "${provider}": `
      + `${list.join(", ")}.`,
    );
  }

  return { config, changed: repaired.size > 0, warnings };
}
