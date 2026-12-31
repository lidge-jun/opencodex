/** Vercel AI Gateway `GET /v1/credits`: paid balance and optional Token Pass. */

import { providerEgressFetchInit, resolveProviderEgress } from "../../lib/provider-egress";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import type { OcxProviderConfig } from "../../types";
import { isProviderApiKeyPaused } from "../api-key-pause-state";
import { resolveProviderApiKey } from "../key-store";
import { markDisplayOnlyQuota, type ProviderQuota } from "../quota-types";
import { asRecord, normalizePercent, normalizeResetAt, readQuotaJson, REQUEST_TIMEOUT_MS, toFiniteNumber } from "../quota-wire";
import { AUTHORITATIVE_EMPTY_QUOTA, keyReport, TERMINAL_QUOTA_FAILURE, type ProviderQuotaProbeResult } from "./report-cache";

const VERCEL_AI_GATEWAY_ORIGIN = "https://ai-gateway.vercel.sh";
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WINDOW_SHARE_OF_GRANT = 0.2;

export function isCanonicalVercelAiGatewayBaseUrl(baseUrl: string): boolean {
  const origin = baseUrl.trim().match(/^(.*)\/v1\/?$/)?.[1].toLowerCase();
  return origin === VERCEL_AI_GATEWAY_ORIGIN || origin === `${VERCEL_AI_GATEWAY_ORIGIN}:443`;
}

function usdAmount(value: unknown): number | undefined {
  if (typeof value === "string" && !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return undefined;
  return toFiniteNumber(value);
}

function usedPercent(used: number | undefined, limit: number | undefined): number | undefined {
  return used === undefined || limit === undefined || limit <= 0 ? undefined : normalizePercent((used / limit) * 100);
}

function tokenPassWindow(value: unknown) {
  const window = asRecord(value);
  const limit = usdAmount(window?.limit);
  const percent = usedPercent(usdAmount(window?.used), limit);
  if (!window || limit === undefined || percent === undefined) return null;
  const resetAt = normalizeResetAt(window.resets_at);
  const startedAt = normalizeResetAt(window.started_at);
  const idle = window.started_at === null && window.resets_at === null;
  const fiveHour = idle || (resetAt !== undefined && startedAt !== undefined && resetAt - startedAt === FIVE_HOURS_MS);
  return { percent, limit, fiveHour, resetAt };
}

function parseVercelAiGatewayCredits(tokenPass: unknown, balance: number | undefined): ProviderQuota {
  const quota: ProviderQuota = { updatedAt: Date.now() };
  const pass = asRecord(tokenPass);
  const window = tokenPassWindow(pass?.window);
  const granted = pass?.granted === undefined && window?.fiveHour
    ? window.limit / WINDOW_SHARE_OF_GRANT
    : usdAmount(pass?.granted);
  const remaining = usdAmount(pass?.remaining);
  if (pass && remaining !== undefined) {
    const resetAt = normalizeResetAt(pass.resets_at);
    const percent = granted === undefined ? undefined : usedPercent(granted - remaining, granted);
    if (percent !== undefined) {
      quota.monthlyPercent = percent;
      if (resetAt !== undefined) quota.monthlyResetAt = resetAt;
    } else if (pass.window === null) {
      quota.unknownBudgetWindows = [{
        label: `Monthly Token Pass ($${remaining.toFixed(2)} left)`,
        ...(resetAt !== undefined ? { resetAt } : {}),
      }];
    }
  }
  if (window?.fiveHour) {
    quota.fiveHourPercent = window.percent;
    if (window.resetAt !== undefined) quota.fiveHourResetAt = window.resetAt;
  } else if (window) {
    quota.customWindows = [{
      label: `Token pass window ($${window.limit.toFixed(2)})`, percent: window.percent,
      ...(window.resetAt !== undefined ? { resetAt: window.resetAt } : {}),
    }];
  }
  if (balance !== undefined && balance > 0) {
    (quota.unknownBudgetWindows ??= []).push({ label: `Credit balance ($${balance.toFixed(2)})` });
  }
  return quota;
}

export async function fetchVercelAiGatewayQuota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  if (!isCanonicalVercelAiGatewayBaseUrl(config.baseUrl) || isProviderApiKeyPaused(config)) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const url = `${VERCEL_AI_GATEWAY_ORIGIN}/v1/credits`;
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
  if (!body) return null;
  const balance = usdAmount(body.balance);
  if (body.token_pass === null && balance !== undefined && balance <= 0) return AUTHORITATIVE_EMPTY_QUOTA;
  const quota = parseVercelAiGatewayCredits(body.token_pass, balance);
  // Paid balance can keep serving after the pass runs out, so these rows never drive routing.
  return keyReport(provider, "vercel-ai-gateway:credits", markDisplayOnlyQuota(quota), config, apiKey, undefined, { bindCredential: true });
}
