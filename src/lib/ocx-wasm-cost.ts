import {
  decOk, decodeEnum, decodeOptEnum, decodeOptStr, errFrom, invalidJson, isPlainObject, okEnvelope, requireObj,
  type AbiResponse, type DecodeResult, type SumProviderCostsRequest, type SumProviderCostsResponse,
  type UsageCostRequest, type UsageCostResponse, type WasmConfirmedPriorityRelation, type WasmContextTierRule,
  type WasmCost4, type WasmCostBreakdown, type WasmCostTokens, type WasmExtraTokenRates, type WasmPriceEntrySource,
  type WasmPriceTableEntry, type WasmPromptLengthComparison, type WasmPromptLengthPricing, type WasmUnpricedReason,
  type WasmUsageStatus, type WasmUsageTokenCounts,
} from "./ocx-wasm-contract";

const CACHE_WRITE_1H_OVER_5M = 2 / 1.25;
const MAX_COST_TOKENS = 1_000_000_000_000;
const MAX_CREDIT_PRICE_USD = 1_000_000;
const MAX_PROVIDER_CREDITS = 1_000_000_000;

const USAGE_STATUSES = new Set<WasmUsageStatus>(["reported", "estimated", "unreported", "unsupported"]);
const COMPARISONS = new Set<WasmPromptLengthComparison>(["gt", "gte"]);
const PRIORITY_RELATIONS = new Set<WasmConfirmedPriorityRelation>(["exclusive", "lower-bound", "stack"]);
const COST4_KEYS = new Set(["input", "output", "cacheRead", "cacheWrite"]);
const EXTRA_RATE_KEYS = new Set(["reasoning", "audioInput", "audioOutput", "imageInput", "imageOutput"]);
const USAGE_KEYS = new Set([
  "inputTokens", "outputTokens", "cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens",
  "cacheCreation1hInputTokens", "reasoningOutputTokens", "audioInputTokens", "audioOutputTokens",
  "imageInputTokens", "imageOutputTokens", "providerCredits",
]);
const TOKENS_KEYS = new Set([
  "input", "output", "cacheRead", "cacheWrite", "cacheWrite1h",
  "reasoning", "audioInput", "audioOutput", "imageInput", "imageOutput",
]);
const CONTEXT_TIER_KEYS = new Set(["thresholdInputTokens", "inclusive", "multiplier", "confirmedPriorityRelation"]);
const PRICE_ENTRY_KEYS = new Set(["provider", "modelId", "cost4", "extraRates", "promptLengthPricing", "contextTier", "multiplier"]);
const PROMPT_CUSTOM_KEYS = new Set(["mode", "thresholdTokens", "comparison", "rates"]);
const PROMPT_SIMPLE_KEYS = new Set(["mode"]);
const REQUEST_KEYS = new Set([
  "usageStatus", "usage", "tokens", "provider", "modelId", "cost4", "extraRates", "priceTable", "userOverlays",
  "promptLengthPricing", "contextTier", "confirmedFast", "priorityMultiplier", "ultrafastMultiplier",
  "creditPriceUsd", "reportedProviderCost", "acceptReportedCost", "cacheObserved", "observedInputTokens",
  "cacheReadTokens",
]);
const SUM_PROVIDER_KEYS = new Set(["readings"]);

const normZero = (v: number): number => (v === 0 ? 0 : v);
const finNonNeg = (v: number): boolean => Number.isFinite(v) && v >= 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function decodeOptNum(obj: Record<string, unknown>, key: string): DecodeResult<number | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  return isNum(v) ? decOk(v) : invalidJson(`${key} must be a finite number`);
}

function decodeOptBool(obj: Record<string, unknown>, key: string): DecodeResult<boolean | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  return typeof v === "boolean" ? decOk(v) : invalidJson(`${key} must be a boolean`);
}

function decodeCost4(raw: unknown): DecodeResult<WasmCost4> {
  const obj = requireObj(raw, COST4_KEYS, "cost4 must be an object");
  if (!obj.ok) return obj;
  const { input, output, cacheRead, cacheWrite } = obj.value;
  if (!isNum(input) || !isNum(output) || !isNum(cacheRead) || !isNum(cacheWrite)) {
    return invalidJson("cost4 requires finite numeric fields");
  }
  return decOk({ input, output, cacheRead, cacheWrite });
}

function decodeOptCost4(obj: Record<string, unknown>, key: string): DecodeResult<WasmCost4 | undefined> {
  const v = obj[key];
  return v === undefined || v === null ? decOk(undefined) : decodeCost4(v);
}

function fillOptNums<T extends object>(obj: Record<string, unknown>, keys: Iterable<string>, target: T): DecodeResult<T> {
  for (const key of keys) {
    const val = decodeOptNum(obj, key);
    if (!val.ok) return val;
    if (val.value !== undefined) (target as Record<string, number>)[key] = val.value;
  }
  return decOk(target);
}

function decodeOptExtraRates(raw: unknown): DecodeResult<WasmExtraTokenRates | undefined> {
  if (raw === undefined || raw === null) return decOk(undefined);
  const obj = requireObj(raw, EXTRA_RATE_KEYS, "extraRates must be an object");
  return obj.ok ? fillOptNums(obj.value, EXTRA_RATE_KEYS, {} as WasmExtraTokenRates) : obj;
}

function decodeOptPromptPricing(raw: unknown): DecodeResult<WasmPromptLengthPricing | undefined> {
  if (raw === undefined || raw === null) return decOk(undefined);
  if (!isPlainObject(raw)) return invalidJson("promptLengthPricing must be an object");
  if (raw.mode === "automatic" || raw.mode === "flat") {
    const check = requireObj(raw, PROMPT_SIMPLE_KEYS);
    return check.ok ? decOk({ mode: raw.mode }) : check;
  }
  if (raw.mode !== "custom") return invalidJson("promptLengthPricing.mode is invalid");
  const obj = requireObj(raw, PROMPT_CUSTOM_KEYS);
  if (!obj.ok) return obj;
  if (!isNum(obj.value.thresholdTokens)) return invalidJson("thresholdTokens must be a number");
  if (typeof obj.value.comparison !== "string" || !COMPARISONS.has(obj.value.comparison as WasmPromptLengthComparison)) {
    return invalidJson("comparison must be gt or gte");
  }
  const rates = decodeCost4(obj.value.rates);
  if (!rates.ok) return rates;
  return decOk({
    mode: "custom",
    thresholdTokens: obj.value.thresholdTokens,
    comparison: obj.value.comparison as WasmPromptLengthComparison,
    rates: rates.value,
  });
}

function decodeOptContextTier(raw: unknown): DecodeResult<WasmContextTierRule | undefined> {
  if (raw === undefined || raw === null) return decOk(undefined);
  const obj = requireObj(raw, CONTEXT_TIER_KEYS, "contextTier must be an object");
  if (!obj.ok) return obj;
  if (!isNum(obj.value.thresholdInputTokens) || typeof obj.value.inclusive !== "boolean") {
    return invalidJson("contextTier requires thresholdInputTokens and inclusive");
  }
  const mult = decodeCost4(obj.value.multiplier);
  if (!mult.ok) return mult;
  const rel = decodeOptEnum(obj.value.confirmedPriorityRelation, PRIORITY_RELATIONS, "confirmedPriorityRelation is invalid");
  if (!rel.ok) return rel;
  return decOk({
    thresholdInputTokens: obj.value.thresholdInputTokens,
    inclusive: obj.value.inclusive,
    multiplier: mult.value,
    ...(rel.value !== undefined ? { confirmedPriorityRelation: rel.value } : {}),
  });
}

function decodeOptPriceEntries(raw: unknown): DecodeResult<WasmPriceTableEntry[] | undefined> {
  if (raw === undefined || raw === null) return decOk(undefined);
  if (!Array.isArray(raw)) return invalidJson("price entries must be an array");
  const out: WasmPriceTableEntry[] = [];
  for (const item of raw) {
    const obj = requireObj(item, PRICE_ENTRY_KEYS, "price entry must be an object");
    if (!obj.ok) return obj;
    const o = obj.value;
    if (typeof o.provider !== "string" || typeof o.modelId !== "string") return invalidJson("price entry requires string provider and modelId");
    const [cost4, extraRates, promptLengthPricing, contextTier, multiplier] = [
      decodeCost4(o.cost4), decodeOptExtraRates(o.extraRates), decodeOptPromptPricing(o.promptLengthPricing),
      decodeOptContextTier(o.contextTier), decodeOptNum(o, "multiplier"),
    ] as const;
    for (const r of [cost4, extraRates, promptLengthPricing, contextTier, multiplier]) if (!r.ok) return r;
    out.push({
      provider: o.provider, modelId: o.modelId, cost4: unwrap(cost4),
      ...(unwrap(extraRates) ? { extraRates: unwrap(extraRates) } : {}),
      ...(unwrap(promptLengthPricing) ? { promptLengthPricing: unwrap(promptLengthPricing) } : {}),
      ...(unwrap(contextTier) ? { contextTier: unwrap(contextTier) } : {}),
      ...(unwrap(multiplier) !== undefined ? { multiplier: unwrap(multiplier) } : {}),
    });
  }
  return decOk(out);
}

const USAGE_OPT_KEYS = [
  "cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "cacheCreation1hInputTokens",
  "reasoningOutputTokens", "audioInputTokens", "audioOutputTokens", "imageInputTokens", "imageOutputTokens",
  "providerCredits",
] as const;
const TOKEN_OPT_KEYS = ["cacheWrite1h", "reasoning", "audioInput", "audioOutput", "imageInput", "imageOutput"] as const;

function decodeOptUsage(raw: unknown): DecodeResult<WasmUsageTokenCounts | undefined> {
  if (raw === undefined || raw === null) return decOk(undefined);
  const obj = requireObj(raw, USAGE_KEYS, "usage must be an object");
  if (!obj.ok) return obj;
  if (!isNum(obj.value.inputTokens) || !isNum(obj.value.outputTokens)) {
    return invalidJson("usage requires numeric inputTokens and outputTokens");
  }
  return fillOptNums(obj.value, USAGE_OPT_KEYS, { inputTokens: obj.value.inputTokens, outputTokens: obj.value.outputTokens });
}

function decodeOptTokens(raw: unknown): DecodeResult<WasmCostTokens | undefined> {
  if (raw === undefined || raw === null) return decOk(undefined);
  const obj = requireObj(raw, TOKENS_KEYS, "tokens must be an object");
  if (!obj.ok) return obj;
  if (!isNum(obj.value.input) || !isNum(obj.value.output) || !isNum(obj.value.cacheRead) || !isNum(obj.value.cacheWrite)) {
    return invalidJson("tokens requires numeric input, output, cacheRead, cacheWrite");
  }
  return fillOptNums(obj.value, TOKEN_OPT_KEYS, {
    input: obj.value.input, output: obj.value.output, cacheRead: obj.value.cacheRead, cacheWrite: obj.value.cacheWrite,
  });
}

function decodeDefaultBool(obj: Record<string, unknown>, key: string): DecodeResult<boolean> {
  const v = obj[key];
  if (v === undefined) return decOk(false);
  return typeof v === "boolean" ? decOk(v) : invalidJson(`${key} must be a boolean`);
}

function decodeDefaultUsageStatus(raw: unknown): DecodeResult<WasmUsageStatus> {
  return raw === undefined ? decOk("reported") : decodeEnum(raw, USAGE_STATUSES, "usageStatus is invalid");
}

const unwrap = <T>(res: DecodeResult<T>): T => (res as { ok: true; value: T }).value;

function decodeUsageCostRequest(raw: unknown): DecodeResult<UsageCostRequest> {
  const obj = requireObj(raw, REQUEST_KEYS);
  if (!obj.ok) return obj;
  const o = obj.value;
  const usageStatus = decodeDefaultUsageStatus(o.usageStatus);
  const usage = decodeOptUsage(o.usage);
  const tokens = decodeOptTokens(o.tokens);
  const provider = decodeOptStr(o, "provider");
  const modelId = decodeOptStr(o, "modelId");
  const cost4 = decodeOptCost4(o, "cost4");
  const extraRates = decodeOptExtraRates(o.extraRates);
  const priceTable = decodeOptPriceEntries(o.priceTable);
  const userOverlays = decodeOptPriceEntries(o.userOverlays);
  const promptLengthPricing = decodeOptPromptPricing(o.promptLengthPricing);
  const contextTier = decodeOptContextTier(o.contextTier);
  const confirmedFast = decodeDefaultBool(o, "confirmedFast");
  const priorityMultiplier = decodeOptNum(o, "priorityMultiplier");
  const ultrafastMultiplier = decodeOptNum(o, "ultrafastMultiplier");
  const creditPriceUsd = decodeOptNum(o, "creditPriceUsd");
  const reportedProviderCost = decodeOptCost4(o, "reportedProviderCost");
  const acceptReportedCost = decodeDefaultBool(o, "acceptReportedCost");
  const cacheObserved = decodeOptBool(o, "cacheObserved");
  const observedInputTokens = decodeOptNum(o, "observedInputTokens");
  const cacheReadTokens = decodeOptNum(o, "cacheReadTokens");
  for (const res of [
    usageStatus, usage, tokens, provider, modelId, cost4, extraRates, priceTable, userOverlays, promptLengthPricing,
    contextTier, confirmedFast, priorityMultiplier, ultrafastMultiplier, creditPriceUsd, reportedProviderCost,
    acceptReportedCost, cacheObserved, observedInputTokens, cacheReadTokens,
  ]) {
    if (!res.ok) return res;
  }
  return decOk({
    usageStatus: unwrap(usageStatus), usage: unwrap(usage), tokens: unwrap(tokens), provider: unwrap(provider),
    modelId: unwrap(modelId), cost4: unwrap(cost4), extraRates: unwrap(extraRates), priceTable: unwrap(priceTable),
    userOverlays: unwrap(userOverlays), promptLengthPricing: unwrap(promptLengthPricing),
    contextTier: unwrap(contextTier), confirmedFast: unwrap(confirmedFast),
    priorityMultiplier: unwrap(priorityMultiplier), ultrafastMultiplier: unwrap(ultrafastMultiplier),
    creditPriceUsd: unwrap(creditPriceUsd), reportedProviderCost: unwrap(reportedProviderCost),
    acceptReportedCost: unwrap(acceptReportedCost), cacheObserved: unwrap(cacheObserved),
    observedInputTokens: unwrap(observedInputTokens), cacheReadTokens: unwrap(cacheReadTokens),
  });
}

const validCost4 = (c: WasmCost4): boolean =>
  finNonNeg(c.input) && finNonNeg(c.output) && finNonNeg(c.cacheRead) && finNonNeg(c.cacheWrite);
const validExtraRates = (e?: WasmExtraTokenRates): boolean =>
  !e || [e.reasoning, e.audioInput, e.audioOutput, e.imageInput, e.imageOutput].every(v => v === undefined || finNonNeg(v));
const hasNonZero = (c: WasmCost4, e?: WasmExtraTokenRates): boolean =>
  c.input !== 0 || c.output !== 0 || c.cacheRead !== 0 || c.cacheWrite !== 0
  || (e !== undefined && [e.reasoning, e.audioInput, e.audioOutput, e.imageInput, e.imageOutput].some(v => v !== undefined && v !== 0));
const scaleCost4 = (c: WasmCost4, k: number): WasmCost4 => ({
  input: normZero(c.input * k), output: normZero(c.output * k), cacheRead: normZero(c.cacheRead * k), cacheWrite: normZero(c.cacheWrite * k),
});

function normalizeTokens(usage: WasmUsageTokenCounts): WasmCostTokens | null {
  const optFields = [
    usage.reasoningOutputTokens, usage.audioInputTokens, usage.audioOutputTokens,
    usage.imageInputTokens, usage.imageOutputTokens,
  ];
  if (optFields.some(v => v !== undefined && !finNonNeg(v))) return null;
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  const cacheWrite = usage.cacheCreationInputTokens ?? 0;
  const primaryRead = usage.cacheReadInputTokens ?? usage.cachedInputTokens ?? 0;
  const candidates = [primaryRead];
  if (usage.cacheReadInputTokens === undefined && usage.cachedInputTokens !== undefined && usage.cacheCreationInputTokens !== undefined) {
    candidates.push(Math.max(0, usage.cachedInputTokens - usage.cacheCreationInputTokens));
  }
  for (const cacheRead of candidates) {
    if (![input, output, cacheRead, cacheWrite].every(finNonNeg)) return null;
    if (cacheRead + cacheWrite > input) continue;
    const w1h = usage.cacheCreation1hInputTokens;
    return {
      input: normZero(Math.max(0, input - cacheRead - cacheWrite)),
      output: normZero(output),
      cacheRead: normZero(cacheRead),
      cacheWrite: normZero(cacheWrite),
      ...(w1h !== undefined && finNonNeg(w1h) && w1h > 0 ? { cacheWrite1h: normZero(Math.min(w1h, cacheWrite)) } : {}),
      ...(usage.reasoningOutputTokens !== undefined ? { reasoning: normZero(usage.reasoningOutputTokens) } : {}),
      ...(usage.audioInputTokens !== undefined ? { audioInput: normZero(usage.audioInputTokens) } : {}),
      ...(usage.audioOutputTokens !== undefined ? { audioOutput: normZero(usage.audioOutputTokens) } : {}),
      ...(usage.imageInputTokens !== undefined ? { imageInput: normZero(usage.imageInputTokens) } : {}),
      ...(usage.imageOutputTokens !== undefined ? { imageOutput: normZero(usage.imageOutputTokens) } : {}),
    };
  }
  return null;
}

const tokenBuckets = (t: WasmCostTokens): number[] => [
  t.input, t.output, t.cacheRead, t.cacheWrite, t.cacheWrite1h ?? 0,
  t.reasoning ?? 0, t.audioInput ?? 0, t.audioOutput ?? 0, t.imageInput ?? 0, t.imageOutput ?? 0,
];

function normalizeDirectTokens(t: WasmCostTokens): WasmCostTokens | null {
  if (!tokenBuckets(t).every(finNonNeg)) return null;
  const out: WasmCostTokens = {
    input: normZero(t.input), output: normZero(t.output), cacheRead: normZero(t.cacheRead), cacheWrite: normZero(t.cacheWrite),
  };
  for (const key of TOKEN_OPT_KEYS) if (t[key] !== undefined) out[key] = normZero(t[key]);
  return out;
}

function calcCost(tokens: WasmCostTokens, cost4: WasmCost4, extra?: WasmExtraTokenRates): { ok: true; cost: WasmCostBreakdown } | { ok: false; reason: WasmUnpricedReason } {
  const buckets = tokenBuckets(tokens);
  if (!buckets.every(finNonNeg)) return { ok: false, reason: "invalid_usage" };
  if (buckets.some(v => v > MAX_COST_TOKENS)) return { ok: false, reason: "tokens_out_of_bounds" };
  if (!validCost4(cost4) || !validExtraRates(extra)) return { ok: false, reason: "invalid_price" };
  const input = normZero(cost4.input * tokens.input / 1_000_000);
  const output = normZero(cost4.output * tokens.output / 1_000_000);
  const cacheRead = normZero(cost4.cacheRead * tokens.cacheRead / 1_000_000);
  const write1h = Math.min(tokens.cacheWrite1h ?? 0, tokens.cacheWrite);
  const cacheWrite = normZero((cost4.cacheWrite * (tokens.cacheWrite - write1h) + cost4.cacheWrite * CACHE_WRITE_1H_OVER_5M * write1h) / 1_000_000);
  const reasoning = extra?.reasoning !== undefined ? normZero(extra.reasoning * (tokens.reasoning ?? 0) / 1_000_000) : undefined;
  const pairCost = (ir?: number, or?: number, it?: number, ot?: number) =>
    (ir !== undefined || or !== undefined) ? normZero((ir ?? 0) * (it ?? 0) / 1_000_000 + (or ?? 0) * (ot ?? 0) / 1_000_000) : undefined;
  const audio = pairCost(extra?.audioInput, extra?.audioOutput, tokens.audioInput, tokens.audioOutput);
  const image = pairCost(extra?.imageInput, extra?.imageOutput, tokens.imageInput, tokens.imageOutput);
  const total = normZero(input + output + cacheRead + cacheWrite + (reasoning ?? 0) + (audio ?? 0) + (image ?? 0));
  if (![input, output, cacheRead, cacheWrite, total].every(Number.isFinite)) return { ok: false, reason: "overflow" };
  return {
    ok: true,
    cost: {
      input, output, cacheRead, cacheWrite,
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(audio !== undefined ? { audio } : {}),
      ...(image !== undefined ? { image } : {}),
      total,
    },
  };
}

function validProvider(cost: WasmCost4 | undefined): WasmCost4 | undefined {
  if (!cost || !validCost4(cost)) return undefined;
  const norm = scaleCost4(cost, 1);
  return Number.isFinite(norm.input + norm.output + norm.cacheRead + norm.cacheWrite) ? norm : undefined;
}

function evalCredit(creditPriceUsd: number | undefined, usage: WasmUsageTokenCounts | undefined) {
  if (creditPriceUsd === undefined || !usage) return { kind: "absent" as const };
  if (usage.providerCredits === undefined) {
    return usage.outputTokens === 0 ? { kind: "unrepresentable" as const } : { kind: "absent" as const };
  }
  const credits = usage.providerCredits;
  if (!finNonNeg(credits) || credits > MAX_PROVIDER_CREDITS || !finNonNeg(creditPriceUsd) || creditPriceUsd > MAX_CREDIT_PRICE_USD) {
    return { kind: "unrepresentable" as const };
  }
  const total = normZero(credits * creditPriceUsd);
  if (!Number.isFinite(total)) return { kind: "unrepresentable" as const };
  return {
    kind: "billed" as const,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
    billing: { source: "provider-credits" as const, providerCredits: normZero(credits), creditPriceUsd: normZero(creditPriceUsd) },
  };
}

function resolveRates(req: UsageCostRequest):
  | { ok: true; value: { cost4: WasmCost4; extraRates?: WasmExtraTokenRates; promptLengthPricing?: WasmPromptLengthPricing; contextTier?: WasmContextTierRule; source: WasmPriceEntrySource } | null }
  | { ok: false; reason: WasmUnpricedReason } {
  if (req.cost4) {
    if (!validCost4(req.cost4) || !validExtraRates(req.extraRates)) return { ok: false, reason: "invalid_price" };
    return { ok: true, value: { cost4: req.cost4, extraRates: req.extraRates, promptLengthPricing: req.promptLengthPricing, contextTier: req.contextTier, source: "catalog" } };
  }
  if (req.provider === undefined || req.modelId === undefined) return { ok: true, value: null };
  const match = (rows?: WasmPriceTableEntry[]) => rows?.find(e => e.provider === req.provider && e.modelId === req.modelId);
  const overlay = match(req.userOverlays);
  if (overlay) {
    if (!validCost4(overlay.cost4) || !validExtraRates(overlay.extraRates)) return { ok: false, reason: "invalid_price" };
    return { ok: true, value: { cost4: overlay.cost4, extraRates: overlay.extraRates ?? req.extraRates, promptLengthPricing: overlay.promptLengthPricing ?? req.promptLengthPricing, contextTier: overlay.contextTier ?? req.contextTier, source: "user" } };
  }
  const row = match(req.priceTable);
  if (!row) return { ok: true, value: null };
  if (!validCost4(row.cost4) || !validExtraRates(row.extraRates)) return { ok: false, reason: "invalid_price" };
  if (!hasNonZero(row.cost4, row.extraRates)) return { ok: true, value: null };
  let cost4 = row.cost4;
  if (row.multiplier !== undefined) {
    if (!Number.isFinite(row.multiplier) || row.multiplier <= 0 || row.multiplier > 1000) return { ok: false, reason: "invalid_price" };
    cost4 = scaleCost4(cost4, row.multiplier);
  }
  return { ok: true, value: { cost4, extraRates: row.extraRates ?? req.extraRates, promptLengthPricing: row.promptLengthPricing ?? req.promptLengthPricing, contextTier: row.contextTier ?? req.contextTier, source: "catalog" } };
}

function computeCacheHitRateFallback(req: UsageCostRequest): number | undefined {
  if (!req.cacheObserved || req.observedInputTokens === undefined || req.cacheReadTokens === undefined) return undefined;
  if (!Number.isFinite(req.observedInputTokens) || req.observedInputTokens <= 0 || !Number.isFinite(req.cacheReadTokens)) return undefined;
  return normZero(Math.max(0, Math.min(1, req.cacheReadTokens / req.observedInputTokens)));
}

function applyPromptLengthFallback(
  cost4: WasmCost4,
  rawInput: number | undefined,
  confirmedFast: boolean,
  policy: WasmPromptLengthPricing | undefined,
  rule: WasmContextTierRule | undefined,
): { ok: true; cost4: WasmCost4; contextTier?: "long"; customThresholdApplied: boolean; lowerBound: boolean } | { ok: false; reason: WasmUnpricedReason } {
  const unchanged = { ok: true as const, cost4, customThresholdApplied: false, lowerBound: false };
  const rel = rule?.confirmedPriorityRelation;
  if (policy?.mode === "flat") return unchanged;
  if (policy?.mode === "custom") {
    if (!finNonNeg(policy.thresholdTokens) || !validCost4(policy.rates)) return { ok: false, reason: "invalid_price" };
    const crossed = rawInput !== undefined && Number.isFinite(rawInput)
      && (policy.comparison === "gte" ? rawInput >= policy.thresholdTokens : rawInput > policy.thresholdTokens);
    if (!crossed || (confirmedFast && rel === "exclusive")) return unchanged;
    return { ok: true, cost4: policy.rates, customThresholdApplied: true, lowerBound: confirmedFast && rel === "lower-bound" };
  }
  if (rawInput === undefined || !rule) return unchanged;
  if (!validCost4(rule.multiplier)) return { ok: false, reason: "invalid_price" };
  const long = Number.isFinite(rawInput) && Number.isFinite(rule.thresholdInputTokens)
    && (rule.inclusive ? rawInput >= rule.thresholdInputTokens : rawInput > rule.thresholdInputTokens);
  if (!long || (confirmedFast && rel === "exclusive")) return unchanged;
  return {
    ok: true,
    cost4: {
      input: normZero(cost4.input * rule.multiplier.input), output: normZero(cost4.output * rule.multiplier.output),
      cacheRead: normZero(cost4.cacheRead * rule.multiplier.cacheRead), cacheWrite: normZero(cost4.cacheWrite * rule.multiplier.cacheWrite),
    },
    contextTier: "long",
    customThresholdApplied: false,
    lowerBound: confirmedFast && rel === "lower-bound",
  };
}

function applySpeedMultipliersFallback(
  req: UsageCostRequest,
  cost4: WasmCost4,
  contextTier: "long" | undefined,
  customThresholdApplied: boolean,
  lowerBound: boolean,
  rel: WasmConfirmedPriorityRelation | undefined,
): { ok: true; cost4: WasmCost4; appliedPriority?: number; lowerBound: boolean } | { ok: false; reason: WasmUnpricedReason } {
  if (req.ultrafastMultiplier !== undefined) {
    if (!Number.isFinite(req.ultrafastMultiplier) || req.ultrafastMultiplier <= 0) return { ok: false, reason: "invalid_price" };
    if (contextTier && rel !== "stack") return { ok: true, cost4, lowerBound: true };
    return { ok: true, cost4: scaleCost4(cost4, req.ultrafastMultiplier), lowerBound };
  }
  if (req.priorityMultiplier !== undefined) {
    if (!Number.isFinite(req.priorityMultiplier) || req.priorityMultiplier <= 0) return { ok: false, reason: "invalid_price" };
    const blocked = (Boolean(contextTier) && rel !== "stack") || (customThresholdApplied && Boolean(req.confirmedFast) && rel === "lower-bound");
    if (!blocked && req.priorityMultiplier !== 1) {
      return { ok: true, cost4: scaleCost4(cost4, req.priorityMultiplier), appliedPriority: req.priorityMultiplier, lowerBound };
    }
  }
  return { ok: true, cost4, lowerBound };
}

function reportedCostFallback(req: UsageCostRequest, normalized: WasmCostTokens | null, hitRate: number | undefined): UsageCostResponse | null {
  if (!req.acceptReportedCost || !normalized || evalCredit(req.creditPriceUsd, req.usage).kind !== "absent") return null;
  const valid = validProvider(req.reportedProviderCost);
  if (!valid) return null;
  return {
    priced: true, tokens: normalized,
    cost: { ...valid, total: normZero(valid.input + valid.output + valid.cacheRead + valid.cacheWrite) },
    reportedCost: true, ...(hitRate !== undefined ? { cacheHitRate: hitRate } : {}),
  };
}

function evalUsageCost(req: UsageCostRequest): UsageCostResponse {
  const hitRate = computeCacheHitRateFallback(req);
  const unpriced = (reason: WasmUnpricedReason, tokens?: WasmCostTokens): UsageCostResponse => ({
    priced: false, unpricedReason: reason, ...(tokens ? { tokens } : {}), ...(hitRate !== undefined ? { cacheHitRate: hitRate } : {}),
  });
  if (req.usageStatus !== "reported" && req.usageStatus !== "estimated") return unpriced("unmeasured_usage");
  const normalized = req.tokens ? normalizeDirectTokens(req.tokens) : (req.usage ? normalizeTokens(req.usage) : null);
  if (!req.tokens && !req.usage) return unpriced("invalid_usage");
  const resolved = resolveRates(req);
  if (!resolved.ok) return unpriced(resolved.reason, normalized ?? undefined);
  if (!resolved.value) return reportedCostFallback(req, normalized, hitRate) ?? unpriced("missing_price", normalized ?? undefined);
  const rawInput = req.usage ? req.usage.inputTokens : (normalized ? normalized.input + normalized.cacheRead + normalized.cacheWrite : undefined);
  const promptLen = applyPromptLengthFallback(
    resolved.value.cost4, rawInput, Boolean(req.confirmedFast), resolved.value.promptLengthPricing, resolved.value.contextTier,
  );
  if (!promptLen.ok) return unpriced(promptLen.reason, normalized ?? undefined);
  const rel = resolved.value.contextTier?.confirmedPriorityRelation;
  const speed = applySpeedMultipliersFallback(
    req, promptLen.cost4, promptLen.contextTier, promptLen.customThresholdApplied, promptLen.lowerBound, rel,
  );
  if (!speed.ok) return unpriced(speed.reason, normalized ?? undefined);
  const credit = evalCredit(req.creditPriceUsd, req.usage);
  if (credit.kind === "unrepresentable") return unpriced("credit_unrepresentable", normalized ?? undefined);
  const shared = {
    priced: true,
    ...(normalized ? { tokens: normalized } : {}),
    priceSource: resolved.value.source,
    ...(promptLen.contextTier ? { contextTier: promptLen.contextTier } : {}),
    ...(promptLen.customThresholdApplied ? { customThresholdApplied: true } : {}),
    ...(speed.appliedPriority !== undefined ? { priorityMultiplier: speed.appliedPriority } : {}),
    ...(hitRate !== undefined ? { cacheHitRate: hitRate } : {}),
  };
  if (credit.kind === "billed") return { ...shared, cost: credit.cost, billing: credit.billing };
  if (!normalized) return unpriced("invalid_usage");
  const calc = calcCost(normalized, speed.cost4, resolved.value.extraRates);
  if (!calc.ok) return unpriced(calc.reason, normalized);
  return { ...shared, cost: calc.cost, ...(speed.lowerBound ? { priorityLowerBound: true } : {}) };
}

export function dispatchCalculateUsageCostFallback(payload: unknown): AbiResponse<UsageCostResponse> {
  const dec = decodeUsageCostRequest(payload);
  return dec.ok ? okEnvelope(evalUsageCost(dec.value)) : errFrom(dec.error);
}

export function dispatchSumProviderCostsFallback(payload: unknown): AbiResponse<SumProviderCostsResponse> {
  const obj = requireObj(payload, SUM_PROVIDER_KEYS);
  if (!obj.ok) return errFrom(obj.error);
  if (!Array.isArray(obj.value.readings)) return errFrom({ code: "invalid_json", message: "readings must be an array" });
  const readings: Array<WasmCost4 | null> = [];
  for (const item of obj.value.readings) {
    if (item === null) { readings.push(null); continue; }
    const dec = decodeCost4(item);
    if (!dec.ok) return errFrom(dec.error);
    readings.push(dec.value);
  }
  const req: SumProviderCostsRequest = { readings };
  if (req.readings.length === 0) return okEnvelope({});
  const sum: WasmCost4 = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const reading of req.readings) {
    const valid = validProvider(reading ?? undefined);
    if (!valid) return okEnvelope({});
    sum.input += valid.input;
    sum.output += valid.output;
    sum.cacheRead += valid.cacheRead;
    sum.cacheWrite += valid.cacheWrite;
  }
  const valid = validProvider(sum);
  return valid
    ? okEnvelope({ cost: valid, total: normZero(valid.input + valid.output + valid.cacheRead + valid.cacheWrite) })
    : okEnvelope({});
}
