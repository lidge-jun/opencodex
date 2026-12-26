/**
 * Synthetic quota probe.
 *
 * vendor-probes-key.ts re-exports it and still chooses the probe.
 */
import { REQUEST_TIMEOUT_MS, asRecord, normalizePercent, normalizeResetAt, readQuotaJson, toFiniteNumber } from "../quota-wire";
import { TERMINAL_QUOTA_FAILURE, keyReport, type ProviderQuotaProbeResult } from "./report-cache";
import type { ProviderQuota, ProviderQuotaWindow } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import { quotaFetch, SYNTHETIC_BASE_URL, isCanonicalSyntheticBaseUrl } from "./vendor-probes-shared";

/** A Synthetic `{ limit, requests, renewsAt }` counter as a window, or null without a usable limit and count. */
function syntheticCounterWindow(label: string, value: unknown): ProviderQuotaWindow | null {
  const counter = asRecord(value);
  const limit = toFiniteNumber(counter?.limit);
  const requests = toFiniteNumber(counter?.requests);
  if (limit === undefined || limit <= 0 || requests === undefined || requests < 0) return null;
  const resetAt = normalizeResetAt(counter?.renewsAt);
  return { label, percent: Math.min(100, (100 * requests) / limit), ...(resetAt !== undefined ? { resetAt } : {}) };
}

/**
 * Synthetic `GET /v2/quotas` — the known quota lanes (rolling 5-hour,
 * weekly token, search-hourly) mapped onto the quota windows.
 *
 * A newer body (#10126) reports `subscription` and `search.hourly` as counters and the weekly
 * plan limit as `planWeeklyLimit.percentRemaining`. How long a subscription window lasts is not
 * stated, so it keeps its own label. The weekly limit refills in steps: `nextRegenAt` is the next
 * step, not a reset, and is not reported as one.
 */
export async function fetchSyntheticQuota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  if (!isCanonicalSyntheticBaseUrl(config.baseUrl)) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const response = await quotaFetch(provider, config, `${SYNTHETIC_BASE_URL}/quotas`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    return response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
      ? TERMINAL_QUOTA_FAILURE
      : null;
  }
  const body = asRecord(await readQuotaJson(response));
  const data = asRecord(body?.data) ?? body;
  const quota: ProviderQuota = { updatedAt: Date.now() };
  let windows = 0;
  const percentAt = (key: string): number | undefined => {
    const value = normalizePercent(data?.[key]);
    if (value !== undefined) return value;
    const nested = asRecord(data?.quota) ?? asRecord(data?.quotas);
    return nested ? normalizePercent(nested[key]) : undefined;
  };
  const fiveHour = percentAt("rollingFiveHourLimit");
  const weeklyRemaining = normalizePercent(asRecord(data?.planWeeklyLimit)?.percentRemaining);
  const weekly = percentAt("weeklyTokenLimit") ?? (weeklyRemaining !== undefined ? 100 - weeklyRemaining : undefined);
  if (fiveHour !== undefined) {
    quota.fiveHourPercent = fiveHour;
    windows += 1;
  }
  if (weekly !== undefined) {
    quota.weeklyPercent = weekly;
    windows += 1;
  }
  const subscription = syntheticCounterWindow("Subscription", data?.subscription);
  if (subscription) {
    quota.customWindows = [subscription];
    windows += 1;
  }
  const inferenceQuota = { ...quota }; // Taken before search.hourly, which does not constrain model inference.
  const search = asRecord(data?.search);
  const searchPercent = normalizePercent(search?.hourly);
  const searchHourly = searchPercent !== undefined
    ? { label: "Search hourly", percent: searchPercent }
    : syntheticCounterWindow("Search hourly", search?.hourly);
  if (searchHourly) {
    quota.customWindows = [...(quota.customWindows ?? []), searchHourly];
    windows += 1;
  }
  return windows > 0
    ? keyReport(provider, "synthetic:quotas", quota, config, apiKey, inferenceQuota, { bindCredential: true })
    : null;
}
