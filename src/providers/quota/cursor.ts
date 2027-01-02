import { parsedVendorQuotaToProviderQuota, parseVendorQuotaWithBrain } from "../../lib/ocx-wasm-quota-bridge";
import { asRecord, normalizePercent, normalizeResetAt, readQuotaJson, REQUEST_TIMEOUT_MS, toFiniteNumber } from "../quota-wire";
import type { CursorPlanMetadata, ProviderQuota, ProviderQuotaWindow } from "../quota-types";
import { report, type ProviderQuotaReport } from "./report-cache";

const CURSOR_DASHBOARD_BASE = "https://api2.cursor.sh/aiserver.v1.DashboardService";
const CURSOR_PERIOD_USAGE_URL = `${CURSOR_DASHBOARD_BASE}/GetCurrentPeriodUsage`;
const CURSOR_PLAN_INFO_URL = `${CURSOR_DASHBOARD_BASE}/GetPlanInfo`;
const CURSOR_LEGACY_SUPERGROK_URL = `${CURSOR_DASHBOARD_BASE}/GetUnificationLegacySuperGrokPlan`;
const CURSOR_USAGE_SUMMARY_URL = "https://api2.cursor.sh/api/usage/summary";
const CURSOR_AUTH_USAGE_URL = "https://api2.cursor.sh/auth/usage";

const MAX_PLAN_FIELD_CHARS = 80;
const MAX_PLAN_LABEL_CHARS = 120;

type CursorAuthHeaders = Readonly<{ Accept: "application/json"; Authorization: string }>;

function isControlOrBidi(code: number): boolean {
  return (code <= 0x1f)
    || (code >= 0x7f && code <= 0x9f)
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069);
}

function sanitizePlanText(value: unknown, maxChars = MAX_PLAN_FIELD_CHARS): string | undefined {
  if (typeof value !== "string" || value.includes("@")) return undefined;
  let cleaned = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) cleaned += " ";
    else if (!isControlOrBidi(code)) cleaned += value[i];
  }
  const collapsed = cleaned.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars).trimEnd() : collapsed;
}

function normalizePlanKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function formatCursorPlanLabel(meta: CursorPlanMetadata): string | undefined {
  const primary = meta.planName;
  const seen = new Set<string>();
  if (primary) seen.add(normalizePlanKey(primary));
  const legacyParts: string[] = [];
  for (const candidate of [meta.keptLegacyPlanName, meta.legacySuperGrokPlan]) {
    if (!candidate) continue;
    const key = normalizePlanKey(candidate);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    legacyParts.push(candidate);
  }
  const legacy = legacyParts.join(", ");
  if (primary && legacy) {
    const full = `${primary} (${legacy})`;
    if (full.length <= MAX_PLAN_LABEL_CHARS) return full;
    const innerBudget = MAX_PLAN_LABEL_CHARS - primary.length - 3;
    if (innerBudget >= 4) {
      const clipped = legacy.slice(0, innerBudget).replace(/[\s,]+$/, "");
      if (clipped) return `${primary} (${clipped})`;
    }
    return primary.slice(0, MAX_PLAN_LABEL_CHARS).trimEnd();
  }
  const single = primary ?? (legacy || undefined);
  if (!single) return undefined;
  return single.length > MAX_PLAN_LABEL_CHARS ? single.slice(0, MAX_PLAN_LABEL_CHARS).trimEnd() : single;
}

function parseIncludedUsagePeriod(value: unknown): "weekly" | "monthly" | undefined {
  if (value === "INCLUDED_USAGE_PERIOD_WEEKLY") return "weekly";
  if (value === "INCLUDED_USAGE_PERIOD_MONTHLY") return "monthly";
  return undefined;
}

function parseCursorPlanInfo(raw: unknown): CursorPlanMetadata | null {
  const body = asRecord(raw);
  if (!body) return null;
  const info = asRecord(body.planInfo) ?? body;
  const meta: CursorPlanMetadata = {};
  const planName = sanitizePlanText(info.planName);
  const price = sanitizePlanText(info.price);
  const includedUsagePeriod = parseIncludedUsagePeriod(info.includedUsagePeriod);
  const includedUsageResetsAt = normalizeResetAt(info.includedUsageResetsAt);
  const billingCycleEnd = normalizeResetAt(info.billingCycleEnd ?? body.billingCycleEnd);
  const keptLegacyPlanName = sanitizePlanText(info.keptLegacyPlanName);
  const isMerged = typeof body.isMerged === "boolean"
    ? body.isMerged
    : typeof info.isMerged === "boolean" ? info.isMerged : undefined;
  if (planName) meta.planName = planName;
  if (price) meta.price = price;
  if (includedUsagePeriod) meta.includedUsagePeriod = includedUsagePeriod;
  if (includedUsageResetsAt !== undefined) meta.includedUsageResetsAt = includedUsageResetsAt;
  if (billingCycleEnd !== undefined) meta.billingCycleEnd = billingCycleEnd;
  if (keptLegacyPlanName) meta.keptLegacyPlanName = keptLegacyPlanName;
  if (isMerged !== undefined) meta.isMerged = isMerged;
  return Object.keys(meta).length > 0 ? meta : null;
}

function parseCursorLegacySuperGrokPlan(
  raw: unknown,
): Pick<CursorPlanMetadata, "legacySuperGrokPlan" | "legacyTeamSeat"> | null {
  const body = asRecord(raw);
  if (!body) return null;
  const out: Pick<CursorPlanMetadata, "legacySuperGrokPlan" | "legacyTeamSeat"> = {};
  const plan = sanitizePlanText(body.plan);
  if (plan) out.legacySuperGrokPlan = plan;
  if (typeof body.legacyTeamSeat === "boolean") out.legacyTeamSeat = body.legacyTeamSeat;
  return Object.keys(out).length > 0 ? out : null;
}

async function postCursorDashboardRpc(
  url: string,
  authHeaders: CursorAuthHeaders,
): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return asRecord(await readQuotaJson(response));
  } catch {
    return null;
  }
}

function extractPeriodUsageMetrics(body: Record<string, unknown>): {
  totalPercent?: number;
  autoPercent?: number;
  apiPercent?: number;
  billingCycleEnd?: number;
  periodEnd?: number;
} | null {
  const planUsage = asRecord(body.planUsage);
  if (!planUsage) return null;
  const billingCycleEnd = normalizeResetAt(body.billingCycleEnd ?? planUsage.billingCycleEnd);
  const periodEnd = normalizeResetAt(body.periodEnd);
  const limit = toFiniteNumber(planUsage.limit ?? planUsage.limitCents ?? planUsage.totalLimitCents);
  const remaining = toFiniteNumber(planUsage.remaining ?? planUsage.remainingCents);
  const includedSpend = toFiniteNumber(planUsage.includedSpend ?? planUsage.usedCents ?? planUsage.used);
  const totalSpend = toFiniteNumber(planUsage.totalSpend);
  let used: number | undefined;
  if (includedSpend !== undefined) used = includedSpend;
  else if (limit !== undefined && remaining !== undefined) used = Math.max(0, limit - remaining);
  else if (totalSpend !== undefined) used = totalSpend;
  const totalPercent = normalizePercent(planUsage.totalPercentUsed ?? planUsage.percentUsed)
    ?? (limit !== undefined && limit > 0 && used !== undefined
      ? normalizePercent((used / limit) * 100)
      : undefined);
  const autoPercent = normalizePercent(planUsage.autoPercentUsed);
  const apiPercent = normalizePercent(planUsage.apiPercentUsed);
  if (totalPercent === undefined && autoPercent === undefined && apiPercent === undefined) return null;
  return { totalPercent, autoPercent, apiPercent, billingCycleEnd, periodEnd };
}

async function fetchCursorPeriodUsage(
  provider: string,
  authHeaders: CursorAuthHeaders,
): Promise<ProviderQuotaReport | null> {
  const body = await postCursorDashboardRpc(CURSOR_PERIOD_USAGE_URL, authHeaders);
  if (!body) return null;
  const metrics = extractPeriodUsageMetrics(body);
  if (!metrics) return null;

  const [planInfoBody, legacySuperGrokBody] = await Promise.all([
    postCursorDashboardRpc(CURSOR_PLAN_INFO_URL, authHeaders),
    postCursorDashboardRpc(CURSOR_LEGACY_SUPERGROK_URL, authHeaders),
  ]);
  const brainRes = parseVendorQuotaWithBrain({
    vendor: "cursor_period_usage",
    payload: body,
    ...(planInfoBody ? { secondaryPayload: planInfoBody } : {}),
    ...(legacySuperGrokBody ? { tertiaryPayload: legacySuperGrokBody } : {}),
    nowMs: Date.now(),
  });
  if (brainRes !== undefined) {
    if (brainRes && brainRes.outcome === "ok" && brainRes.quota) {
      const built = report(provider, "cursor:period-usage", parsedVendorQuotaToProviderQuota(brainRes.quota));
      return built ? { ...built, reverseEngineered: true } : null;
    }
    return null;
  }
  const planInfo = parseCursorPlanInfo(planInfoBody);
  const legacySuperGrok = parseCursorLegacySuperGrokPlan(legacySuperGrokBody);
  const mergedPlan: CursorPlanMetadata | undefined = planInfo || legacySuperGrok
    ? { ...(planInfo ?? {}), ...(legacySuperGrok ?? {}) }
    : undefined;
  const planLabel = mergedPlan ? formatCursorPlanLabel(mergedPlan) : undefined;

  const isWeekly = mergedPlan?.includedUsagePeriod === "weekly";
  const resetAt = isWeekly
    ? (mergedPlan?.includedUsageResetsAt ?? metrics.periodEnd)
    : (metrics.billingCycleEnd ?? metrics.periodEnd ?? mergedPlan?.includedUsageResetsAt ?? mergedPlan?.billingCycleEnd);

  const customWindows: ProviderQuotaWindow[] = [];
  if (metrics.autoPercent !== undefined) {
    customWindows.push({
      label: "First-party models",
      percent: metrics.autoPercent,
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  if (metrics.apiPercent !== undefined) {
    customWindows.push({
      label: "API usage",
      percent: metrics.apiPercent,
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }

  const quota: ProviderQuota = {
    ...(metrics.totalPercent !== undefined
      ? isWeekly
        ? {
            weeklyPercent: metrics.totalPercent,
            ...(resetAt !== undefined ? { weeklyResetAt: resetAt } : {}),
          }
        : {
            monthlyPercent: metrics.totalPercent,
            ...(resetAt !== undefined ? { monthlyResetAt: resetAt } : {}),
          }
      : {}),
    ...(customWindows.length > 0 ? { customWindows } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(mergedPlan ? { cursorPlan: mergedPlan } : {}),
    updatedAt: Date.now(),
  };

  const built = report(provider, "cursor:period-usage", quota);
  return built ? { ...built, reverseEngineered: true } : null;
}

async function fetchCursorUsageSummary(
  provider: string,
  authHeaders: CursorAuthHeaders,
): Promise<ProviderQuotaReport | null> {
  try {
    const summaryRes = await fetch(CURSOR_USAGE_SUMMARY_URL, {
      headers: authHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!summaryRes.ok) return null;
    const body = asRecord(await readQuotaJson(summaryRes));
    const plan = asRecord(asRecord(body?.individualUsage)?.plan);
    if (!plan) return null;
    const used = toFiniteNumber(plan.used);
    const limit = toFiniteNumber(plan.limit);
    const percent = normalizePercent(plan.totalPercentUsed)
      ?? (used !== undefined && limit !== undefined && limit > 0
        ? normalizePercent((used / limit) * 100)
        : undefined);
    if (percent === undefined) return null;
    const built = report(provider, "cursor:usage-summary", {
      monthlyPercent: percent,
      monthlyResetAt: normalizeResetAt(body?.billingCycleEnd),
      updatedAt: Date.now(),
    });
    return built ? { ...built, reverseEngineered: true } : null;
  } catch {
    return null;
  }
}

async function fetchCursorAuthUsage(
  provider: string,
  authHeaders: CursorAuthHeaders,
): Promise<ProviderQuotaReport | null> {
  try {
    const response = await fetch(CURSOR_AUTH_USAGE_URL, {
      headers: authHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = asRecord(await readQuotaJson(response));
    if (!body) return null;

    let used: number | undefined;
    let limit: number | undefined;
    const gpt4 = asRecord(body["gpt-4"]);
    if (gpt4) {
      used = toFiniteNumber(gpt4.numRequests ?? gpt4.used);
      limit = toFiniteNumber(gpt4.maxRequestUsage ?? gpt4.limit ?? gpt4.maxRequests);
    }
    if (used === undefined || limit === undefined || limit <= 0) {
      for (const [key, value] of Object.entries(body)) {
        if (key === "startOfMonth" || key === "billingCycleStart") continue;
        const bucket = asRecord(value);
        if (!bucket) continue;
        const bucketUsed = toFiniteNumber(bucket.numRequests ?? bucket.used);
        const bucketLimit = toFiniteNumber(bucket.maxRequestUsage ?? bucket.limit ?? bucket.maxRequests);
        if (bucketUsed !== undefined && bucketLimit !== undefined && bucketLimit > 0) {
          used = bucketUsed;
          limit = bucketLimit;
          break;
        }
      }
    }
    if (used === undefined || limit === undefined || limit <= 0) return null;
    const percent = normalizePercent((used / limit) * 100);
    if (percent === undefined) return null;
    const startOfMonth = normalizeResetAt(body.startOfMonth ?? body.billingCycleStart);
    const monthlyResetAt = startOfMonth !== undefined
      ? (() => {
          const start = new Date(startOfMonth);
          return Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate());
        })()
      : undefined;
    const built = report(provider, "cursor:auth-usage", {
      monthlyPercent: percent,
      ...(monthlyResetAt !== undefined ? { monthlyResetAt } : {}),
      updatedAt: Date.now(),
    });
    return built ? { ...built, reverseEngineered: true } : null;
  } catch {
    return null;
  }
}

/** Cursor included usage, plan period, and legacy SuperGrok plan via api2.cursor.sh. */
export async function fetchCursorQuota(provider: string, accessToken: string): Promise<ProviderQuotaReport | null> {
  const authHeaders: CursorAuthHeaders = {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
  };
  return (await fetchCursorPeriodUsage(provider, authHeaders))
    ?? (await fetchCursorUsageSummary(provider, authHeaders))
    ?? (await fetchCursorAuthUsage(provider, authHeaders));
}
