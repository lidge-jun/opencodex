import type { OcxConfig } from "../../types";
import { loadConfig } from "../../config";
import { cachedProviderQuotaIsExhausted } from "../../combos/resolve";
import { fetchProviderQuotaReports, providerApiKeyQuotaMode } from "../../providers/quota";
import { isBuiltInChatGptForwardProvider, type ProviderQuotaReport } from "../../providers/quota/report-cache";
import { isDisplayOnlyQuota } from "../../providers/quota-types";
import { registryEntryForProviderDestination } from "../../providers/registry";
import { routedProviderConfig } from "../../providers/routed-config";

export function routedCapacityFromReports(config: Pick<OcxConfig, "providers">, reports: readonly ProviderQuotaReport[], now: number): boolean {
  return Object.entries(config.providers).some(([name, provider]) => {
    if (provider.disabled === true || isBuiltInChatGptForwardProvider(name, provider)) return false;
    const report = reports.find(report => report.provider === name);
    const vercelCredits = report?.source === "vercel-ai-gateway:credits" && isDisplayOnlyQuota(report.quota);
    if (report && !vercelCredits) return !cachedProviderQuotaIsExhausted(report.quota, now);
    if ((provider.authMode ?? "key") !== "key" || !provider.apiKey?.trim()) return false;
    if (provider.apiKeyPool?.length && !provider.apiKeyPool.some(entry => entry.key === provider.apiKey && !entry.disabled)) return false;
    try {
      const route = routedProviderConfig(name, provider);
      const key = route.apiKey?.trim();
      return (route.authMode ?? "key") === "key" && !!key && key !== "N/A" && !key.startsWith("<")
        && (registryEntryForProviderDestination(route)?.id === "vercel-ai-gateway"
          || providerApiKeyQuotaMode(name, route) === "unsupported");
    } catch { return false; }
  });
}

/** Reads the same provider quota reports as the dashboard (five-minute cache, upstream probe when stale). */
export async function hasRoutedProviderCapacity(): Promise<boolean> {
  const config = loadConfig();
  const { reports } = await fetchProviderQuotaReports(config);
  return routedCapacityFromReports(config, reports, Date.now());
}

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
