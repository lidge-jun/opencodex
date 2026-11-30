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

/**
 * Follows routed capacity across runtime ticks and refreshes usage streams only on a real change.
 * `period` names the current routed activation (its generation), or null outside routed mode.
 * Each activation starts from a fresh baseline, even when the mode changed between two ticks, and
 * a failed probe or one that finished under another activation is not a capacity change.
 */
export function createRoutedCapacityWatch(read: () => Promise<boolean>, refresh: () => Promise<unknown>,
  period: () => number | null, intervalMs = 30000) {
  let lastCheck = 0, last: boolean | null = null, lastPeriod: number | null = null;
  return async (now: number) => {
    const current = period();
    if (current !== lastPeriod) { lastPeriod = current; last = null; lastCheck = 0; }
    if (current === null || now - lastCheck < intervalMs) return;
    lastCheck = now;
    const capacity = await read().catch(() => null);
    if (capacity === null || period() !== current) return;
    if (last !== null && capacity !== last) await refresh();
    last = capacity;
  };
}
