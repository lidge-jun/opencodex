import { ACCOUNT_LOG_LABEL_RE } from "../codex/account-label";
import { anthropicAccountTag } from "../providers/label";
import { isCodexUsageAccountLogLabel, type PersistedUsageAttempt } from "../usage/log";
import { sealedCredentialRefusals } from "./request-log-attempt-recovery";

/** Did the account behind a sent attempt change between two sends of the same request? */
export function attemptAccountChanged(
  previousLabel: string | undefined,
  nextLabel: string | undefined,
  attemptProvider: string | undefined,
  currentProvider: string,
): boolean {
  const labelChanged = previousLabel !== nextLabel
    && (ACCOUNT_LOG_LABEL_RE.test(previousLabel ?? "") || ACCOUNT_LOG_LABEL_RE.test(nextLabel ?? ""));
  return labelChanged || (attemptProvider !== undefined && attemptProvider !== currentProvider && currentProvider.length > 0);
}

/** Stamp an attempt's identity; after its first send the account is frozen (see attemptAccountChanged). */
export function sealRequestAttemptIdentity(
  attempt: PersistedUsageAttempt | undefined,
  provider: string,
  adapter: string,
  accountLogLabel?: string,
): void {
  if (!attempt || sealedCredentialRefusals.has(attempt)) return;
  if (attempt.provider !== provider || attempt.adapter !== adapter) delete attempt.credentialSource;
  // The adapter keeps re-stamping: a mid-turn wire rotation is still this same physical send.
  attempt.adapter = adapter;
  if (attempt.sendCount === 0) {
    attempt.provider = provider;
    // The Anthropic pool tag is a pure function of this frozen provider, so a failover split
    // (a fresh attempt sealed with the next account's provider) carries the next account's tag.
    const accountTag = anthropicAccountTag(provider);
    if (accountTag) attempt.accountTag = accountTag;
    else delete attempt.accountTag;
    if (isCodexUsageAccountLogLabel(accountLogLabel)) attempt.accountLogLabel = accountLogLabel;
    else delete attempt.accountLogLabel;
    return;
  }
  // After a send the account is settled; only a label that arrives late for the same account lands.
  if (attempt.accountLogLabel === undefined && isCodexUsageAccountLogLabel(accountLogLabel)) {
    attempt.accountLogLabel = accountLogLabel;
  }
}
