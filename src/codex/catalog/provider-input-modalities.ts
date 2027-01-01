import { registryInputModalitiesForDestination } from "../../providers/derive";
import { withoutBlindModelImageInput } from "../../providers/resolved-model-policy-merge";
import type { OcxProviderConfig } from "../../types";
import { modelInputModalities } from "./discovery-metadata";

const capturedDefaults = new WeakMap<OcxProviderConfig, readonly string[] | null>();

/** Freeze the registry default beside a captured provider, so a gather never rereads a changed registry. */
export function captureRegistryInputModalities(name: string, provider: OcxProviderConfig): void {
  capturedDefaults.set(provider, registryInputModalitiesForDestination(name, provider) ?? null);
}

/**
 * The registry's provider-wide default for one model. It stays apart from `provider.inputModalities`,
 * which is the operator's own declaration and outranks what discovery reports for a model.
 */
export function registryInputModalities(name: string, provider: OcxProviderConfig, modelId: string): readonly string[] | undefined {
  const captured = capturedDefaults.get(provider);
  const declared = captured === undefined ? registryInputModalitiesForDestination(name, provider) : captured ?? undefined;
  return withoutBlindModelImageInput(declared, provider.noVisionModels, modelId);
}

/** Modalities a local ACP agent reported for its models. Anything malformed counts as no evidence. */
export function discoveredAcpInputModalities(model: { id: string }): { inputModalities?: string[] } {
  const reported: unknown = Reflect.get(model, "inputModalities");
  const inputModalities = Array.isArray(reported) && reported.includes("text")
      && reported.every(value => typeof value === "string")
    ? modelInputModalities({ id: model.id, input_modalities: reported }, undefined) : undefined;
  return inputModalities ? { inputModalities } : {};
}
