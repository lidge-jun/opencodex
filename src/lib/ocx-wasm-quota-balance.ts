import type { AbiResponse } from "./ocx-wasm-contract";
import type { ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaResponse, VendorQuotaVendor } from "./ocx-wasm-quota-contract";
import {
  FIVE_HOURS_MS, asRec, authEmpty, checkedPct, finalizeQuota, hasRows, makeWindow, normPct,
  normReset, normZero, okQuota, parseErr, pctToRatio, setWindow, termFail, toFin,
} from "./ocx-wasm-quota-vendors";

const MISTRAL_PLANS = new Set(["FREE", "INDIVIDUAL", "EDU", "TEAM"]);
const qReset = (r: Record<string, unknown>) => normReset(r.resetTime ?? r.resetAt ?? r.reset_time ?? r.reset_at);

function parseOpencodeGo(body: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const u = asRec(body.usage);
  if (!u) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  for (const [k, s] of [["rolling", "fiveHour"], ["weekly", "weekly"], ["monthly", "monthly"]] as const) {
    const r = asRec(u[k]), p = normPct(r?.percent);
    if (r && p !== undefined) setWindow(q, s, p, normReset(r.resetsAt));
  }
  return hasRows(q) ? okQuota("opencode-go:usage", q) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseCline(data: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  if (!Array.isArray(data.limits)) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  for (const raw of data.limits) {
    const r = asRec(raw), p = normPct(r?.percentUsed);
    if (!r || p === undefined) continue;
    const rst = normReset(r.resetsAt);
    if (r.type === "five_hour") setWindow(q, "fiveHour", p, rst);
    else if (r.type === "weekly") setWindow(q, "weekly", p, rst);
    else if (r.type === "monthly") setWindow(q, "monthly", p, rst);
  }
  return hasRows(q) ? okQuota("cline:plan-usage-limits", q) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseMinimax(body: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  if (asRec(body.base_resp)?.status_code !== 0 || !Array.isArray(body.model_remains)) {
    return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  }
  const gen = body.model_remains.map(asRec).find(r => r?.model_name === "general");
  if (!gen) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const cw: ParsedQuotaWindow[] = [];
  const fh = toFin(gen.current_interval_remaining_percent);
  const fhPct = fh !== undefined ? checkedPct(100 - fh) : undefined;
  if (fhPct !== undefined) cw.push(makeWindow("Coding Plan 5-hour", fhPct, normReset(gen.end_time)));
  if (gen.current_weekly_status === 1) {
    const wk = toFin(gen.current_weekly_remaining_percent);
    const wkPct = wk !== undefined ? checkedPct(100 - wk) : undefined;
    if (wkPct !== undefined) cw.push(makeWindow("Coding Plan weekly", wkPct, normReset(gen.weekly_end_time)));
  }
  return cw.length ? okQuota("minimax:token-plan-remains", { updatedAtMs: nowMs, customWindows: cw })
    : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseMoonshot(data: Record<string, unknown>, nowMs: number, isChinaHost: boolean): AbiResponse<VendorQuotaResponse> {
  const avail = toFin(data.available_balance);
  if (avail === undefined || avail < 0) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const v = toFin(data.voucher_balance), c = toFin(data.cash_balance), s = isChinaHost ? "¥" : "$", u = isChinaHost ? "CNY" : "USD";
  const lbl = v !== undefined && c !== undefined
    ? `Balance (${s}${avail.toFixed(2)} ${u} available, ${s}${v.toFixed(2)} voucher)`
    : `Balance (${s}${avail.toFixed(2)} ${u} available)`;
  return okQuota("moonshot:balance", { updatedAtMs: nowMs, customWindows: [makeWindow(lbl, 0)] });
}

function parseBf16(body: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const avail = toFin(asRec(body.balance)?.available_usd);
  if (avail === undefined || avail < 0) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const cw = [makeWindow(`USD balance ($${avail.toFixed(2)})`, 0)];
  const conc = asRec(body.concurrency), u = toFin(conc?.in_use), l = toFin(conc?.limit);
  if (u !== undefined && Number.isSafeInteger(u) && u >= 0 && l !== undefined && Number.isSafeInteger(l) && l > 0) {
    const pct = checkedPct((u / l) * 100);
    if (pct !== undefined) cw.push(makeWindow(`Concurrency (${u}/${l})`, pct));
  }
  return okQuota("bf16:account-me", { updatedAtMs: nowMs, customWindows: cw }, { displayOnly: true });
}

function parseCommandCode(data: Record<string, unknown>, secondary: unknown, tertiary: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const cr = asRec(data.credits), lims = asRec(data.windowLimits);
  if (!cr && !lims) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const cw = (v: unknown) => {
    const r = asRec(v), c = toFin(r?.cap), u = toFin(r?.used);
    if (!r || c === undefined || c <= 0 || u === undefined || u < 0) return null;
    const pct = checkedPct((u / c) * 100);
    return pct !== undefined ? [pct, qReset(r)] as const : null;
  };
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const f = cw(lims?.fiveHour), w = cw(lims?.weekly);
  if (f) setWindow(q, "fiveHour", f[0], f[1]);
  if (w) setWindow(q, "weekly", w[0], w[1]);
  const sub = asRec(asRec(secondary)?.data) ?? asRec(secondary), sum = asRec(asRec(tertiary)?.data) ?? asRec(tertiary);
  const pStart = typeof sub?.currentPeriodStart === "string" ? sub.currentPeriodStart.trim() : "";
  const used = toFin(sum?.totalCost) ?? toFin(sum?.totalMonthlyCredits);
  const pools = cr ? [cr.monthlyCredits, cr.purchasedCredits, cr.freeCredits].map(toFin).filter((x): x is number => x !== undefined) : [];
  if (cr && pStart && used !== undefined && used >= 0 && pools.length > 0) {
    const rem = pools.reduce((a, b) => a + Math.max(0, b), 0), lim = used + rem;
    const pct = Number.isFinite(rem) && Number.isFinite(lim) ? checkedPct(lim > 0 ? (used / lim) * 100 : 0) : undefined;
    if (pct !== undefined) {
      const purch = toFin(cr.purchasedCredits) ?? 0, exp = purch <= 0 ? normReset(sub?.currentPeriodEnd) : undefined;
      q.creditsUsd = { used, limit: normZero(lim), remaining: normZero(rem), percent: pct, utilizationRatio: pctToRatio(pct), ...(exp !== undefined ? { expiresAtMs: exp } : {}) };
    }
  }
  return hasRows(q) ? okQuota("command-code:credits", q) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseSynthetic(data: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const pAt = (k: string) => normPct(data[k]) ?? normPct((asRec(data.quota) ?? asRec(data.quotas))?.[k]);
  const sc = (lbl: string, v: unknown) => {
    const r = asRec(v), l = toFin(r?.limit), rq = toFin(r?.requests);
    if (!r || l === undefined || l <= 0 || rq === undefined || rq < 0) return null;
    const pct = checkedPct((100 * rq) / l);
    return pct !== undefined ? makeWindow(lbl, pct, normReset(r.renewsAt)) : null;
  };
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const fh = pAt("rollingFiveHourLimit"), wr = normPct(asRec(data.planWeeklyLimit)?.percentRemaining);
  const wk = pAt("weeklyTokenLimit") ?? (wr !== undefined ? 100 - wr : undefined);
  if (fh !== undefined) setWindow(q, "fiveHour", fh);
  if (wk !== undefined) setWindow(q, "weekly", wk);
  const sub = sc("Subscription", data.subscription);
  if (sub) q.customWindows = [sub];
  const inf = finalizeQuota({ ...q, ...(q.customWindows ? { customWindows: [...q.customWindows] } : {}) });
  const sh = asRec(data.search), sp = normPct(sh?.hourly);
  const sw = sp !== undefined ? makeWindow("Search hourly", sp) : sc("Search hourly", sh?.hourly);
  if (sw) q.customWindows = [...(q.customWindows ?? []), sw];
  return hasRows(q) ? okQuota("synthetic:quotas", q, { inferenceQuota: inf }) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseDeepseek(body: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  if (!Array.isArray(body.balance_infos)) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const ws: Array<{ currency: string; balance: number; granted?: number }> = [], seen = new Set<string>();
  for (const raw of body.balance_infos) {
    const r = asRec(raw);
    if (!r) continue;
    const g = toFin(r.granted_balance), b = toFin(r.total_balance) ?? g ?? toFin(r.topped_up_balance);
    if (b === undefined || b < 0) continue;
    const c = typeof r.currency === "string" ? r.currency.trim().toUpperCase() : "";
    if (!seen.has(c)) { seen.add(c); ws.push({ currency: c, balance: b, ...(g !== undefined ? { granted: g } : {}) }); }
  }
  if (!ws.length) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const rk = (c: string) => (c === "USD" ? 0 : c === "CNY" ? 1 : 2);
  ws.sort((a, b) => rk(a.currency) - rk(b.currency));
  const nz = ws.filter(w => w.balance > 0), sel = nz.length ? nz : ws.slice(0, 1);
  const customWindows = sel.map(w => {
    const s = w.currency === "CNY" ? "¥" : w.currency === "" || w.currency === "USD" ? "$" : `${w.currency} `;
    const lbl = w.granted !== undefined && w.granted > 0
      ? `API balance (${s}${w.balance.toFixed(2)} total, ${s}${w.granted.toFixed(2)} granted)`
      : `API balance (${s}${w.balance.toFixed(2)})`;
    return makeWindow(lbl, 0);
  });
  return okQuota("deepseek:balance", { updatedAtMs: nowMs, customWindows });
}

function parseVenice(data: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const bs = asRec(data.balances);
  const d = toFin(data.balance) ?? toFin(bs?.DIEM) ?? toFin(bs?.diem);
  const u = toFin(data.balance_usd) ?? toFin(bs?.USD) ?? toFin(bs?.usd);
  if (d === undefined && u === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const eu = toFin(data.diem_epoch_used), ea = toFin(data.diem_epoch_allocated);
  let dp = 0;
  if (ea !== undefined && ea > 0 && eu !== undefined) {
    const n = checkedPct((eu / ea) * 100);
    if (n === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
    dp = n;
  }
  const cw: ParsedQuotaWindow[] = [];
  if (d !== undefined) cw.push(makeWindow(`DIEM balance (${d.toFixed(2)})`, dp));
  if (u !== undefined) cw.push(makeWindow(`USD balance ($${u.toFixed(2)})`, 0));
  return okQuota("venice:billing-balance", { updatedAtMs: nowMs, customWindows: cw });
}

function parseDeepinfra(data: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const sb = toFin(data.stripe_balance);
  if (sb === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
  const sl = toFin(data.spending_limit), td = toFin(data.total_amount_due), avail = sb < 0 ? -sb : 0;
  if (sl !== undefined && sl > 0) {
    const spent = td !== undefined && td > 0 ? td : Math.max(0, sl - avail);
    const pct = Number.isFinite(spent) ? checkedPct((spent / sl) * 100) : undefined;
    if (pct === undefined) return parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
    return okQuota("deepinfra:billing-checklist", { updatedAtMs: nowMs, customWindows: [makeWindow(`Billing cycle spend ($${spent.toFixed(2)} of $${sl.toFixed(2)})`, pct)] });
  }
  return okQuota("deepinfra:billing-checklist", { updatedAtMs: nowMs, customWindows: [makeWindow(`Prepaid balance ($${avail.toFixed(2)})`, 0)] });
}

function parseNeuralwatt(data: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const sub = asRec(data.subscription), ku = toFin(sub?.kwh_used), ki = toFin(sub?.kwh_included);
  if (ku !== undefined && ki !== undefined && ki > 0) {
    const pct = checkedPct((ku / ki) * 100);
    if (pct !== undefined) setWindow(q, "fiveHour", pct, normReset(sub?.current_period_end));
  }
  const bal = asRec(data.balance), tc = toFin(bal?.total_credits_usd), rc = toFin(bal?.credits_remaining_usd);
  if (tc !== undefined && tc > 0 && rc !== undefined) {
    const used = Math.max(0, tc - rc), pct = Number.isFinite(used) ? checkedPct((used / tc) * 100) : undefined;
    if (pct !== undefined) q.customWindows = [makeWindow("Prepaid credits", pct)];
  }
  return hasRows(q) ? okQuota("neuralwatt:quota", q) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function vercelUsd(v: unknown): number | undefined {
  return typeof v === "string" && !/^[+-]?\d+(?:\.\d+)?$/.test(v.trim()) ? undefined : toFin(v);
}

function parseVercelPassWindow(pass: Record<string, unknown> | null) {
  const pw = asRec(pass?.window), lim = vercelUsd(pw?.limit), u = vercelUsd(pw?.used);
  const pwPct = pw && lim !== undefined && lim > 0 && u !== undefined ? checkedPct((u / lim) * 100) : undefined;
  if (!pw || lim === undefined || pwPct === undefined) return null;
  const pRst = normReset(pw.resets_at), pStart = normReset(pw.started_at);
  const fh = (pw.started_at === null && pw.resets_at === null)
    || (pRst !== undefined && pStart !== undefined && pRst - pStart === FIVE_HOURS_MS);
  return { pct: pwPct, lim, rst: pRst, fh };
}

function parseVercelAiGateway(body: Record<string, unknown>, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const bal = vercelUsd(body.balance);
  if (body.token_pass === null && bal !== undefined && bal <= 0) return authEmpty();
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const pass = asRec(body.token_pass);
  const pwin = parseVercelPassWindow(pass);
  const rawGr = pass?.granted === undefined && pwin?.fh ? pwin.lim / 0.2 : vercelUsd(pass?.granted);
  const gr = rawGr !== undefined && Number.isFinite(rawGr) ? rawGr : undefined;
  const rem = vercelUsd(pass?.remaining);
  if (pass && rem !== undefined) {
    const rst = normReset(pass.resets_at), mp = gr !== undefined && gr > 0 ? checkedPct(((gr - rem) / gr) * 100) : undefined;
    if (mp !== undefined) setWindow(q, "monthly", mp, rst);
    else if (pass.window === null) q.unknownBudgetWindows = [{ label: `Monthly Token Pass ($${rem.toFixed(2)} left)`, ...(rst !== undefined ? { resetAtMs: rst } : {}) }];
  }
  if (pwin?.fh) setWindow(q, "fiveHour", pwin.pct, pwin.rst);
  else if (pwin) q.customWindows = [makeWindow(`Token pass window ($${pwin.lim.toFixed(2)})`, pwin.pct, pwin.rst)];
  if (bal !== undefined && bal > 0) (q.unknownBudgetWindows ??= []).push({ label: `Credit balance ($${bal.toFixed(2)})` });
  return hasRows(q) ? okQuota("vercel-ai-gateway:credits", q, { displayOnly: true }) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function parseMistral(body: Record<string, unknown>, secondary: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const sub = asRec(secondary);
  if (!sub) return parseErr("malformed_response", "upstream quota payload is malformed");
  if (body.api_budget === undefined && body.vibe_budget === undefined) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const plan = typeof sub.plan_name === "string" && MISTRAL_PLANS.has(sub.plan_name) ? sub.plan_name : undefined;
  const cw: ParsedQuotaWindow[] = [], ub: Array<{ label: string; resetAtMs?: number }> = [];
  for (const [k, l] of [["api_budget", "API budget"], ["vibe_budget", "Vibe budget"]] as const) {
    const r = asRec(body[k]), rst = normReset(r?.reset_at), init = toFin(r?.initial_budget), pct = toFin(r?.usage_percentage);
    const curr = typeof r?.currency === "string" && /^[A-Za-z]{3}$/.test(r.currency) ? r.currency.toUpperCase() : undefined;
    if (init === undefined || init <= 0 || pct === undefined || pct < 0 || pct > 100 || !curr) {
      ub.push({ label: `${l}${plan ? ` (${plan})` : ""}`, ...(rst !== undefined ? { resetAtMs: rst } : {}) });
    } else {
      cw.push({ ...makeWindow(l, pct, rst), displayLabel: `${l} (${curr} ${(init * pct / 100).toFixed(2)} of ${curr} ${init.toFixed(2)} used${plan ? `; ${plan}` : ""})` });
    }
  }
  const q: ParsedVendorQuota = { updatedAtMs: nowMs, ...(cw.length ? { customWindows: cw } : {}), ...(ub.length ? { unknownBudgetWindows: ub } : {}) };
  return okQuota("mistral:budget", q, { displayOnly: true });
}

function parseA6api(data: Record<string, unknown>, secondary: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const tok = asRec(asRec(secondary)?.data) ?? asRec(secondary);
  if (!tok) return parseErr("malformed_response", "upstream quota payload is malformed");
  const unlim = tok.unlimited_quota === true || tok.unlimited_quota === 1 || tok.unlimited_quota === "true";
  const exp = normReset(tok.expires_at);
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  if (unlim) {
    q.creditsUsd = { used: 0, limit: 0, remaining: 0, percent: 0, utilizationRatio: 0, unlimited: true, ...(exp !== undefined ? { expiresAtMs: exp } : {}) };
    q.customWindows = [makeWindow("Unlimited API credits", 0)];
    return okQuota("a6api:billing", q);
  }
  const limU = toFin(data.hard_limit_usd), gr = toFin(tok.total_granted), us = toFin(tok.total_used), av = toFin(tok.total_available);
  if (limU === undefined || gr === undefined || us === undefined || av === undefined || limU <= 0 || gr <= 0 || us < 0 || av < 0 || Math.abs((us + av) - gr) > Math.abs(gr) * 1e-9) return termFail();
  const ppu = limU / gr, uUsd = normZero(us * ppu), rUsd = normZero(Math.max(0, av * ppu));
  if (!Number.isFinite(ppu) || !Number.isFinite(uUsd) || !Number.isFinite(rUsd)) return termFail();
  const pct = checkedPct((uUsd / limU) * 100);
  if (pct === undefined) return termFail();
  q.creditsUsd = { used: uUsd, limit: normZero(limU), remaining: rUsd, percent: pct, utilizationRatio: pctToRatio(pct), ...(exp !== undefined ? { expiresAtMs: exp } : {}) };
  q.customWindows = [makeWindow(`API credits ($${rUsd.toFixed(2)} of $${limU.toFixed(2)} remaining)`, pct)];
  return okQuota("a6api:billing", q);
}

export function dispatchBalanceOrCodingVendor(
  vendor: VendorQuotaVendor,
  payload: unknown,
  secondary: unknown,
  tertiary: unknown,
  nowMs: number,
  isChinaHost: boolean,
): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const data = asRec(body.data) ?? body;
  switch (vendor) {
    case "opencode_go_usage": return parseOpencodeGo(body, nowMs);
    case "cline_usage_limits": return parseCline(data, nowMs);
    case "minimax_remains": return parseMinimax(body, nowMs);
    case "moonshot_balance": return parseMoonshot(data, nowMs, isChinaHost);
    case "bf16_account_me": return parseBf16(body, nowMs);
    case "command_code_credits": return parseCommandCode(data, secondary, tertiary, nowMs);
    case "synthetic_quotas": return parseSynthetic(data, nowMs);
    case "deepseek_balance": return parseDeepseek(body, nowMs);
    case "venice_balance": return parseVenice(data, nowMs);
    case "deepinfra_checklist": return parseDeepinfra(data, nowMs);
    case "neuralwatt_quota": return parseNeuralwatt(data, nowMs);
    case "vercel_ai_gateway_credits": return parseVercelAiGateway(body, nowMs);
    case "mistral_budget": return parseMistral(body, secondary, nowMs);
    default: return parseA6api(data, secondary, nowMs);
  }
}
