/**
 * Price one persisted usage row.
 *
 * `summary.ts` still folds rows into day, model, and provider totals. This
 * file decides whether a single row or attempt has a known dollar cost, and
 * adds that cost onto a totals object.
 */
import type { PersistedUsageEntry } from "./log";
import { usageModelPriceOptions } from "./model-identity";
import { usageDisplayTotalTokens } from "./totals";
import {
  estimateAttemptCost,
  estimateRequestCost,
  isMeasuredStatus,
  serviceTierContext,
  type AttemptCostEstimate,
  type CostEstimate,
  type ServiceTierContext,
} from "./cost";
import type { UsageSummaryTotals } from "./summary";


export interface EntryCostInfo {
  tier: ServiceTierContext;
  estimate: CostEstimate | null;
  attemptEstimates?: (AttemptCostEstimate | null)[];
  costTotal: number;
  isPriced: boolean;
}


export function calculateCacheHitRate(
  cacheObserved: boolean,
  /** Observed input tokens only. Passing the row's whole input total averages unknowns as zeros. */
  observedInputTokens: number,
  cacheReadTokens: number,
): number | null {
  if (!cacheObserved || observedInputTokens <= 0) return null;
  return Math.max(0, Math.min(1, cacheReadTokens / observedInputTokens));
}


export function computeEntryCost(entry: PersistedUsageEntry): EntryCostInfo {
  const tier = serviceTierContext(entry);
  if (entry.attempts?.length) {
    const attemptEstimates = entry.attempts.map(attempt =>
      estimateAttemptCost({
        ...attempt,
        ...usageModelPriceOptions(entry, attempt),
        allowUserPriceReferences: false,
      }, undefined, tier)
    );
    let costTotal = 0;
    let isPriced = false;
    for (const est of attemptEstimates) {
      if (est) {
        costTotal += est.cost.total;
        isPriced = true;
      }
    }
    // An unmeasured leg that may have generated billed tokens leaves the total unknown, not short.
    const unknownCost = entry.droppedAttempts?.some(group => group.costUnknown) === true || entry.attempts.some((attempt, index) =>
      !attemptEstimates[index] && (!attempt.usage || !isMeasuredStatus(attempt.usageStatus)) && !spentNothing(attempt));
    return { tier, estimate: null, attemptEstimates, costTotal, isPriced: isPriced && !unknownCost };
  }
  const estimate = estimateRequestCost({
    ...usageModelPriceOptions(entry, entry),
    allowUserPriceReferences: false,
    ...(entry.priceReferenceSnapshot ? { priceReferenceSnapshot: entry.priceReferenceSnapshot } : {}),
    provider: entry.provider,
    model: entry.model,
    usage: entry.usage,
    usageStatus: entry.usageStatus,
    serviceTier: tier,
  });
  return {
    tier,
    estimate,
    costTotal: estimate ? estimate.cost.total : 0,
    isPriced: estimate !== null,
  };
}


export function addEstimatedCost(
  totals: UsageSummaryTotals,
  entry: Pick<PersistedUsageEntry, "usageStatus" | "usage" | "attempts" | "totalTokens">,
  costInfo: EntryCostInfo,
): void {
  // A row of attempts reads `unreported` when any leg lacks usage. Once one leg is measured the row
  // is metered and the attempt-level pricing decides, matching the model and provider breakdowns.
  const measuredAttempt = entry.attempts?.some(attempt =>
    isMeasuredStatus(attempt.usageStatus)
    && usageDisplayTotalTokens(attempt.usage, attempt.totalTokens) !== undefined);
  // A measured total-only observation is metered even though it has no input/output breakdown to
  // price; it belongs in unpricedRequests, never unmeteredRequests.
  const measuredTotalOnly = !entry.usage && !entry.attempts?.length
    && isMeasuredStatus(entry.usageStatus) && usageDisplayTotalTokens(entry.usage, entry.totalTokens) !== undefined;
  if (!measuredAttempt && !measuredTotalOnly
    && (entry.usageStatus === "unreported" || entry.usageStatus === "unsupported"
      || (!entry.usage && !entry.attempts?.length))) {
    totals.unmeteredRequests += 1;
    return;
  }
  if (!costInfo.isPriced) {
    totals.unpricedRequests += 1;
    return;
  }
  totals.pricedRequests += 1;
  totals.estimatedCostUsd += costInfo.costTotal;
}

/**
 * A usage-less attempt that provably cost nothing: it never reached upstream, or upstream refused it
 * with an HTTP error before any output (providers do not bill a pre-generation 429/401/5xx). One
 * whose stream began, aborted, or lost the connection before a confirmed status may have billed
 * tokens, so its cost stays unknown. A request made only of known zeros carries neither fact and counts unpriced.
 */
export function spentNothing(attempt: NonNullable<PersistedUsageEntry["attempts"]>[number] | undefined): boolean {
  if (!attempt || attempt.usage) return false;
  if (attempt.sendCount === 0 || attempt.locallyAnswered === true) return true;
  // A client cancellation or ambiguous disconnect may leave generation running upstream.
  return attempt.status >= 400 && attempt.status !== 499
    && attempt.failureCause !== "transport-ambiguous" && attempt.streamAborted !== true
    && attempt.firstOutputMs === undefined;
}
