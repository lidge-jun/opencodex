import type { OcxConfig } from "../../types";
import { loadConfig } from "../../config";
import { hasOwnProvider } from "../../config/provider-name";
import { cachedProviderQuotaIsExhausted } from "../../combos/resolve";
import { fetchProviderQuotaReports } from "../../providers/quota";
import { isBuiltInChatGptForwardProvider, type ProviderQuotaReport } from "../../providers/quota/report-cache";

/**
 * Whether a provider other than the native ChatGPT/Codex account can still serve a turn.
 * Only a configured, enabled provider with a report that is not exhausted counts; a provider
 * without quota evidence is unknown and never unlocks the Desktop composer.
 */
export function routedCapacityFromReports(config: Pick<OcxConfig, "providers">, reports: readonly ProviderQuotaReport[], now: number): boolean {
  return reports.some(report => {
    if (!hasOwnProvider(config.providers, report.provider)) return false;
    const provider = config.providers[report.provider]!;
    return provider.disabled !== true
      && !isBuiltInChatGptForwardProvider(report.provider, provider)
      && !cachedProviderQuotaIsExhausted(report.quota, now);
  });
}

/** Reads the same provider quota reports as the dashboard (five-minute cache, upstream probe when stale). */
export async function hasRoutedProviderCapacity(): Promise<boolean> {
  const config = loadConfig();
  const { reports } = await fetchProviderQuotaReports(config);
  return routedCapacityFromReports(config, reports, Date.now());
}
