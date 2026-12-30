/** Vercel AI Gateway `GET /v1/credits`: the paid balance and the optional token pass with its rolling window. */

import { providerEgressFetchInit, resolveProviderEgress } from "../../lib/provider-egress";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import type { ProviderQuota, ProviderQuotaWindow } from "../quota-types";
import { asRecord, normalizePercent, normalizeResetAt, readQuotaJson, REQUEST_TIMEOUT_MS, toFiniteNumber } from "../quota-wire";
import { report, TERMINAL_QUOTA_FAILURE, type ProviderQuotaProbeResult } from "./report-cache";

const VERCEL_AI_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

function isCanonicalVercelAiGatewayBaseUrl(baseUrl: string): boolean {
  return baseUrl.trim().replace(/\/+$/, "") === VERCEL_AI_GATEWAY_BASE_URL;
}

function usedPercent(used: number | undefined, limit: number | undefined): number | undefined {
  return used === undefined || limit === undefined || limit <= 0 ? undefined : normalizePercent((used / limit) * 100);
}

function rollingWindow(value: unknown): { percent: number; resetAt?: number; durationMs?: number; limit: number } | null {
  const window = asRecord(value);
  const limit = toFiniteNumber(window?.limit);
  const percent = usedPercent(toFiniteNumber(window?.used), limit);
  if (!window || limit === undefined || percent === undefined) return null;
  const resetAt = normalizeResetAt(window.resets_at);
  const startedAt = normalizeResetAt(window.started_at);
  const durationMs = resetAt !== undefined && startedAt !== undefined ? resetAt - startedAt : undefined;
  return { percent, limit, ...(resetAt !== undefined ? { resetAt } : {}), ...(durationMs !== undefined ? { durationMs } : {}) };
}

/** Maps a `/v1/credits` body to display rows, or null when it carries no usable value. */
function parseVercelAiGatewayCredits(body: Record<string, unknown>): ProviderQuota | null {
  const quota: ProviderQuota = { updatedAt: Date.now() };
  const customWindows: ProviderQuotaWindow[] = [];
  const pass = asRecord(body.token_pass);
  const granted = toFiniteNumber(pass?.granted);
  const remaining = toFiniteNumber(pass?.remaining);
  const passPercent = usedPercent(granted !== undefined && remaining !== undefined ? granted - remaining : undefined, granted);
  if (pass && passPercent !== undefined) {
    quota.monthlyPercent = passPercent;
    const resetAt = normalizeResetAt(pass.resets_at);
    if (resetAt !== undefined) quota.monthlyResetAt = resetAt;
  }
  const rolling = rollingWindow(pass?.window);
  if (rolling && rolling.durationMs === FIVE_HOURS_MS) {
    quota.fiveHourPercent = rolling.percent;
    if (rolling.resetAt !== undefined) quota.fiveHourResetAt = rolling.resetAt;
  } else if (rolling) {
    customWindows.push({ label: `Token pass window ($${rolling.limit.toFixed(2)})`, percent: rolling.percent, ...(rolling.resetAt !== undefined ? { resetAt: rolling.resetAt } : {}) });
  }
  const balance = toFiniteNumber(body.balance);
  if (balance !== undefined && balance > 0) customWindows.push({ label: `Credit balance ($${balance.toFixed(2)})`, percent: 0 });
  if (customWindows.length) quota.customWindows = customWindows;
  return Object.keys(quota).length > 1 ? quota : null;
}

export async function fetchVercelAiGatewayQuota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  if (!isCanonicalVercelAiGatewayBaseUrl(config.baseUrl)) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const url = `${VERCEL_AI_GATEWAY_BASE_URL}/credits`;
  const egress = resolveProviderEgress({ providerName: provider, provider: config, url });
  const response = await configuredOutboundFetch(url, {
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...providerEgressFetchInit(egress),
  });
  if (!response.ok) {
    return response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
      ? TERMINAL_QUOTA_FAILURE
      : null;
  }
  const body = asRecord(await readQuotaJson(response));
  const quota = body ? parseVercelAiGatewayCredits(body) : null;
  // Paid balance can keep serving after the pass runs out, so these rows never drive routing.
  return quota ? report(provider, "vercel-ai-gateway:credits", quota) : null;
}
