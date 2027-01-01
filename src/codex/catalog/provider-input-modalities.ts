import { registryInputModalitiesForDestination } from "../../providers/derive";
import { registryEntryForProviderDestination } from "../../providers/registry/catalog";
import { withoutBlindModelImageInput } from "../../providers/resolved-model-policy-merge";
import { getProviderRegistryEntry, providerMatchesRegistryTransport } from "../../providers/registry";
import type { OcxProviderConfig } from "../../types";
import { modelInputModalities } from "./discovery-metadata";

interface RegistryDefault { modalities?: readonly string[]; blindModels?: readonly string[] }
const capturedDefaults = new WeakMap<OcxProviderConfig, RegistryDefault>();

function registryDefault(name: string, provider: OcxProviderConfig): RegistryDefault {
  const modalities = registryInputModalitiesForDestination(name, provider);
  return modalities ? { modalities, blindModels: registryEntryForProviderDestination(provider)?.noVisionModels } : {};
}

/** Freeze the registry default beside a captured provider, so a gather never rereads a changed registry. */
export function captureRegistryInputModalities(name: string, provider: OcxProviderConfig): void {
  capturedDefaults.set(provider, registryDefault(name, provider));
}

/**
 * The registry's provider-wide default for one model. It stays apart from `provider.inputModalities`,
 * which is the operator's own declaration and outranks what discovery reports for a model.
 */
export function registryInputModalities(name: string, provider: OcxProviderConfig, modelId: string): readonly string[] | undefined {
  const { modalities, blindModels = [] } = capturedDefaults.get(provider) ?? registryDefault(name, provider);
  return withoutBlindModelImageInput(modalities, [...blindModels, ...(provider.noVisionModels ?? [])], modelId);
}

/** The operator's provider-wide list for one model, limited by the saved and the registry's text-only lists as in routing. */
export function operatorInputModalities(name: string, provider: OcxProviderConfig, modelId: string): readonly string[] | undefined {
  const entry = providerMatchesRegistryTransport(name, provider) ? getProviderRegistryEntry(name) : undefined;
  const textOnly = [...(entry?.noVisionModels ?? []), ...(provider.noVisionModels ?? [])];
  return withoutBlindModelImageInput(provider.inputModalities, textOnly, modelId);
}

/** Modalities a local ACP agent reported for its models. Anything malformed counts as no evidence. */
export function discoveredAcpInputModalities(model: { id: string }): { inputModalities?: string[] } {
  const reported: unknown = Reflect.get(model, "inputModalities");
  const inputModalities = Array.isArray(reported) && reported.includes("text")
      && reported.every(value => typeof value === "string")
    ? modelInputModalities({ id: model.id, input_modalities: reported }, undefined) : undefined;
  return inputModalities ? { inputModalities } : {};
}
