import { hasOwnProvider } from "../config/provider-name";
import type { OcxProviderConfig } from "../types";
import { PROVIDER_REGISTRY } from "./registry";

/**
 * Resolve a provider selector to its configured provider name: an exact configured key, then a
 * configured `alias` (operator override always wins), then a built-in registry alias for a provider
 * without an explicit alias that no other provider name or alias claims. Returns undefined when
 * nothing matches and throws when an alias is ambiguous. Model routing and Combo targets share it,
 * so a target written with a provider alias resolves exactly as a request for the same selector.
 */
export function resolveProviderSelectorName(
  providers: Record<string, OcxProviderConfig>,
  requestedProvider: string,
): string | undefined {
  if (hasOwnProvider(providers, requestedProvider)) return requestedProvider;
  const requestedLower = requestedProvider.toLowerCase();
  const configuredMatches = Object.entries(providers).filter(([, provider]) =>
    typeof provider.alias === "string" && provider.alias.trim().toLowerCase() === requestedLower,
  );
  if (configuredMatches.length === 1) return configuredMatches[0]![0];
  if (configuredMatches.length > 1) {
    throw new Error("provider alias '" + requestedProvider + "' is ambiguous: " + configuredMatches.map(([n]) => n).sort().join(", "));
  }
  const registryMatches = Object.entries(providers).filter(([name, provider]) => {
    if (provider.alias !== undefined) return false;
    const regAlias = PROVIDER_REGISTRY.find(e => e.id === name)?.alias;
    if (!regAlias || regAlias.toLowerCase() !== requestedLower) return false;
    const claimedByOther = Object.entries(providers).some(([otherName, p]) =>
      otherName !== name && (
        otherName.toLowerCase() === requestedLower
        || (typeof p.alias === "string" && p.alias.trim().toLowerCase() === requestedLower)
      )
    );
    return !claimedByOther;
  });
  if (registryMatches.length === 1) return registryMatches[0]![0];
  if (registryMatches.length > 1) {
    throw new Error("provider alias '" + requestedProvider + "' is ambiguous across registry fallbacks: " + registryMatches.map(([n]) => n).sort().join(", "));
  }
  return undefined;
}
