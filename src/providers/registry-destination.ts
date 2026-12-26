/**
 * Assembled provider registry and destination matching. The table is validated as it is built.
 * `src/providers/registry.ts` re-exports these names and keeps the per-model resolvers that sit
 * on top of them.
 */
import type { OcxProviderConfig } from "../types";
import { anthropicInstanceRowShapeMatches } from "./anthropic-instance-id";
import { fastWireDeclarationError } from "./fastwire";
import { PROVIDER_REGISTRY_CORE } from "./registry/entries-core";
import { PROVIDER_REGISTRY_EXTENDED } from "./registry/entries-extended";
import type { ProviderRegistryEntry } from "./registry/types";

export const PROVIDER_REGISTRY: readonly ProviderRegistryEntry[] = [
  ...PROVIDER_REGISTRY_CORE,
  ...PROVIDER_REGISTRY_EXTENDED,
];

export function providerRegistryFastWireError(
  entry: Pick<ProviderRegistryEntry, "fastWire" | "supportsServiceTier" | "modelSupportsServiceTier">,
): string | null {
  return fastWireDeclarationError(entry);
}

for (const entry of PROVIDER_REGISTRY) {
  const error = providerRegistryFastWireError(entry);
  if (error) throw new TypeError(`Invalid provider registry entry ${entry.id}: ${error}`);
}

export function getProviderRegistryEntry(id: string): ProviderRegistryEntry | undefined {
  return PROVIDER_REGISTRY.find(entry => entry.id === id);
}

export function normalizedProviderEndpoint(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

/**
 * Whether registry transport defaults own this configured row.
 *
 * OAuth/forward providers stay pinned because their credentials must never be sent to an
 * arbitrary same-named host. Existing key presets keep their historical pinning behavior; a new
 * preset can opt into collision preservation, in which case its fixed endpoint owns only rows
 * that still match that destination.
 */
export function providerMatchesRegistryTransport(
  id: string,
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode" | "anthropicOAuthInstance">>,
): boolean {
  const entry = getProviderRegistryEntry(id);
  if (!entry) return false;
  if (id === "anthropic2") return entry.authKind === "oauth" && entry.oauthId === id && entry.oauthFamily === "anthropic" && anthropicInstanceRowShapeMatches(id, provider);
  if (entry.authKind !== "key" || entry.preserveCustomDestination !== true) return true;
  // The opt-in is intentionally limited to fixed key destinations. Fail closed if a future
  // registry edit combines it with an override/template despite the registry parity tests.
  if (entry.allowBaseUrlOverride || /\{[^}]*\}/.test(entry.baseUrl)) return false;
  if (typeof provider.baseUrl !== "string") return false;
  if (provider.adapter !== entry.adapter) return false;
  if (provider.authMode !== undefined && provider.authMode !== "key") return false;
  return normalizedProviderEndpoint(provider.baseUrl) === normalizedProviderEndpoint(entry.baseUrl);
}

/**
 * Resolve the registry entry a configured provider actually points at, by TRANSPORT
 * rather than by name.
 *
 * `providerMatchesRegistryTransport` answers "does the row named X still point at X's
 * documented destination", which is the right question for routing but the wrong one
 * for user-facing metadata: the GUI lets a preset be saved under any name, and a
 * renamed row would silently lose a usage restriction it still needs to display.
 *
 * Only fixed key destinations are matched. Entries with an overridable or templated
 * base URL are skipped, because their configured URL cannot identify one vendor route.
 */
export function registryEntryForProviderDestination(
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>,
): ProviderRegistryEntry | undefined {
  if (typeof provider.baseUrl !== "string" || !provider.baseUrl) return undefined;
  if (provider.authMode !== undefined && provider.authMode !== "key") return undefined;
  const endpoint = normalizedProviderEndpoint(provider.baseUrl);
  const eligible = (entry: ProviderRegistryEntry): boolean =>
    entry.authKind === "key"
    && !entry.allowBaseUrlOverride
    && !/\{[^}]*\}/.test(entry.baseUrl);
  const direct = PROVIDER_REGISTRY.find(entry =>
    eligible(entry)
    && entry.adapter === provider.adapter
    && normalizedProviderEndpoint(entry.baseUrl) === endpoint);
  if (direct) return direct;
  // A row that moved keeps answering for the address it used to occupy, so an existing
  // custom provider written against the old endpoint does not silently lose its metadata.
  return PROVIDER_REGISTRY.find(entry =>
    eligible(entry)
    && (entry.destinationAliases ?? []).some(alias =>
      alias.adapter === provider.adapter
      && normalizedProviderEndpoint(alias.baseUrl) === endpoint));
}
