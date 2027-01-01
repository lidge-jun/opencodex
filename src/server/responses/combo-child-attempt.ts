import { formatErrorResponse } from "../../bridge";
import { effectiveOutputBudget } from "../../adapters/output-budget";
import { comboAdvertisesEffortUnion } from "../../combos/capability-policy";
import { clampComboCallerEffort } from "../../combos/request-capability";
import { targetSpeedTiersForCombo } from "../../combos/speed";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { comboUnavailableDiagnostics, concreteComboRequestBody, getCombo, isComboTargetInCooldown, noteComboSuccess, settleComboReprobeSuccess, snapshotComboQuotaCooldowns, targetKey, type ComboPick, type JevDecision } from "../../combos";
import { isPausedTurn, rememberPausedTurn } from "../../lib/client-error-body";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../../lib/errors";
import { isPlainObject } from "../../lib/plain-data";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { ComboCodexAccountBindingUnavailableError, type RouteResult } from "../../router";
import { fallbackTriggerForStatus, guardFallbackHop } from "../../routing/fallback-policy";
import type { OcxProviderConfig, OcxUsage } from "../../types";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, earliestReopeningRefusal, projectAdmissionModelDeniedLog, providerReservationScope, routeAllowedByScope } from "../admission-model-scope";
import { applyDroidResponsesReasoningDefault } from "../droid-reasoning-default";
import { supportedLadderFor } from "../effort-policy";
import { bindLinkTurnChild } from "../link-turn";
import { markInternalRequestBody } from "../request-decompress";
import { beginRequestAttempt, finishRequestAttempt, recordAttemptRequestedEffort, sealRequestAttemptIdentity, type RequestLogContext } from "../request-log";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import { linkRequestSessionLane } from "../request-log-conversation";
import type { ComboAdmittedState } from "./combo-admission";
import { comboTargetSendBudget } from "./combo-send-budget-scope";
import { rememberComboForLane, type ComboTurnEffort } from "./combo-session-recall";
import { comboStillHasTarget, comboToolLoopRouteIdentity, pinnedRouteStillResolves } from "./combo-tool-loop-pin";
import { jsonIncompleteResponse, streamingIncompleteResponse } from "./context-overflow";
import { buildComboChildHeaders, createChildPassthroughCallbackGate } from "./core-combo-failure";
import { clientCancelledResponse, comboMeteredConsentRefused, comboModelChangeRefused, comboUnavailable, comboUnavailableResponse, toolLoopTargetUnavailableResponse } from "./core-errors";
import { resolveOutputCeiling } from "./input-admission";
import { refuseMandatoryToolChoice } from "./mandatory-tool-choice";

export type ComboResolvedTargetProvider = { readonly namespaced: boolean; readonly providerName: string; readonly provider: OcxProviderConfig | undefined; readonly codexAccountNamespace?: string; readonly codexAccountId?: string };

type ComboFailureOwner = {
  response: Response;
  childLog: RequestLogContext;
  upstreamCode?: string;
  classifiesOverflow: boolean;
};

export interface ComboExhaustionState {
  lastFailure: Response | null;
  comboTargetsDispatched: number;
  lastFailedChildLog?: RequestLogContext;
  lastFailedTarget?: { provider: string; model: string };
  lastFailedRetryAfter?: string;
  lastSentFailure?: ComboFailureOwner;
  skippedPoolQuota?: ComboFailureOwner;
  exhaustionOwner?: ComboFailureOwner;
  zeroOutputLimitFailure?: { childLog: RequestLogContext; usage?: OcxUsage };
  lastFailureText?: string;
  localAdmissionRefusals?: string[];
  toolChoiceRefusalsOnly?: boolean;
  localRefusalsOnly: boolean;
  quotaFailure?: Response;
  quotaFailedChildLog?: RequestLogContext;
  contextFailure?: { response: Response; childLog: RequestLogContext };
  xaiPrivacyFailure?: { response: Response; childLog: RequestLogContext };
  exhaustedFailure: (targetsExhausted?: boolean) => Response;
}

export function createComboExhaustionState(admitted: ComboAdmittedState): ComboExhaustionState {
  const { rawBody, body, comboId, combo, config, logCtx, options, responseModel, targetEligible, adoptFailedChildLog, clientOverflowResponse, unsupportedToolChoice, mutable } = admitted;
  const wantsStream = (rawBody as { stream?: unknown } | null)?.stream === true || (body as { stream?: unknown } | null)?.stream === true;
  const quotaCooldownSnapshot = snapshotComboQuotaCooldowns(config, comboId);
  const state: ComboExhaustionState = {
    lastFailure: null,
    comboTargetsDispatched: 0,
    localAdmissionRefusals: [],
    localRefusalsOnly: true,
    exhaustedFailure(targetsExhausted = false): Response {
      const terminal = state.exhaustionOwner?.response ?? state.lastFailure;
      const finalize = (response: Response, childLog = state.exhaustionOwner?.childLog ?? state.lastFailedChildLog): Response => {
        if (childLog) adoptFailedChildLog(childLog);
        if ((targetsExhausted || response !== state.lastFailure) && response === state.exhaustionOwner?.response
          && response.status === 413 && state.exhaustionOwner.classifiesOverflow) {
          if (state.localAdmissionRefusals?.length) logCtx.errorCode = "input_admission_refused";
          const localMessage = state.localAdmissionRefusals?.length
            ? `opencodex refused this turn locally; nothing was sent upstream. No target of this combo that was tried can fit its input: ${state.localAdmissionRefusals.join(" ")} Compact the conversation before retrying.`
            : undefined;
          return clientOverflowResponse(response, localMessage);
        }
        return response;
      };
      if (combo.quotaOnlyFallback && state.lastFailure) return finalize(state.lastFailure, state.lastFailedChildLog);
      if (state.contextFailure) return finalize(state.contextFailure.response, state.contextFailure.childLog);
      if (state.exhaustionOwner?.upstreamCode === "zero_output_token_limit" && state.zeroOutputLimitFailure) {
        adoptFailedChildLog(state.zeroOutputLimitFailure.childLog);
        logCtx.clientResponseUsage = "synthetic";
        return wantsStream
          ? streamingIncompleteResponse(responseModel, state.zeroOutputLimitFailure.usage, "max_output_tokens", options.translatorBudget)
          : jsonIncompleteResponse(responseModel, state.zeroOutputLimitFailure.usage, "max_output_tokens");
      }
      if (targetsExhausted && state.toolChoiceRefusalsOnly === true && mutable.forcedChoiceModel) return finalize(refuseMandatoryToolChoice(logCtx, options, mutable.forcedChoiceModel));
      if (targetsExhausted && state.toolChoiceRefusalsOnly === true) {
        return finalize(comboUnavailableResponse("No available targets for combo; attempted targets cannot preserve mandatory tool_choice", { diagnostics: unsupportedToolChoice(state.comboTargetsDispatched) }));
      }
      if (terminal?.status === 429 || terminal?.status === 402) return finalize(terminal);
      if (!state.lastSentFailure && state.skippedPoolQuota && !state.quotaFailure && !state.xaiPrivacyFailure && terminal?.status !== 413) {
        return finalize(state.skippedPoolQuota.response, state.skippedPoolQuota.childLog);
      }
      const privacyOrLastFailure = () => state.xaiPrivacyFailure
        ? finalize(state.xaiPrivacyFailure.response, state.xaiPrivacyFailure.childLog)
        : finalize(terminal!);
      if (!terminal || ![400, 401, 403].includes(terminal.status)) return privacyOrLastFailure();
      if (state.quotaFailure) return finalize(state.quotaFailure, state.quotaFailedChildLog);
      let quotaCooldownUntil: number | undefined;
      let quotaCooledTargets = 0;
      const now = Date.now();
      for (const { target, cooldownUntil } of quotaCooldownSnapshot) {
        if (cooldownUntil <= now) continue;
        try { if (!targetEligible(target)) continue; }
        catch { continue; }
        quotaCooldownUntil = Math.min(quotaCooldownUntil ?? cooldownUntil, cooldownUntil);
        quotaCooledTargets += 1;
      }
      const remainingQuotaCooldownMs = quotaCooldownUntil === undefined ? 0 : quotaCooldownUntil - Date.now();
      return remainingQuotaCooldownMs > 0
        ? finalize(comboUnavailableResponse("No available targets for combo", {
          retryAfter: String(Math.max(1, Math.ceil(remainingQuotaCooldownMs / 1000))),
          diagnostics: comboUnavailableDiagnostics(combo.targets.length, state.comboTargetsDispatched, Array.from({ length: quotaCooledTargets }, () => "quota" as const)),
        }))
        : privacyOrLastFailure();
    },
  };
  return state;
}

export async function admitComboTargetHop(args: {
  admitted: ComboAdmittedState;
  exhaustion: ComboExhaustionState;
  pick: ComboPick;
  scopeRefusals: AdmissionModelDeniedError[];
  callerBudget: unknown;
  callerOutputCeilingTokens?: number;
}) {
  const { admitted, exhaustion, pick, scopeRefusals, callerBudget, callerOutputCeilingTokens } = args;
  const { comboId, combo, config, logCtx, options, clientModelLabel, requestedModel, currentAdmissionScope, jevFallback, admittedJevFallback, maySpendOnTarget, subscriptionAllowed, denial, comboMembers, targetEligible, pickWithWait, preservedModel, checkProactivePrimaryHop, adoptFailedChildLog, comboSendScope, mutable } = admitted;
  const firstComboTarget = exhaustion.comboTargetsDispatched === 0;
  const targetResolvedProvider: ComboResolvedTargetProvider = resolveComboTargetProvider(config, pick.target);
  let targetRoute: ReturnType<typeof denial.route>;
  let bindingUnavailable = false;
  try { targetRoute = denial.route(pick.target.provider, pick.target.model); }
  catch (error) {
    if (!(error instanceof ComboCodexAccountBindingUnavailableError)) throw error;
    targetRoute = null;
    bindingUnavailable = true;
  }
  const dispatchScope = currentAdmissionScope();
  const scopeAllowed = targetRoute !== null && routeAllowedByScope(dispatchScope, targetRoute);
  let paidSource: RouteResult | undefined;
  if (targetRoute === null || !scopeAllowed || !maySpendOnTarget(pick.target, targetRoute)
    || !subscriptionAllowed(pick.target, targetRoute, source => { paidSource = source; })) {
    if (scopeAllowed && combo.quotaOnlyFallback) return { kind: "return" as const, response: comboMeteredConsentRefused() };
    if (!scopeAllowed && targetRoute !== null) scopeRefusals.push(new AdmissionModelDeniedError(clientModelLabel, targetRoute, dispatchScope));
    const nextPick = combo.quotaOnlyFallback && !bindingUnavailable ? null : await pickWithWait({
      exclude: pick.attempted, eligible: targetEligible, allowCooldownReprobe: false,
      cooldownReprobeTargets: Object.entries(pick.cooldownReprobeTargets ?? {}),
    });
    if (options.abortSignal?.aborted) return { kind: "return" as const, response: clientCancelledResponse() };
    if (!nextPick) {
      if (!scopeAllowed && targetRoute !== null) return { kind: "return" as const, response: admissionModelDeniedResponse(projectAdmissionModelDeniedLog(earliestReopeningRefusal(scopeRefusals), logCtx)) };
      if (exhaustion.lastFailure) return { kind: "return" as const, response: exhaustion.exhaustedFailure() };
      return { kind: "return" as const, response: denial.response(comboMembers) ?? comboUnavailable(comboId) };
    }
    if (firstComboTarget) mutable.primaryHopRecheck = true;
    return { kind: "skip" as const, nextPick };
  }
  const guardHopAndCommit = (targetRoute: RouteResult, paidSource: RouteResult | undefined): Response | undefined => {
    if (admittedJevFallback && firstComboTarget) jevFallback.setSelectedModel(targetRoute.modelId);
    if (firstComboTarget) {
      const hop = jevFallback.checkFirstPaidHop(requestedModel, paidSource, targetRoute, mutable.pendingHopCommit);
      if (!hop.ok) return hop.response;
      mutable.pendingHopCommit = hop.commit;
    }
    if (preservedModel !== undefined && targetRoute.modelId !== preservedModel) {
      if (exhaustion.lastFailedChildLog) adoptFailedChildLog(exhaustion.lastFailedChildLog);
      return comboModelChangeRefused();
    }
    if (firstComboTarget && mutable.primaryHopRecheck) {
      mutable.primaryHopRecheck = false;
      const refusal = checkProactivePrimaryHop(pick.target, Date.now());
      if (refusal) return refusal;
    }
    if (firstComboTarget && options.mainHardLockFallbackOverride) {
      const hop = guardFallbackHop(config, {
        site: "combo", route: `combo/${comboId}`, aliases: [requestedModel],
        from: { provider: OPENAI_CODEX_PROVIDER_ID, model: options.mainHardLockFallbackOverride.sourceModel },
        to: { provider: targetRoute.providerName, model: targetRoute.modelId }, trigger: "hard_lock", admission: options.admission,
      });
      if (!hop.ok) return hop.response;
      const declaredCommit = mutable.pendingHopCommit;
      mutable.pendingHopCommit = declaredCommit ? () => { declaredCommit(); hop.commit(); } : hop.commit;
    }
    if (!firstComboTarget && exhaustion.lastFailure && exhaustion.lastFailedTarget) {
      const hop = guardFallbackHop(config, {
        site: "combo", route: `combo/${comboId}`, aliases: [requestedModel],
        from: exhaustion.lastFailedTarget, to: { provider: targetRoute.providerName, model: targetRoute.modelId },
        trigger: combo.quotaOnlyFallback || (admittedJevFallback && !jevFallback.paidRetryBlocked)
          ? "quota_exhausted" : fallbackTriggerForStatus(exhaustion.lastFailure.status, exhaustion.lastFailureText),
        admission: options.admission, failureStatus: exhaustion.lastFailure.status, retryAfter: exhaustion.lastFailedRetryAfter ?? null,
      });
      if (!hop.ok) {
        if (exhaustion.lastFailedChildLog) adoptFailedChildLog(exhaustion.lastFailedChildLog);
        return hop.response;
      }
      mutable.pendingHopCommit = hop.commit;
    }
    return undefined;
  };
  const hopRefusal = guardHopAndCommit(targetRoute, paidSource);
  if (hopRefusal) return { kind: "return" as const, response: hopRefusal };
  logCtx.spendPoolId = targetRoute.providerName;
  const spendProvider = resolveWireProtocolOverride(targetRoute.providerName, targetRoute.modelId, targetRoute.provider, options.inboundWire ?? "responses", targetRoute.staticPolicy);
  const outputBudget = effectiveOutputBudget(spendProvider, callerBudget, options.inboundWire === "anthropic" || options.inboundWire === "chat");
  if (outputBudget !== callerBudget && typeof outputBudget === "number" && outputBudget > 0) logCtx.spendOutputCeilingTokens = Math.trunc(outputBudget);
  else if (callerOutputCeilingTokens === undefined) delete logCtx.spendOutputCeilingTokens;
  else logCtx.spendOutputCeilingTokens = callerOutputCeilingTokens;
  const targetSendBudget = comboSendScope ? comboTargetSendBudget(comboSendScope, combo.targets.length - 1 - exhaustion.comboTargetsDispatched) : options.sendBudget;
  const hopDecision = comboSendScope?.reserveDispatch({ sendClass: firstComboTarget ? "initial" : "combo-failover", targetKey: `${pick.target.provider}/${pick.target.model}`, countedExternally: true });
  if (hopDecision && !hopDecision.allowed && firstComboTarget) return { kind: "return" as const, response: formatErrorResponse(429, SEND_BUDGET_EXHAUSTED_CODE, "request send budget exhausted before combo dispatch") };
  if (hopDecision && !hopDecision.allowed) return { kind: "return" as const, response: exhaustion.exhaustedFailure() };
  mutable.pendingHopCommit?.();
  mutable.pendingHopCommit = undefined;
  return {
    kind: "admitted" as const,
    firstComboTarget,
    targetResolvedProvider,
    targetRoute,
    dispatchScope,
    targetSendBudget,
    hopDecision,
    initialSend: hopDecision?.allowed ? { permit: hopDecision.permit, producerOwned: false } : undefined,
  };
}

function buildComboChildRequest(args: { admitted: ComboAdmittedState; pick: ComboPick; targetRoute: RouteResult; turnEffort: ComboTurnEffort | undefined; jevEffortApplies: boolean }): Request {
  const { admitted, pick, targetRoute, turnEffort, jevEffortApplies } = args;
  const { req, body, combo, options } = admitted;
  const targetReasoningEfforts = supportedLadderFor({ provider: targetRoute.provider, modelId: targetRoute.modelId });
  const childInput = options.droidDefaultEffort && isPlainObject(body) ? { ...body } : body;
  applyDroidResponsesReasoningDefault(childInput, options.droidDefaultEffort, { provider: targetRoute.provider, modelId: targetRoute.modelId });
  const childBody = concreteComboRequestBody(
    childInput, pick.target, jevEffortApplies ? turnEffort!.effort : combo.defaultEffort,
    jevEffortApplies && turnEffort!.effort === null ? [] : targetReasoningEfforts, combo.reasoningEffortMode,
    jevEffortApplies ? (turnEffort!.effort === null ? "fallback" : "force") : combo.defaultEffortMode,
  );
  if (comboAdvertisesEffortUnion(combo.capabilityPolicy, combo.reasoningEffortMode)) clampComboCallerEffort(childBody, targetReasoningEfforts, pick.target);
  if (turnEffort && jevEffortApplies) {
    delete childBody.service_tier;
    if (turnEffort.effort !== null) {
      const preserved = childBody.reasoning && typeof childBody.reasoning === "object" && !Array.isArray(childBody.reasoning) ? childBody.reasoning as Record<string, unknown> : {};
      childBody.reasoning = { ...preserved, effort: turnEffort.effort };
      delete childBody.reasoning_effort; delete childBody.thinking_budget; delete childBody.thinking;
    }
  }
  const childRequest = new Request(req.url, { method: req.method, headers: buildComboChildHeaders(req.headers), body: JSON.stringify(childBody) });
  linkRequestSessionLane(req, markInternalRequestBody(childRequest));
  return childRequest;
}

function buildComboChildCallbackGate(args: {
  admitted: ComboAdmittedState; pick: ComboPick; targetRoute: RouteResult; childLog: RequestLogContext;
  childRoute: { route?: RouteResult; identity?: string }; childDestinationMoved: () => boolean;
  isHostedWebSearchStream: () => boolean; settleServingSuccess: () => void; turnEffort: ComboTurnEffort | undefined;
  jevEffortApplies: boolean; initialJevDecision: JevDecision | undefined; failedPinEffortDecision: JevDecision | undefined;
}) {
  const { admitted, pick, targetRoute, childLog, childRoute, childDestinationMoved, isHostedWebSearchStream, settleServingSuccess, turnEffort, jevEffortApplies, initialJevDecision, failedPinEffortDecision } = args;
  const { comboId, combo, config, logCtx, options, toolLoopLane, jevPin } = admitted;
  const completedTarget = { provider: pick.target.provider, model: pick.target.model };
  return createChildPassthroughCallbackGate({
    ...options,
    onResponseComplete: model => {
      if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
      if (isHostedWebSearchStream()) settleServingSuccess();
      const currentCombo = getCombo(config, comboId);
      const provider = resolveComboTargetProvider(config, completedTarget).provider;
      if (!options.compactionRoutingOverride && !options.mainHardLockFallbackOverride && provider && provider.disabled !== true
        && currentCombo?.targets.some(target => targetKey(target) === targetKey(completedTarget))) {
        const childMoved = childDestinationMoved();
        const servedRouteIdentity = childMoved ? childRoute.identity : comboToolLoopRouteIdentity(targetRoute);
        rememberComboForLane(toolLoopLane, comboId, completedTarget, model, pick.writerGeneration, jevEffortApplies ? turnEffort : undefined, combo.quotaOnlyFallback ? servedRouteIdentity : undefined, childMoved ? childRoute.route?.modelId : targetRoute.modelId);
        jevPin?.complete(targetKey(completedTarget), failedPinEffortDecision ? undefined : initialJevDecision, pick.writerGeneration);
      }
      options.onResponseComplete?.(model);
    },
    onNativePassthroughTerminal: status => {
      if (childLog.terminalHttpStatus !== undefined) logCtx.terminalHttpStatus = childLog.terminalHttpStatus;
      if (childLog.terminalIncompleteReason !== undefined) logCtx.terminalIncompleteReason = childLog.terminalIncompleteReason;
      if (childLog.committedIncompleteReason !== undefined) logCtx.committedIncompleteReason = childLog.committedIncompleteReason;
      if (childLog.terminalErrorCode !== undefined) logCtx.terminalErrorCode = childLog.terminalErrorCode;
      if (childLog.observedTerminalStatus !== undefined) logCtx.observedTerminalStatus = childLog.observedTerminalStatus;
      if (childLog.upstreamError !== undefined) logCtx.upstreamError = childLog.upstreamError;
      if (childLog.usage !== undefined) { logCtx.usage = childLog.usage; logCtx.usageWireParsed = childLog.usageWireParsed; }
      if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
      if (status === "failed") jevPin?.forget();
      else settleServingSuccess();
      options.onNativePassthroughTerminal?.(status);
    },
  });
}

export function prepareComboChildAttempt(args: {
  admitted: ComboAdmittedState;
  pick: ComboPick;
  firstComboTarget: boolean;
  targetResolvedProvider: ComboResolvedTargetProvider;
  targetRoute: RouteResult;
  targetSendBudget: ComboAdmittedState["options"]["sendBudget"];
  jevDecision?: JevDecision;
  failedPinEffortDecision?: JevDecision;
  toolLoopTurnEffort?: ComboTurnEffort;
  originalRequestedEffort?: string;
}) {
  const { admitted, pick, firstComboTarget, targetResolvedProvider, targetRoute, targetSendBudget, jevDecision, failedPinEffortDecision, toolLoopTurnEffort, originalRequestedEffort } = args;
  const { comboId, combo, liveConfig, selectionConfig, logCtx, options, clientModelLabel, currentAdmissionScope, admittedKeyListed, keyListedAtAdmission, protocolLanes, jevFallback, targetEligible, toolLoopPin, pinnedRouteIdentity, jevPin, preservedModel } = admitted;
  const targetOutputCeiling = resolveOutputCeiling(targetRoute.provider, targetRoute.providerName, targetRoute.modelId);
  const childLog: RequestLogContext = {
    model: pick.target.model, provider: pick.target.provider, comboTarget: pick.target,
    comboWriterGeneration: pick.writerGeneration, comboTargetOutputCeiling: targetOutputCeiling, comboQuotaOnlyFallback: combo.quotaOnlyFallback,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId, conversationIdIsHermesFallback: logCtx.conversationIdIsHermesFallback } : {}),
    ...(logCtx.affinityLane ? { affinityLane: logCtx.affinityLane } : {}),
    ...(logCtx.surface ? { surface: logCtx.surface } : {}),
  };
  bindLinkTurnChild(logCtx, childLog);
  const initialJevDecision = firstComboTarget ? jevDecision : undefined;
  const turnEffort: ComboTurnEffort | undefined = initialJevDecision ?? (firstComboTarget ? toolLoopTurnEffort : undefined);
  const jevEffortApplies = turnEffort !== undefined && combo.jevEffortMode !== "client";
  const childRequest = buildComboChildRequest({ admitted, pick, targetRoute, turnEffort, jevEffortApplies });
  const started = Date.now();
  const attempt = beginRequestAttempt(
    (logCtx.attempts?.length ?? 0) + 1,
    targetResolvedProvider.namespaced ? targetResolvedProvider.providerName : pick.target.provider,
    targetRoute.modelId, targetResolvedProvider.provider?.adapter ?? targetRoute.provider.adapter,
  );
  childLog.activeAttempt = attempt;
  if (originalRequestedEffort !== undefined) { childLog.requestedEffort = originalRequestedEffort; recordAttemptRequestedEffort(childLog); }
  childLog.activeAttemptStartedAt = started;
  childLog.attempts = logCtx.attempts ??= [];
  childLog.attempts.push(attempt);
  const segmentStartedAt = (): number => childLog.activeAttemptStartedAt ?? started;
  let attemptRetained = false;
  const retainCancelledAttempt = (): void => {
    if (attemptRetained) return;
    sealRequestAttemptIdentity(attempt, childLog.provider, childLog.providerAdapter ?? attempt.adapter, childLog.accountLogLabel);
    finishRequestAttempt(attempt, 499, Date.now() - segmentStartedAt(), childLog.usage);
    attemptRetained = true;
  };
  let childCommitted = false, childUsageBound = false, hostedWebSearchStream = false, comboSuccessSettled = false;
  const forwardChildUsage = (): void => {
    if (!childCommitted || !childUsageBound) return;
    logCtx.usageFromBridge = true;
    if (childLog.usage) logCtx.usage = childLog.usage;
    if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
  };
  const settleServingSuccess = (): void => {
    if (comboSuccessSettled) return;
    comboSuccessSettled = true;
    noteComboSuccess(comboId, combo, pick.target, pick.writerGeneration);
    settleComboReprobeSuccess(pick);
  };
  const childRoute: { route?: RouteResult; identity?: string } = {};
  const childDestinationMoved = (): boolean => childRoute.route !== undefined
    && (childRoute.route.providerName !== targetRoute.providerName || childRoute.route.modelId !== targetRoute.modelId || childRoute.route.codexAccountId !== targetRoute.codexAccountId);
  const callbackGate = buildComboChildCallbackGate({
    admitted, pick, targetRoute, childLog, childRoute, childDestinationMoved,
    isHostedWebSearchStream: () => hostedWebSearchStream, settleServingSuccess, turnEffort, jevEffortApplies, initialJevDecision, failedPinEffortDecision,
  });
  let nativeChild: ReturnType<NonNullable<typeof protocolLanes>["nativeChild"]>;
  const planDispatch = () => {
    const remainingTargets = combo.strategy === "jev"
      ? combo.targets.filter(target => !pick.attempted.includes(targetKey(target)))
      : combo.targets.slice(pick.targetIndex + 1);
    const deferCodexResetDerivedCooldown = (combo.strategy === "failover" || combo.strategy === "jev")
      && remainingTargets.some(target => target.provider === pick.target.provider && targetEligible(target) && !isComboTargetInCooldown(comboId, target));
    const comboSpeedTiers = targetSpeedTiersForCombo(combo.targets, pick.target, targetRoute.credentialDomainRewrite);
    nativeChild = protocolLanes?.nativeChild(pick.target, targetRoute, targetSendBudget, turnEffort, jevEffortApplies, comboSpeedTiers, combo.jevQuotaPacing === true);
    const pinnedSend = pinnedRouteIdentity !== undefined && pick === toolLoopPin;
    const pinnedRouteChanged = (): boolean => comboToolLoopRouteIdentity(targetRoute) !== pinnedRouteIdentity
      || childDestinationMoved() || !comboStillHasTarget(liveConfig, comboId, pick.target) || !pinnedRouteStillResolves(selectionConfig, targetKey(pick.target), pinnedRouteIdentity);
    const sendRefusal = (): Response | undefined => {
      if ((keyListedAtAdmission && !admittedKeyListed()) || !routeAllowedByScope(currentAdmissionScope(), targetRoute)) {
        return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(clientModelLabel, targetRoute, currentAdmissionScope()), logCtx));
      }
      const jevSendRefusal = jevFallback.sendRefusal(pick.target, nativeChild?.route ?? childRoute.route ?? targetRoute, admitted.requestedModel, () => comboUnavailable(comboId));
      if (jevSendRefusal) return jevSendRefusal;
      if (pinnedSend && pinnedRouteChanged()) return toolLoopTargetUnavailableResponse();
      if (preservedModel !== undefined && childRoute.route !== undefined && childRoute.route.modelId !== preservedModel) return comboModelChangeRefused();
      const consent = jevFallback.sendConsentRefusal(pick.target, targetRoute, childRoute.route);
      if (consent || !nativeChild) return consent;
      const hold = providerReservationScope(liveConfig, nativeChild.route.providerName, options.turnAdmissionLease);
      if (hold) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(clientModelLabel, nativeChild.route, hold), logCtx));
    };
    return { deferCodexResetDerivedCooldown, comboSpeedTiers, nativeChild, sendRefusal };
  };
  const onFirstOutput = () => {
    if (!sealedCredentialRefusals.has(attempt) && attempt.firstOutputMs === undefined) attempt.firstOutputMs = Math.max(0, Date.now() - segmentStartedAt());
    options.onFirstOutput?.();
  };
  const handleAttemptException = (error: unknown, discardGate = true): Response => {
    if (discardGate) callbackGate.discard();
    if (options.abortSignal?.aborted) { retainCancelledAttempt(); return clientCancelledResponse(); }
    jevPin?.forget();
    finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), childLog.usage);
    throw error;
  };
  return {
    childLog, childRequest, started, attempt, targetOutputCeiling, turnEffort, jevEffortApplies,
    segmentStartedAt, retainCancelledAttempt, setAttemptRetained: () => { attemptRetained = true; },
    markCommitted: () => { childCommitted = true; forwardChildUsage(); },
    markBridgeUsageBound: () => { childUsageBound = true; forwardChildUsage(); },
    isCommitted: () => childCommitted,
    markHostedWebSearchStream: () => { hostedWebSearchStream = true; },
    isHostedWebSearchStream: () => hostedWebSearchStream,
    settleServingSuccess, childRoute, childDestinationMoved, callbackGate,
    get nativeChild() { return nativeChild; },
    planDispatch, onFirstOutput, handleAttemptException,
  };
}

export type PreparedComboChildAttempt = ReturnType<typeof prepareComboChildAttempt>;
