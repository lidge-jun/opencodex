import type { ModelCapabilities, OcxProviderConfig, ReasoningCapabilities } from "../types";
import { modelInList } from "../types";
import { registryEntryForProviderDestination } from "./registry";
import { legacyModelValue, mapFill, nestedMapFill } from "./resolved-model-policy-merge";

export const REASONING_CAPABILITY_FIELDS = [
  "supportsReasoning", "supportsThinkingToggle", "supportsReasoningEffort", "defaultThinkingEnabled",
] as const;

export const RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS = [
  "responsesOutputEncryptedContent", "responsesWebSearchContentTypes",
] as const;
export type ResponseCompatibilityCapability = typeof RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS[number];

function hasResponseCompatibilityField(row: ModelCapabilities): boolean {
  return RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS.some(field => Object.hasOwn(row, field));
}

function hasLegacyCapabilityField(row: ModelCapabilities): boolean {
  return Object.keys(row).some(field =>
    !RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS.includes(field as ResponseCompatibilityCapability));
}

function isLegacyCapabilityRow(row: ModelCapabilities): boolean {
  return !hasResponseCompatibilityField(row) || hasLegacyCapabilityField(row);
}

function legacyCapabilities(row: ModelCapabilities): ModelCapabilities {
  const legacy = structuredClone(row);
  for (const field of RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS) delete legacy[field];
  return legacy;
}

/** Read a Responses compatibility declaration only from the exact model id. */
export function exactModelCapability(
  rows: Readonly<Record<string, ModelCapabilities>> | undefined,
  modelId: string,
  field: ResponseCompatibilityCapability,
): boolean | undefined {
  const value = rows?.[modelId]?.[field];
  return typeof value === "boolean" ? value : undefined;
}

// Runtime-only origin marks distinguish inherited fields from equal-valued explicit overrides.
// The row itself remains the only source of effective values.
const inheritedFields = new WeakMap<ModelCapabilities, Partial<Record<ResponseCompatibilityCapability, boolean>>>();

export function inheritedResponseField(row: Readonly<ModelCapabilities> | undefined, field: ResponseCompatibilityCapability): boolean {
  return row?.[field] !== undefined && inheritedFields.get(row)?.[field] === row[field];
}

export function copyCapabilityOrigins<T extends OcxProviderConfig["modelCapabilities"]>(source: OcxProviderConfig["modelCapabilities"], clone: T): T {
  for (const [id, row] of Object.entries(source ?? {})) {
    const target = clone?.[id];
    if (!target || !inheritedFields.has(row)) continue;
    for (const field of RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS) {
      if (inheritedResponseField(row, field) && target[field] === row[field]) {
        inheritedFields.set(target, { ...inheritedFields.get(target), [field]: row[field] });
      }
    }
  }
  return clone;
}

/** Keep legacy fields on the folded row and overlay Responses declarations at exact model ids. */
export function mergeReasoningModelCapabilities(
  registry: Record<string, ModelCapabilities> | undefined,
  explicit: Record<string, ModelCapabilities> | undefined,
): Record<string, ModelCapabilities> | undefined {
  if (!registry && !explicit) return undefined;
  const legacyByModel = new Map<string, {
    key: string;
    capabilities: Partial<ModelCapabilities>;
    hasLegacyRow: boolean;
  }>();
  const exactRows = new Map<string, Partial<ModelCapabilities>>();
  for (const rows of [registry, explicit]) {
    for (const [id, row] of Object.entries(rows ?? {})) {
      const normalizedId = id.toLowerCase();
      const legacy = legacyCapabilities(row);
      const previous = legacyByModel.get(normalizedId);
      const rowIsLegacy = isLegacyCapabilityRow(row);
      legacyByModel.set(normalizedId, {
        // Empty legacy rows retain their key; rows with only exact axes do not.
        key: previous?.hasLegacyRow ? previous.key : rowIsLegacy ? id : previous?.key ?? id,
        capabilities: { ...previous?.capabilities, ...legacy },
        hasLegacyRow: previous?.hasLegacyRow || rowIsLegacy,
      });
      for (const field of RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS) {
        const value = row[field];
        if (typeof value !== "boolean") continue;
        exactRows.set(id, { ...exactRows.get(id), [field]: value });
      }
    }
  }
  const merged: Record<string, ModelCapabilities> = {};
  for (const { key, capabilities } of legacyByModel.values()) merged[key] = { ...capabilities };
  for (const [id, exact] of exactRows) {
    const row = merged[id] = { ...(merged[id] ?? {}), ...exact };
    for (const field of RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS) {
      const value = exact[field];
      if (value === undefined) continue;
      if (exactModelCapability(explicit, id, field) === undefined || inheritedResponseField(explicit?.[id], field)) {
        inheritedFields.set(row, { ...inheritedFields.get(row), [field]: value });
      }
    }
  }
  return merged;
}

/** Match legacy fields case-insensitively while keeping Responses declarations on exact rows. */
export function declaredModelCapabilities(rows: Readonly<Record<string, ModelCapabilities>> | undefined, modelId: string): ModelCapabilities | undefined {
  const exact = rows?.[modelId];
  if (exact) {
    if (hasLegacyCapabilityField(exact) || !hasResponseCompatibilityField(exact)) return exact;
    const folded = Object.entries(rows ?? {}).find(([id, row]) => id !== modelId
      && id.toLowerCase() === modelId.toLowerCase()
      && (hasLegacyCapabilityField(row) || !hasResponseCompatibilityField(row)))?.[1];
    return folded ? { ...legacyCapabilities(folded), ...exact } : exact;
  }
  const folded = Object.entries(rows ?? {}).find(([id, row]) => id.toLowerCase() === modelId.toLowerCase()
    && (hasLegacyCapabilityField(row) || !hasResponseCompatibilityField(row)))?.[1];
  if (!folded || !hasResponseCompatibilityField(folded)) return folded;
  const legacy = legacyCapabilities(folded);
  return hasLegacyCapabilityField(legacy) ? legacy : undefined;
}

/** Captured-policy variant: never reads the live registry after admission. */
export function reasoningCapabilitiesFromConfig(provider: Readonly<OcxProviderConfig>, modelId: string): ReasoningCapabilities {
  if (modelInList(provider.noReasoningModels, modelId)) {
    return { supportsReasoning: false, supportsThinkingToggle: false, supportsReasoningEffort: false, defaultThinkingEnabled: false };
  }
  const declared = declaredModelCapabilities(provider.modelCapabilities, modelId);
  const result: ReasoningCapabilities = {};
  for (const field of REASONING_CAPABILITY_FIELDS) {
    if (typeof declared?.[field] === "boolean") result[field] = declared[field];
  }
  const efforts = legacyModelValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts;
  const effortMap = legacyModelValue(provider.modelReasoningEffortMap, modelId) ?? provider.reasoningEffortMap;
  const effectiveEfforts = efforts?.filter(effort => effort !== "none").map(effort => effortMap?.[effort] ?? effort);
  const strengths = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  if (result.supportsReasoningEffort === undefined && effectiveEfforts?.some(effort => strengths.includes(effort))) {
    result.supportsReasoningEffort = true;
  }
  if (result.supportsReasoning === undefined && (result.supportsThinkingToggle === true
    || result.supportsReasoningEffort === true || effectiveEfforts?.some(effort => strengths.includes(effort) || effort === "enabled" || effort === "adaptive")
    || modelInList(provider.thinkingBudgetModels, modelId))) {
    result.supportsReasoning = true;
  }
  if (result.supportsReasoning === false) {
    result.supportsThinkingToggle = false;
    result.supportsReasoningEffort = false;
    result.defaultThinkingEnabled = false;
  }
  return result;
}

/** Resolve fixed destination registry facts beneath exact operator capabilities. Unknown stays absent. */
export function resolveReasoningCapabilities(provider: OcxProviderConfig, modelId: string): ReasoningCapabilities {
  const entry = registryEntryForProviderDestination(provider);
  return reasoningCapabilitiesFromConfig({
    ...provider,
    modelCapabilities: mergeReasoningModelCapabilities(entry?.modelCapabilities, provider.modelCapabilities),
    modelReasoningEfforts: mapFill(entry?.modelReasoningEfforts, provider.modelReasoningEfforts)[0],
    reasoningEfforts: provider.reasoningEfforts ?? entry?.reasoningEfforts,
    reasoningEffortMap: mapFill(entry?.reasoningEffortMap, provider.reasoningEffortMap)[0],
    modelReasoningEffortMap: nestedMapFill(entry?.modelReasoningEffortMap, provider.modelReasoningEffortMap)[0],
    thinkingBudgetModels: [...(entry?.thinkingBudgetModels ?? []), ...(provider.thinkingBudgetModels ?? [])],
    noReasoningModels: [...(entry?.noReasoningModels ?? []), ...(provider.noReasoningModels ?? [])],
  }, modelId);
}
