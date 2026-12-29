import type { OcxConfig } from "../../types";
import type { CodexAccountUsabilityOptions } from "../account-usability";
import { isCodexAccountUsable } from "../account-usability";
import { isCodexAccountPaused } from "../account-pause";
import { isCodexPoolRefreshCooling } from "../pool-refresh-backoff";
import { isThreadAffinityGenerationLive, type ThreadAffinityEntry } from "./thread-affinity";
import { hasUnrecoveredCodexQuotaRefusal, getCodexQuotaHealthSnapshot, isCodexQuotaAvoided, isCodexAccountSoftAvoided, type CodexQuotaScope } from "./health-store";
import { isCodexAccountRotationExcluded, shouldFailover } from "./selection";

/** Is a transient failure streak the ONLY thing standing between this thread and its account? */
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
