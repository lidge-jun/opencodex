// Provider quota shapes, split out of `quota.ts` so a provider-specific quota module can describe its
// result without importing the aggregator that will consume it.

export type KiroCreditPools = Partial<Record<"total" | "bonus" | "trial", { used: number; limit: number }>>;

/** Accept only finite, displayable counts from disk or a management response. */
export function normalizeKiroCreditPools(raw: unknown): KiroCreditPools | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const pools: KiroCreditPools = {};
  for (const key of ["total", "bonus", "trial"] as const) {
    const pair = (raw as Record<string, unknown>)[key];
    if (!pair || typeof pair !== "object" || Array.isArray(pair)) continue;
    const { used, limit } = pair as Record<string, unknown>;
    if (typeof used === "number" && Number.isFinite(used) && used >= 0
      && typeof limit === "number" && Number.isFinite(limit) && limit > 0) pools[key] = { used, limit };
  }
  return pools.total ? pools : undefined;
}

export const PROVIDER_QUOTA_MAX_AGE_MS = 30 * 60_000;

// Process-local authority: display readings must not acquire key-selection authority.
const displayOnlyQuotas = new WeakSet<ProviderQuota>();
export function markDisplayOnlyQuota(quota: ProviderQuota): ProviderQuota {
  displayOnlyQuotas.add(quota);
  return quota;
}
export function isDisplayOnlyQuota(quota: ProviderQuota): boolean {
  return displayOnlyQuotas.has(quota);
}

/** Management-only eligibility evidence; private credential binding never leaves the server. */
export type ProviderRoutingQuota =
  | { state: "unknown" }
  | { state: "available" | "exhausted"; updatedAt: number; validUntil: number };

export interface ProviderQuotaWindow {
  label: string;
  /** Presentation text only; identity and routing use label and structured fields. */
  displayLabel?: string;
  percent: number;
  resetAt?: number;
  /**
   * Model this window is attributed to: the exact CCA wire model of a fallback measurement, or the
   * canonical model of a quota-summary bucket dedicated to one model (Antigravity's Gemini 4 Argon
   * pool).
   */
  modelId?: string;
  /**
   * Set only when the PRODUCER proved this window covers one model family, structurally rather than
   * by reading its label: an Anthropic `seven_day_<family>` body key, or a limit with `kind:
   * "weekly_scoped"` and a recognized `scope.model.display_name`. That is the fail-closed direction
   * and the behaviour every other producer keeps.
   */
  scope?: "model";
  /**
   * Share of the provider-wide weekly limit a model-scoped window may consume, in percent:
   * Anthropic's `weekly_scoped_shares[].allowance_percent_of_weekly` (Fable is "up to 50% of your
   * weekly limit").
   */
  weeklyAllowancePercent?: number;
  /** Passive family readings have their own freshness clock, independent of active probes. */
  passiveObservedAt?: number;
  /** Upstream refusal evidence, distinct from a measured utilization counter. */
  rejected?: true;
}

export interface ProviderQuotaCreditsUsd {
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  expiresAt?: number;
  unlimited?: boolean;
}

export interface CursorPlanMetadata {
  planName?: string;
  price?: string;
  includedUsagePeriod?: "weekly" | "monthly";
  includedUsageResetsAt?: number;
  billingCycleEnd?: number;
  keptLegacyPlanName?: string;
  isMerged?: boolean;
  legacySuperGrokPlan?: string;
  legacyTeamSeat?: boolean;
}

export interface ProviderQuota {
  /** Display-only budget windows for which the upstream did not provide a usable entitlement. */
  unknownBudgetWindows?: { label: string; resetAt?: number }[];
  /** Claude CLI extra-usage entitlement/cap only; enabled does not prove wallet funds. */
  claudeExtraUsage?: "enabled" | "disabled" | "exhausted";
  /** Display-only subscription credits; not a routing or exhaustion window. */
  workbuddyCredits?: import("./workbuddy-credit-balance").WorkBuddyCreditBalance;
  fiveHourPercent?: number;
  fiveHourResetAt?: number;
  weeklyPercent?: number;
  weeklyResetAt?: number;
  monthlyPercent?: number;
  /** Display-only credit counts matching Kiro's pooled and individual percentages. */
  kiroCreditPools?: KiroCreditPools;
  monthlyResetAt?: number;
  /** Observed Kiro plan credits, independent of token and currency estimates. */
  kiroCreditsUsed?: number;
  kiroCreditsLimit?: number;
  customWindows?: ProviderQuotaWindow[];
  /**
   * Display-only measurements the producer withheld from routing: Anthropic model-scoped and session
   * ("5h") rows that upstream reports with `is_active: false`.
   */
  displayWindows?: ProviderQuotaWindow[];
  creditsUsd?: ProviderQuotaCreditsUsd;
  /** Bounded subscription plan label observed alongside quota. */
  planLabel?: string;
  /** Bounded Cursor / Grok Build plan and legacy SuperGrok metadata. */
  cursorPlan?: CursorPlanMetadata;
  updatedAt: number;
}

export type AccountQuotaMode = "probe" | "passive" | "unsupported";

/** Additive management-row fields; cheap lists emit only quotaMode. */
export interface AccountQuotaFields {
  quotaMode?: AccountQuotaMode;
  quota?: ProviderQuota | null;
  quotaUnavailable?: boolean;
  quotaFailure?: QuotaFailureCode;
  /** Why the current balance is unknown; a last-good value may still ride along with read_failed. */
  quotaUnknownReason?: QuotaUnknownReason;
  /** When the balance was last read (epoch ms), success or failure; absent when never read. */
  quotaReadAt?: number;
}

/** Closed reasons a balance is unknown. */
const QUOTA_UNKNOWN_REASONS = ["no_balance_source", "passive_not_observed", "read_failed", "not_read", "not_reported"] as const;
export type QuotaUnknownReason = typeof QUOTA_UNKNOWN_REASONS[number];
export function parseQuotaUnknownReason(value: unknown): QuotaUnknownReason | undefined {
  return QUOTA_UNKNOWN_REASONS.find(reason => reason === value);
}


/** Closed account-probe diagnoses; never upstream text, URLs, credentials or routing policy. */
const QUOTA_FAILURE_CODES = [
  "account_unavailable", "access_denied", "rate_limited", "upstream_error", "redirect_blocked",
  "destination_blocked", "dns_failed", "timeout", "transport_error", "response_unusable",
] as const;
export type QuotaFailureCode = typeof QUOTA_FAILURE_CODES[number];
export function parseQuotaFailureCode(value: unknown): QuotaFailureCode | undefined {
  return QUOTA_FAILURE_CODES.find(code => code === value);
}

/** A model family's share of the weekly limit is meaningful only as a finite percent in (0, 100]. */
export function isWeeklyAllowancePercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100;
}
