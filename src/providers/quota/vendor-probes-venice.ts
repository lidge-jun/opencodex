/**
 * Venice quota probe.
 *
 * vendor-probes-key.ts re-exports it and still chooses the probe.
 */
import { REQUEST_TIMEOUT_MS, asRecord, normalizePercent, readQuotaJson, toFiniteNumber } from "../quota-wire";
import { TERMINAL_QUOTA_FAILURE, report, type ProviderQuotaProbeResult } from "./report-cache";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import { VENICE_BASE_URL, isCanonicalVeniceBaseUrl, quotaFetch } from "./vendor-probes-shared";

/**
 * Venice `GET /api/v1/billing/balance` — DIEM (native credits) or USD balance.
 * Shows the remaining balance; epoch allocation progress when present.
 */
function veniceBalanceWindows(data: Record<string, unknown>): Array<{ label: string; percent: number }> | null {
  const balances = asRecord(data.balances);
  const diemBalance =
    toFiniteNumber(data.balance) ??
    toFiniteNumber(balances?.DIEM) ??
    toFiniteNumber(balances?.diem);
  const usdBalance =
    toFiniteNumber(data.balance_usd) ??
    toFiniteNumber(balances?.USD) ??
    toFiniteNumber(balances?.usd);
  if (diemBalance === undefined && usdBalance === undefined) return null;
  const epochUsed = toFiniteNumber(data.diem_epoch_used);
  const epochAllocated = toFiniteNumber(data.diem_epoch_allocated);
  let diemPercent = 0;
  if (epochAllocated !== undefined && epochAllocated > 0 && epochUsed !== undefined) {
    const normalized = normalizePercent((epochUsed / epochAllocated) * 100);
    if (normalized === undefined) return null;
    diemPercent = normalized;
  }
  const windows: Array<{ label: string; percent: number }> = [];
  if (diemBalance !== undefined) {
    windows.push({ label: `DIEM balance (${diemBalance.toFixed(2)})`, percent: diemPercent });
  }
  if (usdBalance !== undefined) {
    windows.push({ label: `USD balance ($${usdBalance.toFixed(2)})`, percent: 0 });
  }
  return windows;
}

/**
 * Venice `GET /billing/balance` (Admin key) with fallback to
 * `GET /api_keys/rate_limits` (Inference or Admin key).
 */
export async function fetchVeniceQuota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  if (!isCanonicalVeniceBaseUrl(config.baseUrl)) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const headers = { Accept: "application/json", Authorization: `Bearer ${apiKey}` };
  const billingResponse = await quotaFetch(provider, config, `${VENICE_BASE_URL}/billing/balance`, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
  if (billingResponse?.ok) {
    const body = asRecord(await readQuotaJson(billingResponse));
    const data = asRecord(body?.data) ?? body;
    const windows = data ? veniceBalanceWindows(data) : null;
    if (windows) {
      return report(provider, "venice:billing-balance", {
        customWindows: windows,
        updatedAt: Date.now(),
      });
    }
  }
  const rateLimitsResponse = await quotaFetch(provider, config, `${VENICE_BASE_URL}/api_keys/rate_limits`, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!rateLimitsResponse.ok) {
    return rateLimitsResponse.status >= 400 &&
      rateLimitsResponse.status < 500 &&
      rateLimitsResponse.status !== 408 &&
      rateLimitsResponse.status !== 429
      ? TERMINAL_QUOTA_FAILURE
      : null;
  }
  const rateLimitsBody = asRecord(await readQuotaJson(rateLimitsResponse));
  const rateLimitsData = asRecord(rateLimitsBody?.data) ?? rateLimitsBody;
  const rateLimitWindows = rateLimitsData ? veniceBalanceWindows(rateLimitsData) : null;
  if (!rateLimitWindows) return null;
  return report(provider, "venice:rate-limits", {
    customWindows: rateLimitWindows,
    updatedAt: Date.now(),
  });
}
