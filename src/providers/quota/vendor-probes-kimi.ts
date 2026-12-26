/**
 * Kimi quota probe.
 *
 * vendor-probes-key.ts re-exports it and still chooses the probe.
 */
import { REQUEST_TIMEOUT_MS, asRecord, normalizePercent, readQuotaJson, toFiniteNumber } from "../quota-wire";
import { hasQuotaRows, keyReport, type ProviderQuotaReport } from "./report-cache";
import type { ProviderQuota } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import { getTokenForAccountQuotaProbe } from "./account-cache";
import { KIMI_CODE_BASE_URL, normalizedBaseUrl } from "./canonical-code-base-url";
import { quotaFetch, quotaResetAt } from "./vendor-probes-shared";

/**
 * Kimi's regional (kimi.ai) Coding API. Its `/usages` answers a Coding Plan API key the same way
 * the kimi.com origin does (#8332). Only key auth may use it: the probe then calls the origin that
 * already receives this key for inference, so it adds no credential destination. OAuth tokens
 * stay on the kimi.com origin they were issued for.
 */
const KIMI_CODE_REGIONAL_BASE_URL = "https://api.kimi.ai/coding/v1";

/**
 * The Kimi Coding origin whose `/usages` a quota probe may call with this provider's bearer, or
 * null. It is always the configured inference origin, matched exactly against Kimi's own origins,
 * so a user-edited or lookalike host never receives the credential.
 */
export function kimiCodeQuotaBaseUrl(config: Pick<OcxProviderConfig, "baseUrl" | "authMode">): string | null {
  const normalized = normalizedBaseUrl(config.baseUrl);
  if (normalized === KIMI_CODE_BASE_URL) return normalized;
  if (normalized === KIMI_CODE_REGIONAL_BASE_URL && (config.authMode ?? "key") === "key") return normalized;
  return null;
}

/**
 * Pick the envelope carrying the legacy windows (weekly, 5h, total credits). The monthly
 * `usages` container is located separately, so its presence never hides a nested window.
 */
function kimiLegacyWindowBody(root: Record<string, unknown>): Record<string, unknown> {
  const nested = asRecord(root.data);
  if (!nested) return root;
  // A null outer field is a placeholder, not data — { usage: null, data: { usage: {...} } } unwraps.
  const usable = (field: unknown): boolean => field !== undefined && field !== null;
  const hasLegacy = (body: Record<string, unknown>): boolean => usable(body.usage) || usable(body.limits) || usable(body.totalQuota);
  return !hasLegacy(root) && hasLegacy(nested) ? nested : root;
}

function kimiLimitLabel(item: Record<string, unknown>, detail: Record<string, unknown>): string {
  return [item.name, item.title, item.scope, detail.name, detail.title]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
}

/** Highest percentage a window with a positive remainder may report; 100 means exhausted. */
const KIMI_BELOW_EXHAUSTED_PERCENT = 99.999;

/**
 * Counter-derived percentage, or undefined when the counters cannot be trusted. Any
 * exhaustion signal (used at or past the limit, or remaining at or below zero) wins first,
 * even beside an impossible companion counter: dropping it would let an over-quota account
 * look available. Otherwise a negative used or a remaining above the limit is impossible.
 * A positive remainder never rounds up to exhaustion.
 */
function kimiCounterPercent(row: Record<string, unknown>): number | undefined {
  const limit = toFiniteNumber(row.limit);
  if (limit === undefined || limit <= 0) return undefined;
  const used = toFiniteNumber(row.used);
  const remaining = toFiniteNumber(row.remaining);
  if ((used !== undefined && used >= limit) || (remaining !== undefined && remaining <= 0)) return 100;
  if ((used !== undefined && used < 0) || (remaining !== undefined && remaining > limit)) return undefined;
  if (used !== undefined) return (used / limit) * 100;
  if (remaining === undefined) return undefined;
  return Math.min(((limit - remaining) / limit) * 100, KIMI_BELOW_EXHAUSTED_PERCENT);
}

/** Parse consumed usage, preferring valid counters, then a valid [0, 1] ratio, then direct percentages. */
function parseKimiQuotaRow(value: unknown, resetFallback?: Record<string, unknown>): { percent: number; resetAt?: number } | null {
  const row = asRecord(value);
  if (!row) return null;
  const resetAt = quotaResetAt(row) ?? (resetFallback ? quotaResetAt(resetFallback) : undefined);
  const counterPercent = kimiCounterPercent(row);
  if (counterPercent !== undefined) {
    const percent = normalizePercent(counterPercent);
    if (percent !== undefined) return { percent, ...(resetAt !== undefined ? { resetAt } : {}) };
  }
  // Newer Kimi responses expose utilization as a fraction in [0, 1].
  const ratio = toFiniteNumber(row.used_ratio ?? row.usedRatio);
  if (ratio !== undefined && ratio >= 0 && ratio <= 1) {
    const percent = normalizePercent(ratio * 100);
    if (percent !== undefined) return { percent, ...(resetAt !== undefined ? { resetAt } : {}) };
  }
  // Some payloads expose utilisation directly when limit/used arithmetic is absent.
  const direct = normalizePercent(row.utilization ?? row.percent ?? row.usedPercent ?? row.used_percent);
  return direct === undefined ? null : { percent: direct, ...(resetAt !== undefined ? { resetAt } : {}) };
}

function isKimiFiveHourLimit(item: Record<string, unknown>, detail: Record<string, unknown>, window: Record<string, unknown>): boolean {
  const duration = toFiniteNumber(window.duration ?? item.duration ?? detail.duration);
  const unit = String(window.timeUnit ?? item.timeUnit ?? detail.timeUnit ?? "").toUpperCase();
  if ((unit.includes("MINUTE") && duration === 300) || (unit.includes("HOUR") && duration === 5)) return true;
  return /(^|\b)5\s*(?:h|hour)/.test(kimiLimitLabel(item, detail));
}

function isKimiWeeklyLimit(item: Record<string, unknown>, detail: Record<string, unknown>, window: Record<string, unknown>): boolean {
  const duration = toFiniteNumber(window.duration ?? item.duration ?? detail.duration);
  const unit = String(window.timeUnit ?? item.timeUnit ?? detail.timeUnit ?? "").toUpperCase();
  if ((unit.includes("DAY") && duration === 7) || (unit.includes("HOUR") && duration === 168)) return true;
  return /weekly|7\s*(?:d|day)/.test(kimiLimitLabel(item, detail));
}

/** Keep legacy windows separate and use the first parseable monthly row across supported envelopes. */
function parseKimiQuotaPayload(value: unknown): ProviderQuota | null {
  const root = asRecord(value);
  if (!root) return null;
  const body = kimiLegacyWindowBody(root);
  let weekly = parseKimiQuotaRow(body.usage);
  const total = parseKimiQuotaRow(body.totalQuota);
  const nested = asRecord(root.data);
  let monthly: { percent: number; resetAt?: number } | null = null;
  for (const container of [root, nested, asRecord(root.quota), asRecord(nested?.quota)]) {
    const usages = asRecord(container?.usages);
    if (!usages) continue;
    monthly = parseKimiQuotaRow(usages.limit_month_total ?? usages.monthTotal)
      ?? parseKimiQuotaRow(usages.limit_month_code ?? usages.monthCode);
    if (monthly) break;
  }
  let fiveHour: { percent: number; resetAt?: number } | null = null;
  if (Array.isArray(body.limits)) {
    for (const rawItem of body.limits) {
      const item = asRecord(rawItem);
      if (!item) continue;
      const detail = asRecord(item.detail) ?? item;
      const window = asRecord(item.window) ?? {};
      if (!fiveHour && isKimiFiveHourLimit(item, detail, window)) {
        fiveHour = parseKimiQuotaRow(detail, window);
      }
      if (!weekly && isKimiWeeklyLimit(item, detail, window)) {
        weekly = parseKimiQuotaRow(detail, window);
      }
      if (fiveHour && weekly) break;
    }
  }
  const quota: ProviderQuota = {
    ...(fiveHour ? {
      fiveHourPercent: fiveHour.percent,
      ...(fiveHour.resetAt !== undefined ? { fiveHourResetAt: fiveHour.resetAt } : {}),
    } : {}),
    ...(weekly ? {
      weeklyPercent: weekly.percent,
      ...(weekly.resetAt !== undefined ? { weeklyResetAt: weekly.resetAt } : {}),
    } : {}),
    ...(monthly ? {
      monthlyPercent: monthly.percent,
      ...(monthly.resetAt !== undefined ? { monthlyResetAt: monthly.resetAt } : {}),
    } : {}),
    ...(total ? { customWindows: [{ label: "Total subscription credits", percent: total.percent, ...(total.resetAt !== undefined ? { resetAt: total.resetAt } : {}) }] } : {}),
    updatedAt: Date.now(),
  };
  return hasQuotaRows(quota) ? quota : null;
}

export async function resolveKimiQuotaBearer(config: OcxProviderConfig, accountId?: string): Promise<string | null> {
  if (config.authMode === "oauth") {
    try {
      return accountId ? await getTokenForAccountQuotaProbe("kimi", accountId) : null;
    } catch {
      return null;
    }
  }
  // ACTIVE key only: silently walking apiKeyPool when the primary env reference is
  // unresolved would render a quota bar for a DIFFERENT account than the one routing
  // requests — a wrong meter is worse than no meter.
  const primary = resolveProviderApiKey(config.apiKey)?.trim();
  return primary || null;
}

export async function fetchKimiQuota(provider: string, config: OcxProviderConfig, accessToken: string): Promise<ProviderQuotaReport | null> {
  // Never release credentials to a user-edited or lookalike provider host.
  const baseUrl = kimiCodeQuotaBaseUrl(config);
  if (!baseUrl) return null;
  if (!accessToken) return null;
  const response = await quotaFetch(provider, config, `${baseUrl}/usages`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const quota = parseKimiQuotaPayload(await readQuotaJson(response));
  return quota ? keyReport(provider, "kimi:usages", quota, config, accessToken, quota) : null;
}
