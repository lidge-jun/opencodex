import { registryEntryForProviderDestination } from "../providers/registry";
import { resolveReasoningCapabilities } from "../providers/reasoning-capabilities";
import { isNewReasoningLevel } from "../reasoning-effort";
import { modelInList, type OcxProviderConfig } from "../types";
import type { AdapterReasoningLog } from "./base";

type StringReasoningWireField = Extract<AdapterReasoningLog, { wireValue: string }>["wireField"];

/** A thinking toggle is serialized only on a provider-declared wire. */
export function declaresThinkingToggleWire(provider: OcxProviderConfig, modelId: string): boolean {
  return modelInList(provider.thinkingToggleModels, modelId)
    || modelInList(registryEntryForProviderDestination(provider)?.thinkingToggleModels, modelId);
}

/** Explicitly unavailable controls constrain both translated and native requests. */
export function reasoningControlsAreUnsupported(provider: OcxProviderConfig, modelId: string): boolean {
  const capabilities = resolveReasoningCapabilities(provider, modelId);
  return capabilities.supportsReasoning === false
    || (capabilities.supportsThinkingToggle === false && capabilities.supportsReasoningEffort === false);
}

export function defaultReasoningLogForNewLevel(requested: string | undefined): AdapterReasoningLog | undefined {
  return isNewReasoningLevel(requested) ? { effectiveEffort: "default" } : undefined;
}

export function mappedReasoningLogForNewLevel(
  requested: string | undefined,
  wireEffort: string | undefined,
  wireField: StringReasoningWireField,
): AdapterReasoningLog | undefined {
  if (typeof requested !== "string" || !isNewReasoningLevel(requested)) return undefined;
  if (!wireEffort) return { effectiveEffort: "default" };
  return wireEffort !== requested.trim().toLowerCase()
    ? { effectiveEffort: wireEffort, wireField, wireValue: wireEffort }
    : undefined;
}
