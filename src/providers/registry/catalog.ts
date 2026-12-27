import type { OcxProviderConfig } from "../../types";
import type { ProviderRegistryEntry } from "./types";
import registryText from "../../../data/providers/registry.v1.json" with { type: "text" };
import { loadProviderRegistry, type ProviderCapabilityError } from "./load";

export const catalog = loadProviderRegistry(JSON.parse(String(registryText)));
export const PROVIDER_REGISTRY_SHA256 = Bun.SHA256.hash(String(registryText), "hex");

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
function orderedDestination(
  provider: Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>,
): ProviderRegistryEntry | undefined {
  if (typeof provider.baseUrl !== "string" || !provider.baseUrl) return undefined;
  if (provider.authMode !== undefined && provider.authMode !== "key") return undefined;
  const endpoint = normalizedProviderEndpoint(provider.baseUrl);
  const eligible = (entry: ProviderRegistryEntry): boolean =>
    entry.authKind === "key"
    && !entry.allowBaseUrlOverride
    && !/\{[^}]*\}/.test(entry.baseUrl);
  const direct = catalog.ordered.find(entry =>
    eligible(entry)
    && entry.adapter === provider.adapter
    && normalizedProviderEndpoint(entry.baseUrl) === endpoint);
  if (direct) return direct;
  // A row that moved keeps answering for the address it used to occupy, so an existing
  // custom provider written against the old endpoint does not silently lose its metadata.
  return catalog.ordered.find(entry =>
    eligible(entry)
    && (entry.destinationAliases ?? []).some(alias =>
      alias.adapter === provider.adapter
      && normalizedProviderEndpoint(alias.baseUrl) === endpoint));
}

type Destination = Parameters<typeof orderedDestination>[0];

export function registryEntryForProviderDestination(provider: Destination): ProviderRegistryEntry | undefined {
  const entry = orderedDestination(provider);
  return entry && !catalog.unavailable.has(entry.id) ? entry : undefined;
}

// Reserve selectors even when no config exists. A newer row must never become
// a custom route, or pass its qualified selector to the configured default.
export const unavailableProviders: ReadonlyMap<string, ProviderCapabilityError> = catalog.unavailable;
const selectors = new Map<string, ProviderCapabilityError>();
for (const row of catalog.ordered) {
  const error = catalog.unavailable.get(row.id);
  if (!error) continue;
  selectors.set(row.id.toLowerCase(), error);
  if (row.alias) selectors.set(row.alias.toLowerCase(), error);
}

export function providerCapabilityError(name: string, provider?: Destination) {
  if (!selectors.size) return;
  const named = selectors.get(name.toLowerCase());
  if (named || !provider) return named;
  // The explicit supported sibling wins when several presets share one URL.
  // Otherwise match before filtering, including historical aliases. A pending
  // regional migration can still have the old name and a new choice of URL.
  const endpoint = typeof provider.baseUrl === "string" && normalizedProviderEndpoint(provider.baseUrl);
  if (!endpoint) return;
  const own = catalog.entries.find(row => row.id === name);
  if (own?.adapter === provider.adapter && normalizedProviderEndpoint(own.baseUrl) === endpoint) return;
  // Availability is stricter than metadata inheritance. A renamed key row
  // can belong to a fixed OAuth preset with an explicit key override. If a
  // wire changed, a later supported sibling cannot identify the old row.
  if (provider.authMode === undefined || provider.authMode === "key") {
    for (const row of catalog.ordered) {
      const error = catalog.unavailable.get(row.id);
      if (!error || row.allowBaseUrlOverride || /\{[^}]*\}/.test(row.baseUrl)) continue;
      if (row.authKind !== "key" && !(row.authKind === "oauth" && row.allowKeyAuthOverride)) continue;
      if (row.adapter !== provider.adapter && !error.missing.startsWith("adapter.")) continue;
      if (normalizedProviderEndpoint(row.baseUrl) === endpoint) return error;
    }
  }
  const match = orderedDestination(provider);
  if (match) return catalog.unavailable.get(match.id);
  const choice = catalog.ordered.find(row => row.adapter === provider.adapter &&
    row.baseUrlChoices?.some(item => item.baseUrl && normalizedProviderEndpoint(item.baseUrl) === endpoint));
  if (choice) return catalog.unavailable.get(choice.id);
}

export function assertProviderAvailable(name: string, provider?: Destination): void {
  const error = providerCapabilityError(name, provider);
  if (error) throw error;
}
