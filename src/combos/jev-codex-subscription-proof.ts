import type { OcxConfig } from "../types";
import type { RouteResult } from "../router";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../codex/account-id";
import { codexAccountUsesCreditsAfterLimit, isCodexAccountHeldForCredits } from "../codex/account-credit-use";
import { getMainPolicyQuota } from "../codex/quota";
import { isMainQuotaDispatchLive, type MainQuotaDispatch } from "../codex/main-account-cache";
import { codexPoolHasConfirmedUsageLimit, getPoolAccountPlan } from "../codex/routing/selection";
import { codexQuotaScopeForModel, getAccountHealth, mainHoldBelongsTo, scopedHealthFor, type CodexUpstreamHealth } from "../codex/routing/health-store";
import { captureConfigGeneration } from "../lib/state-store-sweeper";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";

const receipts = new WeakMap<CodexUpstreamHealth, { model: string; dispatch: MainQuotaDispatch; quota: string }>();
const healthRows = () => [getAccountHealth(MAIN), scopedHealthFor(MAIN, "shared")];
const canonicalPool = (route: RouteResult) => route.providerName === "openai" && route.codexAccountMode === "pool"
  && !route.codexAccountId && isCanonicalOpenAiForwardProvider(route.provider) && codexQuotaScopeForModel(route.modelId) === "shared";
const live = (dispatch: MainQuotaDispatch) => dispatch.configGeneration === captureConfigGeneration() && isMainQuotaDispatchLive(dispatch);

// The native hold owns expiry, recovery, and operator clearing. A bare hold (including a plain
// 429) never grants spend: attach only an actual main dispatch's canonical upstream refusal.
export function recordJevMainRefusal(route: RouteResult, dispatch: MainQuotaDispatch): void {
  if (!canonicalPool(route) || !live(dispatch)) return;
  const quota = getMainPolicyQuota();
  for (const health of healthRows()) {
    if (health?.lastFailureStatus !== 429 || !mainHoldBelongsTo(health, dispatch)
      || (health.cooldownUntil ?? 0) <= Date.now() || (health.lastFailureAt ?? 0) < (quota?.updatedAt ?? 0)) continue;
    receipts.set(health, { model: route.modelId, dispatch, quota: JSON.stringify(quota) });
  }
}

export function jevCodexPoolExhausted(config: OcxConfig, route: RouteResult, now: number): boolean {
  if (!canonicalPool(route)) return false;
  return codexPoolHasConfirmedUsageLimit(config, now, undefined, () => {
    const quota = getMainPolicyQuota();
    if (isCodexAccountHeldForCredits(config, MAIN, quota, getPoolAccountPlan(config, MAIN), now)) return true;
    if (codexAccountUsesCreditsAfterLimit(config, MAIN)) return false;
    return healthRows().some(health => {
      if (!health || (health.cooldownUntil ?? 0) <= now) return false;
      const receipt = receipts.get(health);
      return receipt?.model === route.modelId && live(receipt.dispatch) && receipt.quota === JSON.stringify(quota);
    });
  });
}
