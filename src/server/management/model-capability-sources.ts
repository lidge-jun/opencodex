import type { CatalogModel } from "../../codex/catalog";
import { createModelCapabilityInference, type InferredModelCapabilities } from "../../providers/model-capability-inference";
import { modelRecordValue } from "../../reasoning-effort";
import type { OcxConfig, OcxProviderConfig } from "../../types";

type CapabilitySource = "manual" | "probed" | "reported" | "inferred" | "unknown";

interface ModelCapabilitySources {
  contextWindow: CapabilitySource;
  inputModalities: CapabilitySource;
  reasoningEfforts: CapabilitySource;
}

export interface ModelCapabilitySourceFields {
  capabilitySources: ModelCapabilitySources;
  /** Same-name estimates for this model; present only when one exists. Display data, never routed. */
  inferredCapabilities?: InferredModelCapabilities;
}

interface RowFacts {
  contextWindowDeclared?: number;
  inputModalitiesDeclared?: string[];
  reasoningOverridden?: boolean;
  reasoningEfforts?: string[];
}

export function storedInputModalities(provider: OcxProviderConfig | undefined, modelId: string): string[] | undefined {
  const saved = provider?.modelCapabilities?.[modelId]?.inputModalities ?? modelRecordValue(provider?.modelInputModalities, modelId);
  return Array.isArray(saved) && saved.length > 0 ? saved : undefined;
}

export function modelCapabilitySourceResolver(config: OcxConfig) {
  const infer = createModelCapabilityInference(config);
  return (row: Pick<CatalogModel, "provider" | "id" | "contextWindow" | "contextWindowInference" | "inputModalities">, facts: RowFacts): ModelCapabilitySourceFields => {
    const provider = config.providers[row.provider];
    const probes = provider?.modelCapabilityProbes?.[row.id];
    const declared = (manual: boolean, probed: boolean | undefined): CapabilitySource | undefined =>
      manual ? (probed === true ? "probed" : "manual") : undefined;
    // A probe that confirmed the inherited ladder writes a declaration equal to it: no override,
    // but the stored ladder is still the probe's, so it is not merely reported.
    const probedLadder = probes?.reasoningEfforts === true && !!provider?.modelReasoningEfforts
      && Object.hasOwn(provider.modelReasoningEfforts, row.id) && Array.isArray(provider.modelReasoningEfforts[row.id]);
    const contextWindow = declared(facts.contextWindowDeclared !== undefined, false)
      ?? (row.contextWindowInference ? "inferred" : typeof row.contextWindow === "number" && row.contextWindow > 0 ? "reported" : "unknown");
    const inputModalities = declared(facts.inputModalitiesDeclared !== undefined, probes?.inputModalities)
      ?? (Array.isArray(row.inputModalities) && row.inputModalities.length > 0 ? "reported" : "unknown");
    const reasoningEfforts = declared(facts.reasoningOverridden === true, probes?.reasoningEfforts)
      ?? (probedLadder ? "probed" : facts.reasoningEfforts !== undefined ? "reported" : "unknown");
    const inferred = infer(row.id, row.provider);
    return {
      capabilitySources: { contextWindow, inputModalities, reasoningEfforts },
      ...(Object.keys(inferred).length > 0 ? { inferredCapabilities: inferred } : {}),
    };
  };
}
