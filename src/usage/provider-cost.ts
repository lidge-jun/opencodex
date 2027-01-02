import type { OcxProviderCost, OcxUsage } from "../types/request";
import { sumProviderCostsWithBrain } from "../lib/ocx-core-brain";
import { withMissingCreditReading } from "./credit-billing";

export function providerCostTotal(cost: OcxProviderCost): number {
  return cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
}

/** Copy the USD buckets used in estimates and persisted usage. */
export function validProviderCost(raw: unknown): OcxProviderCost | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { input, output, cacheRead, cacheWrite } = raw as Record<string, unknown>;
  const valid = (amount: unknown): amount is number =>
    typeof amount === "number" && Number.isFinite(amount) && amount >= 0;
  if (!valid(input) || !valid(output) || !valid(cacheRead) || !valid(cacheWrite)) return undefined;
  const cost = { input, output, cacheRead, cacheWrite };
  return Number.isFinite(providerCostTotal(cost)) ? cost : undefined;
}

/** Omit an incomplete USD charge while retaining the measured usage. */
export function withoutProviderCost(usage: OcxUsage | undefined): OcxUsage | undefined {
  if (!usage || !("providerCost" in usage)) return usage;
  const { providerCost: _providerCost, ...rest } = usage;
  return rest;
}

/** Keep token usage when a dispatched send cannot contribute a charge reading. */
export function withIncompleteCharges(usage: OcxUsage | undefined): OcxUsage | undefined {
  return withoutProviderCost(withMissingCreditReading(usage));
}

/** A total is known only when every counted attempt reported its charge. */
export function sumProviderCosts(readings: readonly (OcxProviderCost | undefined)[]): OcxProviderCost | undefined {
  const bridged = sumProviderCostsWithBrain(readings);
  if (bridged !== undefined) return bridged ?? undefined;
  if (readings.length === 0) return undefined;
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const reading of readings) {
    const cost = validProviderCost(reading);
    if (!cost) return undefined;
    sum.input += cost.input;
    sum.output += cost.output;
    sum.cacheRead += cost.cacheRead;
    sum.cacheWrite += cost.cacheWrite;
  }
  return Number.isFinite(providerCostTotal(sum)) ? sum : undefined;
}
