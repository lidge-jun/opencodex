import type { ApiKeyBudgetMetric } from "../../pages/api-key-policy";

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

