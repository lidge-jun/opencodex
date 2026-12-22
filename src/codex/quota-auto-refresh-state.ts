/** Shared bookkeeping leaf; lifecycle cleanup must not load warmup/credential owners. */
/** Completed/due markers use epoch milliseconds; persisted legacy markers may use seconds. */
export type CodexQuotaAutoRefreshWindows = { fiveHour?: number; weekly?: number };

/**
 * Backoff evidence for one account. `generation` names the credential the failure was observed
 * under; a record from another generation says nothing about the credential in use now.
 */
export type CodexQuotaRetry = { after: number; delay: number; generation: string };

export const completedByAccount = new Map<string, {
  windows: CodexQuotaAutoRefreshWindows;
  historyOwner?: string;
  rearmed?: CodexQuotaAutoRefreshWindows;
  /** The original reservation can differ from a successful response's reported reset. */
  claims?: Partial<Record<keyof CodexQuotaAutoRefreshWindows, { until: number; last?: number }>>;
  /** The newest usage reading known when each window's request succeeded. It cannot show that window idle. */
  readBefore?: CodexQuotaAutoRefreshWindows;
}>();
/** At most one still-current, confirmed refusal per account and window. */
export const pendingRefusals = new Map<string, Partial<Record<keyof CodexQuotaAutoRefreshWindows, {
  owner: string; until: number; original: number; last?: number;
}>>>();
export const retryAfterByAccount = new Map<string, CodexQuotaRetry>();
export const scheduledByAccount = new Map<string, CodexQuotaAutoRefreshWindows>();
export const quotaRefreshAfterByAccount = new Map<string, CodexQuotaRetry>();

/** Drop every activation record when its account is removed. */
export function forgetCodexQuotaAutoRefreshAccount(accountId: string): void {
  completedByAccount.delete(accountId);
  pendingRefusals.delete(accountId);
  retryAfterByAccount.delete(accountId);
  scheduledByAccount.delete(accountId);
  quotaRefreshAfterByAccount.delete(accountId);
}

/** Clear the dependency-free activation bookkeeping for isolated tests. */
export function resetCodexQuotaAutoRefreshStateForTests(): void {
  completedByAccount.clear();
  pendingRefusals.clear();
  retryAfterByAccount.clear();
  scheduledByAccount.clear();
  quotaRefreshAfterByAccount.clear();
}
