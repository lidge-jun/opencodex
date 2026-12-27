/**
 * One account's remaining quota, in the same shape for every provider that can report it.
 *
 * Management routes and the dashboard read this shape instead of a provider's own usage format. It
 * holds display and selection facts only: no credential, no provider payload and no error text.
 */

/** How the reading was made. A new integration adds its own member. */
export type QuotaSource =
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
  /**
   * The account's own email or name, when the provider reports one. An email follows `privacy.maskEmails`
   * (src/lib/privacy.ts). For Antigravity CLI, this is read from `agy login --status` without touching token files.
   */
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
