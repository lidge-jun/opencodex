import type { ProviderQuota, QuotaFailureCode } from "../quota-types";

export type AccountQuotaCacheEntry = {
  ts: number;
  quota: ProviderQuota | null;
  /** Last probe failed (429 / network / expired login); still may hold last-good quota. */
  unavailable?: true;
  quotaFailure?: QuotaFailureCode;
  quotaFailureIsCurrent?: () => boolean;
  /** Private new-reader identity; never persisted or serialized. */
  identity?: string;
  /** Private Anthropic ownership fence, kept outside quota DTOs. */
  anthropicCredentialKey?: string;
  isCurrent?: () => boolean;
  /** Proof for the quota itself, which may have been retained from an earlier read. Memory only. */
  quotaOwnerIsCurrent?: () => boolean;
};

export const accountQuotaCache = new Map<string, AccountQuotaCacheEntry>();
export const accountQuotaInflight = new Map<string, Promise<AccountQuotaCacheEntry>>();

export function accountCacheKey(provider: string, accountId: string): string {
  return `${provider}\u0000${accountId}`;
}
