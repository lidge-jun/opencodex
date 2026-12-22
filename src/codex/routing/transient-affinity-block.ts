import type { OcxConfig } from "../../types";
import type { CodexAccountUsabilityOptions } from "../account-usability";
import { isCodexAccountUsable } from "../account-usability";
import { isCodexAccountPaused } from "../account-pause";
import { isCodexPoolRefreshCooling } from "../pool-refresh-backoff";
import { isThreadAffinityGenerationLive, type ThreadAffinityEntry } from "./thread-affinity";
import { hasUnrecoveredCodexQuotaRefusal, getCodexQuotaHealthSnapshot, isCodexQuotaAvoided, isCodexAccountSoftAvoided, type CodexQuotaScope } from "./health-store";
import { isCodexAccountRotationExcluded, shouldFailover } from "./selection";

/**
 * Is a transient failure streak the ONLY thing standing between this thread and its account?
 *
 * The point is the word "only". A binding must still be released for every cause that means
 * the account cannot serve this conversation at all -- a quota refusal it already answered,
 * an operator pause, a plan exclusion, an unusable or superseded credential, a hard cooldown,
 * an avoided quota window. What is left after those is a 5xx streak and the escalating
 * soft-avoid window it writes, and that is a statement about right now, not about ownership.
 *
 * #4269 is the cautionary case: a retryable 503 whose human-readable body happened to contain
 * the word "reauthentication" was classified as an auth failure. A failure's blast radius has
 * to come from the scope it was recorded at, which is what this predicate reads.
 *
 * Deliberately NOT gated on `pool.cacheAffinity`. That flag chooses between cache-first and
 * capacity-first QUOTA routing; it says nothing about how a failure should be attributed, and
 * an operator who prefers capacity-first has not asked for three 503s to cost them a prefix.
 */
export function isTransientOnlyAffinityBlock(
  config: OcxConfig,
  entry: ThreadAffinityEntry,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  if (!isThreadAffinityGenerationLive(entry)) return false;
  if (hasUnrecoveredCodexQuotaRefusal(entry.accountId, quotaScope)) return false;
  if (isCodexAccountPaused(config, entry.accountId)) return false;
  if (isCodexAccountRotationExcluded(config, entry.accountId, now, selectionOptions)) return false;
  if (!isCodexAccountUsable(config, entry.accountId, selectionOptions)) return false;
  if (getCodexQuotaHealthSnapshot(entry.accountId, quotaScope, now) !== null) return false;
  if (isCodexQuotaAvoided(entry.accountId, quotaScope, now)) return false;
  return shouldFailover(config, entry.accountId, now)
    || isCodexAccountSoftAvoided(entry.accountId, now)
    || isCodexPoolRefreshCooling(entry.accountId, now);
}
