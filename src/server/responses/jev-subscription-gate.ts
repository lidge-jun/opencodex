import type { OcxComboConfig, OcxComboTarget, OcxConfig } from "../../types";
import type { NormalizedComboConfig, NormalizedComboTarget } from "../../combos/types";
import type { ComboCodexAccountBinding } from "../../combos/target-provider";
import type { CodexAuthContext } from "../../codex/auth-context";
import { targetKey } from "../../combos";
import { routeConcreteModel, type RouteResult } from "../../router";
import { admissionMayUseMeteredComboTargets, admissionModelDeniedResponse, AdmissionModelDeniedError, intersectAdmissionModelScopes, projectAdmissionModelDeniedLog, resolveAdmissionModelScope, routeAllowedByScope, type AdmissionModelScope } from "../admission-model-scope";
import type { RequestLogContext } from "../request-log";
import type { ClientFacingModelLabel } from "../../lib/error-destination";
import type { HandleResponsesOptions } from "./core-options";
import { jevChoiceEfforts } from "./jev-combo-choice";
import { comboTargetRequiresConsent, liveComboSendRequiresConsent, requestStartComboConfig } from "./combo-admission-snapshot";
import { admittedBindingSelectionConfig, boundComboTargetRoute, routeAdmittedComboTarget } from "./combo-target-binding";
import { paidFallbackHop } from "./combo-hop-check";
import { comboMeteredConsentRefused, comboUnavailable } from "./core-errors";
import { comboStillHasTarget } from "./combo-tool-loop-pin";
import { comboAccountExhaustionCanAdvance } from "./core-combo-failure";
import {
  createJevSubscriptionExhaustionReceipt, jevSubscriptionExhaustionReceiptActive,
  jevSubscriptionFallback, jevSubscriptionTargetAllowed,
  type JevSubscriptionExhaustionReceipt,
} from "../../combos/jev-subscription-fallback";

/** Intersect the caller's admitted scope with the live key on every send. */
export function createComboKeyScope(config: OcxConfig, liveConfig: OcxConfig, options: Pick<HandleResponsesOptions, "admission" | "admissionScope">) {
  const admissionScope = options.admissionScope ?? resolveAdmissionModelScope(config, options.admission);
  const currentAdmissionScope = () => intersectAdmissionModelScopes(admissionScope, resolveAdmissionModelScope(liveConfig, options.admission));
  const admittedKeyId = options.admission?.kind === "configured" ? options.admission.keyId : undefined;
  const keyListed = (source: OcxConfig) => admittedKeyId !== undefined && (source.apiKeys ?? []).some(key => key.id === admittedKeyId);
  const keyListedAtAdmission = keyListed(config);
  return { admissionScope, currentAdmissionScope, keyRemoved: () => keyListedAtAdmission && !keyListed(liveConfig) };
}

/** Request-local JEV subscription-fallback admission state, kept out of the main combo loop. */
export function createJevSubscriptionGate(input: {
  config: OcxConfig;
  liveConfig: OcxConfig;
  combo: NormalizedComboConfig;
  comboId: string;
  startCombo: OcxComboConfig | undefined;
  admittedBindings: ReadonlyMap<string, ComboCodexAccountBinding>;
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
  const boundLiveConfig = () => admittedBindingSelectionConfig(input.liveConfig, input.admittedBindings);
  const boundStartConfig = () => requestStartComboConfig(
    admittedBindingSelectionConfig(input.config, input.admittedBindings), input.comboId, input.startCombo,
  );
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
    if (jevSubscriptionFallback(live) && !allowed(boundLiveConfig(), live)) return false;
    if (admitted && !allowed(boundStartConfig(), input.startCombo)) return false;
    return true;
  };
  const blockedByPaidConsent = (target: NormalizedComboTarget): boolean =>
    admitted && jevSubscriptionTargetAllowed(boundLiveConfig(), liveCombo() ?? input.startCombo, target, {
      resolveTarget: routeConcreteModel, paidConsent: true, peerEligible, selectedModel,
    });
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
  const firstChoice = <T extends { pick: { target: NormalizedComboTarget } }>(choices: readonly T[]): T | undefined =>
    (admitted
      ? choices.find(choice => !comboTargetRequiresConsent(
        input.config, choice.pick.target, true, boundComboTargetRoute(input.config, input.admittedBindings, choice.pick.target),
      ))
      : undefined) ?? choices[0];
  const checkFirstPaidHop = (
    requestedModel: string, paidSource: RouteResult | undefined, targetRoute: RouteResult, currentCommit: (() => void) | undefined,
  ): { ok: true; commit: (() => void) | undefined } | { ok: false; response: Response } => {
    if (!paidSource) return { ok: true, commit: currentCommit };
    const hop = paidFallbackHop({
      config: input.config, comboId: input.comboId, requestedModel,
      admission: input.admission, paidSource, targetRoute,
    });
    if (!hop.ok) return hop;
    return { ok: true, commit: currentCommit ? () => { currentCommit(); hop.commit(); } : hop.commit };
  };
  const sendConsentRefusal = (
    target: NormalizedComboTarget, targetRoute: RouteResult, childRoute: RouteResult | undefined,
  ): Response | undefined => {
    const quotaOnly = input.combo.quotaOnlyFallback === true || admitted || liveCombo()?.jevSubscriptionFallback === true;
    const requiresConsent = comboTargetRequiresConsent(input.config, target, quotaOnly, targetRoute)
      || liveComboSendRequiresConsent(input.liveConfig, input.comboId, target, quotaOnly, targetRoute)
      || (childRoute !== undefined && liveComboSendRequiresConsent(input.liveConfig, input.comboId, target, quotaOnly, childRoute));
    return requiresConsent && !admissionMayUseMeteredComboTargets(input.liveConfig, input.admission, liveCombo())
      ? comboMeteredConsentRefused() : undefined;
  };
  const sendRefusal = (
    target: NormalizedComboTarget, actualRoute: RouteResult, requestedModel: string, unavailable: () => Response,
  ): Response | undefined => {
    let currentPaidSource: RouteResult | undefined;
    if (!subscriptionAllowed(target, actualRoute, source => { currentPaidSource = source; })) return unavailable();
    if (!currentPaidSource) return undefined;
    const hop = paidFallbackHop({
      config: input.liveConfig, comboId: input.comboId, requestedModel,
      admission: input.admission, paidSource: currentPaidSource, targetRoute: actualRoute,
    });
    return hop.ok ? undefined : hop.response;
  };
  const recordFailureOutcome = (failureInput: {
    target: NormalizedComboTarget;
    failedRoute: RouteResult;
    response: Response;
    accountLogLabel?: string;
    resolvedAuth?: CodexAuthContext;
    retryAfter?: string;
    resetAt?: readonly string[];
    confirmedExhaustion: boolean;
    childDestinationMoved: boolean;
    budgetRefusal: boolean;
  }): boolean => {
    if (!admitted) return false;
    const now = Date.now();
    const receipt = failureInput.confirmedExhaustion && !failureInput.childDestinationMoved
      && comboAccountExhaustionCanAdvance(
        input.config, failureInput.failedRoute, failureInput.response, failureInput.accountLogLabel,
        now, failureInput.resolvedAuth, failureInput.budgetRefusal,
      )
      ? createJevSubscriptionExhaustionReceipt(boundStartConfig(), {
        target: failureInput.target, route: failureInput.failedRoute, now,
        auth: failureInput.resolvedAuth, retryAfter: failureInput.retryAfter, resetAt: failureInput.resetAt,
      })
      : undefined;
    if (receipt) receipts.push(receipt);
    if (!failureInput.confirmedExhaustion || failureInput.childDestinationMoved) paidRetryBlocked = true;
    return receipt !== undefined;
  };
  const agySendRefusal = (target: NormalizedComboTarget, route: RouteResult, check: {
    scope: AdmissionModelScope | undefined;
    keyRemoved: boolean;
    clientModelLabel: ClientFacingModelLabel;
    requestedModel: string;
    logCtx: RequestLogContext;
  }): Response | undefined => {
    if (check.keyRemoved || !routeAllowedByScope(check.scope, route)) {
      return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(check.clientModelLabel, route, check.scope), check.logCtx));
    }
    const unavailable = () => comboUnavailable(input.comboId);
    if (!comboStillHasTarget(input.liveConfig, input.comboId, target)) return unavailable();
    let live: RouteResult;
    try { live = routeAdmittedComboTarget(input.liveConfig, input.admittedBindings, target); } catch { return unavailable(); }
    if (live.staticPolicy.model.adapter !== "agy-acp" || live.providerName !== route.providerName || live.modelId !== route.modelId) return unavailable();
    return sendRefusal(target, live, check.requestedModel, unavailable) ?? sendConsentRefusal(target, route, live);
  };
  return {
    admitted,
    subscriptionAllowed,
    blockedByPaidConsent,
    recoveryAllowed,
    maySpendOnTarget,
    firstChoice,
    checkFirstPaidHop,
    sendConsentRefusal,
    sendRefusal,
    agySendRefusal,
    recordFailureOutcome,
    get peerEligible() { return peerEligible; },
    setPeerEligible(value: ((target: OcxComboTarget, route: RouteResult) => boolean) | undefined) { peerEligible = value; },
    configurePeerCheck(check: {
      scope: () => AdmissionModelScope | undefined;
      candidateEligible: (target: NormalizedComboTarget) => boolean;
    }) {
      peerEligible = (member, route) => {
        const target = input.combo.targets.find(row => targetKey(row) === targetKey(member));
        return !!target && routeAllowedByScope(check.scope(), route)
          && check.candidateEligible(target) && jevChoiceEfforts(input.config, target, false) !== undefined;
      };
    },
    get selectedModel() { return selectedModel; },
    setSelectedModel(value: string | undefined) { selectedModel = value; },
    get paidRetryBlocked() { return paidRetryBlocked; },
    blockPaidRetry() { paidRetryBlocked = true; },
    addReceipt(receipt: JevSubscriptionExhaustionReceipt) { receipts.push(receipt); },
  };
}
