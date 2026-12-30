import type { OcxConfig } from "../../types";
import type { CodexAccountUsabilityOptions } from "../account-usability";
import { isCodexAccountUsable } from "../account-usability";
import { isCacheAffinityEnabled, isUnknownUsage } from "./selection";

/** Does a healthy bound account keep its conversation when quota re-evaluation looks at it? */
export function retainsBoundAccountForQuota(
  config: OcxConfig,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  return isCacheAffinityEnabled(config)
    || selectionOptions?.retainAccountForUploadedFiles === true;
}

/** May a LIVE binding be moved for quota reasons? */
export function mayRebindAffinityForQuota(
  config: OcxConfig,
  accountId: string,
  usage: number,
  threshold: number,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  const overThreshold = threshold > 0 && !isUnknownUsage(usage) && usage >= threshold;
  if (!retainsBoundAccountForQuota(config, selectionOptions)) return overThreshold;
  // The usable half is already guaranteed by both callers, which gate on
  // isCodexAccountSelectable; kept explicit so the predicate reads correctly on its own.
  return !isCodexAccountUsable(config, accountId, selectionOptions)
    || (!isUnknownUsage(usage) && usage >= 100);
}
