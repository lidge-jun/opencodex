import type { CodexAccountMode, OcxProviderConfig } from "../types";
import { fastWireDeclarationError } from "./fastwire";
import type {
  InboundWire,
  ProviderRegistryEntry,
  ResponsesTerminalRepairPolicy,
} from "./registry/types";
import { registryOwnsTransport } from "./registry/transport";
import { catalog } from "./registry/catalog";
export { normalizedProviderEndpoint } from "./registry/transport";
export { registryEntryForProviderDestination, providerCapabilityError,
  assertProviderAvailable, unavailableProviders } from "./registry/catalog";
export { ProviderCapabilityError } from "./registry/load";
export { withoutRegistryStaticHeaderCopies } from "./registry-static-headers";
export type {
  ProviderAuthKind,
  MetadataModelIdNormalize,
  InboundWire,
  ModelWireDefault,
  ResponsesTerminalRepairPolicy,
  ProviderModelDiscoveryScalar,
  ProviderModelDiscoveryPredicate,
  ProviderModelDiscoveryFilter,
  ProviderModelDiscoverySpec,
  ProviderRegistryEntry,
  ProviderConfigSeed,
} from "./registry/types";

export { PROVIDER_REGISTRY_SHA256 } from "./registry/catalog";
export const PROVIDER_REGISTRY: readonly ProviderRegistryEntry[] = catalog.entries;

export function providerRegistryFastWireError(
  entry: Pick<ProviderRegistryEntry, "fastWire" | "supportsServiceTier" | "modelSupportsServiceTier">,
): string | null {
  return fastWireDeclarationError(entry);
}

for (const entry of catalog.ordered) {
  const error = providerRegistryFastWireError(entry);
  if (error) throw new TypeError(`Invalid provider registry entry ${entry.id}: ${error}`);
}

export function getProviderRegistryEntry(id: string): ProviderRegistryEntry | undefined {
  return PROVIDER_REGISTRY.find(entry => entry.id === id);
}

/** Merge a registry row's `staticHeaders` beneath a provider's own headers. */
export function mergeRegistryStaticHeaders(
  staticHeaders: Record<string, string> | undefined,
  userHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!staticHeaders) return userHeaders;
  if (!userHeaders) return { ...staticHeaders };
  const claimed = new Set(Object.keys(userHeaders).map(name => name.toLowerCase()));
  const merged: Record<string, string> = { ...userHeaders };
  for (const [name, value] of Object.entries(staticHeaders)) {
    if (!claimed.has(name.toLowerCase())) merged[name] = value;
  }
  return merged;
}

/** Whether this registry row's per-model service-tier evidence applies to one configured target. */
export function registryModelServiceTierCapabilityApplies(
  entry: Pick<ProviderRegistryEntry, "modelServiceTierCapabilityBaseUrlGuard">,
  provider: Pick<OcxProviderConfig, "baseUrl">,
): boolean {
  const guard = entry.modelServiceTierCapabilityBaseUrlGuard;
  return guard === undefined || guard(provider.baseUrl);
}

export function providerMatchesRegistryTransport(
  id: string,
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode" | "anthropicOAuthInstance">>,
): boolean {
  const entry = getProviderRegistryEntry(id);
  return entry !== undefined && registryOwnsTransport(entry, provider);
}

/** Resolve a registry-only default for a mixed-wire provider. */
export function providerModelWireDefault(
  id: string,
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>,
  modelId: string,
  allowedWires: ReadonlySet<string>,
  inbound: InboundWire,
): string | undefined {
  if (!allowedWires.has(provider.adapter)) return undefined;
  const entry = getProviderRegistryEntry(id);
  if (!entry?.modelWireDefaults || !providerMatchesRegistryTransport(id, provider)) return undefined;
  const declared = entry.modelWireDefaults[modelId.trim().toLowerCase()];
  if (declared === undefined) return undefined;
  // A bare string applies to every inbound/auth mode; the object form may narrow either.
  if (typeof declared !== "string") {
    if (!declared.inbound.includes(inbound)) return undefined;
    const authMode = provider.authMode ?? entry.authKind;
    if (declared.authModes && !declared.authModes.includes(authMode)) return undefined;
  }
  const wire = typeof declared === "string" ? declared : declared.wire;
  return wire !== undefined && allowedWires.has(wire) ? wire : undefined;
}

/** Resolve a registry-only upstream-streaming compatibility hint for Responses turns. */
export function providerModelResponsesUpstreamStreaming(
  id: string,
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>,
  modelId: string,
): boolean | undefined {
  const entry = getProviderRegistryEntry(id);
  if (!entry?.modelResponsesUpstreamStreaming || !providerMatchesRegistryTransport(id, provider)) return undefined;
  return entry.modelResponsesUpstreamStreaming[modelId.trim().toLowerCase()];
}

/** Resolve a registry-only terminal-repair policy for native Responses streams. */
export function providerModelResponsesTerminalRepair(
  id: string,
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>,
  modelId: string,
): ResponsesTerminalRepairPolicy | undefined {
  const entry = getProviderRegistryEntry(id);
  if (!entry?.modelResponsesTerminalRepair || !providerMatchesRegistryTransport(id, provider)) return undefined;
  const policy = entry.modelResponsesTerminalRepair[modelId.trim().toLowerCase()];
  const graceMs = Math.floor(policy?.graceMs ?? 0);
  if (!Number.isFinite(graceMs) || graceMs <= 0) return undefined;
  return { graceMs };
}

/** Effective Codex account mode for a provider. */
export function providerCodexAccountMode(id: string, provider?: OcxProviderConfig): CodexAccountMode | undefined {
  const registryMode = getProviderRegistryEntry(id)?.codexAccountMode;
  if (id !== "openai") return registryMode;
  const persisted = provider?.codexAccountMode;
  if (persisted === "pool" || persisted === "direct") return persisted;
  return registryMode ?? "pool";
}

/**
 * Effective Google wire mode for a provider: config value, else registry backfill (a saved
 * key-login config may omit `googleMode` — mirrors the router's backfill), else "ai-studio"
 * (the Generative Language API default). Null for non-google adapters.
 */
export function effectiveGoogleMode(
  providerId: string,
  prov: { adapter?: string; googleMode?: "ai-studio" | "vertex" | "cloud-code-assist" },
): "ai-studio" | "vertex" | "cloud-code-assist" | null {
  if (prov.adapter !== "google") return null;
  return prov.googleMode ?? getProviderRegistryEntry(providerId)?.googleMode ?? "ai-studio";
}
