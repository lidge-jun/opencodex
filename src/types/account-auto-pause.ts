export const ACCOUNT_PAUSE_REASONS = [
  "oauth_organization_disabled", "account_permission_denied", "subscription_inactive",
  "subscription_expired", "plan_downgraded",
] as const;
export type AccountPauseReason = typeof ACCOUNT_PAUSE_REASONS[number];
export interface AccountPauseDetails {
  reason: AccountPauseReason;
  pausedAt: number;
}
/**
 * What convicted an automatically paused account, stored beside `pauseDetails` rather than inside
 * it: builds that predate this field read `pauseDetails` with a strict schema and would otherwise
 * drop the whole record, reason and timestamp included.
 */
export interface AccountPauseEvidence {
  /** HTTP status of the refusal that convicted the account. */
  statusCode: number;
  /** Display-safe upstream message (whitespace collapsed, redacted, at most 300 characters). */
  message?: string;
  /** Validated HTTPS URL supplied with a conclusive first-party Cloud Code Assist ban. */
  appealUrl?: string;
  /** Short, plain vendor label for the validated appeal link. */
  appealText?: string;
}
export interface AccountAutoPausePolicy {
  /** Explicit opt-in to pause on any permanent account refusal. */
  enabled?: boolean;
  /** Consecutive permanent refusals; defaults to 2. */
  consecutiveFailures?: number;
}
