import { cacheObservationFromUsage } from "../../usage/cache-provenance";
import type { RequestLogEntry } from "../request-log";
import { creditChargeUnrepresentable, estimateAttemptCost, estimateComboCost, estimateRequestCost, isMeasuredStatus, serviceTierContext, normalizeCostTokens, tokensPerSecond, type MatchedPrice } from "../../usage/cost";
import { isValidTotalOnlyTokens } from "../../usage/totals";
import { costTokensWithinBound } from "../../usage/credit-billing";
import type { PersistedUsageAttempt } from "../../usage/log";
import { usageModelPriceOptions } from "../../usage/model-identity";

// Derived at response time only; NEVER persisted to the request log or usage.jsonl.

type MetricUnavailableReason =
  | "usage_missing" | "usage_unsupported" | "output_missing" | "invalid_duration"
  | "price_unmatched" | "pricing_inputs_missing" | "invalid_cache_breakdown"
  | "invalid_usage" | "combo_attempt_unavailable"
  | "ttft_missing" | "decode_window_missing" | "decode_window_too_short"
  // The row is credit-priced, but `providerCredits x creditPriceUsd` cannot be represented (an
  // out-of-bound price or credit count, or an overflowing product). It is deliberately not
  // `price_unmatched`-with-a-token-estimate: falling back would report a different amount than
  // the credit basis the operator configured.
  | "credit_cost_unrepresentable";

type TokPerSecondResult =
  | { kind: "value"; value: number; estimated: boolean }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

type DecodeTimingBasis = "generation-window" | "legacy-post-visible-output";
type DecodeTokPerSecondResult =
  | (Extract<TokPerSecondResult, { kind: "value" }> & { timingBasis: DecodeTimingBasis })
  | Extract<TokPerSecondResult, { kind: "unavailable" }>;

type CostEstimateReason =
  | "usage_estimated"
  | "cache_detail_missing"
  | "expected_price_overlay"
  | "provider_cost_overlay"
  | "online_price_catalog"
  | "relay_price_multiplier"
  | "subscription_api_equivalent"
  | "priority_lower_bound"
  | "service_tier_transmitted";

type CostResult =
  | { kind: "value"; estimate: NonNullable<ReturnType<typeof estimateRequestCost>>; estimateReasons: CostEstimateReason[] }
  | { kind: "partial"; subtotalUsd: number; unpricedAttempts: number }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

type MetricSource = Pick<RequestLogEntry, "provider" | "model" | "durationMs" | "firstOutputMs" | "genStartMs" | "lastOutputMs" | "protocolTrace" | "usageStatus" | "usage" | "totalTokens" | "requestedServiceTier" | "configuredServiceTier" | "responseServiceTier" | "tierOutcome" | "routeDecision" | "cacheProvenance" | "droppedAttempts" | "priceReferenceSnapshot"> & Pick<PersistedUsageAttempt, "merged"> & {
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

const MIN_DECODE_WINDOW_MS = 1_000;

// Estimated DECODE throughput: output tokens over the measured output window: the generation window
// when recorded, otherwise the window after the first token.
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

function unavailableCostReason(entry: MetricSource): MetricUnavailableReason {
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
  if (entry.merged) return "combo_attempt_unavailable";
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
function pricedAttempts(entry: MetricSource) {
  return entry.attempts?.map(attempt => ({
    ...attempt,
    ...usageModelPriceOptions(entry, attempt),
    allowUserPriceReferences: false,
    cacheProvenance: attempt.cacheProvenance ?? entry.cacheProvenance,
  }));
}

export function costResult(entry: MetricSource): CostResult {
  const tier = serviceTierContext(entry);
  const attempts = pricedAttempts(entry);
  // Dropped attempts have no price of their own, and one such attempt makes the whole list unpriced.
  const estimate = entry.droppedAttempts?.length || entry.merged ? null : attempts?.length
    ? estimateComboCost(attempts, undefined, tier)
    : estimateRequestCost({
      provider: entry.provider,
      model: entry.model,
      usage: entry.usage,
      usageStatus: entry.usageStatus,
      serviceTier: tier,
      allowUserPriceReferences: false,
      ...(entry.priceReferenceSnapshot ? { priceReferenceSnapshot: entry.priceReferenceSnapshot } : {}),
      ...usageModelPriceOptions(entry, entry),
    });
  if (!estimate) return unpricedResult(entry, attempts, tier);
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

function unpricedResult(entry: MetricSource, attempts: ReturnType<typeof pricedAttempts>, tier: ReturnType<typeof serviceTierContext>): CostResult {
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
