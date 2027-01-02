import { registryEntryForProviderDestination } from "../../providers/registry";
import { prepareModelPolicy } from "../../providers/resolved-model-policy";
import type { OcxProviderConfig } from "../../types";
import { captureRegistryInputModalities } from "./provider-input-modalities";

const capturedHeadroomPolicies = new WeakMap<OcxProviderConfig, boolean>();

const capturedModelPolicies = new WeakMap<OcxProviderConfig, ReturnType<typeof prepareModelPolicy>>();

export function captureCatalogModelPolicy(name: string, provider: OcxProviderConfig): void {
  captureRegistryInputModalities(name, provider);
  capturedHeadroomPolicies.set(provider, registryEntryForProviderDestination(provider)?.reserveReasoningOutputHeadroom === true);
  capturedModelPolicies.set(provider, prepareModelPolicy({
    providerName: name,
    provider,
    transportMatchedRegistry: false,
    ...(provider.authMode ? { effectiveAuth: { authMode: provider.authMode } } : {}),
  }));
}

export function capturedModelPolicy(provider: OcxProviderConfig) {
  return capturedModelPolicies.get(provider);
}

export function reservesReasoningOutputHeadroom(provider: OcxProviderConfig): boolean {
  return capturedHeadroomPolicies.get(provider)
    ?? (registryEntryForProviderDestination(provider)?.reserveReasoningOutputHeadroom === true);
}
