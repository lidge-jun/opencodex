/**
 * Number formatting shared by the key detail sections. Dollars are dashboard estimates, so a
 * small amount keeps enough digits to stay distinguishable from zero.
 */
import type { ApiKeyBudgetMetric } from "../../pages/api-keys-utils";

/**
 * Grouping separators people type in place of the locale's own. French and others group with a
 * narrow or no-break space, typed as any space. Swiss locales group with an apostrophe that some
 * engines report as typographic and others as plain, and people type either.
 */
const TYPED_GROUPING = [/\s/, /['\u2019]/];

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
 * well-formed groups of three after a leading group that does not start with 0, so "1,000" is a
 * thousand in English and "12,5" twelve and a half in French, while "0,500" in English and "0.250"
 * in German are unreadable. A phone's decimal keypad may offer the other of "." and ",", so that
 * one is a decimal point too where the locale does not group with it: "12.5" is twelve and a half
 * in French, which groups with spaces. A grouping separator is never read as a decimal point, so
 * "12,5" stays unreadable in English and "12.5" in German. Returns undefined for anything else,
 * including exponents.
 */
export function parseLocaleNumber(text: string, localeTag?: string): number | undefined {
  const format = new Intl.NumberFormat(localeTag);
  const decimal = format.formatToParts(1.1).find(part => part.type === "decimal")?.value ?? ".";
  const group = format.formatToParts(1_000_000).find(part => part.type === "group")?.value ?? ",";
  // Characters other than digits and a minus sign become "." for a decimal separator, "," for the
  // locale's grouping separator and "?" for anything else. The grouping test comes first, so a "."
  // or "," the locale groups with never reaches the decimal reading.
  const canonical = text.replace(/[^\d-]/g, char => char === decimal ? "."
    : char === group || TYPED_GROUPING.some(typed => typed.test(group) && typed.test(char)) ? ","
    : char === "." || char === "," ? "." : "?");
  if (!/^-?(?:[1-9]\d{0,2}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(canonical)) return undefined;
  return Number(canonical.replaceAll(",", ""));
}

