import { getProviderRegistryEntry, providerMatchesRegistryTransport } from "./registry";
import type { OcxConfig } from "../types";

export const ZAI_PROVIDER_ID = "zai";
export const ZAI_RESPONSES_DEFAULT_VERSION = 1;

/** Persist the Responses destination the router already applies to the `zai` row. */
export function migrateZaiResponsesDefault(config: OcxConfig): boolean {
  const provider = config.providers[ZAI_PROVIDER_ID];
  if (!provider || (provider.zaiResponsesDefaultVersion ?? 0) >= ZAI_RESPONSES_DEFAULT_VERSION) return false;
  const entry = getProviderRegistryEntry(ZAI_PROVIDER_ID);
  if (!entry) return false;
  // Fail closed if a later registry edit makes this destination operator-owned: only a fixed,
  // non-templated endpoint is canonicalized at request time, so only that one may be persisted.
  if (entry.allowBaseUrlOverride || /\{[^}]*\}/.test(entry.baseUrl)) return false;
  if (!providerMatchesRegistryTransport(ZAI_PROVIDER_ID, provider)) return false;
  config.providers = {
    ...config.providers,
    [ZAI_PROVIDER_ID]: {
      ...provider,
      adapter: entry.adapter,
      baseUrl: entry.baseUrl,
      zaiResponsesDefaultVersion: ZAI_RESPONSES_DEFAULT_VERSION,
    },
  };
  return true;
}
