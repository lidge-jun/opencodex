/**
 * Display metrics for /api/logs. Derived at response time, never persisted.
 */
import { isKnownRequestFailureCause, isKnownRequestFailureStage } from "../../usage/log";
import { cacheObservationFromUsage } from "../../usage/cache-provenance";
import { resendPermission } from "../../lib/request-failure-model";
import { OcxUsage } from "../../types";
import { type RequestLogEntry } from "../request-log";
import { creditChargeUnrepresentable, estimateAttemptCost, estimateComboCost, estimateRequestCost, isMeasuredStatus, serviceTierContext, normalizeCostTokens, tokensPerSecond, type MatchedPrice } from "../../usage/cost";
import { isValidTotalOnlyTokens } from "../../usage/totals";
import { costTokensWithinBound, isRepresentableCreditCount } from "../../usage/credit-billing";
import { PersistedUsageAttempt } from "../../usage/log";
import { usageModelPriceOptions } from "../../usage/model-identity";

// ---- /api/logs display metrics (devlog/_plan/260720_toks_speed_price_columns/020) ----
// Derived at response time only; NEVER persisted to the request log or usage.jsonl.

export type MetricUnavailableReason =
  | "usage_missing" | "usage_unsupported" | "output_missing" | "invalid_duration"
  | "price_unmatched" | "pricing_inputs_missing" | "invalid_cache_breakdown"
  | "invalid_usage" | "combo_attempt_unavailable"
  | "ttft_missing" | "decode_window_missing" | "decode_window_too_short"
  // The row is credit-priced, but `providerCredits x creditPriceUsd` cannot be represented (an
  // out-of-bound price or credit count, or an overflowing product). It is deliberately not
  // `price_unmatched`-with-a-token-estimate: falling back would report a different amount than
  // the credit basis the operator configured.
  | "credit_cost_unrepresentable";

export type TokPerSecondResult =
  | { kind: "value"; value: number; estimated: boolean }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

export type DecodeTimingBasis = "generation-window" | "legacy-post-visible-output";
export type DecodeTokPerSecondResult =
  | (Extract<TokPerSecondResult, { kind: "value" }> & { timingBasis: DecodeTimingBasis })
  | Extract<TokPerSecondResult, { kind: "unavailable" }>;

export type CostEstimateReason =
  | "usage_estimated"
  | "cache_detail_missing"
  | "expected_price_overlay"
  | "provider_cost_overlay"
  | "online_price_catalog"
  | "relay_price_multiplier"
  | "subscription_api_equivalent"
  | "priority_lower_bound"
  | "service_tier_transmitted";

export type CostResult =
  | { kind: "value"; estimate: NonNullable<ReturnType<typeof estimateRequestCost>>; estimateReasons: CostEstimateReason[] }
  | { kind: "partial"; subtotalUsd: number; unpricedAttempts: number }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

export type MetricSource = Pick<RequestLogEntry, "provider" | "model" | "durationMs" | "firstOutputMs" | "genStartMs" | "lastOutputMs" | "protocolTrace" | "usageStatus" | "usage" | "totalTokens" | "requestedServiceTier" | "configuredServiceTier" | "responseServiceTier" | "tierOutcome" | "routeDecision" | "cacheProvenance"> & {
  /** Request time; selects dated tier prices such as the Ultrafast schedule. */
  timestamp?: number;
  attempts?: readonly PersistedUsageAttempt[];
};

export function tokPerSecondResult(entry: Pick<MetricSource, "durationMs" | "usageStatus" | "usage">): TokPerSecondResult {
  if (!entry.usage) return { kind: "unavailable", reason: "usage_missing" };
  if (entry.usageStatus === "unsupported") return { kind: "unavailable", reason: "usage_unsupported" };
  const value = tokensPerSecond(entry.usage.outputTokens, entry.durationMs);
  if (value === null) {
    return {
      kind: "unavailable",
      reason: entry.usage.outputTokens <= 0 ? "output_missing" : "invalid_duration",
    };
  }
  return { kind: "value", value, estimated: entry.usageStatus === "estimated" || entry.usage.estimated === true };
}

/**
 * Shortest post-TTFT window that can carry a decode-rate estimate (#4038).
 *
 * Below one second the window is dominated by things that are not decoding: TTFT jitter, the
 * proxy's own buffering, and the granularity of the timestamps themselves. A 240-token response
 * whose first token arrived 50 ms before the last one is not a 4800 tok/s model, and printing
 * that number is worse than printing nothing — which is precisely why the earlier attempt at
 * this metric (#4040) was closed as an unreliable estimate.
 */
export const MIN_DECODE_WINDOW_MS = 1_000;

/**
 * Estimated DECODE throughput: output tokens over the measured output window (#4038): the generation window when
 * recorded, otherwise the window after the first token.
 *
 * Strictly additive. `tokensPerSecond` and `tokPerSecondResult` are untouched, rows only gain the
 * optional window pair, and the end-to-end rate beside it keeps meaning exactly what it
 * has always meant — it is documented as end-to-end, so this is a missing metric rather than a
 * miscalculated one.
 *
 * Always `estimated: true`. The proxy's TTFT is when the FIRST BYTE reached the proxy, which is
 * not the provider's own generation start, so this can never be more than an estimate no matter
 * how long the window is. Saying so in the payload is the honest half of the answer to #4040;
 * MIN_DECODE_WINDOW_MS is the other half.
 *
 * When the row carries the generation window (`genStartMs` / `lastOutputMs`, #6309) that window is
 * used instead. `firstOutputMs` is the first VISIBLE delta, so on a reasoning model the post-TTFT
 * window leaves out the reasoning phase while `outputTokens` still counts its tokens; the
 * generation window spans both and stops at the last delta rather than at stream close.
 */
export function decodeTokPerSecondResult(
  entry: Pick<MetricSource, "durationMs" | "firstOutputMs" | "genStartMs" | "lastOutputMs" | "protocolTrace" | "usageStatus" | "usage">,
): DecodeTokPerSecondResult {
  if (!entry.usage) return { kind: "unavailable", reason: "usage_missing" };
  if (entry.usageStatus === "unsupported") return { kind: "unavailable", reason: "usage_unsupported" };
  if (entry.usage.outputTokens <= 0) return { kind: "unavailable", reason: "output_missing" };
  const { genStartMs, lastOutputMs } = entry;
  if (genStartMs !== undefined && lastOutputMs !== undefined && Number.isFinite(genStartMs) && Number.isFinite(lastOutputMs)) {
    const generationMs = lastOutputMs - genStartMs;
    if (generationMs <= 0) return { kind: "unavailable", reason: "invalid_duration" };
    if (generationMs < MIN_DECODE_WINDOW_MS) return { kind: "unavailable", reason: "decode_window_too_short" };
    const value = tokensPerSecond(entry.usage.outputTokens, generationMs);
    return value === null ? { kind: "unavailable", reason: "invalid_duration" }
      : { kind: "value", value, estimated: true, timingBasis: "generation-window" };
  }
  if (entry.protocolTrace?.inbound === "gemini") return { kind: "unavailable", reason: "decode_window_missing" };
  // A row that predates TTFT capture, or a non-streaming turn that never recorded one, has no
  // window to measure. That is a different fact from a bad duration, so it gets its own reason.
  if (entry.firstOutputMs === undefined) return { kind: "unavailable", reason: "ttft_missing" };
  if (!Number.isFinite(entry.firstOutputMs) || entry.firstOutputMs < 0 || !Number.isFinite(entry.durationMs)) {
    return { kind: "unavailable", reason: "invalid_duration" };
  }
  const windowMs = entry.durationMs - entry.firstOutputMs;
  // TTFT at or past the total duration means the two clocks disagree; there is no window.
  if (windowMs <= 0) return { kind: "unavailable", reason: "invalid_duration" };
  if (windowMs < MIN_DECODE_WINDOW_MS) return { kind: "unavailable", reason: "decode_window_too_short" };
  const value = tokensPerSecond(entry.usage.outputTokens, windowMs);
  if (value === null) return { kind: "unavailable", reason: "invalid_duration" };
  return { kind: "value", value, estimated: true, timingBasis: "legacy-post-visible-output" };
}

/**
 * True when the row would otherwise be priced but its credit charge cannot be represented. A row
 * with no resolved token price is unpriced for the ordinary reason, so the price lookup has to
 * succeed before the credit failure is the explanation.
 */
function isCreditCostUnrepresentable(entry: MetricSource): boolean {
  if (entry.attempts?.length) {
    return entry.attempts.some(attempt => creditChargeUnrepresentable({
      ...attempt, ...usageModelPriceOptions(entry, attempt),
    }));
  }
  return creditChargeUnrepresentable({ ...entry, ...usageModelPriceOptions(entry, entry) });
}

export function unavailableCostReason(entry: MetricSource): MetricUnavailableReason {
  // Normalizer-first classification: the landed normalizer recovers legacy
  // cachedInputTokens=read+write rows via retry, so a raw read+write>input
  // pre-check would misclassify recoverable rows (020 audit blocker #2).
  if (!entry.usage && !entry.attempts?.length) {
    return isMeasuredStatus(entry.usageStatus) && isValidTotalOnlyTokens(entry.totalTokens)
      ? "pricing_inputs_missing" : "usage_missing";
  }
  if (entry.usageStatus === "unsupported") return "usage_unsupported";
  // A Combo is unpriced when ANY attempt is, and the generic reason covers every other cause.
  // An attempt whose credit charge cannot be represented is a different fact: the operator set a
  // credit price and the row cannot honor it, so the parent names that instead of implying an
  // ordinary missing price somewhere in the attempt list.
  if (entry.attempts?.length) {
    return isCreditCostUnrepresentable(entry) ? "credit_cost_unrepresentable" : "combo_attempt_unavailable";
  }
  if (!entry.usage) return "usage_missing";
  if (isCreditCostUnrepresentable(entry)) return "credit_cost_unrepresentable";
  const tokens = normalizeCostTokens(entry.usage);
  if (!tokens) {
    const effectiveRead = entry.usage.cacheReadInputTokens ?? entry.usage.cachedInputTokens ?? 0;
    const effectiveWrite = entry.usage.cacheCreationInputTokens ?? 0;
    const finite = [entry.usage.inputTokens, entry.usage.outputTokens, effectiveRead, effectiveWrite]
      .every(v => Number.isFinite(v) && v >= 0);
    return finite ? "invalid_cache_breakdown" : "invalid_usage";
  }
  // A finite but absurd token count normalizes fine and then overflows the estimate. Calling that
  // "price unmatched" would send an operator to the price table for a number no price can fix.
  if (!costTokensWithinBound(tokens)) return "invalid_usage";
  return "price_unmatched";
}

/** Display-time cost estimate for one log entry (or its attempt list), including the reasons that qualify the estimate. */
export function costResult(entry: MetricSource): CostResult {
  const tier = serviceTierContext(entry);
  const attempts = entry.attempts?.map(attempt => ({
    ...attempt,
    ...usageModelPriceOptions(entry, attempt),
    cacheProvenance: attempt.cacheProvenance ?? entry.cacheProvenance,
  }));
  const estimate = attempts?.length
    ? estimateComboCost(attempts, undefined, tier)
    : estimateRequestCost({ provider: entry.provider, model: entry.model, usage: entry.usage, usageStatus: entry.usageStatus, serviceTier: tier, ...usageModelPriceOptions(entry, entry) });
  if (!estimate) {
    // Keep the shared request-total contract. Native Gemini credential replays can show a
    // separate subtotal from the attempts for which we do have a price.
    if (entry.protocolTrace?.inbound === "gemini" && entry.protocolTrace.mode === "native"
      && attempts?.some(attempt => attempt.recoveryKinds.includes("oauth-401"))) {
      const priced = attempts.flatMap(attempt => estimateAttemptCost(attempt, undefined, tier) ?? []);
      const unpricedAttempts = attempts.length - priced.length;
      const subtotalUsd = priced.reduce((sum, attempt) => sum + attempt.cost.total, 0);
      if (priced.length && unpricedAttempts > 0 && Number.isFinite(subtotalUsd)) {
        return { kind: "partial", subtotalUsd, unpricedAttempts };
      }
    }
    return { kind: "unavailable", reason: unavailableCostReason(entry) };
  }
  // Cache detail and price overlays qualify token-rate estimates. For combos that include
  // credit billing or reported USD charges, use only the attempts that were priced by token rate.
  const creditOnly = estimate.billing?.source === "provider-credits";
  const chargeOnly = creditOnly || (estimate.reportedCost && !estimate.attempts);
  // `estimateComboCost` walks the attempts in order and fails closed on any unpriced leg, so the
  // estimate roster lines up with the stored one and the persisted cache provenance stays reachable.
  const tokenPricedLegs = estimate.billing?.source === "mixed" || (estimate.reportedCost && estimate.attempts)
    ? (estimate.attempts ?? [])
      .map((attempt, index) => ({ attempt, source: attempts?.[index] }))
      .filter(leg => leg.attempt.billing === undefined && !leg.attempt.reportedCost)
    : undefined;
  // A cost estimate is qualified by cache detail it can TRUST. A detail object that exists only
  // because a strict client requires the field carries no cache reading, so it qualifies the
  // estimate exactly as a missing one does — reading it as a measured zero prices the request
  // as an uncached send that nothing observed.
  const cacheDetailMissing = chargeOnly
    ? false
    : tokenPricedLegs
      ? tokenPricedLegs.some(leg =>
        cacheObservationFromUsage(leg.source?.usage, leg.source?.cacheProvenance).provenance !== "observed")
      : !!entry.usage && cacheObservationFromUsage(entry.usage, entry.cacheProvenance).provenance !== "observed";
  const tokenPrices = (chargeOnly
    ? []
    : tokenPricedLegs
      ? tokenPricedLegs.map(leg => leg.attempt.price)
      : [estimate.price, ...(estimate.attempts?.map(attempt => attempt.price) ?? [])])
    .filter((price): price is MatchedPrice => price !== undefined);
  const priceSources = tokenPrices.map(price => price.source);
  const estimateReasons = [
    // The row's own usage reading still qualifies a credit charge: the credits came from it.
    entry.usageStatus === "estimated" || entry.usage?.estimated ? "usage_estimated" as const : undefined,
    cacheDetailMissing ? "cache_detail_missing" as const : undefined,
    priceSources.includes("expected") ? "expected_price_overlay" as const : undefined,
    priceSources.includes("user") ? "provider_cost_overlay" as const : undefined,
    tokenPrices.some(price => price.source === "models-dev" || price.source === "openrouter")
      ? "online_price_catalog" as const : undefined,
    tokenPrices.some(price => price.multiplier !== undefined) ? "relay_price_multiplier" as const : undefined,
    tokenPrices.some(price => price.apiEquivalent === true) ? "subscription_api_equivalent" as const : undefined,
    estimate.priorityLowerBound ? "priority_lower_bound" as const : undefined,
    // A credit charge never used the token rates the Ultrafast multiplier scaled.
    !creditOnly && estimate.serviceTierPricing?.basis === "transmitted" ? "service_tier_transmitted" as const : undefined,
  ].filter((reason): reason is CostEstimateReason => reason !== undefined);
  return { kind: "value", estimate, estimateReasons };
}

/**
 * `/api/logs` row projection.
 *
 * `includeDecodeRate` exists because `/api/request-history` shares this DTO but not its
 * contract (#4038). The value would be meaningful there — `firstOutputMs` does survive into a
 * persisted-usage row — so this is a scope decision, not a correctness one: the decode rate is
 * a Logs-page metric, and widening a separate endpoint's response shape is not this change's
 * business. Flipping it on later is one argument.
 */

/**
 * Whether this proxy could have sent the row again, derived at READ time from the stage and
 * cause the recorder stored.
 *
 * Deliberately not persisted. The verdict is a function of two tables that this build owns, and
 * a row written months ago must not be able to assert a permission the current tables would
 * refuse -- the whole point of INV-RESEND-01 is that the refusal rules are one statement, and a
 * stored verdict would be a second one with no way to correct it.
 */
function resendVerdict(row: { failureStage?: string; failureCause?: string }): { resendPermission?: string } {
  if (!isKnownRequestFailureStage(row.failureStage) || !isKnownRequestFailureCause(row.failureCause)) return {};
  return { resendPermission: resendPermission(row.failureStage, row.failureCause) };
}

/** Keep invalid credit evidence available to cost estimation and omit it from API usage. */
export function publicLogUsage(usage: OcxUsage | undefined): { usage?: OcxUsage } {
  if (usage === undefined) return {};
  const { providerCredits, ...rest } = usage;
  return { usage: isRepresentableCreditCount(providerCredits) ? usage : rest };
}

export function requestLogDto(
  entry: RequestLogEntry,
  { includeDecodeRate = true }: { includeDecodeRate?: boolean } = {},
): Record<string, unknown> {
  const requestTier = serviceTierContext(entry);
  return {
    ...entry,
    ...publicLogUsage(entry.usage),
    ...(entry.attemptNormalizationDropped === true ? { attemptNormalizationDropped: true } : {}),
    ...resendVerdict(entry),
    displayMetrics: {
      tokPerSecond: tokPerSecondResult(entry),
      // The parent uses the REQUEST's own TTFT. A combo parent must not borrow an attempt's,
      // which would measure a window the parent never had.
      ...(includeDecodeRate ? { decodeTokPerSecond: decodeTokPerSecondResult(entry) } : {}),
      cost: costResult(entry),
    },
    ...(entry.attempts?.length
      ? {
        attempts: entry.attempts.map(attempt => ({
          ...attempt,
          ...publicLogUsage(attempt.usage),
          ...resendVerdict(attempt),
          displayMetrics: {
            tokPerSecond: tokPerSecondResult(attempt),
            // Each attempt measures its own attempt-relative TTFT.
            ...(includeDecodeRate ? { decodeTokPerSecond: decodeTokPerSecondResult(attempt) } : {}),
            // Attempts carry no time of their own; dated tier prices follow the request's.
            // An attempt without its own tier record gets the tier the request total gives it (estimateComboCost):
            // the request's derived context, never a raw parent scalar that may describe an earlier response.
            cost: costResult({ ...attempt, attempts: undefined, timestamp: entry.timestamp, routeDecision: entry.routeDecision, requestedServiceTier: requestTier.requestedServiceTier, configuredServiceTier: requestTier.configuredServiceTier, responseServiceTier: requestTier.responseServiceTier }),
          },
        })),
      }
      : {}),
  };
}

/**
 * Live routed-provider models for the proxy's /api/* and /v1/models endpoints. Delegates to the
 * canonical, TTL-cached `gatherRoutedModels` (single source of truth) — so the GUI/codex endpoints
 * share the same fetch, the same per-provider cache (dedups Codex's frequent /v1/models polling),
 * and the same stale fallback when a provider blips, instead of a parallel uncached copy.
 */
