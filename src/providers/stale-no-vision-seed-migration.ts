/** Drop a saved `noVisionModels` list that is still, byte for byte, a retired registry seed. */
import { PROVIDER_REGISTRY, providerMatchesRegistryTransport } from "./registry";
import type { OcxConfig } from "../types";

export interface StaleNoVisionSeed {
  /** Registry provider id whose saved rows may carry the retired list. */
  provider: string;
  /** Every list the registry ever seeded, in seed order; only an exact match is removed. */
  seeds: readonly (readonly string[])[];
}

export interface StaleNoVisionSeedProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

export const STALE_NO_VISION_SEEDS: readonly StaleNoVisionSeed[] = [
  {
    provider: "claude-cli",
    seeds: [
      // Released v2.94.0's complete text-only roster; preserve operator-edited lists.
      ["claude-fable-5-1", "claude-fable-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-haiku-4-5"],
    ],
  },
  {
    provider: "qoder",
    seeds: [
      // 2026-09-03 (Qoder Global PAT provider) until the DeepSeek V4.1 transition.
      ["Qwen3.8-Max", "Qwen3.7-Max", "Qwen3.7-Plus", "Kimi-K3", "Kimi-K2.7-Code", "GLM-5.3", "GLM-5.2", "DeepSeek-V4-Pro"],
      // #4282 until Global image input.
      ["Qwen3.8-Max", "Qwen3.7-Max", "Qwen3.7-Plus", "Kimi-K3", "Kimi-K2.7-Code", "GLM-5.3", "GLM-5.2"],
    ],
  },
];

function sameList(current: readonly unknown[], expected: readonly string[]): boolean {
  return current.length === expected.length && current.every((value, index) => value === expected[index]);
}

/** Pure projection. The caller decides whether to persist. */
export function projectStaleNoVisionSeeds(
  config: OcxConfig,
  entries: readonly StaleNoVisionSeed[] = STALE_NO_VISION_SEEDS,
): StaleNoVisionSeedProjection {
  const warnings: string[] = [];
  let changed = false;
  for (const entry of entries) {
    const prov = config.providers?.[entry.provider];
    if (!prov || !Array.isArray(prov.noVisionModels)) continue;
    const registry = PROVIDER_REGISTRY.find(row => row.id === entry.provider);
    // While the registry still seeds a list, the saved one is not stale by this file's rule.
    if (!registry || registry.noVisionModels !== undefined || registry.adapter !== prov.adapter) continue;
    if (!providerMatchesRegistryTransport(entry.provider, prov)) continue;
    const saved = prov.noVisionModels;
    if (!entry.seeds.some(seed => sameList(saved, seed))) continue;
    delete prov.noVisionModels;
    changed = true;
    warnings.push(
      `removed the retired registry noVisionModels seed (${saved.length} model(s)) from "${entry.provider}"; `
      + "image input now follows the provider's current classification.",
    );
  }
  return { config, changed, warnings };
}
