import { createHash } from "node:crypto";
import { getRoutingCached } from "../codex/model-cache";
import { registryEntryForProviderDestination } from "./registry";
import { registryModelIdKeys } from "./registry/model-ids";
import { providerMatchesRegistryTransportWithStaticGuards } from "./static-model-discovery";
import { routedProviderConfig } from "./routed-config";
import type { ProviderRegistryEntry } from "./registry/types";
import { resolveModelAlias } from "./default-aliases";
import { OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS } from "../types/opencode-go";
import type { OcxConfig, OcxProviderConfig } from "../types";

type OpenCodeGoAllowanceProvider = Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "apiKey" | "authMode" | "modelAliases" | "defaultAliases" | "aliasTemplate" | "alias" | "models" | "defaultModel">>;

/** Match `knownModelIdsForProvider` for key-based OpenCode Go providers without importing `src/router.ts`. */
function knownGoModelIds(
  provider: OpenCodeGoAllowanceProvider,
  entry: ProviderRegistryEntry,
  config: Pick<OcxConfig, "customModels">,
  providerName: string,
): string[] {
  const ids = new Set<string>();
  for (const id of provider.models ?? []) if (typeof id === "string" && id.trim()) ids.add(id.trim());
  if (typeof provider.defaultModel === "string" && provider.defaultModel.trim()) ids.add(provider.defaultModel.trim());
  if (providerName === entry.id && providerMatchesRegistryTransportWithStaticGuards(providerName, provider as OcxProviderConfig)) {
    for (const id of entry.models ?? []) if (typeof id === "string" && id.trim()) ids.add(id.trim());
    for (const id of registryModelIdKeys(entry)) ids.add(id);
  }
  const cachedModels = getRoutingCached(providerName, () => {
    try {
      const key = routedProviderConfig(providerName, provider as OcxProviderConfig).apiKey;
      return key ? createHash("sha256").update(key).digest("hex") : undefined;
    } catch {
      return undefined;
    }
  });
  for (const cached of cachedModels ?? []) if (typeof cached.id === "string" && cached.id.trim()) ids.add(cached.id.trim());
  for (const custom of config.customModels ?? []) {
    if (custom.provider === providerName && typeof custom.modelId === "string" && custom.modelId.trim()) {
      ids.add(custom.modelId.trim());
    }
  }
  return [...ids];
}

/** A configured, cached, or registry-named id is the model itself, not an alias that happens to spell it. */
function isKnownNativeGoModel(knownIds: readonly string[], model: string): boolean {
  const bare = model.trim().toLowerCase();
  if (!bare) return false;
  return knownIds.some(id => id.toLowerCase() === bare);
}

/** A Go chat model that stays usable after the shared subscription windows are spent. */
export function openCodeGoSkipsSharedAllowance(
  provider: OpenCodeGoAllowanceProvider | undefined,
  model: string | undefined,
  config?: OcxConfig,
  providerName?: string,
  /** The caller already resolved aliases, as `route.modelId` has. */
  alreadyResolved = false,
): boolean {
  if (!provider || !model) return false;
  const entry = registryEntryForProviderDestination(provider);
  if (entry?.id !== "opencode-go") return false;
  // Target models are already provider-unqualified; never strip a nested prefix that routing keeps.
  const selected = model.trim();
  if (!selected) return false;
  let resolved = selected;
  if (!alreadyResolved && config && providerName) {
    const knownIds = knownGoModelIds(provider, entry, config, providerName);
    if (!isKnownNativeGoModel(knownIds, selected)) {
      resolved = resolveModelAlias(config, provider as OcxProviderConfig, knownIds, selected, providerName) ?? selected;
    }
  }
  return OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS.has(resolved.trim().toLowerCase());
}
