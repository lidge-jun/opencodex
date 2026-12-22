import { CURSOR_CAPABILITIES } from "../adapters/cursor/catalog";
import { normalizeCursorClaudeId } from "../adapters/cursor/claude-id";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";

/**
 * Provider key the compiled price catalogs are written under. Both Anthropic OAuth instances run
 * the same models at the same published prices, so Pool 2 reads Pool 1's rows. Callers apply this
 * only to the built-in catalogs; operator-supplied overlays and tiers stay keyed exactly.
 */
export function pricingFamilyProvider(provider: string): string {
  return isAnthropicInstanceId(provider) ? "anthropic" : provider;
}
import type { PromptLengthPricing } from "../types/provider";

/**
 * Expected-price overlay for models whose jawcode cost rows are missing or all-zero
 * (subscription/OAuth surfaces). Sourced from official pricing pages only
 * (devlog/_plan/260720_toks_speed_price_columns/003 — Luna research, main-verified).
 *
 * Status semantics:
 * - "verified": official page opened directly; the 4-tuple is the published API price.
 * - "verified-derived": mapped from a verified base-model price (for example an
 *   effort-suffix variant); propagates `estimated=true` downstream.
 * - "unverified": research lead only. NEVER registered here and never returned by
 *   the resolver — unverified prices live in the 003 §5 backlog until promoted.
 */

export interface Cost4 {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Upper bound for a user-configured USD-per-1M-token rate. Real prices are far
 * below this (the most expensive published models cost a few hundred USD/M);
 * the bound keeps `rate * tokens / 1e6` finite for any token count a usage log
 * can plausibly hold, so an overlay cannot overflow the estimate to Infinity
 * and serialize cost fields as null.
 */
export { MAX_COST4_RATE } from "./cost-limits";

export type ExpectedPriceStatus = "verified" | "verified-derived" | "unverified";

export interface ExpectedPriceOverlay {
  provider: string;
  modelId: string;
  cost4: Cost4;
  /** User-owned context policy; catalog rows leave this absent. */
  promptLengthPricing?: PromptLengthPricing;
  source: string;
  verifiedAt: string;
  status: ExpectedPriceStatus;
}

const GEMINI_31_PRO: Cost4 = { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 };
const GPT56_SOL: Cost4 = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
const GPT6_ASTRA: Cost4 = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
const ASTRA_API_PRICING = "https://developers.openai.com/api/docs/models/gpt-6-astra";
/**
 * GPT-6 Sol and Luna API list prices (released 2026-09-22; the changelog publishes input, cached
 * input and output). Cache write follows the 1.25x-input convention every OpenAI row here uses.
 */
const GPT6_SOL: Cost4 = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
const GPT6_LUNA: Cost4 = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const GPT6_API_PRICING = "https://developers.openai.com/api/docs/changelog (2026-09-22: GPT-6 Sol $2 / $0.20 cached / $10; GPT-6 Luna $0.10 / $0.01 cached / $0.50)";
/**
 * GPT-6.1 Sol API list prices (released 2026-09-29). Same input, output and cache write as GPT-6
 * Sol; only cached input halves, to $0.10. Prompts over 272K take the OPENAI_LONG_CONTEXT tier.
 */
const GPT61_SOL: Cost4 = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const GPT61_SOL_API_PRICING = "https://developers.openai.com/api/docs/pricing (2026-09-30: GPT-6.1 Sol $2 / $0.10 cached / $2.50 cache write / $10; >272K $4 / $0.20 / $5 / $15)";
/** GPT-6.1 Terra (2026-10-26): 30-minute cache writes; >272K reprices the whole request. */
const GPT61_TERRA: Cost4 = { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 };
const GPT61_TERRA_API_PRICING = "https://developers.openai.com/api/docs/models/gpt-6.1-terra (2026-10-27: GPT-6.1 Terra $1 / $0.05 cached / $1.25 cache write / $5; >272K $2 / $0.10 / $2.50 / $7.50)";
/**
 * Daybreak aliases. `daybreak-*-latest` never appears in the pricing table itself — only its
 * current snapshot does — so these tuples are the snapshot's published rates and carry
 * `verified-derived`. That status also keeps the `estimated` marker on, which matters more
 * here than for a normal row: OpenAI can repoint an alias at a differently-priced model.
 * Red = gpt-5.6-cyber (12.50 / 1.25 / 15.625 / 75, cache write = 1.25x uncached input).
 * Blue = gpt-5.6-sol. Verified 2026-08-11 against the pricing page's Cyber models table.
 */
const DAYBREAK_RED: Cost4 = { input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 15.625 };
const GPT56_TERRA: Cost4 = { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 };
const GPT56_LUNA: Cost4 = { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 };
const GEMINI_36_FLASH: Cost4 = { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 };
// Gemini 3.7 Flash launch promotion: Google publishes $0.75 in / $3.75 out per 1M
// through 2026-12-31, stepping up to $1.50 / $7.50 on 2027-01-01. Revisit this row
// then — the promotional rate is dated on the pricing page, not open-ended.
const GEMINI_37_FLASH: Cost4 = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 };
// Gemini 3.8 Flash carries the same published promotional shape as 3.7 through 2026-12-31,
// rising to $1.50 / $7.50 on 2027-01-01. A SEPARATE constant on purpose: equal today, but
// aliasing them would silently drag 3.8 along if 3.7's row is ever re-verified differently.
const GEMINI_38_FLASH: Cost4 = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 };
// Gemini 4 Argon and Carbon list rate: $4 in / $20 out (thinking included) / $0.20 cached per 1M.
// Google's $2 / $10 / $0.10 introductory rate through 2026-11-30 is a time-boxed promo and, like
// DEVIN_SWE2_NOTE, is not baked in. No free tier. Implicit caching only, so no cache-write price.
// Two constants on purpose: equal today, but one model's re-verification must not drag the other.
const GEMINI_4_ARGON: Cost4 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
const GEMINI_4_CARBON: Cost4 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
// Standard paid Gemini API rates. Antigravity uses the same token rates as an
// estimated reference. Its generation usage reports cache hits but no cache-write count.
const GEMINI_4_API_RATES = [
  { modelId: "gemini-4-hydrogen", cost4: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 } },
  { modelId: "gemini-4-neon", cost4: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } },
].map(row => ({
  ...row,
  source: `https://ai.google.dev/gemini-api/docs/pricing#${row.modelId} (Standard paid tier)`,
  verifiedAt: "2026-11-19",
}));
const MINIMAX_M21_HIGHSPEED: Cost4 = { input: 0.6, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 };
const KIMI_K3: Cost4 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 };
// K3.1 Pro and its highspeed variant: flat 1M-context pricing (no context tiering). Like K3,
// cacheWrite is the default 5-minute TTL rate; the 1h tier ($4 / $8) is not modelled.
const KIMI_K31_PRO: Cost4 = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 };
const KIMI_K31_PRO_HIGHSPEED: Cost4 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 };
const KIMI_K27_CODE: Cost4 = { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95 };
const KIMI_K27_CODE_HIGHSPEED: Cost4 = { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 1.9 };
const KIMI_K26: Cost4 = { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0.95 };
const KIMI_K25: Cost4 = { input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0.6 };
/*
 * Z.AI GLM list prices (USD / 1M tokens), verified 2026-09-13 against
 * https://docs.z.ai/guides/overview/pricing. Neither z.ai nor bigmodel.cn
 * publishes a cache-write rate — both list cache storage as limited-time free,
 * an open-beta promotion the vendor may change or end — so cacheWrite is 0 as a
 * 2026-09-13 snapshot, not a guaranteed rate; re-check the pricing page before
 * relying on it long-term. glm-4.5-flash and glm-4.7-flash are officially
 * "Free" and deliberately get no rows: a zero-cost overlay is inert in the
 * resolver, which requires a nonzero tuple. glm-5-turbo / glm-5v-turbo are
 * published only in CNY on bigmodel.cn and stay unregistered — the same hold
 * the xiaomi CNY rows took in devlog/_fin/260720_toks_speed_price_columns/003.
 * glm-4.5 (0.6/2.2/0.11), glm-4.5-air (0.2/1.1/0.03) and glm-4.5v (0.6/1.8/0.11)
 * are verified on the same page but no registered provider exposes them, so
 * they have no constants here.
 */
const GLM_46: Cost4 = { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 };
const GLM_46V: Cost4 = { input: 0.3, output: 0.9, cacheRead: 0.05, cacheWrite: 0 };
const GLM_47: Cost4 = { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 };
const GLM_5: Cost4 = { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 };
const GLM_51: Cost4 = { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 };
const GLM_52: Cost4 = { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 };
const GLM_53: Cost4 = { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 };
const GLM_53_FLASH: Cost4 = { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 };
const QWEN38_MAX: Cost4 = { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 };
// Anthropic official list prices (USD / 1M tokens). Cache write uses the published 5-minute rate;
// writes the usage reports as 1-hour (cache_creation.ephemeral_1h_input_tokens) are priced at
// 2x base input through CACHE_WRITE_1H_OVER_5M in cost.ts.
const CLAUDE_SONNET_46: Cost4 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const CLAUDE_OPUS_46: Cost4 = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
// Claude Fable 5.1: 10 / 50, 5m cache write 12.50. Cache hits are 0.025x base input
// (0.25) on Fable 5.1 — NOT the 0.1x (1.00) that Fable 5 and every other family use;
// the pricing page footnote calls this out explicitly. Verified 2026-09-02.
const CLAUDE_FABLE_51: Cost4 = { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 };
// Claude Fable 5.2 (claude-fable-5-2, released 2026-11-09): 8 / 40, 5m cache write 10.00, and the
// same 0.025x cache-hit footnote as Fable 5.1 (0.20). Fast mode is exactly 2x (16 / 80) and is
// priced through PRIORITY_PRICING_RULES below. Verified 2026-11-10.
const CLAUDE_FABLE_52: Cost4 = { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 };
// Opus 5 was first priced from the maintainer's confirmation that it matched Opus 4.6. The
// pricing page now lists it at that same 5 / 25 / 0.50 / 6.25 tuple (re-verified 2026-09-23).
const CLAUDE_OPUS_5 = CLAUDE_OPUS_46;
const CURSOR_OPUS_48 = CLAUDE_OPUS_46;
// Claude Opus 5.5 (claude-opus-5-5, released 2026-09-22): 4 / 20, 5m cache write 5.00. Cache
// hits are 0.05x base input (0.20), a model-specific footnote on the pricing page, NOT the
// 0.1x most families use. 1M context and 128K output at one flat rate (no long-context tier).
const CLAUDE_OPUS_55: Cost4 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
// Claude Sonnet 5.5 (claude-sonnet-5-5, released 2026-09-28): the Sonnet 5 tuple, 2 / 10, 5m cache
// write 2.50; cache hits cut to 0.05x (0.10) on 2026-10-08. No fast mode or long-context tier.
const CLAUDE_SONNET_55: Cost4 = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
// Claude Opus 5.6 and Sonnet 5.6 (released 2026-12-21): flat 1M-context pricing, with cache hits
// at 0.05x input and adaptive effort low..max (medium default).
const CLAUDE_OPUS_56: Cost4 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const CLAUDE_SONNET_56: Cost4 = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
// Haiku 5.5 (2026-10-07): <=100K prompt base tuple; every rate is 5x above 100K.
const CLAUDE_HAIKU_55: Cost4 = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const ANTHROPIC_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing (official; 5m cache-write tier)";
const CLAUDE_OPUS_5_SOURCE = `anthropic official Claude Opus 5 ${ANTHROPIC_PRICING}`;
const CLAUDE_OPUS_55_SOURCE = `anthropic official Claude Opus 5.5 ${ANTHROPIC_PRICING}; cache hit = 0.05x base input`;
const CLAUDE_OPUS_56_SOURCE = `anthropic official Claude Opus 5.6 ${ANTHROPIC_PRICING}; cache hit = 0.05x base input`;
const CLAUDE_FABLE_52_SOURCE = `anthropic official Claude Fable 5.2 ${ANTHROPIC_PRICING}; cache hit = 0.025x base input`;
const CURSOR_FABLE_52_PRICING = "https://cursor.com/docs/models/claude-fable-5-2 (same list rate as Anthropic: 8 / 40, cache write 10, cache read 0.20)";
const CLAUDE_SONNET_55_SOURCE = `anthropic official Claude Sonnet 5.5 ${ANTHROPIC_PRICING}; cache hit = 0.05x base input (2026-10-08 cut)`;
const CLAUDE_SONNET_56_SOURCE = `anthropic official Claude Sonnet 5.6 ${ANTHROPIC_PRICING}; cache hit = 0.05x base input`;
const CLAUDE_HAIKU_55_SOURCE = `anthropic official Claude Haiku 5.5 ${ANTHROPIC_PRICING}; >100K prompt prices every token category at 5x`;
const CURSOR_HAIKU_55_PRICING = "https://cursor.com/docs/models/claude-haiku-5-5 (same base and >100K rates as Anthropic)";
const DEVIN_HAIKU_55_SOURCE = `derived (preemptive): Devin live catalog and modelCostData do not list claude-haiku-5-5 yet; Anthropic reference price ${ANTHROPIC_PRICING}`;
const VENICE_55_SOURCE = "derived: Venice listing on https://models.dev/api.json (2026-10-08), 1.25x Anthropic list price";
// Exact lookup must cover regular effort ids as well as every spelling Cursor can emit.
const CURSOR_HAIKU_55_IDS = ["claude-haiku-5-5", "claude-haiku-5.5", "claude-5.5-haiku"].flatMap(base =>
  [base, ...CURSOR_CAPABILITIES["claude-haiku-5-5"]!.variants.regular!.levels.map(level => `${base}-${level}`)],
);
const CURSOR_SONNET_55_PRICING = `https://cursor.com/docs/models/claude-sonnet-5-5 (same list rate as Anthropic; cache hit 0.05x) ${ANTHROPIC_PRICING}`;
const DEVIN_SONNET_55_SOURCE = `derived (preemptive): Devin's live catalog and modelCostData table do not list claude-sonnet-5-5 yet; Anthropic list price shown as estimate ${ANTHROPIC_PRICING}`;
const DEVIN_OPUS_56_SOURCE = `derived (preemptive): Devin's live catalog and modelCostData table do not list claude-opus-5-6 yet; Anthropic list price shown as estimate ${ANTHROPIC_PRICING}`;
const DEVIN_SONNET_56_SOURCE = `derived (preemptive): Devin's live catalog and modelCostData table do not list claude-sonnet-5-6 yet; Anthropic list price shown as estimate ${ANTHROPIC_PRICING}`;
const CURSOR_OPUS_55_PRICING = "https://cursor.com/docs/models/claude-opus-5-5 (Cursor Other Models pool; same list rate as Anthropic, Fast Mode billed separately)";
const CURSOR_OPUS_56_PRICING = "https://cursor.com/docs/models/claude-opus-5-6 (Cursor Other Models pool; same list rate as Anthropic, Fast Mode billed separately)";
const CURSOR_SONNET_56_PRICING = `https://cursor.com/docs/models/claude-sonnet-5-6 (same list rate as Anthropic; no Fast mode) ${ANTHROPIC_PRICING}`;
const CURSOR_OPUS_48_FAST_PRICING = "https://cursor.com/docs/models/claude-opus-4-8";
const CURSOR_OPUS_5_FAST_PRICING = "https://cursor.com/docs/models/claude-opus-5";
const CURSOR_OPUS_55_FAST_PRICING = "https://cursor.com/docs/models/claude-opus-5-5";
const CURSOR_OPUS_56_FAST_PRICING = "https://cursor.com/docs/models/claude-opus-5-6";
const VENICE_56_SOURCE = "https://api.venice.ai/api/v1/models (2026-12-22; Claude 5.6 model_spec pricing)";

const CURSOR_COMPOSER_25_PRICING = "https://cursor.com/docs/models (Composer 2.5 0.5 / 0.2 cache read / 2.5; Composer 2.5 (Fast) 3 / 0.5 / 15; no cache-write column)";
const CURSOR_FAST_PRICE_MODELS = new Set(["claude-opus-4-8", "claude-opus-5", "claude-opus-5-5", "claude-opus-5-6"]);
const CURSOR_FAST_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const CURSOR_FAST_PRICE_SOURCES: Readonly<Record<string, string>> = {
  "claude-opus-4-8": CURSOR_OPUS_48_FAST_PRICING,
  "claude-opus-5": CURSOR_OPUS_5_FAST_PRICING,
  "claude-opus-5-5": CURSOR_OPUS_55_FAST_PRICING,
  "claude-opus-5-6": CURSOR_OPUS_56_FAST_PRICING,
};

function supportsCursorFastId(parsed: ReturnType<typeof normalizeCursorClaudeId>): boolean {
  if (!parsed?.fast || !CURSOR_FAST_PRICE_MODELS.has(parsed.canonicalBaseId)) return false;
  if (["claude-opus-5-5", "claude-opus-5-6"].includes(parsed.canonicalBaseId) && parsed.thinking) return false;
  if (parsed.level !== undefined && !CURSOR_FAST_LEVELS.has(parsed.level)) {
    return false;
  }
  if (parsed.canonicalBaseId === "claude-opus-5" && !parsed.thinking
      && parsed.level !== undefined && !["low", "medium", "high"].includes(parsed.level)) {
    return false;
  }
  return true;
}

/** Cursor's published Fast rows are exactly 2x the standard rows for these Opus models. */
export function cursorFastPriceMultiplier(provider: string, modelId: string): number {
  if (provider !== "cursor") return 1;
  const parsed = normalizeCursorClaudeId(modelId);
  return supportsCursorFastId(parsed) ? 2 : 1;
}

/** Whether a parsed Cursor Fast id belongs to a published, supported Fast ladder. */
export function cursorFastPriceSupported(provider: string, modelId: string): boolean {
  if (provider !== "cursor") return true;
  const parsed = normalizeCursorClaudeId(modelId);
  return !parsed?.fast || supportsCursorFastId(parsed);
}

export function cursorFastPriceSource(provider: string, modelId: string): string | undefined {
  if (provider !== "cursor") return undefined;
  const parsed = normalizeCursorClaudeId(modelId);
  return supportsCursorFastId(parsed) ? CURSOR_FAST_PRICE_SOURCES[parsed!.canonicalBaseId] : undefined;
}

const GEMINI_PRICING = "https://ai.google.dev/gemini-api/docs/pricing (2026-07-22); cacheWrite=0: storage is billed per-hour, not per-token";
const GEMINI_37_PRICING = "https://ai.google.dev/gemini-api/docs/pricing (2026-08-14); promotional rate through 2026-12-31, rises to 1.50/7.50 on 2027-01-01; cacheWrite=0: storage is billed per-hour, not per-token";
const GEMINI_4_ARGON_PRICING = "https://ai.google.dev/gemini-api/docs/pricing#gemini-4-argon (2026-11-26); list rate 4/20 (0.20 cached) from 2026-12-01; the 2/10 (0.10 cached) introductory rate through 2026-11-30 is a time-boxed promo, not baked in; cacheWrite=0: implicit caching only";
const GEMINI_4_CARBON_PRICING = "https://ai.google.dev/gemini-api/docs/pricing#gemini-4-carbon (2026-11-26); list rate 4/20 (0.20 cached) from 2026-12-01; the 2/10 (0.10 cached) introductory rate through 2026-11-30 is a time-boxed promo, not baked in; cacheWrite=0: implicit caching only";
const GEMINI_38_PRICING = "https://ai.google.dev/gemini-api/docs/pricing (2026-09-03); promotional rate through 2026-12-31, rises to 1.50/7.50 on 2027-01-01; cacheWrite=0: storage is billed per-hour, not per-token";
const MINIMAX_PRICING = "https://platform.minimax.io/docs/guides/pricing-paygo";
const OPENAI_GPT56_PRICING = "https://developers.openai.com/api/docs/pricing";
const META_MODEL_PRICING = "https://dev.meta.ai/docs/pricing-rate-limits";
/*
 * Shared by both Meta providers. Overlays resolve by EXACT provider id, so `meta-muse`
 * cannot inherit `meta-model`'s rows — and an unpriced provider whose whole warning is
 * "treat every call as billable" would report no cost at all.
 */
const META_MUSE_SPARK_13: Cost4 = { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 };
const META_MUSE_SPARK_13_CONTRIBUTOR: Cost4 = { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 };
// Muse Wonder (muse-wonder-1.0): Standard mode only, no long-context premium (verified 2026-10-13).
const META_MUSE_WONDER_10: Cost4 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
const META_SPARK_SOURCE = `Meta Model API published price ${META_MODEL_PRICING}`;
const META_SPARK_CONTRIBUTOR_SOURCE = `Meta Model API published Contributor-tier price ${META_MODEL_PRICING}; data-sharing discount tier`;
const DEEPSEEK_PRICING = "https://api-docs.deepseek.com/quick_start/pricing-details-usd; V4 Flash alias transition scheduled 2026-07-24 — re-verify after";
/*
 * DeepSeek V4.1-Flash list prices (USD / 1M tokens), verified 2026-09-17 against
 * https://api-docs.deepseek.com/quick_start/pricing. The page prices a peak window
 * (09:30-24:00 Beijing) and an off-peak window; the tuple below is the peak-window
 * list rate and the off-peak discount (0.15 / 0.60, cache-hit 0.003) is deliberately
 * not baked in — the same rule as the Devin time-boxed promos. cacheWrite=0 follows
 * the existing deepseek-chat / deepseek-reasoner rows: DeepSeek publishes no
 * cache-write charge.
 */
const DEEPSEEK_V41_FLASH: Cost4 = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 };
// K2.7 Code / K2.6 were re-read on the official table 2026-10-24 (unchanged). The K2 series
// closes to new users 2026-10-31 and retires by end of December 2026. kimi-k2.5 was
// discontinued 2026-08-31 and left the table, so its row keeps the 2026-07-20 snapshot for
// pricing historical usage. None of these price retargeted aliases.
const KIMI_PRICING = "https://platform.kimi.ai/docs/pricing/chat (official K2 series table; cacheWrite derived from cache-miss input)";
const KIMI_K25_PRICING = "https://platform.kimi.ai/docs/pricing (historical official table, 2026-07-20; kimi-k2.5 discontinued 2026-08-31 per https://platform.kimi.ai/docs/models; cacheWrite derived from cache-miss input)";
// K3 publishes a separate cache-write price: $3/1M for the default 5-minute TTL.
// Coding presets share an endpoint/product, but these API reference estimates are not plan
// billing or quota: K3's 1M model consumes about twice the quota of k3-256k.
const KIMI_K3_PRICING = "https://platform.kimi.ai/docs/pricing/chat (API reference estimate; default 5-minute cache-write rate, not Code Plan billing/quota); https://www.kimi.com/code/docs/en/kimi-code/models.html";
// K3.1 Pro shares the K3 table and caveats; the highspeed variant consumes about twice the
// Code Plan quota of the regular one, which these list-price estimates do not reproduce.
const KIMI_K31_PRICING = KIMI_K3_PRICING;
// Z.AI publishes one USD table for the international surface; the Coding Plan
// subscription and the domestic bigmodel.cn endpoints bill differently
// (subscription quota / CNY tiers), so every GLM row below is verified-derived:
// the numbers are the verified z.ai list prices shown as estimates.
const ZAI_PRICING = "https://docs.z.ai/guides/overview/pricing (official USD table, 2026-09-13; cacheWrite=0 — cache storage is limited-time free on both z.ai and bigmodel.cn)";
// Morph Ultra is subscription-billed ($200/month, no token meter), so these are the vendor's
// published per-token list prices shown as estimates, never the amount Ultra actually charges.
const MORPH_ULTRA_PRICING = "https://www.morphllm.com/pricing (list price; Morph Ultra is subscription-billed with no token meter)";
// Neuralwatt bills subscriptions and pay-as-you-go by GPU energy (kWh); these are the
// per-token list prices its /v1/models catalog publishes, shown as estimates only.
// Flex rows already carry the published 0.65 multiplier; no rate is charged for cache writes.
const NEURALWATT_PRICING = "https://api.neuralwatt.com/v1/models metadata.pricing (token list price; billing is energy-based, see https://docs.neuralwatt.com/billing/faq)";
const NEURALWATT_LIST_PRICES: readonly [string, number, number, number][] = [
  ["glm-5.3", 1.45, 4.5, 0.145], ["glm-5.3-flex", 0.9425, 2.925, 0.09425],
  ["glm-5.3-flash", 0.15, 0.5, 0.03], ["glm-5.3-flash-flex", 0.0975, 0.325, 0.0195],
  ["deepseek-v4.1-flash", 0.15, 0.6, 0.015], ["deepseek-v4.1-flash-flex", 0.0975, 0.39, 0.00975],
  ["deepseek-v4.1-flash-speed", 0.15, 0.6, 0.015], ["nw-flash", 0.15, 0.6, 0.015], ["nw-flash-flex", 0.0975, 0.39, 0.00975],
  ["kimi-k3.1-pro", 2, 10, 0.2], ["kimi-k3.1-pro-flex", 1.3, 6.5, 0.13], ["nw-large", 2, 10, 0.2], ["nw-large-flex", 1.3, 6.5, 0.13],
  ["mimo-v2.6-pro", 0.435, 0.87, 0.0036], ["mimo-v2.6-pro-flex", 0.28275, 0.5655, 0.00234],
  ["qwen-3.8-27b", 0.45, 3.2, 0.25], ["qwen-3.8-27b-flex", 0.2925, 2.08, 0.1625], ["nw-small", 0.45, 3.2, 0.25], ["nw-small-flex", 0.2925, 2.08, 0.1625],
  ["qwen3.6-35b", 0.29, 1.15, 0.029], ["qwen3.6-35b-flex", 0.1885, 0.7475, 0.01885], ["qwen3.6-35b-fast", 0.29, 1.15, 0.029],
  ["gemma-4-31b", 0.144, 0.42, 0.0144],
];
const MORPH_KIMI_K31: Cost4 = { input: 2.5, output: 14, cacheRead: 0.29, cacheWrite: 0 };
const MORPH_DSV41_FLASH: Cost4 = { input: 0.12, output: 0.8, cacheRead: 0.008, cacheWrite: 0 };
const ZAI_CODING_PLAN_NOTE = "z.ai list price shown as estimate; GLM Coding Plan is subscription-billed";
const BIGMODEL_NOTE = "z.ai international list price shown as estimate; domestic bigmodel.cn billing is CNY tiered (docs.bigmodel.cn/cn/guide/start/pricing)";
// 260804: Qwen3.8-Max shipped as a stable model and Qwen published a per-token rate, which
// is the exit condition the previous Routeway reseller overlay named. Two caveats are
// deliberately in the source string rather than dropped: the figure comes from Qwen's own
// release announcement, NOT from an Alibaba Model Studio billing table (which still lists
// qwen3.7-max and qwen3-max but has no qwen3.8-max row), and no cache rate is published
// anywhere. Cache stays 0 rather than inheriting the reseller's 0.15 — a reseller number
// under a vendor-price label would be a wrong value wearing a verified badge.
const QWEN38_MAX_PRICING = "https://qwen.ai/blog?id=qwen3.8 (Qwen release announcement; no Model Studio billing row yet; cache rates unpublished -> 0)";
// Qwen-published qwen3.8-flash rate ($0.16 in / $0.47 out per 1M tokens) via the
// Qwen3.8 release announcement, corroborated by API-vendor price tables. No cache
// rate is published anywhere, so cache stays 0 rather than borrowing a reseller's
// number — the same hold QWEN38_MAX takes. The announcement marks API availability
// as coming soon, but the id is already served (and logged) on OpenCode Go, so the
// estimate applies to real usage rows now.
const QWEN38_FLASH: Cost4 = { input: 0.16, output: 0.47, cacheRead: 0, cacheWrite: 0 };
const QWEN38_FLASH_PRICING = "https://qwen.ai/blog?id=qwen3.8-2026 (Qwen release announcement; API marked coming soon at announcement; cache rates unpublished -> 0; input/output corroborated by https://docs.b.ai/guides/models/qwen/qwen3.8-flash)";

/*
 * Cognition/Devin list prices (USD / 1M tokens), verified 2026-09-13 against the
 * official "AI Models" page — its embedded modelCostData table publishes
 * input / cache-read / cache-write / output per model uid. Self-serve extra
 * usage and enterprise ACU conversion both bill at these list rates, so the
 * tuples are the vendor's own published numbers; every row still stays
 * verified-derived because the surface itself is subscription/ACU, not a
 * per-token API.
 * Time-boxed promos are NOT baked in: SWE-2 shows $0 self-serve through
 * 2026-10-08 and 75%-off enterprise through 2026-12-31, and the doc states the
 * list rate is what applies afterward, so the list rate is the durable catalog
 * value. swe-1-7 keeps its list rate for the same reason even though the
 * self-serve column currently shows 0. gemini-3-8-flash is absent from the
 * table entirely, so its row derives from Google's published rate instead.
 */
const DEVIN_SWE_2: Cost4 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 };
/*
 * SWE-2.1 (2026-11-24): every effort lane shares one list rate, and Ultrafast
 * (`-lightning`) shares another. Self-serve is free on Desktop/CLI through
 * 2026-12-08 and discounted to 0.5 / 2.5 / 0.05 through 2027-01-30; enterprise
 * ACU gets the same discount window. Both are time-boxed, so the list rate is
 * the durable value, as with SWE-2. Ultrafast is outside the offer.
 */
const DEVIN_SWE_21: Cost4 = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 };
const DEVIN_SWE_21_ULTRAFAST: Cost4 = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 };
const DEVIN_SWE21_SOURCE = "list rate; free self-serve on Desktop/CLI through 2026-12-08 and 0.5/2.5/0.05 through 2027-01-30 are time-boxed promos, not baked in; https://docs.devin.ai/desktop/models (SWE-2.1 rows, read 2026-11-25), https://cognition.com/blog/swe-2-1";
const DEVIN_SWE21_ULTRAFAST_SOURCE = "SWE-2.1 Ultrafast, every effort lane, excluded from the SWE-2.1 offer; https://docs.devin.ai/desktop/models (read 2026-11-25)";
/**
 * Every SWE-2.1 id a caller can name: the family, one row per lane, and the
 * Ultrafast bare row plus one per lane. A family pick with `fast` is logged under
 * the family id, so it still prices as standard; that holds for every Devin fast
 * variant and is not specific to SWE-2.1.
 */
function devinSwe21Rows(provider: string): ExpectedPriceOverlay[] {
  const lanes = ["low", "medium", "high", "xhigh", "max"];
  const row = (modelId: string, cost4: Cost4, source: string): ExpectedPriceOverlay =>
    ({ provider, modelId, cost4, source, verifiedAt: "2026-11-25", status: "verified-derived" });
  return [
    ...["swe-2-1", ...lanes.map((lane) => `swe-2-1-${lane}`)].map((id) => row(id, DEVIN_SWE_21, DEVIN_SWE21_SOURCE)),
    ...["swe-2-1-lightning", ...lanes.map((lane) => `swe-2-1-${lane}-lightning`)].map((id) => row(id, DEVIN_SWE_21_ULTRAFAST, DEVIN_SWE21_ULTRAFAST_SOURCE)),
  ];
}
const DEVIN_SWE_17: Cost4 = { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0 };
const DEVIN_SWE_17_LIGHTNING: Cost4 = { input: 2.5, output: 12.5, cacheRead: 1, cacheWrite: 0 };
const DEVIN_SONNET_5: Cost4 = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
const DEVIN_KIMI_K3: Cost4 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 };
const DEVIN_KIMI_K27: Cost4 = { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 };
const DEVIN_GROK: Cost4 = { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 };
const DEVIN_PRICING = "https://docs.devin.ai/desktop/models (official modelCostData table, 2026-09-13; list rates for self-serve overage / enterprise ACU conversion on a subscription surface)";
const DEVIN_FABLE_52_SOURCE = "https://docs.devin.ai/desktop/models (Claude Fable 5.2 listed at 8 / 40, cache read 0.20, cache write 10, 2026-11-10; uid claude-fable-5-2-<effort>, seed collapses to the base)";
const DEVIN_SWE2_NOTE = "list rate; $0 self-serve through 2026-10-08 and 75%-off enterprise through 2026-12-31 are time-boxed promos, not baked in";

const GPT62_63_PRICING = [
  { modelId: "gpt-6.2-sol", cost4: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, verifiedAt: "2026-11-18" },
  { modelId: "gpt-6.2-astra", cost4: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, verifiedAt: "2026-11-18" },
  { modelId: "gpt-6.3-astra", cost4: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, verifiedAt: "2026-12-12" },
];

export const EXPECTED_PRICE_OVERLAYS: readonly ExpectedPriceOverlay[] = [
  ...GPT62_63_PRICING.flatMap(({ modelId, cost4, verifiedAt }): ExpectedPriceOverlay[] => {
    const source = `https://developers.openai.com/api/docs/models/${modelId}`;
    return [
      { provider: "openai-apikey", modelId, cost4, source, verifiedAt, status: "verified" },
      { provider: "openai", modelId, cost4, source: `API-reference comparison estimate: ${source}`, verifiedAt, status: "verified-derived" },
      { provider: "openrouter", modelId: `openai/${modelId}`, cost4, source: "https://openrouter.ai/api/v1/models", verifiedAt, status: "verified" },
      // Preemptive: Devin uid follows gpt-6-1-sol; API-reference estimate, not billing.
      ...(["devin-cli", "devin"] as const).map((provider): ExpectedPriceOverlay => ({
        provider, modelId: modelId.replaceAll(".", "-"), cost4,
        source: `derived: OpenAI API list price ${source}; Devin uid mirrors gpt-6-1-sol`, verifiedAt, status: "verified-derived",
      })),
    ];
  }),
  { provider: "openai-apikey", modelId: "gpt-6-astra", cost4: GPT6_ASTRA, source: ASTRA_API_PRICING, verifiedAt: "2026-09-05", status: "verified" },
  // Display estimates use API prices for both login and API-key routes, including cache writes.
  { provider: "openai", modelId: "gpt-6-astra", cost4: GPT6_ASTRA, source: `API-reference comparison estimate: ${ASTRA_API_PRICING}`, verifiedAt: "2026-09-05", status: "verified-derived" },
  { provider: "openai-apikey", modelId: "gpt-6.1-sol", cost4: GPT61_SOL, source: GPT61_SOL_API_PRICING, verifiedAt: "2026-09-30", status: "verified" },
  { provider: "openai-apikey", modelId: "gpt-6.1-terra", cost4: GPT61_TERRA, source: GPT61_TERRA_API_PRICING, verifiedAt: "2026-10-27", status: "verified" },
  { provider: "openai-apikey", modelId: "gpt-6-sol", cost4: GPT6_SOL, source: GPT6_API_PRICING, verifiedAt: "2026-09-23", status: "verified" },
  { provider: "openai-apikey", modelId: "gpt-6-luna", cost4: GPT6_LUNA, source: GPT6_API_PRICING, verifiedAt: "2026-09-23", status: "verified" },
  { provider: "openai", modelId: "gpt-6.1-sol", cost4: GPT61_SOL, source: `API-reference comparison estimate: ${GPT61_SOL_API_PRICING}`, verifiedAt: "2026-09-30", status: "verified-derived" },
  { provider: "openai", modelId: "gpt-6.1-terra", cost4: GPT61_TERRA, source: `API-reference comparison estimate: ${GPT61_TERRA_API_PRICING}`, verifiedAt: "2026-10-27", status: "verified-derived" },
  { provider: "openai", modelId: "gpt-6-sol", cost4: GPT6_SOL, source: `API-reference comparison estimate: ${GPT6_API_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "openai", modelId: "gpt-6-luna", cost4: GPT6_LUNA, source: `API-reference comparison estimate: ${GPT6_API_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  // claude-fable-5-1 now HAS a generated jawcode row, so the two Anthropic surfaces resolve
  // from it and these overlays are the fallback rather than the primary source. They stay:
  // the overlay lookup is keyed by the configured provider id, so an account-pool log label
  // like anthropic-pb51d9b still needs them, and only the jawcode bundle collapses
  // anthropic-apikey onto anthropic.
  { provider: "anthropic", modelId: "claude-fable-5-1", cost4: CLAUDE_FABLE_51, source: `anthropic official Claude Fable 5.1 ${ANTHROPIC_PRICING}; cache hit = 0.025x base input`, verifiedAt: "2026-09-02", status: "verified" },
  { provider: "anthropic-apikey", modelId: "claude-fable-5-1", cost4: CLAUDE_FABLE_51, source: `anthropic official Claude Fable 5.1 ${ANTHROPIC_PRICING}; cache hit = 0.025x base input`, verifiedAt: "2026-09-02", status: "verified" },
  // Cursor canonicalizes every Fable 5.1 spelling onto this sole overlay row.
  { provider: "cursor", modelId: "claude-fable-5-1", cost4: CLAUDE_FABLE_51, source: `anthropic official Claude Fable 5.1 ${ANTHROPIC_PRICING}; cache hit = 0.025x base input; vendor list price applied to the Cursor surface`, verifiedAt: "2026-09-02", status: "verified-derived" },
  // Fable 5.2 also has a generated jawcode row; these overlays cover pooled OAuth labels the same
  // way the Fable 5.1 rows do. Cursor canonicalizes the bare and thinking spellings onto its row.
  { provider: "anthropic", modelId: "claude-fable-5-2", cost4: CLAUDE_FABLE_52, source: CLAUDE_FABLE_52_SOURCE, verifiedAt: "2026-11-10", status: "verified" },
  { provider: "anthropic-apikey", modelId: "claude-fable-5-2", cost4: CLAUDE_FABLE_52, source: CLAUDE_FABLE_52_SOURCE, verifiedAt: "2026-11-10", status: "verified" },
  { provider: "cursor", modelId: "claude-fable-5-2", cost4: CLAUDE_FABLE_52, source: CURSOR_FABLE_52_PRICING, verifiedAt: "2026-11-10", status: "verified" },
  // Kilo and Vercel are not generated bundles, and the vendor fallback cannot map these two ids
  // onto claude-fable-5-2: Kilo's latest alias now serves 5.2, and Vercel lists the 2x fast tuple.
  { provider: "kilo", modelId: "~anthropic/claude-fable-latest", cost4: CLAUDE_FABLE_52, source: "https://api.kilo.ai/api/openrouter/models (alias listed at the Fable 5.2 rate, 2026-11-10)", verifiedAt: "2026-11-10", status: "verified" },
  { provider: "vercel-ai-gateway", modelId: "anthropic/claude-fable-5.2-fast", cost4: { input: 16, output: 80, cacheRead: 0.4, cacheWrite: 20 }, source: "https://ai-gateway.vercel.sh/v1/models (Fable 5.2 fast row, 2x list)", verifiedAt: "2026-11-10", status: "verified" },
  // claude-opus-5 is exposed by three providers but absent from the jawcode bundle, so
  // cost resolution returned null and the Logs `~$` column rendered an em dash. The
  // model-level vendor fallback only searches jawcode metadata, never overlays, so one
  // anthropic row would not cover cursor/kiro — each exposing provider needs its own.
  { provider: "anthropic", modelId: "claude-opus-5", cost4: CLAUDE_OPUS_5, source: CLAUDE_OPUS_5_SOURCE, verifiedAt: "2026-09-23", status: "verified" },
  { provider: "cursor", modelId: "claude-opus-5", cost4: CLAUDE_OPUS_5, source: `${CLAUDE_OPUS_5_SOURCE}; vendor list price applied to the Cursor surface`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "cursor", modelId: "claude-opus-4-8", cost4: CURSOR_OPUS_48, source: "https://cursor.com/docs/models/claude-opus-4-8", verifiedAt: "2026-09-24", status: "verified" },
  { provider: "kiro", modelId: "claude-opus-5", cost4: CLAUDE_OPUS_5, source: `${CLAUDE_OPUS_5_SOURCE}; vendor list price applied to the Kiro credit surface`, verifiedAt: "2026-09-23", status: "verified-derived" },
  // Claude Opus 5.5. The anthropic bundle row wins for the bare provider id; these overlays
  // cover account-label namespaces. Cursor publishes the same list rate on its own model page.
  { provider: "anthropic", modelId: "claude-opus-5-5", cost4: CLAUDE_OPUS_55, source: CLAUDE_OPUS_55_SOURCE, verifiedAt: "2026-09-23", status: "verified" },
  { provider: "anthropic-apikey", modelId: "claude-opus-5-5", cost4: CLAUDE_OPUS_55, source: CLAUDE_OPUS_55_SOURCE, verifiedAt: "2026-09-23", status: "verified" },
  // Cursor canonicalizes every Opus 5.5 spelling (thinking/effort/fast suffixes) onto this row.
  { provider: "cursor", modelId: "claude-opus-5-5", cost4: CLAUDE_OPUS_55, source: CURSOR_OPUS_55_PRICING, verifiedAt: "2026-09-23", status: "verified" },
  ...["anthropic", "anthropic-apikey"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "claude-opus-5-6", cost4: CLAUDE_OPUS_56,
    source: CLAUDE_OPUS_56_SOURCE, verifiedAt: "2026-12-22", status: "verified",
  })),
  { provider: "cursor", modelId: "claude-opus-5-6", cost4: CLAUDE_OPUS_56, source: CURSOR_OPUS_56_PRICING, verifiedAt: "2026-12-22", status: "verified" },
  { provider: "venice", modelId: "claude-opus-5-6", cost4: CLAUDE_OPUS_56, source: VENICE_56_SOURCE, verifiedAt: "2026-12-22", status: "verified" },
  ...["devin", "devin-cli"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "claude-opus-5-6", cost4: CLAUDE_OPUS_56,
    source: DEVIN_OPUS_56_SOURCE, verifiedAt: "2026-12-22", status: "verified-derived",
  })),
  // Haiku 5.5: official Anthropic and Cursor rates; reseller/preemptive rows remain estimates.
  ...["anthropic", "anthropic-apikey"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "claude-haiku-5-5", cost4: CLAUDE_HAIKU_55,
    source: CLAUDE_HAIKU_55_SOURCE, verifiedAt: "2026-10-08", status: "verified",
  })),
  ...CURSOR_HAIKU_55_IDS.map((modelId): ExpectedPriceOverlay => ({
    provider: "cursor", modelId, cost4: CLAUDE_HAIKU_55,
    source: CURSOR_HAIKU_55_PRICING, verifiedAt: "2026-10-08", status: "verified",
  })),
  ...["devin", "devin-cli"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "claude-haiku-5-5", cost4: CLAUDE_HAIKU_55,
    source: DEVIN_HAIKU_55_SOURCE, verifiedAt: "2026-10-08", status: "verified-derived",
  })),
  { provider: "venice", modelId: "claude-haiku-5-5", cost4: { input: 0.125, output: 0.625, cacheRead: 0.0125, cacheWrite: 0.15625 }, source: VENICE_55_SOURCE, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "venice", modelId: "claude-sonnet-5-5", cost4: { input: 2.5, output: 12.5, cacheRead: 0.125, cacheWrite: 3.125 }, source: VENICE_55_SOURCE, verifiedAt: "2026-10-08", status: "verified-derived" },
  // Claude Sonnet 5.5. Same layering as Opus 5.5: the anthropic bundle row wins for the bare id,
  // these cover account-label namespaces, and Cursor publishes the list rate on its model page.
  { provider: "anthropic", modelId: "claude-sonnet-5-5", cost4: CLAUDE_SONNET_55, source: CLAUDE_SONNET_55_SOURCE, verifiedAt: "2026-10-08", status: "verified" },
  { provider: "anthropic-apikey", modelId: "claude-sonnet-5-5", cost4: CLAUDE_SONNET_55, source: CLAUDE_SONNET_55_SOURCE, verifiedAt: "2026-10-08", status: "verified" },
  { provider: "cursor", modelId: "claude-sonnet-5-5", cost4: CLAUDE_SONNET_55, source: CURSOR_SONNET_55_PRICING, verifiedAt: "2026-10-08", status: "verified" },
  ...["anthropic", "anthropic-apikey"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "claude-sonnet-5-6", cost4: CLAUDE_SONNET_56,
    source: CLAUDE_SONNET_56_SOURCE, verifiedAt: "2026-12-22", status: "verified",
  })),
  { provider: "cursor", modelId: "claude-sonnet-5-6", cost4: CLAUDE_SONNET_56, source: CURSOR_SONNET_56_PRICING, verifiedAt: "2026-12-22", status: "verified" },
  { provider: "venice", modelId: "claude-sonnet-5-6", cost4: CLAUDE_SONNET_56, source: VENICE_56_SOURCE, verifiedAt: "2026-12-22", status: "verified" },
  ...["devin", "devin-cli"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "claude-sonnet-5-6", cost4: CLAUDE_SONNET_56,
    source: DEVIN_SONNET_56_SOURCE, verifiedAt: "2026-12-22", status: "verified-derived",
  })),
  // MiniMax M2.1 highspeed — published PAYG price (verified).
  { provider: "minimax", modelId: "MiniMax-M2.1-highspeed", cost4: MINIMAX_M21_HIGHSPEED, source: MINIMAX_PRICING, verifiedAt: "2026-07-20", status: "verified" },
  { provider: "minimax-cn", modelId: "MiniMax-M2.1-highspeed", cost4: MINIMAX_M21_HIGHSPEED, source: MINIMAX_PRICING, verifiedAt: "2026-07-20", status: "verified" },
  // DeepSeek current-generation IDs (verified; cache-hit price mapped to cacheRead).
  { provider: "deepseek", modelId: "deepseek-chat", cost4: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 }, source: DEEPSEEK_PRICING, verifiedAt: "2026-07-20", status: "verified" },
  { provider: "deepseek", modelId: "deepseek-reasoner", cost4: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 }, source: DEEPSEEK_PRICING, verifiedAt: "2026-07-20", status: "verified" },
  // Google Antigravity effort-suffix variants — derived from the verified base-model
  // price (Google does not publish per-suffix prices; Agent inference bills at the
  // base model's standard rate per the official Billing FAQ).
  // 3.7 Flash rides CCA, whose billing equivalence to the Developer API list price is
  // not published, so this is `verified-derived` rather than `verified`: the number is
  // proven, the claim that Antigravity charges it is inferred.
  ...GEMINI_4_API_RATES.flatMap(row => [
    row.modelId, ...["low", "medium", "high", "xhigh"].map(effort => `${row.modelId}-${effort}`),
  ].map(modelId => ({
    ...row, provider: "google-antigravity", modelId,
    source: `derived: Gemini API reference price ${row.source}`, status: "verified-derived" as const,
  }))),
  // Gemini 4 Argon on Antigravity (AI Ultra / Enterprise only): the picker id plus its three
  // verified CCA wire ids. Billing equivalence to the API price is inferred.
  { provider: "google-antigravity", modelId: "gemini-4-argon", cost4: GEMINI_4_ARGON, source: `derived: Gemini API list rate ${GEMINI_4_ARGON_PRICING}`, verifiedAt: "2026-11-26", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-4-argon-low", cost4: GEMINI_4_ARGON, source: `derived: gemini-4-argon ${GEMINI_4_ARGON_PRICING}`, verifiedAt: "2026-11-26", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-4-argon-medium", cost4: GEMINI_4_ARGON, source: `derived: gemini-4-argon ${GEMINI_4_ARGON_PRICING}`, verifiedAt: "2026-11-26", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-4-argon-high", cost4: GEMINI_4_ARGON, source: `derived: gemini-4-argon ${GEMINI_4_ARGON_PRICING}`, verifiedAt: "2026-11-26", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.8-flash", cost4: GEMINI_38_FLASH, source: `derived: Gemini 3.8 Flash promotional rate through 2026-12-31 ${GEMINI_38_PRICING}`, verifiedAt: "2026-09-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.8-flash-low", cost4: GEMINI_38_FLASH, source: `derived: gemini-3.8-flash ${GEMINI_38_PRICING}`, verifiedAt: "2026-09-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.8-flash-medium", cost4: GEMINI_38_FLASH, source: `derived: gemini-3.8-flash ${GEMINI_38_PRICING}`, verifiedAt: "2026-09-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.8-flash-high", cost4: GEMINI_38_FLASH, source: `derived: gemini-3.8-flash ${GEMINI_38_PRICING}`, verifiedAt: "2026-09-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.7-flash", cost4: GEMINI_37_FLASH, source: `derived: Gemini 3.7 Flash promotional rate through 2026-12-31 ${GEMINI_37_PRICING}`, verifiedAt: "2026-08-14", status: "verified-derived" },
  // Retained after the 3.6 retirement: historical usage.jsonl rows still carry these
  // ids, and dropping the row would silently zero the cost of requests already made.
  { provider: "google-antigravity", modelId: "gemini-3.6-flash", cost4: GEMINI_36_FLASH, source: `collapsed base ID ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified" },
  { provider: "google-antigravity", modelId: "gemini-3.1-pro", cost4: GEMINI_31_PRO, source: `collapsed base ID ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified" },
  // OpenAI GPT-5.6 `-pro` virtual selections. The virtual resolver keeps the SELECTED id in
  // the usage log and records the wire model separately, and cost resolution deliberately
  // does not fall back through resolvedModel — so without these rows every `-pro` request
  // resolved to null and rendered no cost estimate at all (#908 audit, runtime-verified).
  // Pro reasoning bills at the base model's published API rate; the suffix is an effort knob.
  { provider: "openai-apikey", modelId: "gpt-5.6-sol-pro", cost4: GPT56_SOL, source: `collapsed base ID ${OPENAI_GPT56_PRICING}`, verifiedAt: "2026-08-03", status: "verified-derived" },
  { provider: "openai-apikey", modelId: "gpt-5.6-terra-pro", cost4: GPT56_TERRA, source: `collapsed base ID ${OPENAI_GPT56_PRICING}`, verifiedAt: "2026-08-03", status: "verified-derived" },
  { provider: "openai-apikey", modelId: "gpt-5.6-luna-pro", cost4: GPT56_LUNA, source: `collapsed base ID ${OPENAI_GPT56_PRICING}`, verifiedAt: "2026-08-03", status: "verified-derived" },
  // Meta Model API direct provider. `meta-model` has no jawcode metadata alias, so an
  // unpriced row falls through the whole resolution chain and the Logs cost column
  // renders nothing — these exact overlays are the only source. Both are Meta's own
  // published list prices for Meta's own endpoint (hence "verified", not derived), and
  // they match the figures Command Code republishes for the same two models.
  // cacheWrite=0: Meta publishes a cached-input price but no cache-write charge.
  { provider: "meta-model", modelId: "muse-spark-1.3", cost4: META_MUSE_SPARK_13, source: META_SPARK_SOURCE, verifiedAt: "2026-09-03", status: "verified" },
  { provider: "meta-model", modelId: "muse-spark-1.3-contributor", cost4: META_MUSE_SPARK_13_CONTRIBUTOR, source: META_SPARK_CONTRIBUTOR_SOURCE, verifiedAt: "2026-09-03", status: "verified" },
  { provider: "meta-model", modelId: "muse-wonder-1.0", cost4: META_MUSE_WONDER_10, source: META_SPARK_SOURCE, verifiedAt: "2026-10-13", status: "verified" },
  // Same endpoint, same list price, different credential. Meta does not authorize this
  // reuse and settlement is not observable, so these are the public Model API rates as a
  // conservative estimate — not evidence of how the call is actually billed.
  { provider: "meta-muse", modelId: "muse-spark-1.3", cost4: META_MUSE_SPARK_13, source: META_SPARK_SOURCE, verifiedAt: "2026-09-03", status: "verified-derived" },
  { provider: "meta-muse", modelId: "muse-spark-1.3-contributor", cost4: META_MUSE_SPARK_13_CONTRIBUTOR, source: META_SPARK_CONTRIBUTOR_SOURCE, verifiedAt: "2026-09-03", status: "verified-derived" },
  { provider: "meta-muse", modelId: "muse-wonder-1.0", cost4: META_MUSE_WONDER_10, source: META_SPARK_SOURCE, verifiedAt: "2026-10-13", status: "verified-derived" },
  // Daybreak aliases: priced as their current snapshots (red -> gpt-5.6-cyber,
  // blue -> gpt-5.6-sol). The alias ids carry no rows of their own upstream, hence
  // verified-derived. Blue deliberately reuses GPT56_SOL rather than duplicating the tuple.
  // The `gpt-` selector is native to ChatGPT/Codex accounts. The bare aliases below belong to
  // the separately billed API-key catalog; keep those namespaces disjoint so pricing metadata
  // cannot make an unroutable provider/model pair look supported.
  { provider: "openai", modelId: "gpt-daybreak-blue-latest", cost4: GPT56_SOL, source: `alias of gpt-5.6-sol ${OPENAI_GPT56_PRICING}`, verifiedAt: "2026-08-11", status: "verified-derived" },
  { provider: "openai-apikey", modelId: "daybreak-red-latest", cost4: DAYBREAK_RED, source: `alias of gpt-5.6-cyber ${OPENAI_GPT56_PRICING}`, verifiedAt: "2026-08-11", status: "verified-derived" },
  { provider: "openai-apikey", modelId: "daybreak-blue-latest", cost4: GPT56_SOL, source: `alias of gpt-5.6-sol ${OPENAI_GPT56_PRICING}`, verifiedAt: "2026-08-11", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.1-pro-low", cost4: GEMINI_31_PRO, source: `derived: gemini-3.1-pro (<=200k tier) ${GEMINI_PRICING}`, verifiedAt: "2026-07-20", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.1-pro-high", cost4: GEMINI_31_PRO, source: `derived: gemini-3.1-pro (<=200k tier) ${GEMINI_PRICING}`, verifiedAt: "2026-07-20", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-pro-agent", cost4: GEMINI_31_PRO, source: `wire id for gemini-3.1-pro high ${GEMINI_PRICING}`, verifiedAt: "2026-07-23", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.6-flash-low", cost4: GEMINI_36_FLASH, source: `derived: gemini-3.6-flash ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.6-flash-medium", cost4: GEMINI_36_FLASH, source: `derived: gemini-3.6-flash ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.6-flash-high", cost4: GEMINI_36_FLASH, source: `derived: gemini-3.6-flash ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.5-flash-extra-low", cost4: GEMINI_36_FLASH, source: `compat alias -> gemini-3.6-flash-low ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.5-flash-low", cost4: GEMINI_36_FLASH, source: `compat alias -> gemini-3.6-flash-medium ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.5-flash-mid", cost4: GEMINI_36_FLASH, source: `compat alias -> gemini-3.6-flash-medium ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3.5-flash-high", cost4: GEMINI_36_FLASH, source: `compat alias -> gemini-3.6-flash-high ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gemini-3-flash-agent", cost4: GEMINI_36_FLASH, source: `compat alias -> gemini-3.6-flash-high ${GEMINI_PRICING}`, verifiedAt: "2026-07-22", status: "verified-derived" },
  // Direct Google Gemini API current model (verified — published table).
  ...GEMINI_4_API_RATES.map(row => ({ ...row, provider: "google", status: "verified" as const })),
  { provider: "google", modelId: "gemini-3.6-flash", cost4: GEMINI_36_FLASH, source: GEMINI_PRICING, verifiedAt: "2026-07-22", status: "verified" },
  // Developer API row: the price IS published for this surface, so `verified`.
  { provider: "google", modelId: "gemini-3.7-flash", cost4: GEMINI_37_FLASH, source: GEMINI_37_PRICING, verifiedAt: "2026-08-14", status: "verified" },
  { provider: "google", modelId: "gemini-3.8-flash", cost4: GEMINI_38_FLASH, source: GEMINI_38_PRICING, verifiedAt: "2026-09-03", status: "verified" },
  { provider: "google", modelId: "gemini-4-argon", cost4: GEMINI_4_ARGON, source: GEMINI_4_ARGON_PRICING, verifiedAt: "2026-11-26", status: "verified" },
  { provider: "google", modelId: "gemini-4-carbon", cost4: GEMINI_4_CARBON, source: GEMINI_4_CARBON_PRICING, verifiedAt: "2026-11-26", status: "verified" },
  { provider: "google-antigravity", modelId: "gemini-3.1-pro-preview", cost4: GEMINI_31_PRO, source: GEMINI_PRICING, verifiedAt: "2026-07-20", status: "verified" },
  // Antigravity-bundled third-party models — derived from the underlying vendor's
  // official API price (Antigravity itself bills via subscription quota).
  { provider: "google-antigravity", modelId: "claude-sonnet-4-6", cost4: CLAUDE_SONNET_46, source: `anthropic official Claude Sonnet 4.6 ${ANTHROPIC_PRICING}`, verifiedAt: "2026-07-23", status: "verified" },
  { provider: "google-antigravity", modelId: "claude-opus-4-6-thinking", cost4: CLAUDE_OPUS_46, source: `anthropic official Claude Opus 4.6 ${ANTHROPIC_PRICING}`, verifiedAt: "2026-07-23", status: "verified" },
  // Alias without the Antigravity "-thinking" suffix (if logs/UI ever surface it).
  { provider: "google-antigravity", modelId: "claude-opus-4-6", cost4: CLAUDE_OPUS_46, source: `anthropic official Claude Opus 4.6 ${ANTHROPIC_PRICING}`, verifiedAt: "2026-07-23", status: "verified" },
  // Antigravity uses subscription quota; these are derived Anthropic reference estimates.
  { provider: "google-antigravity", modelId: "claude-sonnet-5-5", cost4: CLAUDE_SONNET_55, source: `derived: Anthropic Claude Sonnet 5.5 reference price (cache hit 0.05x); ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-sonnet-5-5-low", cost4: CLAUDE_SONNET_55, source: `derived: Anthropic Claude Sonnet 5.5 reference price (cache hit 0.05x); ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-sonnet-5-5-medium", cost4: CLAUDE_SONNET_55, source: `derived: Anthropic Claude Sonnet 5.5 reference price (cache hit 0.05x); ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-sonnet-5-5-high", cost4: CLAUDE_SONNET_55, source: `derived: Anthropic Claude Sonnet 5.5 reference price (cache hit 0.05x); ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-opus-5-5", cost4: CLAUDE_OPUS_55, source: `derived: Anthropic Claude Opus 5.5 reference price; ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-opus-5-5-low", cost4: CLAUDE_OPUS_55, source: `derived: Anthropic Claude Opus 5.5 reference price; ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-opus-5-5-medium", cost4: CLAUDE_OPUS_55, source: `derived: Anthropic Claude Opus 5.5 reference price; ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "claude-opus-5-5-high", cost4: CLAUDE_OPUS_55, source: `derived: Anthropic Claude Opus 5.5 reference price; ${ANTHROPIC_PRICING}`, verifiedAt: "2026-10-03", status: "verified-derived" },
  { provider: "google-antigravity", modelId: "gpt-oss-120b-medium", cost4: { input: 0.03, output: 0.15, cacheRead: 0, cacheWrite: 0 }, source: "derived: gpt-oss-120b open-weights — OpenRouter advertised lowest https://openrouter.ai/openai/gpt-oss-120b/providers", verifiedAt: "2026-07-20", status: "verified-derived" },
  // Kimi / Moonshot — official tables re-read 2026-10-24 (platform.kimi.ai/docs/pricing/chat).
  // kimi / kimi-responses = Kimi Code OAuth surface, kimi-code = its API-key form, moonshot =
  // the separately billed platform API (api.moonshot.ai, or .cn). Coding-surface rows are
  // expected list prices, not Code Plan billing or quota.
  { provider: "kimi", modelId: "k3", cost4: KIMI_K3, source: KIMI_K3_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "k3[1m]", cost4: KIMI_K3, source: `derived: local alias sent as k3; ${KIMI_K3_PRICING}`, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "k3-256k", cost4: KIMI_K3, source: `derived: K3 with a fixed 256K ceiling; ${KIMI_K3_PRICING}`, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "k3.1-pro", cost4: KIMI_K31_PRO, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "k3.1-pro-highspeed", cost4: KIMI_K31_PRO_HIGHSPEED, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "kimi-k2.7-code", cost4: KIMI_K27_CODE, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "kimi-k2.7-code-highspeed", cost4: KIMI_K27_CODE_HIGHSPEED, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "kimi-k2.6", cost4: KIMI_K26, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi", modelId: "kimi-k2.5", cost4: KIMI_K25, source: KIMI_K25_PRICING, verifiedAt: "2026-07-20", status: "verified-derived" },
  // kimi-for-coding now serves K2.8 Preview. No verified K2.8 price: keep all three
  // Coding presets unknown rather than reusing the alias's retired K2.7 price.
  { provider: "moonshot", modelId: "kimi-k3", cost4: KIMI_K3, source: KIMI_K3_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "moonshot", modelId: "kimi-k3.1-pro", cost4: KIMI_K31_PRO, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "moonshot", modelId: "kimi-k3.1-pro-highspeed", cost4: KIMI_K31_PRO_HIGHSPEED, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "moonshot", modelId: "kimi-k2.7-code", cost4: KIMI_K27_CODE, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "moonshot", modelId: "kimi-k2.7-code-highspeed", cost4: KIMI_K27_CODE_HIGHSPEED, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "moonshot", modelId: "kimi-k2.6", cost4: KIMI_K26, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "moonshot", modelId: "kimi-k2.5", cost4: KIMI_K25, source: KIMI_K25_PRICING, verifiedAt: "2026-07-20", status: "verified-derived" },
  { provider: "kimi-code", modelId: "k3", cost4: KIMI_K3, source: KIMI_K3_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "k3[1m]", cost4: KIMI_K3, source: `derived: local alias sent as k3; ${KIMI_K3_PRICING}`, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "k3-256k", cost4: KIMI_K3, source: `derived: K3 with a fixed 256K ceiling; ${KIMI_K3_PRICING}`, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "k3.1-pro", cost4: KIMI_K31_PRO, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "k3.1-pro-highspeed", cost4: KIMI_K31_PRO_HIGHSPEED, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "kimi-k2.7-code", cost4: KIMI_K27_CODE, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "kimi-k2.7-code-highspeed", cost4: KIMI_K27_CODE_HIGHSPEED, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "kimi-k2.6", cost4: KIMI_K26, source: KIMI_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-code", modelId: "kimi-k2.5", cost4: KIMI_K25, source: KIMI_K25_PRICING, verifiedAt: "2026-07-20", status: "verified-derived" },
  // Responses reuses the kimi OAuth account and the same Coding endpoint/model seeds.
  { provider: "kimi-responses", modelId: "k3", cost4: KIMI_K3, source: KIMI_K3_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-responses", modelId: "k3[1m]", cost4: KIMI_K3, source: `derived: local alias sent as k3; ${KIMI_K3_PRICING}`, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-responses", modelId: "k3-256k", cost4: KIMI_K3, source: `derived: K3 with a fixed 256K ceiling; ${KIMI_K3_PRICING}`, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-responses", modelId: "k3.1-pro", cost4: KIMI_K31_PRO, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  { provider: "kimi-responses", modelId: "k3.1-pro-highspeed", cost4: KIMI_K31_PRO_HIGHSPEED, source: KIMI_K31_PRICING, verifiedAt: "2026-10-24", status: "verified-derived" },
  // Qwen3.8-Max: vendor-published input/output rate (verified). See QWEN38_MAX_PRICING
  // for what that source does and does not cover.
  { provider: "alibaba-token-plan", modelId: "qwen3.8-max", cost4: QWEN38_MAX, source: QWEN38_MAX_PRICING, verifiedAt: "2026-08-04", status: "verified" },
  { provider: "alibaba-token-plan-intl", modelId: "qwen3.8-max", cost4: QWEN38_MAX, source: QWEN38_MAX_PRICING, verifiedAt: "2026-08-04", status: "verified" },
  // OpenCode Go — five served ids with no jawcode bundle row and no vendor-level
  // fallback (the fallback only searches jawcode metadata, never overlays), so the
  // Usage estimated-cost column and the per-model breakdown rendered an em dash for
  // every request through them. Each row reuses the vendor's own published list
  // price as an estimate: Go itself is subscription-billed, hence verified-derived.
  { provider: "opencode-go", modelId: "qwen3.8-max", cost4: QWEN38_MAX, source: `vendor list price applied to the OpenCode Go surface; ${QWEN38_MAX_PRICING}`, verifiedAt: "2026-09-17", status: "verified-derived" },
  { provider: "opencode-go", modelId: "qwen3.8-flash", cost4: QWEN38_FLASH, source: `vendor list price applied to the OpenCode Go surface; ${QWEN38_FLASH_PRICING}`, verifiedAt: "2026-09-17", status: "verified-derived" },
  { provider: "opencode-go", modelId: "deepseek-v4.1-flash", cost4: DEEPSEEK_V41_FLASH, source: `peak-window list rate applied to the OpenCode Go surface (off-peak 0.15/0.60 + cache-hit 0.003 not baked in); ${DEEPSEEK_PRICING}`, verifiedAt: "2026-09-17", status: "verified-derived" },
  { provider: "opencode-go", modelId: "glm-5.3-flash", cost4: GLM_53_FLASH, source: `z.ai list price applied to the OpenCode Go surface as an estimate; ${ZAI_PRICING}`, verifiedAt: "2026-09-17", status: "verified-derived" },
  { provider: "opencode-go", modelId: "muse-spark-1.3-contributor", cost4: META_MUSE_SPARK_13_CONTRIBUTOR, source: `Meta Model API Contributor-tier price applied to the OpenCode Go surface as an estimate; ${META_SPARK_CONTRIBUTOR_SOURCE}`, verifiedAt: "2026-09-17", status: "verified-derived" },
  // Morph Ultra — subscription-billed, so the vendor list price is an estimate only.
  { provider: "morph", modelId: "morph-kimik31", cost4: MORPH_KIMI_K31, source: MORPH_ULTRA_PRICING, verifiedAt: "2026-11-13", status: "verified-derived" },
  { provider: "morph", modelId: "morph-dsv41flash-1017", cost4: MORPH_DSV41_FLASH, source: MORPH_ULTRA_PRICING, verifiedAt: "2026-11-13", status: "verified-derived" },
  // Cursor Composer 2.5: Fast is its own wire id with its own published row, not a multiplier.
  // No cache-write price is listed, so cache writes bill as fresh input.
  { provider: "cursor", modelId: "composer-2.5", cost4: { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0.5 }, source: CURSOR_COMPOSER_25_PRICING, verifiedAt: "2026-11-13", status: "verified" },
  { provider: "cursor", modelId: "composer-2.5-fast", cost4: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 3 }, source: CURSOR_COMPOSER_25_PRICING, verifiedAt: "2026-11-13", status: "verified" },
  // Workbuddy China channel: `kimi-k3-1` is Kimi K3.1, which Moonshot sells only as K3.1 Pro
  // (plus a separately named highspeed variant). Moonshot list price, no relay multiplier.
  // codex-auto-review stays unpriced: OpenAI publishes no rate and no billed-as model for it.
  { provider: "workbuddy", modelId: "cn:kimi-k3-1", cost4: KIMI_K31_PRO, source: `Moonshot list price applied to the Workbuddy China channel; ${KIMI_K31_PRICING} (re-read 2026-11-13)`, verifiedAt: "2026-11-13", status: "verified-derived" },
  // Neuralwatt — energy-billed, so the published token list price is an estimate only.
  ...NEURALWATT_LIST_PRICES.map(([modelId, input, output, cacheRead]): ExpectedPriceOverlay => ({
    provider: "neuralwatt", modelId, cost4: { input, output, cacheRead, cacheWrite: 0 },
    source: NEURALWATT_PRICING, verifiedAt: "2026-11-21", status: "verified-derived",
  })),
  // Cursor Auto router — Cursor's published fixed token price (verified).
  { provider: "cursor", modelId: "auto", cost4: { input: 1.25, output: 6, cacheRead: 0.25, cacheWrite: 1.25 }, source: "https://docs.cursor.com/account/pricing + https://cursor.com/blog/aug-2025-pricing", verifiedAt: "2026-07-20", status: "verified" },
  // Z.AI GLM family — the zai bundle's rows are all-zero upstream, and the four
  // provider surfaces below resolve overlays by exact provider id, so each one
  // needs its own rows (same pattern as kimi/moonshot/kimi-code). All rows are
  // verified-derived: the tuples are the verified z.ai USD list prices, while
  // the Coding Plan rows are subscription products and zhipu-bigmodel is the
  // domestic CNY-tiered PAYG — see ZAI_CODING_PLAN_NOTE / BIGMODEL_NOTE.
  // zai (api.z.ai Coding Plan) exposes: glm-5.3, glm-5.3[1m], glm-5.3-flash,
  // glm-5.2, glm-5.2[1m], glm-5.1, glm-5, glm-4.6.
  { provider: "zai", modelId: "glm-5.3", cost4: GLM_53, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-5.3[1m]", cost4: GLM_53, source: `derived: glm-5.3 1M-context compat notation; ${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-5.3-flash", cost4: GLM_53_FLASH, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-5.2", cost4: GLM_52, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-5.2[1m]", cost4: GLM_52, source: `derived: glm-5.2 1M-context compat notation; ${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-5.1", cost4: GLM_51, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-5", cost4: GLM_5, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zai", modelId: "glm-4.6", cost4: GLM_46, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  // zhipu-bigmodel (open.bigmodel.cn PAYG) exposes: glm-4.6, glm-4.7,
  // glm-4.7-flash (officially free — no row), glm-5, glm-5.1, glm-5.2, glm-5.3,
  // glm-4.6v.
  { provider: "zhipu-bigmodel", modelId: "glm-4.6", cost4: GLM_46, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel", modelId: "glm-4.6v", cost4: GLM_46V, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel", modelId: "glm-4.7", cost4: GLM_47, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel", modelId: "glm-5", cost4: GLM_5, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel", modelId: "glm-5.1", cost4: GLM_51, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel", modelId: "glm-5.2", cost4: GLM_52, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel", modelId: "glm-5.3", cost4: GLM_53, source: `${BIGMODEL_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  // zhipu-bigmodel-coding exposes the same roster as the zai Coding Plan row.
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5.3", cost4: GLM_53, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5.3[1m]", cost4: GLM_53, source: `derived: glm-5.3 1M-context compat notation; ${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5.3-flash", cost4: GLM_53_FLASH, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5.2", cost4: GLM_52, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5.2[1m]", cost4: GLM_52, source: `derived: glm-5.2 1M-context compat notation; ${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5.1", cost4: GLM_51, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-5", cost4: GLM_5, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-coding", modelId: "glm-4.6", cost4: GLM_46, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  // zhipu-bigmodel-responses exposes glm-5.3, glm-5.3-flash, glm-5-turbo; the
  // turbo id is CNY-only upstream and stays unregistered (see the GLM_* note).
  { provider: "zhipu-bigmodel-responses", modelId: "glm-5.3", cost4: GLM_53, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "zhipu-bigmodel-responses", modelId: "glm-5.3-flash", cost4: GLM_53_FLASH, source: `${ZAI_CODING_PLAN_NOTE}; ${ZAI_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  // Cognition/Devin — the two OAuth surfaces resolve by exact provider id, so
  // each carries the roster its liveModels discovery can surface. swe-2 and
  // swe-1-6 are listed on both even though each static seed names only one
  // side: the live catalog is authoritative and drifts between them.
  // gpt-5-6-sol uses the enterprise list column — the same table's self-serve
  // column shows a discounted 1.2/6, and the doc calls the list rate the
  // billing rate for overage. glm-5-2 likewise takes the nonzero list column.
  { provider: "devin-cli", modelId: "swe-2", cost4: DEVIN_SWE_2, source: `${DEVIN_SWE2_NOTE}; ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  ...devinSwe21Rows("devin-cli"),
  { provider: "devin-cli", modelId: "swe-1-7", cost4: DEVIN_SWE_17, source: `list rate; self-serve column currently shows 0 (unannounced promo); ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "swe-1-7-lightning", cost4: DEVIN_SWE_17_LIGHTNING, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "swe-1-6", cost4: DEVIN_SWE_17, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "gpt-5-6-sol", cost4: GPT56_SOL, source: `enterprise list column (self-serve shows discounted 1.2/6); ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "gpt-6-astra", cost4: GPT6_ASTRA, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "gpt-6-1-sol", cost4: GPT61_SOL, source: `derived: GPT-6.1 Sol added 2026-09-30 ahead of Devin's modelCostData table (devin.ai/blog/gpt-6-1-sol; uid spelled like gpt-5-6-sol); OpenAI API list price ${GPT61_SOL_API_PRICING}`, verifiedAt: "2026-09-30", status: "verified-derived" },
  // 261027 preemptive: GPT-6.1 Terra (Devin uid follows Sol; API-reference estimate, not billing).
  { provider: "devin-cli", modelId: "gpt-6-1-terra", cost4: GPT61_TERRA, source: `derived: OpenAI API list price ${GPT61_TERRA_API_PRICING}; Devin uid mirrors gpt-6-1-sol`, verifiedAt: "2026-10-27", status: "verified-derived" },
  { provider: "devin-cli", modelId: "gpt-6-sol", cost4: GPT6_SOL, source: `derived: GPT-6 Sol/Luna added 2026-09-23 ahead of Devin's modelCostData table; OpenAI API list price ${GPT6_API_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "devin-cli", modelId: "gpt-6-luna", cost4: GPT6_LUNA, source: `derived: GPT-6 Sol/Luna added 2026-09-23 ahead of Devin's modelCostData table; OpenAI API list price ${GPT6_API_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "devin-cli", modelId: "claude-opus-5", cost4: CLAUDE_OPUS_46, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "claude-opus-5-5", cost4: CLAUDE_OPUS_55, source: `derived: live Devin catalog lists claude-opus-5-5 but Devin's modelCostData table does not yet; Anthropic list price shown as estimate ${ANTHROPIC_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "devin-cli", modelId: "claude-fable-5-1", cost4: CLAUDE_FABLE_51, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "claude-fable-5-2", cost4: CLAUDE_FABLE_52, source: DEVIN_FABLE_52_SOURCE, verifiedAt: "2026-11-10", status: "verified-derived" },
  { provider: "devin-cli", modelId: "claude-sonnet-5-5", cost4: CLAUDE_SONNET_55, source: DEVIN_SONNET_55_SOURCE, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "devin-cli", modelId: "claude-sonnet-5", cost4: DEVIN_SONNET_5, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "glm-5-3", cost4: GLM_53, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "kimi-k3", cost4: DEVIN_KIMI_K3, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "gemini-3-8-flash", cost4: GEMINI_38_FLASH, source: `derived: absent from Devin's modelCostData table; Google published promotional rate through 2026-12-31 shown as estimate ${GEMINI_38_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin-cli", modelId: "grok-4-6", cost4: DEVIN_GROK, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "swe-2", cost4: DEVIN_SWE_2, source: `${DEVIN_SWE2_NOTE}; ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  ...devinSwe21Rows("devin"),
  { provider: "devin", modelId: "swe-1-7", cost4: DEVIN_SWE_17, source: `list rate; self-serve column currently shows 0 (unannounced promo); ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "swe-1-7-lightning", cost4: DEVIN_SWE_17_LIGHTNING, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "swe-1-6", cost4: DEVIN_SWE_17, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "gpt-5-6-sol", cost4: GPT56_SOL, source: `enterprise list column (self-serve shows discounted 1.2/6); ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "gpt-5-6-luna", cost4: GPT56_LUNA, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "gpt-5-6-terra", cost4: GPT56_TERRA, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "gpt-6-1-sol", cost4: GPT61_SOL, source: `derived: GPT-6.1 Sol added 2026-09-30 ahead of Devin's modelCostData table (devin.ai/blog/gpt-6-1-sol; uid spelled like gpt-5-6-sol); OpenAI API list price ${GPT61_SOL_API_PRICING}`, verifiedAt: "2026-09-30", status: "verified-derived" },
  // 261027 preemptive: GPT-6.1 Terra (Devin uid follows Sol; API-reference estimate, not billing).
  { provider: "devin", modelId: "gpt-6-1-terra", cost4: GPT61_TERRA, source: `derived: OpenAI API list price ${GPT61_TERRA_API_PRICING}; Devin uid mirrors gpt-6-1-sol`, verifiedAt: "2026-10-27", status: "verified-derived" },
  { provider: "devin", modelId: "gpt-6-sol", cost4: GPT6_SOL, source: `derived: GPT-6 Sol/Luna added 2026-09-23 ahead of Devin's modelCostData table; OpenAI API list price ${GPT6_API_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "devin", modelId: "gpt-6-luna", cost4: GPT6_LUNA, source: `derived: GPT-6 Sol/Luna added 2026-09-23 ahead of Devin's modelCostData table; OpenAI API list price ${GPT6_API_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "devin", modelId: "claude-opus-4-8", cost4: CLAUDE_OPUS_46, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "claude-opus-5-5", cost4: CLAUDE_OPUS_55, source: `derived: live Devin catalog lists claude-opus-5-5 but Devin's modelCostData table does not yet; Anthropic list price shown as estimate ${ANTHROPIC_PRICING}`, verifiedAt: "2026-09-23", status: "verified-derived" },
  { provider: "devin", modelId: "claude-fable-5-1", cost4: CLAUDE_FABLE_51, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "claude-fable-5-2", cost4: CLAUDE_FABLE_52, source: DEVIN_FABLE_52_SOURCE, verifiedAt: "2026-11-10", status: "verified-derived" },
  { provider: "devin", modelId: "claude-sonnet-5-5", cost4: CLAUDE_SONNET_55, source: DEVIN_SONNET_55_SOURCE, verifiedAt: "2026-10-08", status: "verified-derived" },
  { provider: "devin", modelId: "claude-sonnet-5", cost4: DEVIN_SONNET_5, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "glm-5-2", cost4: GLM_52, source: `enterprise list column (self-serve shows an unannounced 0 promo); ${DEVIN_PRICING}`, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "kimi-k2-7", cost4: DEVIN_KIMI_K27, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
  { provider: "devin", modelId: "grok-4-5", cost4: DEVIN_GROK, source: DEVIN_PRICING, verifiedAt: "2026-09-13", status: "verified-derived" },
];

/**
 * Exact official corrections for stale nonzero catalog rows. These are intentionally separate
 * from fallback overlays: they win over the bundled row only for the declared provider/model and
 * therefore cannot reprice routed resellers that reuse the same model slug.
 */
export const VERIFIED_PRICE_OVERRIDES: readonly ExpectedPriceOverlay[] = [
  ...["openai", "openai-apikey"].map((provider): ExpectedPriceOverlay => ({
    provider, modelId: "gpt-5.6-sol", cost4: GPT56_SOL,
    source: provider === "openai" ? `API-reference comparison estimate: ${OPENAI_GPT56_PRICING}` : OPENAI_GPT56_PRICING,
    verifiedAt: "2026-09-05", status: provider === "openai" ? "verified-derived" : "verified",
  })),
  {
    provider: "xai",
    modelId: "grok-4.6",
    cost4: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    source: "https://docs.x.ai/developers/pricing",
    verifiedAt: "2026-08-18",
    status: "verified",
  },
  {
    provider: "xai",
    modelId: "grok-4.7",
    cost4: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    source: "https://docs.x.ai/developers/models/grok-4.7",
    verifiedAt: "2026-09-23",
    status: "verified",
  },
];

export function findVerifiedPriceOverride(
  provider: string,
  modelId: string,
  overrides: readonly ExpectedPriceOverlay[] = VERIFIED_PRICE_OVERRIDES,
): ExpectedPriceOverlay | undefined {
  return overrides.find(row => row.provider === provider && row.modelId === modelId);
}

/**
 * Exact-key overlay lookup. Returns verified first, then verified-derived.
 * NEVER returns "unverified" rows — fail-closed is enforced in code, not just docs.
 * No fuzzy / case-fold / wire-model fallback.
 */
export function findExpectedPriceOverlay(
  provider: string,
  modelId: string,
  overlays: readonly ExpectedPriceOverlay[] = EXPECTED_PRICE_OVERLAYS,
): ExpectedPriceOverlay | undefined {
  const exact = overlays.filter(row => row.provider === provider && row.modelId === modelId);
  const match = exact.find(row => row.status === "verified")
    ?? exact.find(row => row.status === "verified-derived");
  if (match || provider !== "cursor") return match;
  const canonicalBaseId = normalizeCursorClaudeId(modelId)?.canonicalBaseId;
  if (!canonicalBaseId) return undefined;
  const canonical = overlays.filter(row => row.provider === provider && row.modelId === canonicalBaseId);
  return canonical.find(row => row.status === "verified")
    ?? canonical.find(row => row.status === "verified-derived");
}

/** OpenAI Fast price multipliers retained as a compatibility export. */
export const PRIORITY_MULTIPLIERS: Readonly<Record<string, number>> = {
  "gpt-6-astra": 2,
  "gpt-5.6-sol": 2,
  "gpt-daybreak-blue-latest": 2,
  "daybreak-blue-latest": 2,
  // Post-price-cut Fast tables (https://openai.com/api-fast-mode/, 2026-08-05):
  // Terra 4/24/0.40/5 and Luna 0.40/2.40/0.04/0.50 are both 2× the corrected
  // standard tuples; the stale bases made these look like 1.6/0.4 (#907).
  "gpt-5.6-terra": 2,
  "gpt-5.6-luna": 2,
  // GPT-6.1 Terra model page (2026-10-27): Fast mode costs 2× standard.
  "gpt-6.1-terra": 2,
  "gpt-5.5": 2.5,
  "gpt-5.4-mini": 2,
  "gpt-5.4": 2,
};

/** Returns the priority-tier price multiplier for a model (1 if not listed). */
export function resolvePriorityMultiplier(modelId: string): number {
  return PRIORITY_MULTIPLIERS[modelId] ?? 1;
}

export interface PriorityPricingRule {
  provider: string;
  modelId: string;
  multiplier: number;
  /** Apply the premium only after the upstream response confirms this tier. */
  requiresResponseConfirmation?: true;
  source: string;
  verifiedAt: string;
}

const XAI_PRIORITY_PRICING = "https://docs.x.ai/developers/advanced-api-usage/priority-processing";
const ANTHROPIC_FAST_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing";

/**
 * Exact provider/model priority premiums. Routed resellers never inherit a vendor rule merely
 * because they reuse its model slug. Multipliers apply uniformly after cache discounts.
 */
export const PRIORITY_PRICING_RULES: readonly PriorityPricingRule[] = [
  ...GPT62_63_PRICING.flatMap(({ modelId, verifiedAt }) => ["openai", "openai-apikey"].map((provider): PriorityPricingRule => ({
    provider, modelId, multiplier: 2,
    source: "https://developers.openai.com/api/docs/pricing", verifiedAt,
  }))),
  ...["openai", "openai-apikey"].flatMap(provider =>
    Object.entries(PRIORITY_MULTIPLIERS)
      // Daybreak's `gpt-` selector belongs to ChatGPT/Codex accounts; its bare selector belongs
      // to the separately billed API-key catalog. All ordinary GPT ids remain valid on both.
      .filter(([modelId]) => provider === "openai"
        ? modelId !== "daybreak-blue-latest"
        : modelId !== "gpt-daybreak-blue-latest")
      .map(([modelId, multiplier]): PriorityPricingRule => ({
        provider,
        modelId,
        multiplier,
        source: modelId === "gpt-6-astra" ? ASTRA_API_PRICING
          : modelId === "gpt-6.1-terra" ? GPT61_TERRA_API_PRICING : "https://openai.com/api-fast-mode/",
        verifiedAt: modelId === "gpt-6-astra" ? "2026-09-05" : modelId === "gpt-6.1-terra" ? "2026-10-27" : "2026-08-05",
      })),
  ),
  ...["gpt-5.6-sol-pro", "gpt-5.6-terra-pro", "gpt-5.6-luna-pro"].map((modelId): PriorityPricingRule => ({
    provider: "openai-apikey", modelId, multiplier: 2,
    source: "https://developers.openai.com/api/docs/pricing (derived from the virtual selection's base wire model)",
    verifiedAt: "2026-09-05",
  })),
  ...["grok-4.5", "grok-4.6", "grok-4.7"].map((modelId): PriorityPricingRule => ({
    provider: "xai",
    modelId,
    multiplier: 2,
    requiresResponseConfirmation: true,
    source: XAI_PRIORITY_PRICING,
    verifiedAt: modelId === "grok-4.7" ? "2026-09-23" : "2026-08-18",
  })),
  // Claude Code subscription fast draws usage credits at API fast rates, so OAuth is included.
  ...["anthropic", "anthropic-apikey"].flatMap(provider =>
    ["claude-fable-5-2", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"].map((modelId): PriorityPricingRule => ({
      provider,
      modelId,
      multiplier: 2,
      requiresResponseConfirmation: true,
      source: ANTHROPIC_FAST_PRICING,
      verifiedAt: modelId === "claude-fable-5-2" ? "2026-11-10" : "2026-09-23",
    })),
  ),
  ...[
    ["claude-opus-4-8", CURSOR_OPUS_48_FAST_PRICING],
    ["claude-opus-5", CURSOR_OPUS_5_FAST_PRICING],
    ["claude-opus-5-5", CURSOR_OPUS_55_FAST_PRICING],
    ["claude-opus-5-6", CURSOR_OPUS_56_FAST_PRICING],
  ].map(([modelId, source]): PriorityPricingRule => ({
    provider: "cursor",
    modelId,
    multiplier: 2,
    source,
    verifiedAt: modelId === "claude-opus-5-6" ? "2026-12-22" : "2026-09-24",
  })),
];

/**
 * Ultrafast (#9138): a published multiple of the Standard rate, uniform across fresh input, cached
 * input, cache writes and output. GPT-6.2 Astra and Sol cost 3x through 2027-02-28 and 6x from
 * 2027-03-01, both in Pacific time; GPT-6 Astra and GPT-6.1 Sol are 6x. Login and API-key routes
 * share the API-equivalent value, as for Standard and Fast.
 */
export interface UltrafastPricingRule {
  provider: string;
  modelId: string;
  /** Ordered steps; a step applies to requests before its `untilMs`, the last step has none. */
  schedule: readonly { untilMs?: number; multiplier: number }[];
  source: string;
  verifiedAt: string;
}

const OPENAI_ULTRAFAST_PRICING = "https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast";
/** 2027-03-01 00:00 PST (UTC-8): Daylight saving time starts later that month. */
export const GPT62_ULTRAFAST_6X_FROM_MS = Date.UTC(2027, 2, 1, 8);

export const ULTRAFAST_PRICING_RULES: readonly UltrafastPricingRule[] = ["openai", "openai-apikey"].flatMap(provider => [
  ...["gpt-6.2-astra", "gpt-6.2-sol"].map((modelId): UltrafastPricingRule => ({
    provider, modelId, schedule: [{ untilMs: GPT62_ULTRAFAST_6X_FROM_MS, multiplier: 3 }, { multiplier: 6 }],
    source: OPENAI_ULTRAFAST_PRICING, verifiedAt: "2026-11-28",
  })),
  ...["gpt-6-astra", "gpt-6.1-sol"].map((modelId): UltrafastPricingRule => ({
    provider, modelId, schedule: [{ multiplier: 6 }], source: OPENAI_ULTRAFAST_PRICING, verifiedAt: "2026-11-28",
  })),
]);

/** The Ultrafast multiplier for an exact provider/model at a request time, or undefined when unpublished. */
export function ultrafastPriceMultiplier(
  provider: string,
  modelId: string,
  atMs: number,
  rules: readonly UltrafastPricingRule[] = ULTRAFAST_PRICING_RULES,
): number | undefined {
  const rule = rules.find(candidate => candidate.provider === provider && candidate.modelId === modelId);
  return rule?.schedule.find(step => step.untilMs === undefined || atMs < step.untilMs)?.multiplier;
}
/** Exact provider/model priority-pricing lookup. */
export function findPriorityPricingRule(
  provider: string,
  modelId: string,
  rules: readonly PriorityPricingRule[] = PRIORITY_PRICING_RULES,
): PriorityPricingRule | undefined {
  return rules.find(rule => rule.provider === provider && rule.modelId === modelId);
}

/**
 * Long-context pricing tiers (#908). Several vendors reprice the ENTIRE request
 * once the prompt crosses a published input-token threshold, so a flat Cost4
 * cannot express it.
 *
 * The threshold is measured on RAW `usage.inputTokens` (total prompt size,
 * including cache reads/writes) — never on normalized billable input, which has
 * already had cache tokens subtracted. A 280k prompt with a 200k cache read has
 * 80k billable input and still crosses OpenAI's 272k boundary; deciding after
 * normalization would under-bill exactly the cache-heavy long requests.
 *
 * Rules are exact provider+model matches. No case folding: the jawcode bundle
 * carries BOTH `minimax-m3` and `MiniMax-M3` at different rates, so folding
 * would select the wrong base row. No model-level fallback: routed resellers
 * (Cursor, OpenRouter) share model slugs but price independently.
 */
export interface ContextTier {
  provider: string;
  modelId: string;
  /** Long rates apply once raw input tokens pass this boundary. */
  thresholdInputTokens: number;
  /** true = `>=` threshold (xAI), false = `>` threshold (OpenAI, MiniMax). */
  inclusive: boolean;
  /** Per-field factor from the short rate to the published long rate. */
  multiplier: Cost4;
  /** Published relationship between confirmed priority and long-context bands. */
  confirmedPriorityRelation?: "exclusive" | "lower-bound" | "stack";
  source: string;
  verifiedAt: string;
}

/**
 * OpenAI GPT-5.6: "Prompts with >272K input tokens are priced at 2x input and
 * 1.5x output for the full request." Cached input and cache writes also double,
 * per the published short/long columns.
 */
const OPENAI_LONG_CONTEXT: Cost4 = { input: 2, output: 1.5, cacheRead: 2, cacheWrite: 2 };
/** xAI and MiniMax double every rate uniformly past their thresholds. */
const UNIFORM_DOUBLE: Cost4 = { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 };
// Haiku 5.5 reprices the whole request above 100K (official pricing, read 2026-10-08).
const HAIKU_55_LONG_CONTEXT: Cost4 = { input: 5, output: 5, cacheRead: 5, cacheWrite: 5 };

const OPENAI_PRICING_DOC = "https://developers.openai.com/api/docs/pricing";
const OPENAI_CONTEXT_MODELS = [
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  // Virtual `-pro` selections keep their own id in usage logs (the wire model is
  // recorded separately), so they need their own rows or they silently skip the tier.
  "gpt-5.6-sol-pro",
  "gpt-5.6-terra-pro",
  "gpt-5.6-luna-pro",
];

export const CONTEXT_TIERS: readonly ContextTier[] = [
  ...GPT62_63_PRICING.flatMap(({ modelId, verifiedAt }): ContextTier[] => [
    ...["openai", "openai-apikey"].map((provider): ContextTier => ({
      provider, modelId, thresholdInputTokens: 272_000, inclusive: false,
      multiplier: OPENAI_LONG_CONTEXT, confirmedPriorityRelation: "stack",
      source: `https://developers.openai.com/api/docs/models/${modelId}`, verifiedAt,
    })),
    {
      provider: "openrouter", modelId: `openai/${modelId}`, thresholdInputTokens: 272_000, inclusive: true,
      multiplier: OPENAI_LONG_CONTEXT,
      source: "https://openrouter.ai/api/v1/models", verifiedAt,
    },
  ]),
  // Reference bands on preemptive/subscription surfaces follow their reference price, not billing.
  ...[
    ...["anthropic", "anthropic-apikey", "opencode-go", "opencode-zen", "venice", "github-copilot", "devin", "devin-cli", "claude-cli"].map(provider => [provider, "claude-haiku-5-5"]),
    ...["", "global.", "us.", "eu.", "jp.", "au."].map(prefix => ["amazon-bedrock", `${prefix}anthropic.claude-haiku-5-5`]),
    ...["openrouter", "vercel-ai-gateway", "zenmux"].map(provider => [provider, "anthropic/claude-haiku-5.5"]),
    ["cloudflare-ai-gateway", "anthropic/claude-haiku-5-5"], ["kiro", "claude-haiku-5.5"],
    ...CURSOR_HAIKU_55_IDS.map(modelId => ["cursor", modelId]),
  ].map(([provider, modelId]): ContextTier => ({
    provider, modelId, thresholdInputTokens: 100_000, inclusive: false,
    multiplier: HAIKU_55_LONG_CONTEXT,
    source: provider === "cursor" ? CURSOR_HAIKU_55_PRICING : ANTHROPIC_PRICING,
    verifiedAt: "2026-10-08",
  })),
  // API-reference estimates do not apply subscription-only exemptions or multipliers.
  ...["openai", "openai-apikey"].flatMap(provider =>
    OPENAI_CONTEXT_MODELS.map((modelId): ContextTier => ({
      provider,
      modelId,
      thresholdInputTokens: 272_000,
      inclusive: false,
      multiplier: OPENAI_LONG_CONTEXT,
      confirmedPriorityRelation: "stack",
      source: modelId === "gpt-6.1-terra" ? "https://developers.openai.com/api/docs/models/gpt-6.1-terra" : OPENAI_PRICING_DOC,
      verifiedAt: modelId === "gpt-6.1-terra" ? "2026-10-27" : "2026-09-05",
    })),
  ),
  {
    // The native Codex selector aliases gpt-5.6-sol and shares its 272k long-context tier.
    provider: "openai",
    modelId: "gpt-daybreak-blue-latest",
    thresholdInputTokens: 272_000,
    inclusive: false,
    multiplier: OPENAI_LONG_CONTEXT,
    confirmedPriorityRelation: "stack",
    source: OPENAI_PRICING_DOC,
    verifiedAt: "2026-09-05",
  },
  {
    // The bare selector is the separately billed API-key alias. Daybreak Red has no tier row:
    // the cyber snapshot's four long-context cells are all "-" on the pricing page.
    provider: "openai-apikey",
    modelId: "daybreak-blue-latest",
    thresholdInputTokens: 272_000,
    inclusive: false,
    multiplier: OPENAI_LONG_CONTEXT,
    confirmedPriorityRelation: "stack",
    source: OPENAI_PRICING_DOC,
    verifiedAt: "2026-09-05",
  },
  {
    provider: "xai",
    modelId: "grok-4.5",
    thresholdInputTokens: 200_000,
    inclusive: true,
    multiplier: UNIFORM_DOUBLE,
    confirmedPriorityRelation: "lower-bound",
    source: "https://docs.x.ai/developers/pricing",
    verifiedAt: "2026-08-03",
  },
  {
    // xAI publishes the whole-request >=200k band for grok-4.6. Its combination with
    // Priority Processing is not published, so confirmed priority uses this row as a lower bound.
    provider: "xai",
    modelId: "grok-4.6",
    thresholdInputTokens: 200_000,
    inclusive: true,
    multiplier: UNIFORM_DOUBLE,
    confirmedPriorityRelation: "lower-bound",
    source: "https://docs.x.ai/developers/pricing",
    verifiedAt: "2026-08-18",
  },
  {
    // xAI documents the same whole-request >=200k band for grok-4.7;
    // priority stacking remains a lower bound. See
    // devlog/_fin/260923_grok47_parity/010_probe-evidence.md.
    provider: "xai",
    modelId: "grok-4.7",
    thresholdInputTokens: 200_000,
    inclusive: true,
    multiplier: UNIFORM_DOUBLE,
    confirmedPriorityRelation: "lower-bound",
    source: "https://docs.x.ai/developers/models/grok-4.7",
    verifiedAt: "2026-09-23",
  },
  ...["minimax", "minimax-cn"].map((provider): ContextTier => ({
    provider,
    modelId: "MiniMax-M3",
    thresholdInputTokens: 512_000,
    inclusive: false,
    multiplier: UNIFORM_DOUBLE,
    source: "https://platform.minimax.io/docs/guides/pricing-paygo",
    verifiedAt: "2026-08-03",
  })),
];

/** Exact provider+model context-tier lookup. No fuzzy matching, no case folding. */
export function findContextTier(
  provider: string,
  modelId: string,
  tiers: readonly ContextTier[] = CONTEXT_TIERS,
): ContextTier | undefined {
  const familyProvider = tiers === CONTEXT_TIERS ? pricingFamilyProvider(provider) : provider;
  return tiers.find(tier => tier.provider === familyProvider && tier.modelId === modelId);
}

/** Whether a raw input-token count crosses the tier's published boundary. */
export function isLongContext(tier: ContextTier, rawInputTokens: number): boolean {
  if (!Number.isFinite(rawInputTokens)) return false;
  return tier.inclusive
    ? rawInputTokens >= tier.thresholdInputTokens
    : rawInputTokens > tier.thresholdInputTokens;
}
