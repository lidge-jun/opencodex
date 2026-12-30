/**
 * One account's remaining quota, in the same shape for every provider that can report it. It holds
 * display and selection facts only: no credential, no provider payload and no error text.
 */

/** How the reading was made. A new integration adds its own member. */
type QuotaSource =
  | "agy-cli"
  | "claude-agent-sdk"
  | "codex-app-server"
  | "grok-acp"
  | "muse"
  | "oauth";

/**
 * - `ok`: groups hold a reading.
 * - `needs_login`: the account is signed out.
 * - `not_eligible`: the account is signed in but the provider does not serve it.
 * - `unavailable`: no reading was made. `detail` says why.
 * - `error`: a reading was tried and failed.
 */
export type QuotaStatus = "ok" | "needs_login" | "not_eligible" | "unavailable" | "error";

/** Fixed reasons behind `unavailable` and `error`. Never provider text. */
export type QuotaDetail =
  | "cli_missing"
  | "cli_outdated"
  | "polling_off"
  | "checking"
  | "probe_failed"
  | "invalid_output";

export type QuotaWindowKind = "5h" | "daily" | "weekly" | "monthly";

export interface QuotaBucket {
  /** Stable id within the provider, for example `gemini-5h`. */
  id: string;
  window: QuotaWindowKind;
  /** Share of the window that is left, from 0 to 1. */
  remainingFraction: number;
  /** When the window refills, in epoch milliseconds. */
  resetAt?: number;
}

/** Models that share the same buckets. */
export interface QuotaGroup {
  /** Stable id within the provider, for example `gemini`. */
  id: string;
  /** The provider's own name for the group. */
  name: string;
  buckets: QuotaBucket[];
}

export interface UnifiedAccountQuota {
  provider: string;
  accountId: string;
  /** The account's own email or name, when the provider reports one. */
  accountLabel?: string;
  /** Optional subscription plan tier reported by the provider (e.g. `Google AI Pro`), omitting sign-in methods like `Google OAuth`. */
  planLabel?: string;
  source: QuotaSource;
  status: QuotaStatus;
  detail?: QuotaDetail;
  groups: QuotaGroup[];
  /** When `groups` was read, in epoch milliseconds. Null when there is no reading. */
  updatedAt: number | null;
  /** When the last attempt finished, in epoch milliseconds. Null when none has. */
  checkedAt: number | null;
  /** The reading is older than the refresh interval, or a newer attempt failed. */
  stale: boolean;
}

/** Kiro pools the monthly window already includes, so they set no status beside it. */
export const KIRO_PARTIAL_POOLS: ReadonlySet<string> = new Set(["Bonus credits", "Free trial"]);

const QUOTA_EXHAUSTED_USED_PERCENT = 99.5;
const MAX_BELOW_EXHAUSTED_USED_PERCENT = 99.49999999999999;

/**
 * Canonical integer remaining share (0..100) from a consumed percent.
 * Floors consumed percent so remaining stays aligned with 70%/90% severity cutoffs, and treats >= 99.5% used as 0% left.
 */
export function remainingPercentFromUsed(usedPercent: number | undefined): number | null {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
  const clamped = Math.max(0, Math.min(100, usedPercent));
  return clamped >= QUOTA_EXHAUSTED_USED_PERCENT ? 0 : Math.max(0, 100 - Math.floor(clamped));
}

/** Exact used percentage (0..100) from a [0, 1] remaining fraction, cleaning IEEE-754 drift without crossing the 99.5% cutoff. */
export function usedPercentFromFraction(fraction: number): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  const raw = (1 - clamped) * 100;
  const cleaned = Math.max(0, Math.min(100, Math.round(raw * 1e12) / 1e12));
  if (clamped > 0.005 && cleaned >= QUOTA_EXHAUSTED_USED_PERCENT) return Math.min(raw, MAX_BELOW_EXHAUSTED_USED_PERCENT);
  if (clamped <= 0.005 && cleaned < QUOTA_EXHAUSTED_USED_PERCENT) return QUOTA_EXHAUSTED_USED_PERCENT;
  return cleaned;
}

/** Canonical integer remaining share (0..100) from a [0, 1] remaining fraction, matching `remainingPercentFromUsed`. */
export function remainingPercentFromFraction(fraction: number | undefined): number | null {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  const clamped = Math.max(0, Math.min(1, fraction));
  if (clamped <= 0.005) return 0;
  return Math.max(1, 100 - Math.floor(Math.min(99, usedPercentFromFraction(clamped))));
}
