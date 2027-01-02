import {
  MAX_SAFE_JS_INTEGER, decOk, decodeEnum, decodeOptEnum, decodeOptStr, errEnvelope, errFrom,
  invalidJson, isNonNegInt, okEnvelope, requireObj, type AbiResponse, type DecodeResult,
} from "./ocx-wasm-contract";
import { dispatchBalanceOrCodingVendor } from "./ocx-wasm-quota-balance";
import {
  VENDOR_QUOTA_VENDORS, type ParsedQuotaWindow, type ParsedVendorQuota, type PooledQuotaRequest,
  type PooledQuotaResponse, type VendorQuotaRequest, type VendorQuotaResponse,
  type WasmPooledAccountInput, type WasmPooledWindowInput, type WasmPooledWindowOutput,
  type WasmQuotaPoolSource, type WasmQuotaPoolUnit, type WasmQuotaPoolWindowKind,
} from "./ocx-wasm-quota-contract";
import {
  asRec, checkedPct, dispatchSimpleOrCoreVendor, hasRows, makeWindow, normPct, normReset, normZero,
  okQuota, parseErr, parseIsoTimestampMs, pctToRatio, setWindow, toFin, usedPercentFromFrac,
} from "./ocx-wasm-quota-vendors";

const CODEX_CAPACITY_MAX_QUOTA_AGE_MS = 30 * 60 * 1000;
const VENDOR_REQ_KEYS = new Set([
  "vendor", "payload", "secondaryPayload", "tertiaryPayload", "nowMs",
  "isChinaHost", "knownFamiliesOnly", "includeClaudeExtraUsage",
]);
const POOLED_REQ_KEYS = new Set(["accounts", "nowMs"]);
const POOLED_ACC_KEYS = new Set(["eligible", "weight", "windows"]);
const POOLED_WIN_KEYS = new Set([
  "id", "kind", "label", "usedPercent", "used", "limit", "unit", "resetsAt",
  "windowSeconds", "scopeModel", "source", "observedAt", "exhausted",
]);
const WIN_KINDS = new Set<WasmQuotaPoolWindowKind>(["burst_5h", "daily", "weekly", "monthly", "credits", "custom"]);
const WIN_SOURCES = new Set<WasmQuotaPoolSource>(["measured", "header", "estimated"]);
const WIN_UNITS = new Set<WasmQuotaPoolUnit>(["requests", "tokens", "credits", "usd"]);
const isArgon = (t: string) => /(?:^|[^a-z0-9])argon(?:[^a-z0-9]|$)/i.test(t);
const unwrap = <T>(res: DecodeResult<T>): T => (res as { ok: true; value: T }).value;

type AnthWin = "5h" | "weekly" | "fable" | "opus" | "sonnet";
type AnthBucket = { window: AnthWin; row: Record<string, unknown>; field: "percent" | "utilization"; share?: number };
const ANTH_LEGACY: Record<AnthWin, string> = {
  "5h": "five_hour", weekly: "seven_day", fable: "seven_day_fable", opus: "seven_day_opus", sonnet: "seven_day_sonnet",
};
const ANTH_FAM_LABEL: Partial<Record<AnthWin, string>> = { fable: "Fable", opus: "Opus", sonnet: "Sonnet" };

function decodeOptBool(obj: Record<string, unknown>, key: string): DecodeResult<boolean> {
  const v = obj[key];
  if (v === undefined) return decOk(false);
  return typeof v === "boolean" ? decOk(v) : invalidJson(`${key} must be a boolean`);
}

function decodeOptFin(obj: Record<string, unknown>, key: string): DecodeResult<number | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  return typeof v === "number" && Number.isFinite(v) ? decOk(v) : invalidJson(`${key} must be a number`);
}

function anthScopedWindow(row: Record<string, unknown>): AnthWin | undefined {
  const disp = asRec(asRec(row.scope)?.model)?.display_name;
  if (typeof disp !== "string") return undefined;
  const cleaned = disp.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").toLowerCase();
  return (["fable", "opus", "sonnet"] as const).find(f => cleaned.includes(f));
}

function collectAnthropicLimits(body: Record<string, unknown>) {
  const selected = new Map<AnthWin, AnthBucket>(), displayOnly = new Map<AnthWin, AnthBucket>();
  const represented = new Set<AnthWin>(), scoped = new Map<number, AnthBucket>();
  let inactive: AnthBucket | undefined;
  let famEnum = Array.isArray(body.limits);
  for (const [i, raw] of (Array.isArray(body.limits) ? body.limits : []).entries()) {
    const r = asRec(raw);
    const w: AnthWin | undefined = r?.kind === "session" ? "5h" : r?.kind === "weekly_all" ? "weekly"
      : r?.kind === "weekly_scoped" ? anthScopedWindow(r) : undefined;
    if (!r || !w || represented.has(w)) { famEnum = false; continue; }
    represented.add(w);
    if (w === "5h" || w === "weekly") {
      if (r.is_active !== undefined && typeof r.is_active !== "boolean") famEnum = false;
      if (toFin(r.percent) === undefined) { famEnum = false; continue; }
      if (w === "5h" && r.is_active === false) { if (body.five_hour !== null) inactive = { window: w, row: r, field: "percent" }; continue; }
      if (w === "5h" && body.five_hour === null && r.is_active !== true) continue;
      selected.set(w, { window: w, row: r, field: "percent" });
    } else if (r.is_active === false) {
      const b: AnthBucket = { window: w, row: r, field: "percent" };
      displayOnly.set(w, b);
      scoped.set(i, b);
    } else if (r.is_active !== undefined && r.is_active !== true) {
      famEnum = false;
    } else {
      if (toFin(r.percent) === undefined) famEnum = false;
      const b: AnthBucket = { window: w, row: r, field: "percent" };
      selected.set(w, b);
      scoped.set(i, b);
    }
  }
  return { selected, displayOnly, represented, scoped, inactive, famEnum };
}

function applyAnthropicShares(body: Record<string, unknown>, scoped: Map<number, AnthBucket>): void {
  if (!Array.isArray(body.weekly_scoped_shares)) return;
  const conf = new Set<AnthBucket>();
  for (const raw of body.weekly_scoped_shares) {
    const s = asRec(raw), idx = s?.limit_index, allow = toFin(s?.allowance_percent_of_weekly);
    if (typeof idx !== "number" || !Number.isInteger(idx) || allow === undefined || allow <= 0 || allow > 100) continue;
    const b = scoped.get(idx);
    if (!b || conf.has(b)) continue;
    if (b.share !== undefined && b.share !== allow) { delete b.share; conf.add(b); } else b.share = allow;
  }
}

function parseAnthropicFallback(payload: unknown, nowMs: number, includeExtra: boolean): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const { selected, displayOnly, represented, scoped, inactive, famEnum } = collectAnthropicLimits(body);
  applyAnthropicShares(body, scoped);
  for (const w of Object.keys(ANTH_LEGACY) as AnthWin[]) {
    if (represented.has(w)) continue;
    const r = asRec(body[ANTH_LEGACY[w]]);
    if (r) { represented.add(w); selected.set(w, { window: w, row: r, field: "utilization" }); }
  }
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  const cw: ParsedQuotaWindow[] = [], dw: ParsedQuotaWindow[] = [];
  const mkFam = (b: AnthBucket): ParsedQuotaWindow | null => {
    const lbl = ANTH_FAM_LABEL[b.window], p = normPct(b.row[b.field]);
    return lbl && p !== undefined ? { ...makeWindow(lbl, p, normReset(b.row.resets_at)), scope: "model", ...(b.share !== undefined ? { weeklyAllowancePercent: b.share } : {}) } : null;
  };
  for (const w of Object.keys(ANTH_LEGACY) as AnthWin[]) {
    const b = selected.get(w);
    if (!b) continue;
    if (w === "5h" || w === "weekly") {
      const p = normPct(b.row[b.field]), r = normReset(b.row.resets_at);
      if (p !== undefined) setWindow(q, w === "5h" ? "fiveHour" : "weekly", p, r);
      else if (r !== undefined) { if (w === "5h") q.fiveHourResetAtMs = r; else q.weeklyResetAtMs = r; }
    } else { const fw = mkFam(b); if (fw) cw.push(fw); }
  }
  for (const w of Object.keys(ANTH_LEGACY) as AnthWin[]) { const b = displayOnly.get(w), fw = b ? mkFam(b) : null; if (fw) dw.push(fw); }
  const inactPct = inactive ? normPct(inactive.row.percent) : undefined;
  if (inactPct !== undefined) dw.unshift(makeWindow("5h", inactPct, normReset(inactive!.row.resets_at)));
  const ex = asRec(body.extra_usage);
  if (typeof ex?.is_enabled === "boolean") {
    if (!ex.is_enabled) { if (includeExtra) q.claudeExtraUsage = "disabled"; }
    else {
      const rep = normPct(ex.utilization), u = toFin(ex.used_credits), l = toFin(ex.monthly_limit);
      const ratio = u !== undefined && l !== undefined && l > 0 ? (u / l) * 100 : undefined;
      const mp = ratio !== undefined && Number.isFinite(ratio) ? checkedPct(Math.min(100, Math.max(rep ?? 0, ratio))) : rep;
      if (includeExtra) q.claudeExtraUsage = l === 0 || mp === 100 ? "exhausted" : "enabled";
      if (represented.size === 0 && mp !== undefined) setWindow(q, "monthly", mp);
    }
  }
  if (cw.length) q.customWindows = cw;
  if (dw.length) q.displayWindows = dw;
  const anyRow = q.fiveHourPercent !== undefined || q.weeklyPercent !== undefined || q.monthlyPercent !== undefined || cw.length > 0;
  return anyRow ? okQuota("anthropic:oauth-usage", q, { familyEnumeration: famEnum, ...(inactPct !== undefined ? { inactiveSessionPercent: inactPct } : {}) })
    : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function agPct(o: Record<string, unknown>): number | undefined {
  const t = asRec(o.remaining) ?? o;
  const f = toFin(t.remainingFraction) ?? toFin(t.remainingPercentage);
  return f === undefined ? undefined : usedPercentFromFrac(f);
}

function recordAgSummaryBucket(
  map: Map<string, ParsedQuotaWindow>,
  b: Record<string, unknown>,
  gf: "argon" | "gem" | "cla" | undefined,
  groupDisplayName: string | undefined,
  knownOnly: boolean,
): void {
  const p = agPct(b);
  if (p === undefined) return;
  const r = normReset(b.resetTime);
  const id = `${typeof b.bucketId === "string" ? b.bucketId : ""} ${typeof b.displayName === "string" ? b.displayName : ""}`;
  const bf = isArgon(id) ? "argon" : /(?:^|[^a-z0-9])gemini(?:[^a-z0-9]|$)/i.test(id) ? "gem"
    : /(?:^|[^a-z0-9])(?:claude|3p|gpt|opus|sonnet)(?:[^a-z0-9]|$)/i.test(id) ? "cla" : undefined;
  const ws = `${typeof b.window === "string" ? b.window : ""} ${id}`.toLowerCase();
  const isW = ws.includes("week"), is5 = ws.includes("5h") || ws.includes("five");
  const f = bf ?? gf;
  if (f === "argon") { const l = is5 ? "Argon" : isW ? "Argon (Weekly)" : ""; if (l && !map.has(l)) map.set(l, { ...makeWindow(l, p, r), modelId: "gemini-4-argon" }); }
  else if (f === "gem") { const l = is5 ? "Gem" : isW ? "Gem (Weekly)" : ""; if (l && !map.has(l)) map.set(l, makeWindow(l, p, r)); }
  else if (f === "cla") { const l = is5 ? "Cla" : isW ? "Cla (Weekly)" : ""; if (l && !map.has(l)) map.set(l, makeWindow(l, p, r)); }
  else if (!knownOnly) { const base = groupDisplayName ?? "Other", l = isW ? `${base} (Weekly)` : base; if (!map.has(l)) map.set(l, makeWindow(l, p, r)); }
}

function parseAntigravitySummary(payload: unknown, nowMs: number, knownOnly: boolean): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  if (!Array.isArray(body.groups) || body.groups.length === 0) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const map = new Map<string, ParsedQuotaWindow>();
  for (const rg of body.groups) {
    const g = asRec(rg);
    if (!g) continue;
    const rawGd = typeof g.displayName === "string" ? g.displayName : undefined;
    const gd = rawGd ?? "";
    const gn = `${gd} ${typeof g.description === "string" ? g.description : ""}`.toLowerCase();
    const gf = isArgon(gd) ? "argon" : gn.includes("gemini") ? "gem" : gn.includes("claude") || gn.includes("3p") || gn.includes("gpt") ? "cla" : undefined;
    for (const rb of Array.isArray(g.buckets) ? g.buckets : []) {
      const b = asRec(rb);
      if (b) recordAgSummaryBucket(map, b, gf, rawGd, knownOnly);
    }
  }
  const pref = ["Gem", "Gem (Weekly)", "Cla", "Cla (Weekly)", "Argon", "Argon (Weekly)"];
  const cw = [...map.values()].sort((a, b) => {
    const ia = pref.indexOf(a.label), ib = pref.indexOf(b.label);
    return ia !== -1 && ib !== -1 ? ia - ib : ia !== -1 ? -1 : ib !== -1 ? 1 : (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  });
  return cw.length ? okQuota("google-antigravity:retrieveUserQuotaSummary", { updatedAtMs: nowMs, customWindows: cw })
    : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function collectModelQuotaInfos(mi: Record<string, unknown>): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  const push = (v: unknown, tier?: string) => { const r = asRec(v); if (r) entries.push(tier ? { ...r, tier } : r); };
  if (Array.isArray(mi.quotaInfo)) mi.quotaInfo.forEach(x => push(x)); else push(mi.quotaInfo);
  if (Array.isArray(mi.quotaInfos)) mi.quotaInfos.forEach(x => push(x));
  const bt = asRec(mi.quotaInfoByTier);
  if (bt) for (const [t, v] of Object.entries(bt)) if (Array.isArray(v)) v.forEach(x => push(x, t)); else push(v, t);
  return entries;
}

function parseAntigravityModels(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const body = asRec(payload);
  if (!body) return parseErr("malformed_response", "upstream quota payload is malformed");
  const models = asRec(body.models);
  if (!models) return parseErr("unrecognized_response", "upstream quota payload has an unrecognized schema");
  const sum = new Map<string, ParsedQuotaWindow>(), mw: ParsedQuotaWindow[] = [], lbls = new Set(["Gem", "Cla"]);
  for (const mid of Object.keys(models).sort()) {
    const rawInfo = models[mid];
    const mi = asRec(rawInfo);
    if (!mi) continue;
    const dn = typeof mi.displayName === "string" ? mi.displayName : "";
    for (const qi of collectModelQuotaInfos(mi)) {
      const p = agPct(qi);
      if (p === undefined) continue;
      const r = normReset(qi.resetTime), tier = typeof qi.tier === "string" ? qi.tier : "";
      const hay = `${mid} ${dn} ${tier}`.toLowerCase();
      const fam = isArgon(`${mid} ${dn}`) ? null : hay.includes("gemini") ? "Gem" : ["claude", "opus", "sonnet", "gpt-oss", "gpt_oss"].some(k => hay.includes(k)) ? "Cla" : null;
      if (fam && !sum.has(fam)) sum.set(fam, makeWindow(fam, p, r));
      if (mid.trim() && mid.length <= 128 && mw.length < 256) {
        const tt = tier.length <= 64 ? tier.trim().slice(0, Math.max(0, 125 - mid.length)) : "";
        const base = `${mid}${tt ? ` · ${tt}` : ""}`;
        let ml = base;
        for (let ord = 2; lbls.has(ml); ord++) ml = `${base.slice(0, 128 - ` #${ord}`.length)} #${ord}`;
        lbls.add(ml);
        mw.push({ ...makeWindow(ml, p, r), modelId: mid });
      }
    }
  }
  const cw = [...(["Gem", "Cla"].flatMap(k => (sum.has(k) ? [sum.get(k)!] : []))), ...mw];
  return cw.length ? okQuota("google-antigravity:fetchAvailableModels", { updatedAtMs: nowMs, customWindows: cw })
    : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

function readKimiRow(val: unknown, fb?: Record<string, unknown>): [number, number | undefined] | null {
  const r = asRec(val);
  if (!r) return null;
  const qR = (o: Record<string, unknown>) => normReset(o.resetTime ?? o.resetAt ?? o.reset_time ?? o.reset_at);
  const rst = qR(r) ?? (fb ? qR(fb) : undefined);
  const lim = toFin(r.limit), u = toFin(r.used), rem = toFin(r.remaining);
  if (lim !== undefined && lim > 0) {
    if ((u !== undefined && u >= lim) || (rem !== undefined && rem <= 0)) return [100, rst];
    if (!((u !== undefined && u < 0) || (rem !== undefined && rem > lim))) {
      if (u !== undefined) { const p = checkedPct((u / lim) * 100); if (p !== undefined) return [p, rst]; }
      if (rem !== undefined) { const p = checkedPct(Math.min(((lim - rem) / lim) * 100, 99.999)); if (p !== undefined) return [p, rst]; }
    }
  }
  const rat = toFin(r.used_ratio ?? r.usedRatio);
  if (rat !== undefined && rat >= 0 && rat <= 1) { const p = checkedPct(rat * 100); if (p !== undefined) return [p, rst]; }
  const dir = normPct(r.utilization ?? r.percent ?? r.usedPercent ?? r.used_percent);
  return dir === undefined ? null : [dir, rst];
}

function parseKimiFallback(payload: unknown, nowMs: number): AbiResponse<VendorQuotaResponse> {
  const root = asRec(payload);
  if (!root) return parseErr("malformed_response", "upstream quota payload is malformed");
  const nested = asRec(root.data);
  const hasLeg = (b: Record<string, unknown>) => (b.usage != null || b.limits != null || b.totalQuota != null);
  const body = nested && !hasLeg(root) && hasLeg(nested) ? nested : root;
  let wk = readKimiRow(body.usage), fh: [number, number | undefined] | null = null, mo: [number, number | undefined] | null = null;
  const tot = readKimiRow(body.totalQuota);
  for (const c of [root, nested, asRec(root.quota), asRec(nested?.quota)]) {
    const u = asRec(c?.usages);
    if (u) { mo = readKimiRow(u.limit_month_total ?? u.monthTotal) ?? readKimiRow(u.limit_month_code ?? u.monthCode); if (mo) break; }
  }
  if (Array.isArray(body.limits)) {
    for (const ri of body.limits) {
      const it = asRec(ri);
      if (!it) continue;
      const dt = asRec(it.detail) ?? it, w = asRec(it.window) ?? {};
      const dur = toFin(w.duration ?? it.duration ?? dt.duration), unit = String(w.timeUnit ?? it.timeUnit ?? dt.timeUnit ?? "").toUpperCase();
      const lbl = [it.name, it.title, it.scope, dt.name, dt.title].filter((x): x is string => typeof x === "string").join(" ").toLowerCase();
      if (!fh && ((unit.includes("MINUTE") && dur === 300) || (unit.includes("HOUR") && dur === 5) || /(^|\b)5\s*(?:h|hour)/.test(lbl))) fh = readKimiRow(dt, w);
      if (!wk && ((unit.includes("DAY") && dur === 7) || (unit.includes("HOUR") && dur === 168) || /weekly|7\s*(?:d|day)/.test(lbl))) wk = readKimiRow(dt, w);
    }
  }
  const q: ParsedVendorQuota = { updatedAtMs: nowMs };
  if (fh) setWindow(q, "fiveHour", fh[0], fh[1]);
  if (wk) setWindow(q, "weekly", wk[0], wk[1]);
  if (mo) setWindow(q, "monthly", mo[0], mo[1]);
  if (tot) q.customWindows = [makeWindow("Total subscription credits", tot[0], tot[1])];
  return hasRows(q) ? okQuota("kimi:usages", q) : parseErr("no_quota_windows", "upstream quota payload contained no readable quota windows");
}

export function dispatchParseVendorQuotaFallback(rawPayload: unknown): AbiResponse<VendorQuotaResponse> {
  const obj = requireObj(rawPayload, VENDOR_REQ_KEYS);
  if (!obj.ok) return errFrom(obj.error);
  const o = obj.value;
  const vendor = decodeEnum(o.vendor, VENDOR_QUOTA_VENDORS, "vendor is invalid");
  if (!vendor.ok) return errFrom(vendor.error);
  if (o.payload === undefined) return errEnvelope("invalid_json", "payload is required");
  if (!isNonNegInt(o.nowMs)) return errEnvelope("invalid_json", "nowMs must be a non-negative integer");
  const isChina = decodeOptBool(o, "isChinaHost"), knownOnly = decodeOptBool(o, "knownFamiliesOnly"), incExtra = decodeOptBool(o, "includeClaudeExtraUsage");
  for (const r of [isChina, knownOnly, incExtra]) if (!r.ok) return errFrom(r.error);
  if (o.nowMs > MAX_SAFE_JS_INTEGER) return errEnvelope("invalid_timestamp", "nowMs must be a safe non-negative integer");
  const req: VendorQuotaRequest = {
    vendor: vendor.value, payload: o.payload, secondaryPayload: o.secondaryPayload, tertiaryPayload: o.tertiaryPayload,
    nowMs: o.nowMs, isChinaHost: unwrap(isChina), knownFamiliesOnly: unwrap(knownOnly), includeClaudeExtraUsage: unwrap(incExtra),
  };
  const core = dispatchSimpleOrCoreVendor(req.vendor, req.payload, req.secondaryPayload, req.tertiaryPayload, req.nowMs);
  if (core) return core;
  if (req.vendor === "anthropic_oauth_usage") return parseAnthropicFallback(req.payload, req.nowMs, Boolean(req.includeClaudeExtraUsage));
  if (req.vendor === "antigravity_quota_summary") return parseAntigravitySummary(req.payload, req.nowMs, Boolean(req.knownFamiliesOnly));
  if (req.vendor === "antigravity_available_models") return parseAntigravityModels(req.payload, req.nowMs);
  if (req.vendor === "kimi_usage") return parseKimiFallback(req.payload, req.nowMs);
  return dispatchBalanceOrCodingVendor(req.vendor, req.payload, req.secondaryPayload, req.tertiaryPayload, req.nowMs, Boolean(req.isChinaHost));
}

function decodePooledWindow(raw: unknown): DecodeResult<WasmPooledWindowInput> {
  const obj = requireObj(raw, POOLED_WIN_KEYS, "window must be an object");
  if (!obj.ok) return obj;
  const o = obj.value;
  if (typeof o.id !== "string" || typeof o.label !== "string" || typeof o.observedAt !== "string") {
    return invalidJson("window requires string id, label, observedAt");
  }
  const kind = decodeEnum(o.kind, WIN_KINDS, "window.kind is invalid");
  const source = decodeEnum(o.source, WIN_SOURCES, "window.source is invalid");
  const unit = decodeOptEnum(o.unit, WIN_UNITS, "window.unit is invalid");
  const resetsAt = decodeOptStr(o, "resetsAt"), scopeModel = decodeOptStr(o, "scopeModel");
  const usedPercent = decodeOptFin(o, "usedPercent"), used = decodeOptFin(o, "used");
  const limit = decodeOptFin(o, "limit"), windowSeconds = decodeOptFin(o, "windowSeconds");
  for (const r of [kind, source, unit, resetsAt, scopeModel, usedPercent, used, limit, windowSeconds]) if (!r.ok) return r;
  if (o.exhausted !== undefined && o.exhausted !== null && typeof o.exhausted !== "boolean") return invalidJson("window.exhausted must be a boolean");
  const up = unwrap(usedPercent), u = unwrap(used), l = unwrap(limit), un = unwrap(unit);
  const ra = unwrap(resetsAt), ws = unwrap(windowSeconds), sm = unwrap(scopeModel);
  return decOk({
    id: o.id, kind: unwrap(kind), label: o.label,
    source: unwrap(source), observedAt: o.observedAt,
    ...(up !== undefined ? { usedPercent: up } : {}),
    ...(u !== undefined ? { used: u } : {}),
    ...(l !== undefined ? { limit: l } : {}),
    ...(un !== undefined ? { unit: un } : {}),
    ...(ra !== undefined ? { resetsAt: ra } : {}),
    ...(ws !== undefined ? { windowSeconds: ws } : {}),
    ...(sm !== undefined ? { scopeModel: sm } : {}),
    ...(typeof o.exhausted === "boolean" ? { exhausted: o.exhausted } : {}),
  });
}

function decodePooledRequest(raw: unknown): DecodeResult<PooledQuotaRequest> {
  const obj = requireObj(raw, POOLED_REQ_KEYS);
  if (!obj.ok) return obj;
  if (!Array.isArray(obj.value.accounts)) return invalidJson("accounts must be an array");
  if (!isNonNegInt(obj.value.nowMs)) return invalidJson("nowMs must be a non-negative integer");
  const accounts: WasmPooledAccountInput[] = [];
  for (const item of obj.value.accounts) {
    const a = requireObj(item, POOLED_ACC_KEYS, "account must be an object");
    if (!a.ok) return a;
    if (typeof a.value.eligible !== "boolean" || typeof a.value.weight !== "number" || !Number.isFinite(a.value.weight) || !Array.isArray(a.value.windows)) {
      return invalidJson("account requires boolean eligible, finite weight, windows array");
    }
    const windows: WasmPooledWindowInput[] = [];
    for (const w of a.value.windows) {
      const dw = decodePooledWindow(w);
      if (!dw.ok) return dw;
      windows.push(dw.value);
    }
    accounts.push({ eligible: a.value.eligible, weight: a.value.weight, windows });
  }
  return decOk({ accounts, nowMs: obj.value.nowMs });
}

type CurWin = { raw: WasmPooledWindowInput; obsMs: number; rstMs?: number };
type LiveAcc = { weight: number; windows: CurWin[] };

function averagePooled(live: LiveAcc[]): WasmPooledWindowOutput[] {
  const groups = new Map<string, { first: WasmPooledWindowInput; entries: Array<[number, number]>; obs: number; rst?: number; ws: Set<number | undefined>; u: Set<WasmQuotaPoolUnit | undefined> }>();
  for (const acc of live) {
    for (const w of acc.windows) {
      if (w.raw.usedPercent === undefined || !Number.isFinite(w.raw.usedPercent)) continue;
      const g = groups.get(w.raw.id) ?? { first: w.raw, entries: [], obs: Infinity, ws: new Set(), u: new Set() };
      g.entries.push([acc.weight, w.raw.usedPercent]);
      g.obs = Math.min(g.obs, w.obsMs);
      if (w.rstMs !== undefined) g.rst = Math.min(g.rst ?? w.rstMs, w.rstMs);
      g.ws.add(w.raw.windowSeconds !== undefined ? normZero(w.raw.windowSeconds) : undefined);
      g.u.add(w.raw.unit);
      groups.set(w.raw.id, g);
    }
  }
  const out: WasmPooledWindowOutput[] = [];
  for (const [id, g] of groups) {
    const maxW = g.entries.reduce((m, [w]) => Math.max(m, w), 0);
    if (!Number.isFinite(maxW) || maxW <= 0 || g.obs < 0) continue;
    let tw = 0, cw = 0;
    for (const [w, pct] of g.entries) { const sw = w / maxW; tw += sw; cw += sw * pct; }
    const avg = checkedPct(Math.min(100, cw / tw));
    if (avg === undefined) continue;
    const unit = g.u.size === 1 ? g.u.values().next().value : undefined;
    const ws = g.ws.size === 1 ? g.ws.values().next().value : undefined;
    out.push({
      id, kind: g.first.kind, label: g.first.label, usedPercent: avg, utilizationRatio: pctToRatio(avg),
      ...(unit !== undefined ? { unit } : {}),
      ...(g.rst !== undefined ? { resetsAt: new Date(g.rst).toISOString(), resetAtMs: g.rst } : {}),
      ...(ws !== undefined ? { windowSeconds: ws } : {}),
      ...(g.first.scopeModel !== undefined ? { scopeModel: g.first.scopeModel } : {}),
      source: "estimated", observedAt: new Date(g.obs).toISOString(), observedAtMs: g.obs,
      exhausted: live.every(a => a.windows.some(w => w.raw.id === id && w.raw.exhausted === true)),
    });
  }
  return out;
}

function pooledAvailability(live: LiveAcc[], scope: string | undefined, label: string): WasmPooledWindowOutput | null {
  let obs = Infinity, rec = Infinity;
  for (const acc of live) {
    const blocks = acc.windows.filter(w => w.raw.exhausted === true && (w.raw.scopeModel === undefined || w.raw.scopeModel === scope));
    if (blocks.length === 0) return null;
    let ar = 0;
    for (const b of blocks) { obs = Math.min(obs, b.obsMs); ar = Math.max(ar, b.rstMs ?? Infinity); }
    rec = Math.min(rec, ar);
  }
  if (!Number.isFinite(obs) || obs < 0) return null;
  return {
    id: scope === undefined ? "availability" : `availability:${scope}`, kind: "custom", label,
    ...(Number.isFinite(rec) ? { resetsAt: new Date(rec).toISOString(), resetAtMs: rec } : {}),
    ...(scope !== undefined ? { scopeModel: scope } : {}),
    source: "estimated", observedAt: new Date(obs).toISOString(), observedAtMs: obs, exhausted: true,
  };
}

export function dispatchNormalizePooledQuotaFallback(rawPayload: unknown): AbiResponse<PooledQuotaResponse> {
  const dec = decodePooledRequest(rawPayload);
  if (!dec.ok) return errFrom(dec.error);
  const { accounts, nowMs } = dec.value;
  if (nowMs > MAX_SAFE_JS_INTEGER) return errEnvelope("invalid_timestamp", "nowMs must be a safe non-negative integer");
  const live: LiveAcc[] = accounts.filter(a => a.eligible && Number.isFinite(a.weight) && a.weight > 0).map(a => ({
    weight: a.weight,
    windows: a.windows.flatMap<CurWin>(w => {
      const obsMs = parseIsoTimestampMs(w.observedAt);
      if (obsMs === undefined || nowMs - obsMs > CODEX_CAPACITY_MAX_QUOTA_AGE_MS) return [];
      const parsedRst = w.resetsAt === undefined ? undefined : parseIsoTimestampMs(w.resetsAt);
      if (parsedRst !== undefined && parsedRst <= nowMs) return [];
      return [{ raw: w, obsMs, ...(parsedRst !== undefined && parsedRst > 0 ? { rstMs: parsedRst } : {}) }];
    }),
  }));
  if (live.length === 0) return okEnvelope({ windows: [] });
  const out = averagePooled(live);
  const overall = pooledAvailability(live, undefined, "Pool availability");
  if (overall) return okEnvelope({ windows: [...out, overall] });
  const scopes = new Map<string, string>();
  for (const w of live.flatMap(a => a.windows)) if (w.raw.scopeModel !== undefined && !scopes.has(w.raw.scopeModel)) scopes.set(w.raw.scopeModel, w.raw.label);
  for (const [scope, label] of scopes) {
    if (live.every(a => a.windows.some(w => w.raw.scopeModel === scope && w.raw.exhausted === true))) continue;
    const blocked = pooledAvailability(live, scope, `Pool availability (${label})`);
    if (blocked) out.push(blocked);
  }
  return okEnvelope({ windows: out });
}
