import { isCodexAccountPaused } from "../account-pause";
import { codexUsageLimitResetAt } from "../account-credit-use";
import { isSelectableCodexPoolAccount } from "../account-id";
import { isAccountNeedsReauth } from "../account-runtime-state";
import { isCodexAccountUsable } from "../account-usability";
import { getCodexPoolRefreshCooldownUntil } from "../pool-refresh-backoff";
import { getAccountQuota } from "../quota";
import type { OcxConfig } from "../../types";
import { failureWindowSteersNewThreads } from "./failure-window";
import {
  codexQuotaAvoidUntil, getCodexAccountSoftAvoidUntil, getCodexQuotaHealthSnapshot, type CodexQuotaScope,
} from "./health-store";
import { getPoolAccountPlanForSelection, isCodexAccountHeldAtUsageLimit, isCodexAccountPlanExcluded } from "./selection";

export function nextCodexPoolRecoveryAt(
  config: OcxConfig,
  now: number,
  quotaScope?: CodexQuotaScope,
  options: {
    deniedAccountIds?: ReadonlySet<string>;
    /** When set, only these accounts may serve the model (account-gated models). */
    eligibleAccountIds?: ReadonlySet<string>;
  } = {},
): number | undefined {
  let earliest: number | undefined;
  for (const account of config.codexAccounts ?? []) {
    if (!isSelectableCodexPoolAccount(account)) continue;
    const id = account.id;
    if (options.deniedAccountIds?.has(id) || (options.eligibleAccountIds && !options.eligibleAccountIds.has(id))
      || isCodexAccountPaused(config, id)
      || isCodexAccountPlanExcluded(config, id) || isAccountNeedsReauth(id)
      || !isCodexAccountUsable(config, id) || failureWindowSteersNewThreads(config, id, now)) continue;
    const holds: number[] = [];
    const health = getCodexQuotaHealthSnapshot(id, quotaScope, now);
    if (health) {
      if (typeof health.cooldownUntil !== "number" || !Number.isFinite(health.cooldownUntil)) continue;
      holds.push(health.cooldownUntil);
    }
    const avoidUntil = codexQuotaAvoidUntil(id, quotaScope, now);
    if (avoidUntil !== null) holds.push(avoidUntil);
    const softAvoidUntil = getCodexAccountSoftAvoidUntil(id, now);
    if (softAvoidUntil !== null) holds.push(softAvoidUntil);
    const refreshCooldownUntil = getCodexPoolRefreshCooldownUntil(id, now);
    if (refreshCooldownUntil !== null) holds.push(refreshCooldownUntil);
    if (isCodexAccountHeldAtUsageLimit(config, id, now)) {
      const resetAt = codexUsageLimitResetAt(getAccountQuota(id), getPoolAccountPlanForSelection(config, id), now);
      if (resetAt === undefined) continue;
      holds.push(resetAt);
    }
    if (holds.length === 0) continue;
    const recoveryAt = Math.max(...holds);
    if (recoveryAt > now && (earliest === undefined || recoveryAt < earliest)) earliest = recoveryAt;
  }
  return earliest;
}
