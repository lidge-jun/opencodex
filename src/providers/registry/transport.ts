import type { OcxProviderConfig } from "../../types";
import { anthropicInstanceRowShapeMatches } from "../anthropic-instance-id";
import type { ProviderRegistryEntry } from "./types";

type Transport = Pick<OcxProviderConfig, "baseUrl" | "adapter">
  & Partial<Pick<OcxProviderConfig, "authMode" | "anthropicOAuthInstance">>;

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

export function exactRegistryTransportMatch(
  entry: ProviderRegistryEntry,
  provider: Transport,
  options: { allowLegacyMimoLocal?: boolean } = {},
): boolean {
  if (entry.allowBaseUrlOverride || /\{[^}]*\}/.test(entry.baseUrl)) return false;
  if (typeof provider.baseUrl !== "string" || provider.adapter !== entry.adapter) return false;
  const legacyMimoLocal = options.allowLegacyMimoLocal === true
    && entry.id === "mimo-free"
    && provider.authMode === "local";
  if (provider.authMode !== undefined && provider.authMode !== "key" && !legacyMimoLocal) return false;
  return normalizedProviderEndpoint(provider.baseUrl) === normalizedProviderEndpoint(entry.baseUrl);
}

/**
 * Whether registry transport defaults own this configured row.
 *
 * OAuth/forward providers stay pinned because their credentials must never be sent to an
 * arbitrary same-named host. Existing key presets keep their historical pinning behavior; a new
 * preset can opt into collision preservation, in which case its fixed endpoint owns only rows
 * that still match that destination.
 */
export function registryOwnsTransport(entry: ProviderRegistryEntry, provider: Transport): boolean {
  if (entry.id === "anthropic2") {
    return entry.authKind === "oauth" && entry.oauthId === entry.id && entry.oauthFamily === "anthropic"
      && anthropicInstanceRowShapeMatches(entry.id, provider);
  }
  return entry.authKind !== "key" || entry.preserveCustomDestination !== true
    || exactRegistryTransportMatch(entry, provider);
}

/** MiMo Free predates the preserveCustomDestination flag and accepts legacy local auth. */
export function registryOwnsRoutedTransport(entry: ProviderRegistryEntry, provider: Transport): boolean {
  return entry.id === "mimo-free"
    ? exactRegistryTransportMatch(entry, provider, { allowLegacyMimoLocal: true })
    : registryOwnsTransport(entry, provider);
}
