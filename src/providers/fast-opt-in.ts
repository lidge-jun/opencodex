import type { OcxProviderConfig } from "../types";
import { getProviderRegistryEntry, registryEntryForProviderDestination } from "./registry";
import type { ProviderRegistryEntry } from "./registry/types";

/** Whether a provider's Fast lane is switched off. */
export function fastSwitchOff(
  provider: Pick<OcxProviderConfig, "fastEnabled">,
  entry: Pick<ProviderRegistryEntry, "fastOptIn"> | undefined,
): boolean {
  if (provider.fastEnabled === false) return true;
  if (provider.fastEnabled === true) return false;
  return entry?.fastOptIn === true;
}

type FastProviderDestination = Pick<OcxProviderConfig, "adapter" | "baseUrl" | "authMode">;

/** Fast opt-ins follow renamed key presets only when the known destination still matches. */
export function providerFastOptInEntry(providerName: string | undefined, provider: FastProviderDestination): ProviderRegistryEntry | undefined {
  let entry = (providerName && getProviderRegistryEntry(providerName)) || registryEntryForProviderDestination(provider);
  if (!entry && provider.adapter === "anthropic" && (provider.authMode === undefined || provider.authMode === "key")) {
    try {
      const url = new URL(provider.baseUrl);
      if (url.origin === "https://api.anthropic.com" && !url.username && !url.password && !url.search && !url.hash
        && /^\/v1(?:\/messages)?\/*$/i.test(url.pathname)) {
        entry = getProviderRegistryEntry("anthropic-apikey");
      }
    } catch { /* Invalid URLs cannot inherit destination capabilities. */ }
  }
  return entry?.fastOptIn === true ? entry : undefined;
}

/** `fastSwitchOff` with the registry's billing opt-in for the configured destination. */
export function providerFastSwitchOff(
  providerName: string | undefined,
  provider: FastProviderDestination & Pick<OcxProviderConfig, "fastEnabled">,
): boolean {
  return fastSwitchOff(provider, providerFastOptInEntry(providerName, provider));
}
