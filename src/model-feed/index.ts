import { CODEX_REASONING_LEVELS, isNewReasoningLevel } from "../reasoning-levels";
import type { Cost4 } from "../usage/expected-prices";
import { COST4_RATE_KEYS, validCost4 } from "../usage/user-cost-validation";

/** The only payload schema accepted by this parser. */
export const MODEL_FEED_SCHEMA = "ocx.model-feed/1" as const;
/** Payload bytes are limited before UTF-8 decoding. */
export const MODEL_FEED_MAX_BYTES = 1_048_576;
/** Each known list may contain at most this many rows. */
export const MODEL_FEED_MAX_ROWS = 2_000;
/** IDs and aliases are ASCII, 1 to 128 characters, with no whitespace or controls. */
export const MODEL_FEED_MAX_ID_LENGTH = 128;
/** Token limits are positive safe integers no greater than one billion. */
export const MODEL_FEED_MAX_TOKEN_LIMIT = 1_000_000_000;
/** Authoring sources accepted by model and price rows. */
export const MODEL_FEED_SOURCES = Object.freeze(["vendor-docs", "vendor-api", "vendor-announcement", "measured", "other"] as const);
/** Input modalities accepted by the existing provider capability contract. */
export const MODEL_FEED_INPUT_MODALITIES = Object.freeze(["text", "image", "audio", "video"] as const);
/** Fixed request-rule values from the feed design. */
export const MODEL_FEED_RULE_VALUES = Object.freeze({
  thinking: Object.freeze(["adaptive-only", "budget-only", "both"] as const),
  thinkingOff: Object.freeze(["disabled", "between-tools", "unsupported"] as const),
  forcedToolChoice: Object.freeze(["accepted", "refused"] as const),
  sampling: Object.freeze(["accepted", "one-of", "refused"] as const),
});

export type ModelFeedVendor = string;
export type ModelFeedSource = typeof MODEL_FEED_SOURCES[number];
export type ModelFeedInputModality = typeof MODEL_FEED_INPUT_MODALITIES[number];
/** A known level, or a well-formed name that this client has no rank for. */
export type ModelFeedReasoningEffort = string;
export type ModelFeedRequestRuleName = keyof typeof MODEL_FEED_RULE_VALUES;
export type ModelFeedRequestRuleValue = (typeof MODEL_FEED_RULE_VALUES)[ModelFeedRequestRuleName][number];

export interface ModelFeedRequestRules {
  readonly thinking?: (typeof MODEL_FEED_RULE_VALUES.thinking)[number];
  readonly thinkingOff?: (typeof MODEL_FEED_RULE_VALUES.thinkingOff)[number];
  readonly forcedToolChoice?: (typeof MODEL_FEED_RULE_VALUES.forcedToolChoice)[number];
  readonly sampling?: (typeof MODEL_FEED_RULE_VALUES.sampling)[number];
}

export interface ModelFeedModel {
  readonly vendor: ModelFeedVendor;
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly successorOf?: string;
  readonly contextWindow?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly inputModalities?: readonly ModelFeedInputModality[];
  readonly reasoningEfforts?: readonly ModelFeedReasoningEffort[];
  readonly defaultReasoningEffort?: ModelFeedReasoningEffort;
  readonly requestRules?: ModelFeedRequestRules;
  readonly source: ModelFeedSource;
  readonly verifiedAt: string;
}

export interface ModelFeedPrice {
  readonly vendor: ModelFeedVendor;
  readonly id: string;
  readonly usdPerMillion: Cost4;
  readonly effectiveFrom: string;
  readonly source: ModelFeedSource;
  readonly verifiedAt: string;
}

export interface ModelFeed {
  readonly schema: typeof MODEL_FEED_SCHEMA;
  readonly revision: number;
  readonly issuedAt: string;
  readonly models: readonly ModelFeedModel[];
  readonly prices: readonly ModelFeedPrice[];
  readonly findModel: (vendor: string, id: string) => ModelFeedModel | undefined;
  readonly pricesFor: (vendor: string, id: string) => readonly ModelFeedPrice[];
}

export type ModelFeedIgnoredReason =
  | "unknown-top-level-field"
  | "unknown-top-level-list"
  | "model-unknown-field"
  | "model-unknown-requirement"
  | "model-unknown-modality"
  | "model-unknown-source"
  | "model-unknown-rule-name"
  | "model-unknown-rule-value"
  | "model-invalid-type"
  | "model-invalid-number"
  | "model-invalid-value"
  | "price-unknown-field"
  | "price-unknown-requirement"
  | "price-unknown-source"
  | "price-invalid-type"
  | "price-invalid-number"
  | "price-invalid-value"
  | "model-conflict"
  | "price-conflict";

export type ModelFeedParseError =
  | "invalid-input"
  | "payload-too-large"
  | "invalid-utf8"
  | "invalid-json"
  | "noncanonical-json"
  | "root-not-object"
  | "schema-unsupported"
  | "invalid-revision"
  | "invalid-issued-at"
  | "known-list-not-array"
  | "known-list-too-large";

export type ModelFeedParseResult =
  | { readonly ok: true; readonly feed: ModelFeed; readonly ignored: Readonly<Partial<Record<ModelFeedIgnoredReason, number>>> }
  | { readonly ok: false; readonly error: ModelFeedParseError };

const MODEL_FIELDS = new Set([
  "vendor", "id", "aliases", "successorOf", "contextWindow", "maxInputTokens", "maxOutputTokens",
  "inputModalities", "reasoningEfforts", "defaultReasoningEffort", "requestRules", "source", "verifiedAt", "requires",
]);
const PRICE_FIELDS = new Set(["vendor", "id", "usdPerMillion", "effectiveFrom", "source", "verifiedAt", "requires"]);
const RULE_VALUES = new Map<string, ReadonlySet<string>>(
  Object.entries(MODEL_FEED_RULE_VALUES).map(([name, values]) => [name, new Set(values)]),
);
const validVendor = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const SOURCES = new Set<string>(MODEL_FEED_SOURCES);
const MODALITIES = new Set<string>(MODEL_FEED_INPUT_MODALITIES);
const REASONING_EFFORTS = new Set<string>(["none", "minimal", ...CODEX_REASONING_LEVELS.map(level => level.effort)]);
/** Labels can gain words after this client was released. A new one costs that value, not the row. */
const LABEL = /^[a-z][a-z0-9-]{0,31}$/;

function feedSource(value: string, kind: "model" | "price", counts: Map<ModelFeedIgnoredReason, number>): ModelFeedSource {
  if (SOURCES.has(value)) return value as ModelFeedSource;
  increment(counts, `${kind}-unknown-source`);
  return "other";
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

function validUtcTimestamp(value: unknown): value is string {
  return typeof value === "string"
    && /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/.test(value)
    && validDate(value.slice(0, 10));
}

function validId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MODEL_FEED_MAX_ID_LENGTH
    && !/^[A-Za-z][A-Za-z0-9.-]*:\/\//.test(value)
    && /^[A-Za-z0-9._:/-]+$/.test(value);
}

function increment(counts: Map<ModelFeedIgnoredReason, number>, reason: ModelFeedIgnoredReason): void {
  counts.set(reason, (counts.get(reason) ?? 0) + 1);
}

function checkRowFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, kind: "model" | "price", counts: Map<ModelFeedIgnoredReason, number>): ModelFeedIgnoredReason | undefined {
  for (const key of Object.keys(value)) if (!allowed.has(key)) increment(counts, `${kind}-unknown-field`);
  if (value.requires === undefined) return undefined;
  if (!Array.isArray(value.requires) || value.requires.length > 32
    || !value.requires.every((name: unknown) => typeof name === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name))) return `${kind}-invalid-value`;
  if (value.requires.some((name: string) => !allowed.has(name) || name === "requires")) return `${kind}-unknown-requirement`;
  return undefined;
}

function isUniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function validPositiveToken(value: unknown): "ok" | "type" | "number" {
  if (typeof value !== "number") return "type";
  return Number.isSafeInteger(value) && value > 0 && value <= MODEL_FEED_MAX_TOKEN_LIMIT ? "ok" : "number";
}

function parseModelRow(value: unknown, counts: Map<ModelFeedIgnoredReason, number>): { row?: ModelFeedModel; reason?: ModelFeedIgnoredReason } {
  if (!plainObject(value)) return { reason: "model-invalid-type" };
  const unknown = checkRowFields(value, MODEL_FIELDS, "model", counts);
  if (unknown) return { reason: unknown };
  if (typeof value.vendor !== "string" || typeof value.id !== "string" || typeof value.source !== "string"
    || typeof value.verifiedAt !== "string") return { reason: "model-invalid-type" };
  if (!validVendor(value.vendor) || !validId(value.id) || !LABEL.test(value.source)
    || !validDate(value.verifiedAt)) return { reason: "model-invalid-value" };
  if (value.aliases !== undefined) {
    if (!Array.isArray(value.aliases) || !value.aliases.every(item => typeof item === "string")) return { reason: "model-invalid-type" };
    if (value.aliases.length > 16 || !value.aliases.every(validId)
      || !isUniqueStrings(value.aliases)) return { reason: "model-invalid-value" };
  }
  if (value.successorOf !== undefined && typeof value.successorOf !== "string") return { reason: "model-invalid-type" };
  if (value.successorOf !== undefined && !validId(value.successorOf)) return { reason: "model-invalid-value" };
  for (const field of ["contextWindow", "maxInputTokens", "maxOutputTokens"] as const) {
    if (value[field] === undefined) continue;
    const status = validPositiveToken(value[field]);
    if (status === "type") return { reason: "model-invalid-type" };
    if (status === "number") return { reason: "model-invalid-number" };
  }
  if (value.inputModalities !== undefined) {
    if (!Array.isArray(value.inputModalities) || !value.inputModalities.every(item => typeof item === "string")) return { reason: "model-invalid-type" };
    if (value.inputModalities.length === 0 || !value.inputModalities.every(item => LABEL.test(item))
      || !isUniqueStrings(value.inputModalities)) return { reason: "model-invalid-value" };
  }
  if (value.reasoningEfforts !== undefined) {
    if (!Array.isArray(value.reasoningEfforts) || !value.reasoningEfforts.every(item => typeof item === "string")) return { reason: "model-invalid-type" };
    if (!value.reasoningEfforts.every(item => REASONING_EFFORTS.has(item) || isNewReasoningLevel(item)) || !isUniqueStrings(value.reasoningEfforts)) return { reason: "model-invalid-value" };
  }
  if (value.defaultReasoningEffort !== undefined && typeof value.defaultReasoningEffort !== "string") return { reason: "model-invalid-type" };
  if (value.defaultReasoningEffort !== undefined
    && (!(REASONING_EFFORTS.has(value.defaultReasoningEffort) || isNewReasoningLevel(value.defaultReasoningEffort)) || (Array.isArray(value.reasoningEfforts) && !value.reasoningEfforts.includes(value.defaultReasoningEffort)))) return { reason: "model-invalid-value" };
  let requestRules: ModelFeedRequestRules | undefined;
  if (value.requestRules !== undefined) {
    if (!plainObject(value.requestRules)) return { reason: "model-invalid-type" };
    const rules = value.requestRules;
    const parsedRules: Record<string, string> = {};
    for (const [name, ruleValue] of Object.entries(rules)) {
      const values = RULE_VALUES.get(name);
      if (!values) return { reason: "model-unknown-rule-name" };
      if (typeof ruleValue !== "string" || !values.has(ruleValue)) return { reason: "model-unknown-rule-value" };
      parsedRules[name] = ruleValue;
    }
    requestRules = Object.freeze(parsedRules) as ModelFeedRequestRules;
  }
  const listed = value.inputModalities as string[] | undefined;
  const inputModalities = listed?.filter((item): item is ModelFeedInputModality => MODALITIES.has(item)) ?? [];
  for (let unknown = (listed?.length ?? 0) - inputModalities.length; unknown > 0; unknown--) increment(counts, "model-unknown-modality");
  const row: ModelFeedModel = {
    vendor: value.vendor as ModelFeedVendor,
    id: value.id,
    ...(value.aliases === undefined ? {} : { aliases: Object.freeze([...value.aliases]) }),
    ...(value.successorOf === undefined ? {} : { successorOf: value.successorOf }),
    ...(value.contextWindow === undefined ? {} : { contextWindow: value.contextWindow as number }),
    ...(value.maxInputTokens === undefined ? {} : { maxInputTokens: value.maxInputTokens as number }),
    ...(value.maxOutputTokens === undefined ? {} : { maxOutputTokens: value.maxOutputTokens as number }),
    ...(inputModalities.length === 0 ? {} : { inputModalities: Object.freeze(inputModalities) }),
    ...(value.reasoningEfforts === undefined ? {} : { reasoningEfforts: Object.freeze([...(value.reasoningEfforts as ModelFeedReasoningEffort[])]) }),
    ...(value.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: value.defaultReasoningEffort as ModelFeedReasoningEffort }),
    ...(requestRules === undefined ? {} : { requestRules }),
    source: feedSource(value.source, "model", counts),
    verifiedAt: value.verifiedAt,
  };
  return { row: Object.freeze(row) };
}

function parsePriceRow(value: unknown, counts: Map<ModelFeedIgnoredReason, number>): { row?: ModelFeedPrice; reason?: ModelFeedIgnoredReason } {
  if (!plainObject(value)) return { reason: "price-invalid-type" };
  const unknown = checkRowFields(value, PRICE_FIELDS, "price", counts);
  if (unknown) return { reason: unknown };
  if (!validVendor(value.vendor) || !validId(value.id)
    || !validDate(value.effectiveFrom) || typeof value.source !== "string" || !LABEL.test(value.source)
    || !validDate(value.verifiedAt)) return { reason: "price-invalid-value" };
  if (!plainObject(value.usdPerMillion)) return { reason: "price-invalid-type" };
  for (const key of Object.keys(value.usdPerMillion)) {
    if (!COST4_RATE_KEYS.includes(key as typeof COST4_RATE_KEYS[number])) increment(counts, "price-unknown-field");
  }
  const ratesOnly = Object.fromEntries(COST4_RATE_KEYS.map(key => [key, (value.usdPerMillion as Record<string, unknown>)[key]]));
  if (!validCost4(ratesOnly) || ratesOnly.input === 0 && ratesOnly.output === 0) {
    const rates = value.usdPerMillion as Record<string, unknown>;
    if (COST4_RATE_KEYS.some(key => typeof rates[key] !== "number")) return { reason: "price-invalid-type" };
    return { reason: "price-invalid-number" };
  }
  const row: ModelFeedPrice = Object.freeze({
    vendor: value.vendor as ModelFeedVendor,
    id: value.id,
    usdPerMillion: Object.freeze({
      input: ratesOnly.input,
      output: ratesOnly.output,
      cacheRead: ratesOnly.cacheRead,
      cacheWrite: ratesOnly.cacheWrite,
    }),
    effectiveFrom: value.effectiveFrom,
    source: feedSource(value.source, "price", counts),
    verifiedAt: value.verifiedAt,
  });
  return { row };
}

function modelClaimKey(vendor: string, id: string): string { return `${vendor}:${id.toLowerCase().replaceAll(".", "-")}`; }
function priceKey(row: Pick<ModelFeedPrice, "vendor" | "id" | "effectiveFrom">): string {
  return `${modelClaimKey(row.vendor, row.id)}:${row.effectiveFrom}`;
}

function settleModels(rows: readonly ModelFeedModel[], counts: Map<ModelFeedIgnoredReason, number>): ModelFeedModel[] {
  const claims = new Map<string, number[]>();
  rows.forEach((row, index) => {
    for (const id of new Set([row.id, ...(row.aliases ?? [])].map(id => id.toLowerCase().replaceAll(".", "-")))) {
      const indexes = claims.get(modelClaimKey(row.vendor, id)) ?? [];
      indexes.push(index);
      claims.set(modelClaimKey(row.vendor, id), indexes);
    }
  });
  const conflicts = new Set<number>();
  for (const indexes of claims.values()) if (indexes.length > 1) for (const index of indexes) conflicts.add(index);
  for (const index of conflicts) increment(counts, "model-conflict");
  return rows.filter((_row, index) => !conflicts.has(index));
}

function settlePrices(rows: readonly ModelFeedPrice[], counts: Map<ModelFeedIgnoredReason, number>): ModelFeedPrice[] {
  const keys = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const indexes = keys.get(priceKey(row)) ?? [];
    indexes.push(index);
    keys.set(priceKey(row), indexes);
  });
  const conflicts = new Set<number>();
  for (const indexes of keys.values()) if (indexes.length > 1) for (const index of indexes) conflicts.add(index);
  for (const index of conflicts) increment(counts, "price-conflict");
  return rows.filter((_row, index) => !conflicts.has(index));
}

function makeFeed(root: Record<string, unknown>, models: readonly ModelFeedModel[], prices: readonly ModelFeedPrice[]): ModelFeed {
  const modelEntries: Array<readonly [string, ModelFeedModel]> = [];
  for (const row of models) for (const id of [row.id, ...(row.aliases ?? [])]) modelEntries.push([modelClaimKey(row.vendor, id), row]);
  const modelIndex = new Map(modelEntries);
  const priceIndex = new Map<string, ModelFeedPrice[]>();
  for (const row of prices) {
    const key = modelClaimKey(row.vendor, row.id);
    const entries = priceIndex.get(key) ?? [];
    entries.push(row);
    priceIndex.set(key, entries);
  }
  for (const entries of priceIndex.values()) { entries.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom)); Object.freeze(entries); }
  const emptyPrices: readonly ModelFeedPrice[] = Object.freeze([]);
  return Object.freeze({
    schema: MODEL_FEED_SCHEMA,
    revision: root.revision as number,
    issuedAt: root.issuedAt as string,
    models: Object.freeze([...models]),
    prices: Object.freeze([...prices]),
    findModel: (vendor: string, id: string) => modelIndex.get(modelClaimKey(vendor, id)),
    pricesFor: (vendor: string, id: string) => priceIndex.get(modelClaimKey(vendor, id)) ?? emptyPrices,
  });
}

export function parseModelFeedPayload(bytes: Uint8Array): ModelFeedParseResult {
  try {
    if (!(bytes instanceof Uint8Array)) return { ok: false, error: "invalid-input" };
    if (bytes.byteLength > MODEL_FEED_MAX_BYTES) return { ok: false, error: "payload-too-large" };
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return { ok: false, error: "invalid-utf8" }; }
    if (text.startsWith("\ufeff")) return { ok: false, error: "noncanonical-json" };
    let parsed: unknown;
    try { parsed = JSON.parse(text) as unknown; } catch { return { ok: false, error: "invalid-json" }; }
    if (JSON.stringify(parsed) !== text) return { ok: false, error: "noncanonical-json" };
    if (!plainObject(parsed)) return { ok: false, error: "root-not-object" };
    if (parsed.schema !== MODEL_FEED_SCHEMA) return { ok: false, error: "schema-unsupported" };
    if (typeof parsed.revision !== "number" || !Number.isSafeInteger(parsed.revision) || parsed.revision <= 0) {
      return { ok: false, error: "invalid-revision" };
    }
    if (!validUtcTimestamp(parsed.issuedAt)) return { ok: false, error: "invalid-issued-at" };
    for (const key of ["models", "prices"] as const) {
      if (Object.hasOwn(parsed, key) && !Array.isArray(parsed[key])) return { ok: false, error: "known-list-not-array" };
      if (Array.isArray(parsed[key]) && parsed[key].length > MODEL_FEED_MAX_ROWS) return { ok: false, error: "known-list-too-large" };
    }
    const counts = new Map<ModelFeedIgnoredReason, number>();
    for (const [key, value] of Object.entries(parsed)) {
      if (["schema", "revision", "issuedAt", "models", "prices"].includes(key)) continue;
      increment(counts, Array.isArray(value) ? "unknown-top-level-list" : "unknown-top-level-field");
    }
    const models: ModelFeedModel[] = [];
    for (const row of (parsed.models as unknown[] | undefined) ?? []) {
      const result = parseModelRow(row, counts);
      if (result.row) models.push(result.row);
      else increment(counts, result.reason!);
    }
    const prices: ModelFeedPrice[] = [];
    for (const row of (parsed.prices as unknown[] | undefined) ?? []) {
      const result = parsePriceRow(row, counts);
      if (result.row) prices.push(result.row);
      else increment(counts, result.reason!);
    }
    const settledModels = settleModels(models, counts);
    const settledPrices = settlePrices(prices, counts);
    return {
      ok: true,
      feed: makeFeed(parsed, settledModels, settledPrices),
      ignored: Object.freeze(Object.assign(Object.create(null) as Partial<Record<ModelFeedIgnoredReason, number>>, Object.fromEntries(counts))),
    };
  } catch {
    return { ok: false, error: "invalid-input" };
  }
}
