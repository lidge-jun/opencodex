import type { OcxProviderConfig } from "../types";
import { getProviderRegistryEntry, type ProviderRegistryEntry } from "./registry";
import { exactRegistryTransportMatch, registryOwnsRoutedTransport } from "./registry/transport";

const STATIC_MODEL_CATALOG_PROVIDER_IDS = new Set(["cline-pass", "mimo-free"]);

/** Registry policy for providers whose maintained model list is authoritative. */
export function registryEntrySupportsLiveModelDiscovery(entry: ProviderRegistryEntry): boolean {
  return !STATIC_MODEL_CATALOG_PROVIDER_IDS.has(entry.id);
}

/**
 * Static-catalog authority is tied to canonical provider identity and exact transport.
 * Renamed/custom rows stay operator-owned: Cline and ClinePass intentionally share a transport,
 * so destination matching alone cannot safely identify a renamed ClinePass configuration.
 */
export function staticModelCatalogEntryForProvider(
  name: string,
  provider: OcxProviderConfig,
): ProviderRegistryEntry | undefined {
  const entry = getProviderRegistryEntry(name);
  if (!entry || !STATIC_MODEL_CATALOG_PROVIDER_IDS.has(entry.id)) return undefined;
  return exactRegistryTransportMatch(entry, provider, { allowLegacyMimoLocal: true })
    ? entry
    : undefined;
}

export function providerSupportsLiveModelDiscovery(name: string, provider: OcxProviderConfig): boolean {
  return staticModelCatalogEntryForProvider(name, provider) === undefined;
}

/**
 * MiMo Free predates collision preservation in the registry. Keep same-named custom rows out of
 * registry ownership without broadening the generic transport matcher to other key providers.
 */
export function providerMatchesRegistryTransportWithStaticGuards(
  name: string,
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>,
): boolean {
  const entry = getProviderRegistryEntry(name);
  return entry !== undefined && registryOwnsRoutedTransport(entry, provider);
}

/** Repair only registry-owned legacy state; operator-owned model lists stay untouched. */
export function repairStaticModelCatalogProvider(name: string, provider: OcxProviderConfig): void {
  const entry = staticModelCatalogEntryForProvider(name, provider);
  if (!entry) return;
  provider.liveModels = false;
  if (
    name === "mimo-free"
    && entry.id === "mimo-free"
    && (provider.authMode === undefined || provider.authMode === "local")
  ) {
    provider.authMode = "key";
  }
}
