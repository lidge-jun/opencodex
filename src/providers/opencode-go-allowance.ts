import { registryEntryForProviderDestination } from "./registry";
import { registryModelIdKeys } from "./registry/model-ids";
import { resolveModelAlias } from "./default-aliases";
import { OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS } from "../types/opencode-go";
import type { OcxConfig, OcxProviderConfig } from "../types";

type OpenCodeGoAllowanceProvider = Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode" | "modelAliases" | "defaultAliases" | "aliasTemplate" | "alias" | "models" | "defaultModel">>;

function knownGoModelIds(provider: OpenCodeGoAllowanceProvider): string[] {
  const ids = new Set<string>();
  if (typeof provider.defaultModel === "string" && provider.defaultModel.trim()) ids.add(provider.defaultModel.trim());
  for (const id of provider.models ?? []) if (typeof id === "string" && id.trim()) ids.add(id.trim());
  const entry = registryEntryForProviderDestination(provider);
  if (entry) for (const id of registryModelIdKeys(entry)) ids.add(id);
  return [...ids];
}

/** Strip only this provider's own namespace from an unresolved selector. A resolved native id keeps a vendor segment. */
function exemptionModelId(model: string, alreadyResolved: boolean, provider: OpenCodeGoAllowanceProvider, providerName?: string): string {
  const trimmed = model.trim();
  if (!trimmed || alreadyResolved) return trimmed;
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return trimmed;
  const prefix = trimmed.slice(0, slash).trim().toLowerCase();
  const namespaces = [providerName, provider.alias, registryEntryForProviderDestination(provider)?.id]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map(value => value.trim().toLowerCase());
  return namespaces.includes(prefix) ? trimmed.slice(slash + 1).trim() : trimmed;
}

/** A configured or registry-named id is the model itself, not an alias that happens to spell it. */
function isKnownNativeGoModel(provider: OpenCodeGoAllowanceProvider, model: string): boolean {
  const bare = model.trim().toLowerCase();
  if (!bare) return false;
  const configured = [provider.defaultModel, ...(provider.models ?? [])];
  if (configured.some(id => typeof id === "string" && id.trim().toLowerCase() === bare)) return true;
  const entry = registryEntryForProviderDestination(provider);
  return !!entry && registryModelIdKeys(entry).some(id => id.toLowerCase() === bare);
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
  if (registryEntryForProviderDestination(provider)?.id !== "opencode-go") return false;
  const selected = exemptionModelId(model, alreadyResolved, provider, providerName);
  const resolved = !alreadyResolved && config && providerName && !isKnownNativeGoModel(provider, selected)
    ? resolveModelAlias(config, provider as OcxProviderConfig, knownGoModelIds(provider), selected, providerName) ?? selected
    : selected;
  return OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS.has(resolved.trim().toLowerCase());
}
