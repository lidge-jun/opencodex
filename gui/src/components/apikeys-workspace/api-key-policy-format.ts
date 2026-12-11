/**
 * Number formatting shared by the key detail sections. Dollars are dashboard estimates, so a
 * small amount keeps enough digits to stay distinguishable from zero.
 */
import type { ApiKeyBudgetMetric } from "../../pages/api-keys-utils";

export function formatUsd(value: number, localeTag?: string): string {
  return new Intl.NumberFormat(localeTag, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value > 0 && value < 1 ? 4 : 2,
  }).format(value);
}

/** Token and request counts: exact below ten thousand, compact above. */
export function formatCount(value: number, localeTag?: string): string {
  return new Intl.NumberFormat(localeTag, {
    notation: value >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatBudgetAmount(metric: ApiKeyBudgetMetric, value: number, localeTag?: string): string {
  return metric === "usd" ? formatUsd(value, localeTag) : formatCount(value, localeTag);
}

