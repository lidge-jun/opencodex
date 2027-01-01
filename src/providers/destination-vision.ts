import type { OcxProviderConfig } from "../types";
import { registryInputModalitiesForDestination } from "./derive";
import { registryEntryForProviderDestination } from "./registry/catalog";

/** Registry vision facts a row inherits by destination: the provider-wide list together with its text-only models. */
export function destinationVisionDefaults(
  name: string, provider: OcxProviderConfig,
): Pick<OcxProviderConfig, "inputModalities" | "noVisionModels"> {
  const inputModalities = provider.inputModalities === undefined ? registryInputModalitiesForDestination(name, provider) : undefined;
  if (!inputModalities) return {};
  const textOnly = registryEntryForProviderDestination(provider)?.noVisionModels;
  return { inputModalities, ...(textOnly ? { noVisionModels: [...new Set([...textOnly, ...(provider.noVisionModels ?? [])])] } : {}) };
}
