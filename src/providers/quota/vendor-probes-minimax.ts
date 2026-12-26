/**
 * MiniMax quota probe.
 *
 * vendor-probes-key.ts re-exports it and still chooses the probe.
 */
import { QUOTA_JSON_READ_FAILURE, REQUEST_TIMEOUT_MS, asRecord, normalizePercent, normalizeResetAt, readQuotaJson, toFiniteNumber } from "../quota-wire";
import { TERMINAL_QUOTA_FAILURE, keyReport, report, type ProviderQuotaProbeResult } from "./report-cache";
import type { ProviderQuota } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import { normalizedBaseUrl } from "./canonical-code-base-url";
import { isCanonicalMinimaxBaseUrl, quotaFetch } from "./vendor-probes-shared";
const MINIMAX_REMAINS_PATH = "/v1/api/openplatform/coding_plan/remains";

export async function fetchMinimaxQuota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  if (!isCanonicalMinimaxBaseUrl(config.baseUrl)) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const cnHost = normalizedBaseUrl(config.baseUrl)?.startsWith("https://api.minimaxi.com");
  const canonicalHost = cnHost ? "https://api.minimaxi.com" : "https://api.minimax.io";
  const remainsUrl = `${canonicalHost}${MINIMAX_REMAINS_PATH}`;
  const response = await quotaFetch(provider, config, remainsUrl, {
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
  if (!body || asRecord(body.base_resp)?.status_code !== 0) return null;
  const rows = Array.isArray(body.model_remains) ? body.model_remains : [];
  const general = rows.map(asRecord).find(row => row?.model_name === "general");
  if (!general) return null;
  const customWindows: NonNullable<ProviderQuota["customWindows"]> = [];
  const fiveHourRemaining = toFiniteNumber(general.current_interval_remaining_percent);
  if (fiveHourRemaining !== undefined) {
    const percent = normalizePercent(100 - fiveHourRemaining);
    if (percent !== undefined) {
      const resetAt = normalizeResetAt(general.end_time);
      customWindows.push({ label: "Coding Plan 5-hour", percent, ...(resetAt ? { resetAt } : {}) });
    }
  }
  if (general.current_weekly_status === 1) {
    const weeklyRemaining = toFiniteNumber(general.current_weekly_remaining_percent);
    if (weeklyRemaining !== undefined) {
      const percent = normalizePercent(100 - weeklyRemaining);
      if (percent !== undefined) {
        const resetAt = normalizeResetAt(general.weekly_end_time);
        customWindows.push({ label: "Coding Plan weekly", percent, ...(resetAt ? { resetAt } : {}) });
      }
    }
  }
  if (customWindows.length === 0) return null;
  return report(provider, "minimax:token-plan-remains", {
    customWindows,
    updatedAt: Date.now(),
  });
}
