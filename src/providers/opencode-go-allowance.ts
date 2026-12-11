import { registryEntryForProviderDestination } from "./registry";
import { OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS } from "../types/opencode-go";
import type { OcxProviderConfig } from "../types";

type OpenCodeGoAllowanceProvider = Pick<OcxProviderConfig, "baseUrl" | "adapter"> & Partial<Pick<OcxProviderConfig, "authMode">>;

/** A Go chat model that stays usable after the shared subscription windows are spent. */
export function openCodeGoSkipsSharedAllowance(provider: OpenCodeGoAllowanceProvider | undefined, model: string | undefined): boolean {
  if (!provider || !model) return false;
  if (registryEntryForProviderDestination(provider)?.id !== "opencode-go") return false;
  const bare = model.trim().split("/").pop()?.trim().toLowerCase();
  return bare !== undefined && OPENCODE_GO_SHARED_ALLOWANCE_EXEMPT_MODELS.has(bare);
}
