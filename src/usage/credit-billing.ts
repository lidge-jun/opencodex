/** Credit-billed pricing bounds and the billing basis a cost estimate reports. */

/** Upper bound for a configured USD price of one credit. */
export const MAX_CREDIT_PRICE_USD = 1_000_000;

/** Upper bound for the credits a single attempt may report. */
export const MAX_PROVIDER_CREDITS = 1_000_000_000;

/** Preserve invalid or incomplete credit evidence when usage snapshots are combined. */
export function sumCreditReadings(values: readonly (number | undefined)[]): number | undefined {
  const readings = values.filter((value): value is number => value !== undefined);
  if (readings.length === 0) return undefined;
  if (readings.length !== values.length || readings.some(value => !Number.isFinite(value) || value < 0)) return -1;
  return readings.reduce((sum, value) => sum + value, 0);
}

/** Keep token usage while accounting for a dispatched leg with no credit reading. */
export function withMissingCreditReading<T extends { providerCredits?: number }>(usage: T | undefined): T | undefined {
  if (usage?.providerCredits === undefined || usage.providerCredits === -1) return usage;
  return { ...usage, providerCredits: sumCreditReadings([usage.providerCredits, undefined]) };
}

/** A price that can be multiplied by any admissible credit count without overflowing. */
export function isValidCreditPriceBound(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= MAX_CREDIT_PRICE_USD;
}

/** A credit count small enough that `count x price` is representable for any admissible price. */
export function isRepresentableCreditCount(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= 0
    && value <= MAX_PROVIDER_CREDITS;
}

/** Upper bound for one token bucket of a priced request. */
export const MAX_COST_TOKENS = 1_000_000_000_000;

/** Every normalized token bucket small enough for `rate x tokens / 1e6` to stay finite. */
export function costTokensWithinBound(tokens: {
  input: number; output: number; cacheRead: number; cacheWrite: number;
}): boolean {
  return tokens.input <= MAX_COST_TOKENS
    && tokens.output <= MAX_COST_TOKENS
    && tokens.cacheRead <= MAX_COST_TOKENS
    && tokens.cacheWrite <= MAX_COST_TOKENS;
}

/**
 * How a cost estimate was billed. `provider-credits` means the total is `providerCredits x
 * creditPriceUsd`; the token component fields carry no allocation and must not be displayed as
 * charges.
 */
export type CreditBilling =
  | { source: "provider-credits"; providerCredits: number; creditPriceUsd: number }
  | { source: "mixed" };
