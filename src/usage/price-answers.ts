/**
 * Whether usage totals would still be priced the same.
 *
 * `userCostOverlayVersion()` counts changes inside one process. It moves when a daily catalog
 * refresh brings the same prices again, and it starts over in the next process. Totals therefore
 * also remember what each price lookup answered while their rows were folded, and are kept as long
 * as every one of those lookups still gives the same answer.
 */
import { createHash } from "node:crypto";
import { resolveMatchedPrice } from "./cost";
import { providerPricingVersion } from "./provider-pricing";
import { userCostOverlaySignature } from "./user-cost-overlays";

export function usagePriceKey(provider: string, model: string, allowModelLevelFallback: boolean): string {
  return `${allowModelLevelFallback ? "any" : "exact"}\0${provider}\0${model}`;
}

/** What a lookup answers now, without the source link and fetch time, which change no amount. */
export function usagePriceAnswer(key: string): string {
  const [fallback, provider, ...model] = key.split("\0");
  const price = resolveMatchedPrice(provider!, model.join("\0"), undefined, undefined, { allowModelLevelFallback: fallback === "any" });
  return JSON.stringify(price && { ...price, sourceRef: undefined, verifiedAt: undefined });
}

export function usagePriceAnswersHold(answers: ReadonlyMap<string, string>): boolean {
  for (const [key, answer] of answers) if (usagePriceAnswer(key) !== answer) return false;
  return true;
}

/** The operator's prices, multipliers, credit prices and provider names, and registered provider pricing. */
export function usagePriceConfigDigest(): string {
  return createHash("sha256").update(`${providerPricingVersion()}\0${userCostOverlaySignature()}`).digest("hex");
}
