import type { OcxComboConfig, OcxComboTarget, OcxConfig } from "../../types";
import type { NormalizedComboConfig, NormalizedComboTarget } from "../../combos/types";
import { routeConcreteModel, type RouteResult } from "../../router";
import { admissionMayUseMeteredComboTargets } from "../admission-model-scope";
import type { HandleResponsesOptions } from "./core-options";
import { comboTargetRequiresConsent, requestStartComboConfig } from "./combo-admission-snapshot";
import {
  jevSubscriptionExhaustionReceiptActive, jevSubscriptionFallback, jevSubscriptionTargetAllowed,
  type JevSubscriptionExhaustionReceipt,
} from "../../combos/jev-subscription-fallback";

/** Request-local JEV subscription-fallback admission state, kept out of the main combo loop. */
export function createJevSubscriptionGate(input: {
  config: OcxConfig;
  liveConfig: OcxConfig;
  combo: NormalizedComboConfig;
  comboId: string;
  startCombo: OcxComboConfig | undefined;
  admission: HandleResponsesOptions["admission"];
}) {
  const admitted = jevSubscriptionFallback(input.combo);
  const admittedPaidConsent = admitted
    && admissionMayUseMeteredComboTargets(input.liveConfig, input.admission, input.startCombo);
  let peerEligible: ((target: OcxComboTarget, route: RouteResult) => boolean) | undefined;
  let selectedModel: string | undefined;
  let paidRetryBlocked = false;
  const receipts: JevSubscriptionExhaustionReceipt[] = [];
  const liveCombo = () => input.liveConfig.combos?.[input.comboId];
  const subscriptionAllowed = (
    target: NormalizedComboTarget, actual?: RouteResult, onPaidSource?: (route: RouteResult) => void,
  ): boolean => {
    const live = liveCombo();
    if (!admitted && !jevSubscriptionFallback(live)) return true;
    const paidConsent = admittedPaidConsent && !paidRetryBlocked
      && admissionMayUseMeteredComboTargets(input.liveConfig, input.admission, live);
    const allowed = (configForCheck: OcxConfig, comboForCheck: Parameters<typeof jevSubscriptionTargetAllowed>[1]) =>
      jevSubscriptionTargetAllowed(configForCheck, comboForCheck, target, {
        resolveTarget: routeConcreteModel, actual, paidConsent, selectedModel, peerEligible, onPaidSource,
        confirmedExhausted: route => receipts.some(receipt =>
          jevSubscriptionExhaustionReceiptActive(configForCheck, receipt, route, Date.now())),
      });
    if (jevSubscriptionFallback(live) && !allowed(input.liveConfig, live)) return false;
    if (admitted && !allowed(requestStartComboConfig(input.config, input.comboId, input.startCombo), input.startCombo)) return false;
    return true;
  };
  const recoveryAllowed = (target: NormalizedComboTarget): boolean =>
    !target.metered && (admitted || jevSubscriptionFallback(liveCombo())) && subscriptionAllowed(target);
  const maySpendOnTarget = (
    target: NormalizedComboTarget, route?: RouteResult, fallbackRoute?: RouteResult,
  ): boolean => {
    const live = liveCombo();
    const paidRule = input.combo.quotaOnlyFallback === true || admitted || jevSubscriptionFallback(live);
    return !comboTargetRequiresConsent(input.config, target, paidRule, route ?? fallbackRoute)
      || admissionMayUseMeteredComboTargets(input.liveConfig, input.admission, live);
  };
  return {
    admitted,
    subscriptionAllowed,
    recoveryAllowed,
    maySpendOnTarget,
    get peerEligible() { return peerEligible; },
    setPeerEligible(value: ((target: OcxComboTarget, route: RouteResult) => boolean) | undefined) { peerEligible = value; },
    get selectedModel() { return selectedModel; },
    setSelectedModel(value: string | undefined) { selectedModel = value; },
    get paidRetryBlocked() { return paidRetryBlocked; },
    blockPaidRetry() { paidRetryBlocked = true; },
    addReceipt(receipt: JevSubscriptionExhaustionReceipt) { receipts.push(receipt); },
  };
}
