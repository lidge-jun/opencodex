import { registryEntryForProviderDestination } from "./registry";
import { resolveModelAlias } from "./default-aliases";
import { OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS } from "../types/opencode-go";
import type { OcxConfig, OcxProviderConfig } from "../types";

type OpenCodeGoAllowanceProvider = Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode" | "modelAliases" | "defaultAliases" | "aliasTemplate" | "alias">>;

/** A Go chat model that stays usable after the shared subscription windows are spent. */
export function openCodeGoSkipsSharedAllowance(
  provider: OpenCodeGoAllowanceProvider | undefined,
  model: string | undefined,
  config?: OcxConfig,
  providerName?: string,
): boolean {
  if (!provider || !model) return false;
  if (registryEntryForProviderDestination(provider)?.id !== "opencode-go") return false;
  const resolved = config && providerName
    ? resolveModelAlias(config, provider as OcxProviderConfig, [], model, providerName) ?? model
    : model;
  const bare = resolved.trim().split("/").pop()?.trim().toLowerCase();
  return bare !== undefined && OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS.has(bare);
}
