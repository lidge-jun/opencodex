import { parsedVendorQuotaToProviderQuota, parseVendorQuotaWithBrain } from "../../lib/ocx-wasm-quota-bridge";
import { asRecord, normalizePercent, normalizeResetAt, toFiniteNumber } from "../quota-wire";
import type { ProviderQuota } from "../quota-types";

function parseOllamaUsedPercent(row: Record<string, unknown>): number | undefined {
  if (row.remaining_percent !== undefined) {
    const remaining = toFiniteNumber(row.remaining_percent);
    if (remaining === undefined) return undefined;
    return normalizePercent(Math.round((100 - remaining) * 100) / 100);
  }
  return parseOllamaPercent(row.usage);
}

export function parseOllamaCloudBalance(body: Record<string, unknown> | null): ProviderQuota | null {
  if (!body) return null;
  const brain = parseVendorQuotaWithBrain({ vendor: "ollama_cloud_balance", payload: body, nowMs: Date.now() });
  if (brain !== undefined) return brain?.outcome === "ok" && brain.quota ? parsedVendorQuotaToProviderQuota(brain.quota) : null;
  const included = asRecord(body.included);
  if (!included) return null;

  const quota: ProviderQuota = { updatedAt: Date.now() };
  let windows = 0;

  const rows: Array<[string, "fiveHour" | "weekly" | "monthly"]> = [
    ["session", "fiveHour"],
    ["weekly", "weekly"],
    ["monthly", "monthly"],
  ];
  for (const [key, window] of rows) {
    const row = asRecord(included[key]);
    if (!row) continue;
    const percent = parseOllamaUsedPercent(row);
    if (percent === undefined) continue;
    const resetAt = normalizeResetAt(row.resets_at);
    if (window === "fiveHour") {
      quota.fiveHourPercent = percent;
      if (resetAt !== undefined) quota.fiveHourResetAt = resetAt;
    } else if (window === "weekly") {
      quota.weeklyPercent = percent;
      if (resetAt !== undefined) quota.weeklyResetAt = resetAt;
    } else {
      quota.monthlyPercent = percent;
      if (resetAt !== undefined) quota.monthlyResetAt = resetAt;
    }
    windows += 1;
  }

  const allowance = toFiniteNumber(included.allowance_usd);
  const balance = toFiniteNumber(included.balance_usd);
  if (allowance !== undefined && allowance > 0 && balance !== undefined) {
    const used = Math.max(0, allowance - balance);
    const percent = normalizePercent(Math.round((used / allowance) * 10000) / 100);
    if (percent !== undefined) {
      const expiresAt = normalizeResetAt(asRecord(included.period)?.until);
      // creditsUsd is the included allowance only; purchased credits are ignored.
      quota.creditsUsd = {
        used,
        limit: allowance,
        remaining: balance,
        percent,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
      windows += 1;
    }
  }

  return windows > 0 ? quota : null;
}

function parseOllamaPercent(usageValue: unknown): number | undefined {
  const usage = toFiniteNumber(usageValue);
  if (usage === undefined || usage < 0) return undefined;
  const percent = Math.round(usage * 10000) / 100;
  return normalizePercent(percent);
}

export function parseOllamaCloudQuota(body: Record<string, unknown> | null): ProviderQuota | null {
  if (!body) return null;
  const brain = parseVendorQuotaWithBrain({ vendor: "ollama_cloud_usage", payload: body, nowMs: Date.now() });
  if (brain !== undefined) return brain?.outcome === "ok" && brain.quota ? parsedVendorQuotaToProviderQuota(brain.quota) : null;
  const limits = asRecord(body.limits);
  if (!limits) return null;

  const quota: ProviderQuota = { updatedAt: Date.now() };
  let windows = 0;

  const session = asRecord(limits.session);
  if (session) {
    const percent = parseOllamaPercent(session.usage);
    if (percent !== undefined) {
      quota.fiveHourPercent = percent;
      windows += 1;
    }
  }

  const weekly = asRecord(limits.weekly);
  if (weekly) {
    const percent = parseOllamaPercent(weekly.usage);
    if (percent !== undefined) {
      quota.weeklyPercent = percent;
      windows += 1;
    }
  }

  const monthly = asRecord(limits.monthly);
  if (monthly) {
    const percent = parseOllamaPercent(monthly.usage);
    if (percent !== undefined) {
      quota.monthlyPercent = percent;
      windows += 1;
    }
  }

  return windows > 0 ? quota : null;
}

/** Routing projection for an `/api/balance` report. */
function ollamaBalanceInferenceQuota(quota: ProviderQuota, body: Record<string, unknown> | null): ProviderQuota {
  if (!quota.creditsUsd) return quota;
  const purchased = toFiniteNumber(asRecord(body?.purchased)?.balance_usd);
  if (purchased !== undefined && purchased <= 0) return quota;
  const { creditsUsd: _includedOnly, ...inference } = quota;
  return inference;
}

export { ollamaBalanceInferenceQuota };
