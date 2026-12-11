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

/** An amount written the way the locale writes one, shown when a typed limit cannot be read. */
export function budgetAmountExample(metric: ApiKeyBudgetMetric, localeTag?: string): string {
  return metric === "usd"
    ? new Intl.NumberFormat(localeTag, { minimumFractionDigits: 2 }).format(1234.5)
    : new Intl.NumberFormat(localeTag).format(100_000);
}

/**
 * Reads a typed number with the locale's decimal separator, and its grouping separator only in
 * well-formed groups of three, so "1,000" is a thousand in English and "12,5" twelve and a half in
 * French. A grouping separator is never read as a decimal point. Returns undefined for anything
 * else, including exponents and a separator the locale does not use.
 */
export function parseLocaleNumber(text: string, localeTag?: string): number | undefined {
  const format = new Intl.NumberFormat(localeTag);
  const decimal = format.formatToParts(1.1).find(part => part.type === "decimal")?.value ?? ".";
  const group = format.formatToParts(1_000_000).find(part => part.type === "group")?.value ?? ",";
  // Characters other than digits and a minus sign become "." for the locale's decimal separator,
  // "," for its grouping separator and "?" for anything else. French and others group with a
  // narrow or no-break space, which people type as any space.
  const canonical = text.replace(/[^\d-]/g, char => char === decimal ? "."
    : char === group || (/\s/.test(group) && /\s/.test(char)) ? "," : "?");
  if (!/^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(canonical)) return undefined;
  return Number(canonical.replaceAll(",", ""));
}

