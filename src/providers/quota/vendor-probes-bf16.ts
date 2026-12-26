/**
 * bf16.ai quota probe.
 *
 * vendor-probes-key.ts re-exports it and still chooses the probe.
 */
import { QUOTA_JSON_READ_FAILURE, REQUEST_TIMEOUT_MS, asRecord, normalizePercent, readQuotaJson, toFiniteNumber } from "../quota-wire";
import { TERMINAL_QUOTA_FAILURE, keyReport, type ProviderQuotaProbeResult } from "./report-cache";
import { markDisplayOnlyQuota } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import { quotaFetch, BF16_ME_URL, isCanonicalBf16BaseUrl } from "./vendor-probes-shared";

/**
 * Parse bf16.ai `GET /v1/me` body: `{ balance: { available_usd }, concurrency?: { in_use, limit } }`.
 * Returns display-only custom windows for the USD balance and optional live concurrency usage.
 * A malformed reply returns null so the caller preserves the last-good row.
 */
export function parseBf16AccountMe(
  body: Record<string, unknown> | null,
): Array<{ label: string; percent: number }> | null {
  const balance = asRecord(body?.balance);
  const availableUsd = toFiniteNumber(balance?.available_usd);
  if (availableUsd === undefined || availableUsd < 0) return null;
  const windows: Array<{ label: string; percent: number }> = [
    { label: `USD balance ($${availableUsd.toFixed(2)})`, percent: 0 },
  ];
  const concurrency = asRecord(body?.concurrency);
  const inUse = toFiniteNumber(concurrency?.in_use);
  const limit = toFiniteNumber(concurrency?.limit);
  if (inUse !== undefined && Number.isSafeInteger(inUse) && inUse >= 0
    && limit !== undefined && Number.isSafeInteger(limit) && limit > 0) {
    const percent = normalizePercent((inUse / limit) * 100);
    if (percent !== undefined) {
      windows.push({ label: `Concurrency (${inUse}/${limit})`, percent });
    }
  }
  return windows;
}

/**
 * bf16.ai `GET /v1/me` — prepaid USD balance and active concurrency window for the configured key.
 * Non-retryable 4xx (except 408/429) clears the last-good row; transient failures keep it.
 */
export async function fetchBf16Quota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  // Never send a configured API key to a lookalike host or through a redirect.
  if (!isCanonicalBf16BaseUrl(config.baseUrl)) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const response = await quotaFetch(provider, config, BF16_ME_URL, {
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    return response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
      ? TERMINAL_QUOTA_FAILURE
      : null;
  }
  const raw = await readQuotaJson(response);
  if (raw === QUOTA_JSON_READ_FAILURE) return null;
  const windows = parseBf16AccountMe(asRecord(raw));
  if (!windows) return null;
  // Bind the reading to its key without supplying an inference quota.
  const quota = markDisplayOnlyQuota({ customWindows: windows, updatedAt: Date.now() });
  return keyReport(provider, "bf16:account-me", quota, config, apiKey, undefined, { bindCredential: true });
}
