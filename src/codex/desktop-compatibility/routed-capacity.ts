import type { OcxConfig } from "../../types";
import { loadConfig } from "../../config";
import { cachedProviderQuotaIsExhausted } from "../../combos/resolve";
import { fetchProviderQuotaReports, providerApiKeyQuotaMode } from "../../providers/quota";
import { isBuiltInChatGptForwardProvider, type ProviderQuotaReport } from "../../providers/quota/report-cache";
import { routedProviderConfig } from "../../providers/routed-config";

/**
 * Whether a provider other than the native ChatGPT/Codex account can still serve a turn.
 * A report takes precedence. Key routes without a quota probe can still be selected;
 * the provider enforces its own billing and limits when the turn is sent.
 */
export function routedCapacityFromReports(config: Pick<OcxConfig, "providers">, reports: readonly ProviderQuotaReport[], now: number): boolean {
  return Object.entries(config.providers).some(([name, provider]) => {
    if (provider.disabled === true || isBuiltInChatGptForwardProvider(name, provider)) return false;
    const report = reports.find(report => report.provider === name);
    if (report) return !cachedProviderQuotaIsExhausted(report.quota, now);
    if ((provider.authMode ?? "key") !== "key" || !provider.apiKey?.trim()) return false;
    if (provider.apiKeyPool?.length && !provider.apiKeyPool.some(entry => entry.key === provider.apiKey && !entry.disabled)) return false;
    try {
      const route = routedProviderConfig(name, provider);
      const key = route.apiKey?.trim();
      return (route.authMode ?? "key") === "key" && !!key && key !== "N/A" && !key.startsWith("<")
        && providerApiKeyQuotaMode(name, route) === "unsupported";
    } catch { return false; }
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
