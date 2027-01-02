import {
  MAX_SAFE_JS_INTEGER, errEnvelope, isPlainObject, normalizeFraction, okEnvelope,
  type AbiResponse,
} from "./ocx-wasm-contract";
import type {
  ParsedCursorPlanMetadata, ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaResponse,
  VendorQuotaVendor,
} from "./ocx-wasm-quota-contract";

const MAX_JS_DATE_MS = 8_640_000_000_000_000;
const EPOCH_MS_THRESHOLD = 10_000_000_000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const QUOTA_EXHAUSTED_USED_PERCENT = 99.5;
const MAX_BELOW_EXHAUSTED_USED_PERCENT = 99.499_999_999_999_99;

export const normZero = (v: number): number => (v === 0 ? 0 : v);
const clampPct = (v: number): number => (Number.isFinite(v) ? normZero(Math.max(0, Math.min(100, v))) : 0);
export const checkedPct = (v: number): number | undefined => (Number.isFinite(v) ? clampPct(v) : undefined);
export const pctToRatio = (pct: number): number => normalizeFraction(pct / 100);
export const asRec = (v: unknown): Record<string, unknown> | null => (isPlainObject(v) ? v : null);

export function toFin(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return normZero(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? normZero(parsed) : undefined;
  }
  return undefined;
}

export function normPct(value: unknown): number | undefined {
  const n = toFin(value);
  return n === undefined ? undefined : clampPct(n);
}

function epochMs(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const ms = value > EPOCH_MS_THRESHOLD ? value : value * 1000;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_JS_DATE_MS) return undefined;
  const truncated = Math.trunc(ms);
  return truncated > 0 && truncated <= MAX_SAFE_JS_INTEGER ? truncated : undefined;
}

function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 0;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|[+-]\d{2}:?\d{2}))?$/;

/** Deterministic ISO-8601 / date-only parser returning signed epoch ms (no local-TZ or numeric-string coercion). */
export function parseIsoTimestampMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = ISO_RE.exec(trimmed);
  if (!m) return undefined;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (m[4] === undefined) {
    const ms = Date.UTC(year, month - 1, day);
    return Number.isFinite(ms) && Math.abs(ms) <= MAX_JS_DATE_MS ? ms : undefined;
  }
  const hour = Number(m[4]), min = Number(m[5]), sec = m[6] !== undefined ? Number(m[6]) : 0;
  if (hour > 23 || min > 59 || sec > 59) return undefined;
  const fracMs = m[7] !== undefined ? Number(m[7].padEnd(3, "0").slice(0, 3)) : 0;
  const tz = m[8]!;
  let tzOffsetMs = 0;
  if (tz !== "Z" && tz !== "z") {
    const sign = tz[0] === "-" ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    const tzH = Number(digits.slice(0, 2)), tzM = Number(digits.slice(2, 4));
    if (tzH > 23 || tzM > 59) return undefined;
    tzOffsetMs = sign * (tzH * 3600 + tzM * 60) * 1000;
  }
  const ms = Date.UTC(year, month - 1, day, hour, min, sec, fracMs) - tzOffsetMs;
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_JS_DATE_MS ? ms : undefined;
}

export function normReset(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return epochMs(value);
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return epochMs(Number(trimmed));
    const parsed = parseIsoTimestampMs(trimmed);
    return parsed !== undefined && parsed > 0 && parsed <= MAX_JS_DATE_MS ? parsed : undefined;
  }
  return undefined;
}

export function makeWindow(label: string, percent: number, resetAtMs?: number): ParsedQuotaWindow {
  const p = clampPct(percent);
  return { label, percent: p, utilizationRatio: pctToRatio(p), ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
}

export function finalizeQuota(q: ParsedVendorQuota): ParsedVendorQuota {
  const windows: ParsedQuotaWindow[] = [];
  if (q.fiveHourPercent !== undefined) windows.push(makeWindow("5h", q.fiveHourPercent, q.fiveHourResetAtMs));
  if (q.weeklyPercent !== undefined) windows.push(makeWindow("Weekly", q.weeklyPercent, q.weeklyResetAtMs));
  if (q.monthlyPercent !== undefined) windows.push(makeWindow("Monthly", q.monthlyPercent, q.monthlyResetAtMs));
  if (q.customWindows) windows.push(...q.customWindows);
  if (windows.length > 0) q.windows = windows;
  return q;
}

export function setWindow(
  q: ParsedVendorQuota,
  slot: "fiveHour" | "weekly" | "monthly",
  percent: number,
  resetAtMs?: number,
): void {
  const p = clampPct(percent);
  const r = pctToRatio(p);
  if (slot === "fiveHour") {
    q.fiveHourPercent = p;
    q.fiveHourUtilizationRatio = r;
    if (resetAtMs !== undefined) q.fiveHourResetAtMs = resetAtMs;
  } else if (slot === "weekly") {
    q.weeklyPercent = p;
    q.weeklyUtilizationRatio = r;
    if (resetAtMs !== undefined) q.weeklyResetAtMs = resetAtMs;
  } else {
    q.monthlyPercent = p;
    q.monthlyUtilizationRatio = r;
    if (resetAtMs !== undefined) q.monthlyResetAtMs = resetAtMs;
  }
}

export const okQuota = (source: string, quota: ParsedVendorQuota, extra?: Partial<VendorQuotaResponse>): AbiResponse<VendorQuotaResponse> =>
  okEnvelope({ outcome: "ok", source, quota: finalizeQuota(quota), ...extra });
export const authEmpty = (): AbiResponse<VendorQuotaResponse> => okEnvelope({ outcome: "authoritative_empty" });
export const termFail = (): AbiResponse<VendorQuotaResponse> => okEnvelope({ outcome: "terminal_failure" });
export const parseErr = (code: "malformed_response" | "unrecognized_response" | "no_quota_windows", msg: string): AbiResponse<VendorQuotaResponse> =>
  errEnvelope(code, msg);

export function hasRows(q: ParsedVendorQuota): boolean {
  return q.fiveHourPercent !== undefined || q.weeklyPercent !== undefined || q.monthlyPercent !== undefined
    || Boolean(q.customWindows?.length) || Boolean(q.unknownBudgetWindows?.length) || q.creditsUsd !== undefined;
}

export function usedPercentFromFrac(fraction: number): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  const raw = (1 - clamped) * 100;
  const cleaned = Math.max(0, Math.min(100, Math.round(raw * 1e12) / 1e12));
  if (clamped > 0.005 && cleaned >= QUOTA_EXHAUSTED_USED_PERCENT) return Math.min(raw, MAX_BELOW_EXHAUSTED_USED_PERCENT);
  if (clamped <= 0.005 && cleaned < QUOTA_EXHAUSTED_USED_PERCENT) return QUOTA_EXHAUSTED_USED_PERCENT;
  return normZero(cleaned);
}

function sanitizeCursorText(value: unknown, maxChars = 80): string | undefined {
  if (typeof value !== "string" || value.includes("@")) return undefined;
  let cleaned = "";
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    if (c === 0x09 || c === 0x0a || c === 0x0d) cleaned += " ";
    else if (!(c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069))) cleaned += ch;
  }
  const collapsed = cleaned.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  const chars = Array.from(collapsed);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("").trimEnd() : collapsed;
}

function formatCursorLabel(meta: ParsedCursorPlanMetadata): string | undefined {
  const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const primary = meta.planName;
  const seen = new Set<string>(primary ? [normKey(primary)] : []);
  const legacyParts: string[] = [];
  for (const cand of [meta.keptLegacyPlanName, meta.legacySuperGrokPlan]) {
    if (!cand) continue;
    const key = normKey(cand);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    legacyParts.push(cand);
  }
  const legacy = legacyParts.join(", ");
  if (primary && legacy) {
    const full = `${primary} (${legacy})`;
    if (Array.from(full).length <= 120) return full;
    const innerBudget = 120 - Array.from(primary).length - 3;
    if (innerBudget >= 4) {
      const clipped = Array.from(legacy).slice(0, innerBudget).join("").replace(/[\s,]+$/, "");
      if (clipped) return `${primary} (${clipped})`;
    }
    return Array.from(primary).slice(0, 120).join("").trimEnd();
  }
  const single = primary ?? (legacy || undefined);
  return single ? (Array.from(single).length > 120 ? Array.from(single).slice(0, 120).join("").trimEnd() : single) : undefined;
}

function extractCursorMetrics(body: Record<string, unknown>) {
  const pu = asRec(body.planUsage);
  if (!pu) return null;
  const billingCycleEnd = normReset(body.billingCycleEnd ?? pu.billingCycleEnd);
  const periodEnd = normReset(body.periodEnd);
  const limit = toFin(pu.limit ?? pu.limitCents ?? pu.totalLimitCents);
  const rem = toFin(pu.remaining ?? pu.remainingCents);
  const incSpend = toFin(pu.includedSpend ?? pu.usedCents ?? pu.used);
  const used = incSpend ?? (limit !== undefined && rem !== undefined ? Math.max(0, limit - rem) : toFin(pu.totalSpend));
  const totalPct = normPct(pu.totalPercentUsed ?? pu.percentUsed)
    ?? (limit !== undefined && limit > 0 && used !== undefined ? normPct((used / limit) * 100) : undefined);
  const autoPct = normPct(pu.autoPercentUsed);
  const apiPct = normPct(pu.apiPercentUsed);
  if (totalPct === undefined && autoPct === undefined && apiPct === undefined) return null;
  return { totalPct, autoPct, apiPct, billingCycleEnd, periodEnd };
}

function parseCursorPlanMeta(secondary: unknown, tertiary: unknown): ParsedCursorPlanMetadata | undefined {
  const sec = asRec(secondary);
  const info = asRec(sec?.planInfo) ?? sec;
  const meta: ParsedCursorPlanMetadata = {};
  if (info) {
    const pn = sanitizeCursorText(info.planName);
    const pr = sanitizeCursorText(info.price);
    const per = info.includedUsagePeriod === "INCLUDED_USAGE_PERIOD_WEEKLY" ? "weekly"
      : info.includedUsagePeriod === "INCLUDED_USAGE_PERIOD_MONTHLY" ? "monthly" : undefined;
    const iRes = normReset(info.includedUsageResetsAt);
    const bEnd = normReset(info.billingCycleEnd ?? sec?.billingCycleEnd);
    const kept = sanitizeCursorText(info.keptLegacyPlanName);
    const merged = typeof sec?.isMerged === "boolean" ? sec.isMerged : typeof info.isMerged === "boolean" ? info.isMerged : undefined;
    if (pn) meta.planName = pn;
    if (pr) meta.price = pr;
    if (per) meta.includedUsagePeriod = per;
    if (iRes !== undefined) meta.includedUsageResetsAtMs = iRes;
    if (bEnd !== undefined) meta.billingCycleEndMs = bEnd;
    if (kept) meta.keptLegacyPlanName = kept;
    if (merged !== undefined) meta.isMerged = merged;
  }
  const ter = asRec(tertiary);
  if (ter) {
    const lp = sanitizeCursorText(ter.plan);
    if (lp) meta.legacySuperGrokPlan = lp;
    if (typeof ter.legacyTeamSeat === "boolean") meta.legacyTeamSeat = ter.legacyTeamSeat;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function parseCursorPeriod(payload: unknown, secondary: unknown, tertiary: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const m = extractCursorMetrics(body);
  if (!m) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const mergedPlan = parseCursorPlanMeta(secondary, tertiary);
  const planLabel = mergedPlan ? formatCursorLabel(mergedPlan) : undefined;
  const isWeekly = mergedPlan?.includedUsagePeriod === "weekly";
  const resetAt = isWeekly
    ? (mergedPlan?.includedUsageResetsAtMs ?? m.periodEnd)
    : (m.billingCycleEnd ?? m.periodEnd ?? mergedPlan?.includedUsageResetsAtMs ?? mergedPlan?.billingCycleEndMs);
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  if (m.totalPct !== undefined) setWindow(q, isWeekly ? "weekly" : "monthly", m.totalPct, resetAt);
  const custom: ParsedQuotaWindow[] = [];
  if (m.autoPct !== undefined) custom.push(makeWindow("First-party models", m.autoPct, resetAt));
  if (m.apiPct !== undefined) custom.push(makeWindow("API usage", m.apiPct, resetAt));
  if (custom.length > 0) q.customWindows = custom;
  if (planLabel) q.planLabel = planLabel;
  if (mergedPlan) q.cursorPlan = mergedPlan;
  return okQuota("cursor:period-usage", q, { reverseEngineered: true });
}

function parseCursorSummary(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const plan = asRec(asRec(body.individualUsage)?.plan);
  if (!plan) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const used = toFin(plan.used), limit = toFin(plan.limit);
  const pct = normPct(plan.totalPercentUsed) ?? (used !== undefined && limit !== undefined && limit > 0 ? normPct((used / limit) * 100) : undefined);
  if (pct === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  setWindow(q, "monthly", pct, normReset(body.billingCycleEnd));
  return okQuota("cursor:usage-summary", q, { reverseEngineered: true });
}

function parseCursorAuth(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const readB = (b: Record<string, unknown> | null): [number, number] | null => {
    if (!b) return null;
    const u = toFin(b.numRequests ?? b.used), l = toFin(b.maxRequestUsage ?? b.limit ?? b.maxRequests);
    return u !== undefined && l !== undefined && l > 0 ? [u, l] : null;
  };
  let pair = readB(asRec(body["gpt-4"]));
  if (!pair) {
    for (const k of Object.keys(body).sort()) {
      const v = body[k];
      if (k === "startOfMonth" || k === "billingCycleStart") continue;
      pair = readB(asRec(v));
      if (pair) break;
    }
  }
  if (!pair) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const pct = checkedPct((pair[0] / pair[1]) * 100);
  if (pct === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const start = normReset(body.startOfMonth ?? body.billingCycleStart);
  const rawReset = start !== undefined ? (() => { const d = new Date(start); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); })() : undefined;
  const reset = rawReset !== undefined && Number.isFinite(rawReset) && rawReset > 0 && rawReset <= MAX_JS_DATE_MS ? rawReset : undefined;
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  setWindow(q, "monthly", pct, reset);
  return okQuota("cursor:auth-usage", q, { reverseEngineered: true });
}

function parseVolcAfp(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const root = asRec(payload);
  if (!root) return parseErr("malformed_response", "upstream quota payload is malformed");
  const res = asRec(root.Result) ?? root;
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const fmtAmt = (v: number) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100));
  const rw = (k: string) => {
    const w = asRec(res[k]);
    const lim = toFin(w?.Quota);
    if (!w || lim === undefined || lim <= 0) return undefined;
    const used = w.Used === undefined ? 0 : toFin(w.Used);
    if (used === undefined || used < 0) return undefined;
    const pct = checkedPct((used / lim) * 100);
    const rem = Math.max(0, lim - used);
    if (pct === undefined || !Number.isFinite(rem)) return undefined;
    return { pct, reset: normReset(w.ResetTime ?? w.ResetTimestamp), rem, lim };
  };
  const f = rw("AFPFiveHour"), d = rw("AFPDaily"), wk = rw("AFPWeekly"), mo = rw("AFPMonthly");
  if (f) setWindow(q, "fiveHour", f.pct, f.reset);
  if (d) q.customWindows = [{ ...makeWindow("Daily", d.pct, d.reset), displayLabel: `Daily (${fmtAmt(d.rem)} / ${fmtAmt(d.lim)} AFP remaining)` }];
  if (wk) setWindow(q, "weekly", wk.pct, wk.reset);
  if (mo) setWindow(q, "monthly", mo.pct, mo.reset);
  return hasRows(q) ? okQuota("volcengine:afp", q, { displayOnly: true }) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseVolcCoding(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const root = asRec(payload);
  if (!root) return parseErr("malformed_response", "upstream quota payload is malformed");
  const res = asRec(root.Result) ?? root;
  const list = res.QuotaUsage ?? res.Usages ?? res.Details;
  if (!Array.isArray(list)) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  for (const item of list) {
    const row = asRec(item);
    const rawL = row?.Level ?? row?.Type ?? row?.Period ?? row?.Label ?? row?.Window;
    const pct = normPct(row?.Percent ?? row?.UsedPercent ?? row?.UsagePercent);
    if (!row || typeof rawL !== "string" || pct === undefined) continue;
    const l = rawL.trim().toLowerCase(), reset = normReset(row.ResetTime ?? row.ResetTimestamp);
    if (["session", "5h", "fivehour", "five_hour", "rolling_5h"].includes(l)) setWindow(q, "fiveHour", pct, reset);
    else if (["weekly", "week", "7d"].includes(l)) setWindow(q, "weekly", pct, reset);
    else if (["monthly", "month"].includes(l)) setWindow(q, "monthly", pct, reset);
  }
  return hasRows(q) ? okQuota("volcengine:coding-plan", q, { displayOnly: true }) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseOllamaBal(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const inc = asRec(body.included);
  if (!inc) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const readPct = (r: Record<string, unknown>) => {
    if (r.remaining_percent !== undefined) {
      const rem = toFin(r.remaining_percent);
      return rem === undefined ? undefined : checkedPct(Math.round((100 - rem) * 100) / 100);
    }
    const u = toFin(r.usage);
    return u === undefined || u < 0 ? undefined : checkedPct(Math.round(u * 10000) / 100);
  };
  for (const [k, slot] of [["session", "fiveHour"], ["weekly", "weekly"], ["monthly", "monthly"]] as const) {
    const row = asRec(inc[k]);
    const pct = row ? readPct(row) : undefined;
    if (row && pct !== undefined) setWindow(q, slot, pct, normReset(row.resets_at));
  }
  const allow = toFin(inc.allowance_usd), bal = toFin(inc.balance_usd);
  if (allow !== undefined && allow > 0 && bal !== undefined) {
    const used = normZero(Math.max(0, allow - bal));
    const pct = Number.isFinite(used) ? checkedPct(Math.round((used / allow) * 10000) / 100) : undefined;
    if (pct !== undefined) {
      const exp = normReset(asRec(inc.period)?.until);
      q.creditsUsd = { used, limit: allow, remaining: bal, percent: pct, utilizationRatio: pctToRatio(pct), ...(exp !== undefined ? { expiresAtMs: exp } : {}) };
    }
  }
  if (!hasRows(q)) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const finalized = finalizeQuota(q);
  const purchased = toFin(asRec(body.purchased)?.balance_usd);
  const inf = !finalized.creditsUsd || (purchased !== undefined && purchased <= 0)
    ? finalized : (() => { const { creditsUsd: _, ...rest } = finalized; return rest; })();
  return okEnvelope({ outcome: "ok", source: "ollama-cloud:balance", quota: finalized, inferenceQuota: inf });
}

function parseOllamaUse(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const lim = asRec(body.limits);
  if (!lim) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  for (const [k, slot] of [["session", "fiveHour"], ["weekly", "weekly"], ["monthly", "monthly"]] as const) {
    const u = toFin(asRec(lim[k])?.usage);
    const pct = u !== undefined && u >= 0 ? checkedPct(Math.round(u * 10000) / 100) : undefined;
    if (pct !== undefined) setWindow(q, slot, pct);
  }
  return hasRows(q) ? okQuota("ollama-cloud:usage", q) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseZai(payload: unknown, nowMs: number, legacyMode: boolean): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body || body.success === false) return parseErr("malformed_response", "upstream quota payload is malformed");
  const data = asRec(body.data) ?? body;
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  if (!legacyMode) {
    if (!Array.isArray(data.limits)) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
    for (const raw of data.limits) {
      const r = asRec(raw);
      if (!r || (r.type !== "TOKENS_LIMIT" && r.type !== "CREDIT_LIMIT")) continue;
      let pct = normPct(r.percentage);
      if (pct === undefined) {
        const u = toFin(r.currentValue), t = toFin(r.usage);
        if (u !== undefined && t !== undefined && t > 0) pct = checkedPct((u / t) * 100);
      }
      if (pct === undefined) continue;
      const reset = normReset(r.nextResetTime), unit = toFin(r.unit), num = toFin(r.number);
      if (unit === 3 && num === 5) setWindow(q, "fiveHour", pct, reset);
      else if (unit === 6 && num === 1) setWindow(q, "weekly", pct, reset);
    }
    return hasRows(q) ? okQuota("zai:quota-limit", q) : authEmpty();
  }
  const nested = asRec(data.quota);
  const pAt = (k: string) => normPct(data[k]) ?? (nested ? normPct(nested[k]) : undefined);
  const fh = pAt("fiveHourPercent") ?? pAt("fiveHourUsage") ?? pAt("fiveHourUsed");
  const wk = pAt("weeklyPercent") ?? pAt("weeklyUsage") ?? pAt("weeklyUsed");
  const mo = pAt("monthlyPercent") ?? pAt("mcpPercent") ?? pAt("monthlyMCPUsage");
  if (fh !== undefined) setWindow(q, "fiveHour", fh);
  if (wk !== undefined) setWindow(q, "weekly", wk);
  if (mo !== undefined) setWindow(q, "monthly", mo);
  if (!hasRows(q)) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const inf: ParsedVendorQuota = { ...q };
  delete inf.monthlyPercent;
  delete inf.monthlyUtilizationRatio;
  delete inf.monthlyResetAtMs;
  return okQuota("zai:quota-limit", q, { inferenceQuota: finalizeQuota(inf) });
}

function parseOpenRouter(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const data = asRec(body.data) ?? body;
  const limit = toFin(data.limit);
  if (limit === undefined || limit <= 0) return termFail();
  const rem = toFin(data.limit_remaining), usage = toFin(data.usage);
  const used = rem !== undefined ? Math.max(0, limit - rem) : usage !== undefined && usage >= 0 ? usage : undefined;
  if (used === undefined || !Number.isFinite(used)) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const pct = checkedPct((used / limit) * 100), left = Math.max(0, limit - used);
  if (pct === undefined || !Number.isFinite(left)) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  return okQuota("openrouter:key-info", { updatedAtMs: nowMs, customWindows: [makeWindow(`API credits ($${left.toFixed(2)} of $${limit.toFixed(2)} remaining)`, pct)] });
}

function parseAbliteration(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload), data = asRec(body?.data);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  if (!data) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const total = toFin(data.total_credits), used = toFin(data.total_usage);
  if (total === undefined || used === undefined || total < 0 || used < 0) return parseErr("malformed_response", "upstream quota payload is malformed");
  if (total === 0) return authEmpty();
  const pct = checkedPct((used / total) * 100), remaining = normZero(Math.max(0, total - used));
  if (pct === undefined || !Number.isFinite(remaining)) return parseErr("malformed_response", "upstream quota payload is malformed");
  return okQuota("abliteration:credits", { updatedAtMs: nowMs, creditsUsd: { used, limit: total, remaining, percent: pct, utilizationRatio: pctToRatio(pct) } });
}

function parseXai(payload: unknown, nowMs: number, legacy: boolean): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload), cfg = asRec(body?.config);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  if (!cfg) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  if (!legacy) {
    const per = asRec(cfg.currentPeriod);
    if (!per || per.type !== "USAGE_PERIOD_TYPE_WEEKLY") return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
    let pct = 0;
    if (cfg.creditUsagePercent !== undefined) {
      const n = normPct(cfg.creditUsagePercent);
      if (n === undefined) return parseErr("malformed_response", "upstream quota payload is malformed");
      pct = n;
    }
    setWindow(q, "weekly", pct, normReset(per.end));
    return okQuota("xai:grok-billing-credits", q);
  }
  const lim = toFin(asRec(cfg.monthlyLimit)?.val), used = toFin(asRec(cfg.used)?.val);
  if (lim === undefined || used === undefined || lim <= 0) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const pct = checkedPct((used * 100) / lim);
  if (pct === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  setWindow(q, "monthly", pct, normReset(cfg.billingPeriodEnd));
  return okQuota("xai:grok-billing", q);
}

export function dispatchSimpleOrCoreVendor(
  vendor: VendorQuotaVendor,
  payload: unknown,
  secondary: unknown,
  tertiary: unknown,
  nowMs: number,
): AbiResponse<VendorQuotaResponse> | null {
  switch (vendor) {
    case "cursor_period_usage": return parseCursorPeriod(payload, secondary, tertiary, nowMs);
    case "cursor_usage_summary": return parseCursorSummary(payload, nowMs);
    case "cursor_auth_usage": return parseCursorAuth(payload, nowMs);
    case "volcengine_afp": return parseVolcAfp(payload, nowMs);
    case "volcengine_coding_plan": return parseVolcCoding(payload, nowMs);
    case "ollama_cloud_balance": return parseOllamaBal(payload, nowMs);
    case "ollama_cloud_usage": return parseOllamaUse(payload, nowMs);
    case "zai_quota_limits": return parseZai(payload, nowMs, false);
    case "zai_quota_legacy": return parseZai(payload, nowMs, true);
    case "xai_weekly_credits": return parseXai(payload, nowMs, false);
    case "xai_legacy_billing": return parseXai(payload, nowMs, true);
    case "openrouter_key_info": return parseOpenRouter(payload, nowMs);
    case "abliteration_credits": return parseAbliteration(payload, nowMs);
    default: return null;
  }
}

export { FIVE_HOURS_MS };
