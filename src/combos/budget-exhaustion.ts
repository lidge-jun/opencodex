/**
 * Structured exhaustion identities and the request-local OpenRouter budget refusal, shared by
 * the combo failure classifiers in failover.ts. Pure functions only; no state.
 */

/** Normalize a structured failure code for set membership; numbers keep their decimal form. */
export function normalizedFailureCode(code?: string | number | null): string {
  if (typeof code === "number") return Number.isFinite(code) ? String(code) : "";
  return code?.trim().toLowerCase().replaceAll("-", "_") ?? "";
}

// `1308` is the vendor code for a spent five-hour window and carries no prose of its own when the
// upstream reports it bare, so it belongs here too. The rest of QUOTA_LIMIT_CODES stays out: those
// are quota-limit codes whose window length this gateway has no evidence for, and guessing long on
// them would hold a target that may clear sooner.
export const ACCOUNT_EXHAUSTION_CODES = new Set(["usage_limit_exceeded", "usage_limit_reached", "1308"]);

/** A structured account-window exhaustion code; prose never qualifies (a request can echo it). */
export function hasAccountExhaustionCode(code?: string | null): boolean {
  const normalized = normalizedFailureCode(code);
  return ACCOUNT_EXHAUSTION_CODES.has(normalized) || normalized === "insufficient_quota";
}

export const BILLING_EXHAUSTION_CODES = new Set([
  "credit_balance_exhausted", "credit_balance_too_low", "insufficient_balance", "billing_hard_limit_reached",
  "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_usage_limit_exceeded",
]);

/** A structured billing or account exhaustion identity that keeps its spent meaning over budget evidence. */
export function isStructuredExhaustionIdentity(code?: string | null): boolean {
  if (!code) return false;
  return BILLING_EXHAUSTION_CODES.has(normalizedFailureCode(code)) || hasAccountExhaustionCode(code);
}

/**
 * OpenRouter prices a request before sending it. When the maximum cost of this prompt and its
 * output budget exceeds the remaining credits, it refuses with 402, a numeric code, and
 * `metadata.reason: "weight_exceeds_budget"`. That is a fact about this request's size against
 * a small balance: the same provider serves a smaller request, so the verdict may advance a
 * quota-only combo but must not cool the target or provider (the free-prompt-cap shape in failover.ts).
 */
export function isOpenRouterWeightExceedsBudget(
  status: number,
  message: string,
  code?: string | null,
): boolean {
  if (status !== 402) return false;
  const normalized = normalizedFailureCode(code);
  if (normalized === "weight_exceeds_budget") return true;
  // Prose may echo the budget wording, but a different structured billing or account
  // exhaustion identity stays authoritative and keeps its spent-credential meaning.
  if (BILLING_EXHAUSTION_CODES.has(normalized) || hasAccountExhaustionCode(code)) return false;
  return /maximum cost exceeds your available credits|exceeds your available credits/i.test(message);
}
