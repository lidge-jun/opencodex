import { registryEntryForProviderDestination } from "./registry";
import { registryModelIdKeys } from "./registry/model-ids";
import { resolveModelAlias } from "./default-aliases";
import { OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS } from "../types/opencode-go";
import type { OcxConfig, OcxProviderConfig } from "../types";

type OpenCodeGoAllowanceProvider = Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode" | "modelAliases" | "defaultAliases" | "aliasTemplate" | "alias" | "models" | "defaultModel">>;

function bareModelId(model: string): string {
  return model.trim().split("/").pop()?.trim().toLowerCase() ?? "";
}

/** A configured or registry-named id is the model itself, not an alias that happens to spell it. */
function isKnownNativeGoModel(provider: OpenCodeGoAllowanceProvider, model: string): boolean {
  const bare = bareModelId(model);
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
  const resolved = !alreadyResolved && config && providerName && !isKnownNativeGoModel(provider, model)
    ? resolveModelAlias(config, provider as OcxProviderConfig, [], model, providerName) ?? model
    : model;
  return OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS.has(bareModelId(resolved));
}
