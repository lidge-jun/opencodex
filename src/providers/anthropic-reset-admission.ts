/**
 * Put one Anthropic account back into the pool after a settled reset grant. A fresh usage read lifts
 * a 429 quota cooldown whose rejected windows read open, whatever its deadline source, but a grant
 * should not have to wait for one: the grant itself lifts admission, as far as its evidence goes. The
 * cooldown is lifted only when those windows cover every window its refusal named; an empty or
 * partial list leaves it in place.
 */
import { anthropicRoutingFor, type AnthropicQuotaWindow } from "../oauth/anthropic-routing";
import type { AnthropicInstanceId } from "./anthropic-instance";
import { fetchAnthropicAccountQuota } from "./quota/anthropic-account-quota";
import { forgetCachedProviderAccountQuota } from "./quota/account-cache";
import { anthropicCooldownRecoveryFor } from "./quota/anthropic-cooldown-recovery";

export interface AnthropicResetAdmissionEvidence {
  /** Journal time of the operation's first record, written before the first claim was sent. */
  claimedAt: number;
  /** Windows the canonical settlement reported cleared (reset-grant window names). */
  cleared: readonly string[];
}

const QUOTA_WINDOW_FOR_RESET_WINDOW: Readonly<Record<string, AnthropicQuotaWindow>> = {
  five_hour: "five-hour",
  seven_day: "weekly",
};

export async function admitAnthropicAccountAfterReset(
  instance: AnthropicInstanceId,
  accountId: string,
  evidence: AnthropicResetAdmissionEvidence,
): Promise<void> {
  const cleared = new Set<AnthropicQuotaWindow>();
  for (const window of evidence.cleared) {
    const quotaWindow = QUOTA_WINDOW_FOR_RESET_WINDOW[window];
    if (quotaWindow) cleared.add(quotaWindow);
  }
  const outcome = anthropicRoutingFor(instance).clearAnthropicAccountCooldownForReset(accountId, evidence.claimedAt, cleared);
  if (outcome === "newer") return;
  // Move any usage read that started before the grant onto a stale generation before dropping the cached
  // row, so it cannot republish the pre-reset bars.
  if (outcome === "absent") anthropicCooldownRecoveryFor(instance).noteAnthropicCooldownMutation(accountId);
  forgetCachedProviderAccountQuota(instance, accountId);
  await fetchAnthropicAccountQuota(instance, accountId, true, undefined, true);
}
