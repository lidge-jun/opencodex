import shippedSets from "./data/shipped-reasoning-sets.json";
import { providerConfigSeed } from "./derive";
import { normalizedProviderEndpoint, PROVIDER_REGISTRY } from "./registry";
import type { OcxConfig, OcxProviderConfig } from "../types";

type ShippedSet = [string | null, Record<string, string> | null, string | null, true?];
type Shipped = Record<string, Record<string, ShippedSet[]>>;
const sets = shippedSets as unknown as Shipped;
const listKey = (values: readonly string[]) => [...new Set(values)].toSorted().join(",");
const mapKey = (map: Record<string, string> | null | undefined) => map === null || map === undefined
  ? null : JSON.stringify(Object.entries(map).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

/** Require a unique fixed registry destination, not a preset name or a destination alias. */
function matchingEntry(provider: OcxProviderConfig) {
  if (provider.authMode !== undefined && provider.authMode !== "key") return undefined;
  if (typeof provider.baseUrl !== "string" || !provider.baseUrl || /\{[^}]*\}/.test(provider.baseUrl)) return undefined;
  const endpoint = normalizedProviderEndpoint(provider.baseUrl);
  const matches = PROVIDER_REGISTRY.filter(entry => entry.authKind === "key" && entry.adapter === provider.adapter
    && !/\{[^}]*\}/.test(entry.baseUrl) && normalizedProviderEndpoint(entry.baseUrl) === endpoint);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Repair only complete, identifiable released combinations; leave every other field untouched. */
export function projectStaleReasoningLists(config: OcxConfig, history: Shipped = sets): { config: OcxConfig; changed: boolean; warnings: string[] } {
  let repaired = 0;
  for (const provider of Object.values(config.providers ?? {})) {
    if (provider.modelReasoningEffortsAuthoritative === true) continue;
    const entry = matchingEntry(provider);
    if (!entry) continue;
    const seed = providerConfigSeed(entry);
    for (const [model, savedList] of Object.entries(provider.modelReasoningEfforts ?? {})) {
      if (!Array.isArray(savedList) || savedList.length === 0 || new Set(savedList).size !== savedList.length || savedList.some(level => typeof level !== "string" || level.includes(","))) continue;
      if (provider.userReasoningEffortModels?.some(id => id.toLowerCase() === model.toLowerCase())) continue;
      if (Object.entries(provider.modelCapabilityProbes ?? {}).some(([id, probe]) => id.toLowerCase() === model.toLowerCase() && probe.reasoningEfforts === true)) continue;
      const current = seed.modelReasoningEfforts?.[model];
      if (!current?.length) continue;
      const currentMap = seed.modelReasoningEffortMap?.[model];
      const currentDefault = seed.modelDefaultReasoningEfforts?.[model];
      if (currentDefault !== undefined && !current.includes(currentDefault)) continue;
      const savedMap = provider.modelReasoningEffortMap?.[model];
      const savedDefault = provider.modelDefaultReasoningEfforts?.[model];
      if (savedMap !== undefined && (savedMap === null || typeof savedMap !== "object" || Array.isArray(savedMap)
        || Object.values(savedMap).some(value => typeof value !== "string"))) continue;
      if (savedDefault !== undefined && typeof savedDefault !== "string") continue;
      const list = listKey(savedList), map = mapKey(savedMap);
      const matches = (candidate: ShippedSet) => candidate[0] === list
        && (mapKey(candidate[1]) === map || (map === null && candidate[3] === true))
        && (savedDefault === undefined || candidate[2] === savedDefault);
      const currentSet: ShippedSet = [listKey(current), currentMap ?? null, currentDefault ?? null];
      const currentRecord = history[entry.id]?.[model]?.find(candidate => candidate[0] === currentSet[0]
        && mapKey(candidate[1]) === mapKey(currentSet[1]) && candidate[2] === currentSet[2]);
      if (currentRecord?.[3]) currentSet[3] = true;
      if (matches(currentSet)) continue;
      if (!history[entry.id]?.[model]?.some(matches)) continue;
      provider.modelReasoningEfforts![model] = [...current];
      if (currentMap !== undefined) (provider.modelReasoningEffortMap ??= {})[model] = { ...currentMap };
      else if (provider.modelReasoningEffortMap) delete provider.modelReasoningEffortMap[model];
      if (currentDefault !== undefined) (provider.modelDefaultReasoningEfforts ??= {})[model] = currentDefault;
      else if (provider.modelDefaultReasoningEfforts) delete provider.modelDefaultReasoningEfforts[model];
      repaired++;
    }
  }
  return { config, changed: repaired > 0, warnings: repaired ? [`corrected saved reasoning metadata for ${repaired} model(s).`] : [] };
}
