import type { TFn } from "../i18n/translation-context";
import { cachedNumberFormat } from "../intl-formatters";

export type CostBilling =
  | { source: "provider-credits"; providerCredits: number; creditPriceUsd: number }
  | { source: "mixed" };

/** The reasons the proxy may attach to a value estimate. */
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

type BillingBasis = { billing?: CostBilling };

export function effectivePriorityLowerBound(estimate: BillingBasis & { priorityLowerBound?: boolean }): boolean {
  return estimate.priorityLowerBound === true && estimate.billing?.source !== "provider-credits";
}

const TOKEN_PRICE_REASONS: ReadonlySet<CostEstimateReason> = new Set([
  "cache_detail_missing", "expected_price_overlay", "provider_cost_overlay", "priority_lower_bound",
  "online_price_catalog", "relay_price_multiplier", "subscription_api_equivalent", "service_tier_transmitted",
]);

export function estimateReasonsForBilling(
  reasons: readonly CostEstimateReason[],
  estimate: BillingBasis,
): CostEstimateReason[] {
  if (!estimate.billing) return [...reasons];
  if (estimate.billing.source === "mixed") return [...reasons];
  return reasons.filter(reason => !TOKEN_PRICE_REASONS.has(reason));
}

export type PartialCostResult = { kind: "partial"; subtotalUsd: number; unpricedAttempts: number };

type EstimatedCostResult = {
  kind: "value";
  estimate: { cost: { total: number }; priorityLowerBound?: boolean; billing?: CostBilling; estimated?: boolean };
  estimateReasons?: readonly CostEstimateReason[];
} | PartialCostResult | { kind: "unavailable" };

const USD_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "narrowSymbol",
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});
const USD_FLOOR_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
  minimumFractionDigits: 4, maximumFractionDigits: 4, roundingMode: "floor",
});
const USD_FLOOR_SUPPORTED = USD_FLOOR_FORMAT.resolvedOptions().roundingMode === "floor";

const CREDIT_FORMAT_OPTIONS: Intl.NumberFormatOptions = { maximumSignificantDigits: 17 };

export function formatCredits(value: number, localeCode?: string): string {
  if (!Number.isFinite(value) || value < 0) return "\u2014";
  return cachedNumberFormat(localeCode || undefined, CREDIT_FORMAT_OPTIONS).format(value);
}

const USD_PRECISE = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "narrowSymbol",
  maximumSignificantDigits: 17,
});

export function formatUsdPrecise(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "\u2014";
  return USD_PRECISE.format(value);
}

export function formatEstimatedUsdValue(
  value: number,
  t: TFn,
  _localeTag?: string,
  priorityLowerBound = false,
): string {
  if (!Number.isFinite(value) || value < 0) return t("logs.cost.unavailable");
  let amount: string;
  if (priorityLowerBound && !USD_FLOOR_SUPPORTED) {
    // Older Intl implementations ignore roundingMode. Keep their displayed floor conservative.
    const units = Math.floor(value * 10_000);
    const rounded = Number.isSafeInteger(units) ? units / 10_000 : Math.floor(value);
    amount = USD_FORMAT.format(rounded > value ? (units - 1) / 10_000 : rounded);
  } else {
    amount = (priorityLowerBound ? USD_FLOOR_FORMAT : USD_FORMAT).format(value);
    if (!priorityLowerBound && value > 0 && amount === USD_FORMAT.format(0)) {
      amount = `<${USD_FORMAT.format(0.0001)}`;
    }
  }
  return t(priorityLowerBound ? "logs.cost.lowerBound" : "logs.cost.approximate", { amount });
}

export function formatEstimatedUsd(
  result: EstimatedCostResult | undefined,
  t: TFn,
  localeTag?: string,
): string {
  if (!result || result.kind === "unavailable") return t("logs.cost.unavailable");
  if (result.kind === "partial") {
    return t("logs.cost.partial", { amount: formatEstimatedUsdValue(result.subtotalUsd, t, localeTag) });
  }
  return formatEstimatedUsdValue(
    result.estimate.cost.total,
    t,
    localeTag,
    effectivePriorityLowerBound(result.estimate),
  );
}

interface CostSummaryEntry {
  usageStatus?: string;
  displayMetrics?: { cost: EstimatedCostResult };
}

export function summarizeEstimatedCosts(entries: readonly CostSummaryEntry[]): {
  estimatedCostUsd: number;
  priorityLowerBound: boolean;
  unpricedRequests: number;
  unmeteredRequests: number;
} {
  let estimatedCostUsd = 0;
  let pricedRequests = 0;
  let lowerBounds = 0;
  let exactAmounts = 0;
  let usesCreditBilling = false;
  let unpricedRequests = 0;
  let unmeteredRequests = 0;
  for (const entry of entries) {
    if (entry.usageStatus === "unsupported") {
      unmeteredRequests += 1;
      continue;
    }
    const cost = entry.displayMetrics?.cost;
    if (cost?.kind === "value") {
      const total = cost.estimate.cost.total;
      if (Number.isFinite(total) && total >= 0) {
        estimatedCostUsd += total;
        pricedRequests += 1;
        if (effectivePriorityLowerBound(cost.estimate)) {
          lowerBounds += 1;
        } else if (cost.estimate.billing?.source === "provider-credits"
          || (cost.estimate.estimated === false && cost.estimateReasons
            && !cost.estimateReasons.some(reason => reason === "cache_detail_missing" || reason === "usage_estimated"))) {
          exactAmounts += 1;
        }
        usesCreditBilling ||= cost.estimate.billing !== undefined;
        continue;
      }
    }
    unpricedRequests += 1;
  }
  return {
    estimatedCostUsd,
    priorityLowerBound: lowerBounds > 0 && lowerBounds + (usesCreditBilling ? exactAmounts : 0) === pricedRequests,
    unpricedRequests,
    unmeteredRequests,
  };
}
