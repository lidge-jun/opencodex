import type { OcxUsage } from "../types";

/** A valid total-only observation: a non-negative safe integer with no input/output breakdown. */
export function isValidTotalOnlyTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Canonical display total: `inputTokens` is already INCLUSIVE of cache read/write, so the total is
 * simply input+output.
 */
export function usageDisplayTotalTokens(usage: OcxUsage | undefined, storedTotal?: number): number | undefined {
  if (!usage) return isValidTotalOnlyTokens(storedTotal) ? storedTotal : undefined;
  const baseTotal = usage.inputTokens + usage.outputTokens;
  const explicitTotal = usage.totalTokens ?? storedTotal;
  return typeof explicitTotal === "number" ? Math.max(explicitTotal, baseTotal) : baseTotal;
}
