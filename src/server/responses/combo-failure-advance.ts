import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { checkToolLoopQuotaSwitchToAgy } from "../../task-delegation-combo/combo-agy-delegation";
import { isCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";
import type { CodexAuthContext } from "../../codex/auth-context";
import { isDefiniteContextOverflow, type CodexAccountModelRefusal } from "../../combos/failover";
import { comboLogLabel, comboTargetLogLabel } from "../../combos/resolve";
import { advanceComboAfterFailure, comboFailureCooldownScope, comboFailureDecision, isComboTargetInCooldown, releaseUnusedComboReprobe, targetKey, type ComboPick } from "../../combos";
import { carryProxyErrorContext, hasProxyErrorMessage, isPausedTurn, isProxyQuotaExhaustion, markProxyError, rememberPausedTurn } from "../../lib/client-error-body";
import { classifyUpstreamCondition } from "../../lib/upstream-condition";
import { isReplayRefusalCode, settleOperatorReplacement, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../../lib/upstream-retry";
import { poolAccountProviderLabel } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isCanonicalOpenRouterTarget } from "../../providers/openrouter-routing";
import { isXaiPrivacyModeRefusal } from "../../providers/xai-privacy-mode";
import type { RouteResult } from "../../router";
import { clientWireOf } from "../inference/client-wire";
import { isEagerRelaySseResponse, isNativePassthroughSseResponse, markEagerRelaySseResponse, markNativePassthroughSseResponse } from "../relay";
import { finishRequestAttempt, sealRequestAttemptIdentity } from "../request-log";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import { carryLocalFailureState, recordSyntheticReplayRefusal, upstreamErrorIsLocal } from "../request-log-failure-detail";
import { unservableComboImageResponse, warnComboImageOmission, type ComboAdmittedState } from "./combo-admission";
import type { ComboExhaustionState, ComboResolvedTargetProvider, PreparedComboChildAttempt } from "./combo-child-attempt";
import { requiredToolContractOf } from "./combo-required-tool-contract";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import { routeAdmittedComboTarget, withComboTargetBinding } from "./combo-target-binding";
import { lateAttributionLimitResponse } from "./context-overflow";
import { comboAccountExhaustionCanAdvance, confirmedComboExhaustion, consumeComboFailure, cooledGenericOAuthAccountLabel, cooledPoolAccountLabel, creditRefusedAnthropicAccountLabel, dispatchedComboQuotaBinding, isAnthropicPoolLocalRefusal, isDisabledProviderFailure, isLateAttributionRefusal, rememberPinnedComboExhaustion } from "./core-combo-failure";
import { clientCancelledResponse, comboMeteredConsentRefused, targetIncompatibleResponse } from "./core-errors";
import { runTurnAdapterSseResponses } from "./core-lifetime";
import type { ConsumedComboFailure } from "./core-options";
import { forcedToolChoiceRefusalModel, isComboVisionDescriptionRefusal, isMandatoryToolChoiceRefusal, isPolicyCandidateRefusal, isPoolPlacementRefusal } from "./policy-request-scope";

export async function preflightAndCommitComboChild(args: {
  admitted: ComboAdmittedState;
  pick: ComboPick;
  child: PreparedComboChildAttempt;
  response: Response;
  resolvedAuth?: CodexAuthContext;
  terminalRecorder?: (status: ResponsesTerminalStatus, httpStatusOverride?: number) => void;
}) {
  const { admitted, pick, child, resolvedAuth, terminalRecorder } = args;
  const { rawBody, comboId, logCtx, options, responseModel } = admitted;
  let response = args.response;
  let preflightModelRefusal: CodexAccountModelRefusal | undefined;
  if (response.ok && !runTurnAdapterSseResponses.has(response) && clientWireOf(response) === undefined) {
    const nativePassthrough = isNativePassthroughSseResponse(response);
    const eagerRelay = isEagerRelaySseResponse(response);
    let preflight;
    try {
      preflight = await preflightComboStreamResponse(response, child.childLog, undefined, {
        signal: options.abortSignal,
        requiredToolPrelude: child.childLog.providerAdapter === "openai-responses" && requiredToolContractOf(rawBody) !== undefined,
        degeneratePrelude: true,
      });
    } catch (error) {
      return { kind: "return" as const, response: child.handleAttemptException(error) };
    }
    if (preflight.kind === "failed") {
      child.callbackGate.discard();
      terminalRecorder?.("failed", preflight.response.status);
      response = preflight.response;
      preflightModelRefusal = preflight.codexModelRefusal;
    } else {
      response = preflight.response;
      if (nativePassthrough) markNativePassthroughSseResponse(response);
      if (eagerRelay) markEagerRelaySseResponse(response);
    }
  }
  if (options.abortSignal?.aborted) {
    child.callbackGate.discard();
    await response.body?.cancel().catch(() => undefined);
    child.retainCancelledAttempt();
    return { kind: "return" as const, response: clientCancelledResponse() };
  }
  if (!response.ok) return { kind: "failed" as const, response, preflightModelRefusal };
  sealRequestAttemptIdentity(child.attempt, child.childLog.provider, child.childLog.providerAdapter ?? child.attempt.adapter, child.childLog.accountLogLabel);
  child.setAttemptRetained();
  if (!isNativePassthroughSseResponse(response) && !child.isHostedWebSearchStream()) child.settleServingSuccess();
  carryProxyErrorContext(child.childLog, logCtx);
  const servingWireModel = child.childLog.wireModel ?? child.childLog.model;
  Object.assign(logCtx, child.childLog, {
    client: logCtx.client, requestedModel: responseModel, requestedAlias: logCtx.requestedAlias, model: responseModel,
    provider: "combo", comboId, comboTarget: pick.target, comboWriterGeneration: pick.writerGeneration,
    comboTargetOutputCeiling: child.targetOutputCeiling, routeDecision: logCtx.routeDecision, attempts: logCtx.attempts,
    activeAttempt: child.attempt, activeAttemptStartedAt: child.segmentStartedAt(),
    wireModel: servingWireModel && servingWireModel !== responseModel ? servingWireModel : undefined,
    resolvedModel: child.childLog.resolvedModel ?? child.childLog.model,
  });
  carryLocalFailureState(child.childLog, logCtx);
  options.onCodexAuthContextResolved?.(resolvedAuth);
  options.setTerminalOutcomeRecorder?.((status, httpStatusOverride) => {
    if (isPausedTurn(child.childLog)) rememberPausedTurn(logCtx);
    if (status !== "failed" && !child.isHostedWebSearchStream()) child.settleServingSuccess();
    terminalRecorder?.(status, httpStatusOverride);
  });
  if (options.protocolSource?.inbound === "messages") options.protocolSource.onChildCommitted?.(child.childLog, clientWireOf(response) === "messages");
  child.callbackGate.commit();
  child.markCommitted();
  return { kind: "return" as const, response };
}

async function resolvePostExhaustionComboPick(args: {
  admitted: ComboAdmittedState;
  exhaustion: ComboExhaustionState;
  child: PreparedComboChildAttempt;
  attemptedTargets: string[];
  carriedReprobe: ComboPick["cooldownReprobeTargets"];
  failureNow: number;
  visionDescriptionRefused: boolean;
}): Promise<{ kind: "next"; pick: ComboPick | null } | { kind: "return"; response: Response }> {
  const { admitted, exhaustion, child, attemptedTargets, carriedReprobe, failureNow, visionDescriptionRefused } = args;
  const { combo, options, visionRejectedTargets, useImageDegradation, recoveryEligible, onlyReplayIncompatibleTargetsRemain, unreadableEncryptedAgentTask, recoverUnreadableEncryptedTask, pickWithWait, adoptFailedChildLog, mutable } = admitted;
  if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
  if (mutable.blockedByConsent) { adoptFailedChildLog(child.childLog); return { kind: "return", response: comboMeteredConsentRefused() }; }
  if (onlyReplayIncompatibleTargetsRemain(attemptedTargets)) {
    if (exhaustion.contextFailure || exhaustion.xaiPrivacyFailure) return { kind: "return", response: exhaustion.exhaustedFailure() };
    adoptFailedChildLog(child.childLog);
    return { kind: "return", response: targetIncompatibleResponse() };
  }
  if (unreadableEncryptedAgentTask && !mutable.comboPayloadReadable) {
    const recoveredTarget = await pickWithWait({
      exclude: attemptedTargets, eligible: recoveryEligible,
      cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined, now: failureNow,
    });
    if (recoveredTarget && await recoverUnreadableEncryptedTask()) return { kind: "next", pick: recoveredTarget };
  }
  if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
  if (visionRejectedTargets.size > 0 && !mutable.omittingImages) {
    let visionPick: ComboPick | null = null;
    if (combo.onUnservable !== "reject") {
      visionPick = await pickWithWait({
        exclude: attemptedTargets.filter(key => !visionRejectedTargets.has(key)),
        eligible: useImageDegradation,
        cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
      });
      if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
      if (visionPick) { mutable.omittingImages = true; warnComboImageOmission(); }
    }
    if (!visionPick && visionDescriptionRefused) return { kind: "return", response: unservableComboImageResponse() };
    return { kind: "next", pick: visionPick };
  }
  return { kind: "next", pick: null };
}

function recordFailureAndComputeNextPick(args: {
  admitted: ComboAdmittedState;
  exhaustion: ComboExhaustionState;
  pick: ComboPick;
  targetResolvedProvider: ComboResolvedTargetProvider;
  targetRoute: RouteResult;
  failedRoute: RouteResult;
  child: PreparedComboChildAttempt;
  failure: ConsumedComboFailure;
  resolvedAuth?: CodexAuthContext;
  localDeadline: boolean;
  locallyConfirmedExhaustion: boolean;
  budgetRefusal: boolean;
  confirmedExhaustion: boolean;
  exhaustionOnly: boolean;
  failureNow: number;
}): { stopped?: Response; nextPick: ComboPick | null; failedTargetCooled: boolean } {
  const { admitted, exhaustion, pick, targetResolvedProvider, targetRoute, failedRoute, child, failure, resolvedAuth, localDeadline, locallyConfirmedExhaustion, budgetRefusal, confirmedExhaustion, exhaustionOnly, failureNow } = args;
  const { comboId, combo, config, selectionConfig, jevFallback, targetEligible, quotaExhausted, adoptFailedChildLog } = admitted;
  const xaiPrivacyRefusal = isXaiPrivacyModeRefusal(failure.response);
  if (xaiPrivacyRefusal) exhaustion.xaiPrivacyFailure = { response: failure.response, childLog: child.childLog };
  if (!exhaustion.contextFailure && failure.response.status === 400 && isDefiniteContextOverflow(400, failure.classificationText)) {
    exhaustion.contextFailure = {
      childLog: child.childLog,
      response: formatErrorResponse(400, "invalid_request_error", failure.upstreamMessage ?? failure.classificationText, { code: "context_length_exceeded", classified: true }),
    };
  }
  if (failure.upstreamCode === "zero_output_token_limit") {
    exhaustion.zeroOutputLimitFailure = { childLog: child.childLog, usage: failure.usage ?? child.childLog.usage };
  }
  const failureReason = localDeadline ? undefined : classifyUpstreamCondition({
    status: failure.response.status, code: failure.upstreamCode, type: failure.upstreamType, message: failure.upstreamMessage,
  });
  console.warn(`[combo] ${comboLogLabel(config, comboId)}: ${comboTargetLogLabel(config, comboId, pick.target)} failed with ${failure.response.status} after ${Date.now() - child.started}ms${failureReason ? `: ${failureReason}` : ""}`);
  const failureCooldownScope = localDeadline || xaiPrivacyRefusal || isPolicyCandidateRefusal(failure.response) ? "none" : comboFailureCooldownScope(failure.response.status, failure.classificationText, {
    code: failure.upstreamCode, malformedResponseFormat: failure.malformedResponseFormat, openRouterOpaque400: failure.openRouterOpaque400,
    unofferedToolCallRefusal: failure.unofferedToolCallRefusal, undeclaredToolCallRefusal: failure.undeclaredToolCallRefusal,
    providerModerationRefusal: failure.providerModerationRefusal, openRouterWeightExceedsBudget: budgetRefusal || undefined,
    budgetVerdictAuthoritative: failure.upstreamCompleteMessage !== undefined,
  });
  const failedTargetKey = targetKey(pick.target);
  let failedTargetCooldownRecorded = false;
  const failureProviderName = targetResolvedProvider.namespaced ? targetResolvedProvider.providerName : pick.target.provider;
  const poolAccountLabel = poolAccountProviderLabel(child.childLog.provider, failureProviderName)
    ?? (child.childLog.accountLogLabel === "main" ? `${failureProviderName}-main` : undefined);
  const failedAccount = failure.response.status === 400 || failure.response.status === 402
    ? creditRefusedAnthropicAccountLabel(config, failureProviderName, pick.target.model, poolAccountLabel, failure.classificationText, failure.upstreamCode, failure.response)
    : cooledPoolAccountLabel(config, failureProviderName, pick.target.model, poolAccountLabel)
    ?? (failure.response.status === 429 && failureCooldownScope === "target"
      ? cooledGenericOAuthAccountLabel(config, failureProviderName, pick.target.model, child.childLog.accountLogLabel, failure.retryAfter, confirmedComboExhaustion(failure, { openRouterBudgetAllowed: isCanonicalOpenRouterTarget(failedRoute.provider.baseUrl) }))
      : undefined);
  if (combo.quotaOnlyFallback && !comboAccountExhaustionCanAdvance(config, failedRoute, failure.response, child.childLog.accountLogLabel, failureNow, resolvedAuth, budgetRefusal)) {
    adoptFailedChildLog(child.childLog);
    return { stopped: exhaustion.lastFailure!, nextPick: null, failedTargetCooled: false };
  }
  const poolLocalRefusal = isAnthropicPoolLocalRefusal(config, failureProviderName, failure.response.status, failedAccount, failureNow);
  const codexLocalRefusal = isCodexAccountCooldownResponse(failure.response);
  const nextPick = advanceComboAfterFailure(selectionConfig, pick, {
    quotaExhausted,
    retryAfter: poolLocalRefusal || codexLocalRefusal ? undefined : failure.retryAfter,
    resetAt: codexLocalRefusal ? undefined : failure.resetAt,
    cooldownMs: combo.cooldownMs, now: failureNow,
    recordFailure: !localDeadline && !(combo.quotaOnlyFallback && locallyConfirmedExhaustion),
    cooldownScope: failureCooldownScope, eligible: targetEligible,
    exhaustionRecoveryEligible: target => jevFallback.recoveryAllowed(target),
    status: failure.response.status, code: failure.upstreamCode, message: failure.classificationText,
    quotaBinding: confirmedExhaustion && !poolLocalRefusal && !codexLocalRefusal && !child.childDestinationMoved()
      ? dispatchedComboQuotaBinding(pick, targetRoute) : undefined,
    failedAccount, exhaustionOnly,
    onCooldownRecorded: target => { failedTargetCooldownRecorded ||= targetKey(target) === failedTargetKey; },
  });
  const failedTargetCooled = failureCooldownScope !== "none" && failedTargetCooldownRecorded && isComboTargetInCooldown(comboId, pick.target, failureNow);
  return { nextPick, failedTargetCooled };
}

function recordChildFailureTelemetry(args: {
  admitted: ComboAdmittedState;
  exhaustion: ComboExhaustionState;
  pick: ComboPick;
  reprobeReservation: ComboPick["cooldownReprobeTargets"];
  targetRoute: RouteResult;
  child: PreparedComboChildAttempt;
  failure: ConsumedComboFailure;
}) {
  const { admitted, exhaustion, pick, reprobeReservation, targetRoute, child, failure } = args;
  const { comboId, logCtx, options, visionRejectedTargets, jevPin, mutable } = admitted;
  sealRequestAttemptIdentity(child.attempt, child.childLog.provider, child.childLog.providerAdapter ?? child.attempt.adapter, child.childLog.accountLogLabel);
  finishRequestAttempt(child.attempt, failure.response.status, Date.now() - child.segmentStartedAt(), failure.usage ?? child.childLog.usage);
  if (failure.nonReplayable && options.protocolSource?.inbound === "messages") options.protocolSource.onChildFailed?.(child.childLog, child.nativeChild !== undefined);
  const visionDescriptionRefused = isComboVisionDescriptionRefusal(failure.response);
  if (visionDescriptionRefused) visionRejectedTargets.add(targetKey(pick.target));
  const replayRefusal = recordSyntheticReplayRefusal(child.childLog, failure.response);
  if (replayRefusal) {
    child.childLog.errorCode = isReplayRefusalCode(failure.upstreamCode) ? failure.upstreamCode : UPSTREAM_RESET_REPLAY_REFUSED_CODE;
    if (!sealedCredentialRefusals.has(child.attempt)) child.attempt.errorCode = child.childLog.errorCode;
  }
  if (failure.upstreamCode === "input_admission_refused" && child.attempt.sendCount === 0) {
    child.attempt.errorCode = failure.upstreamCode;
    exhaustion.localAdmissionRefusals?.push(failure.upstreamMessage ?? "");
  } else {
    exhaustion.localAdmissionRefusals = undefined;
  }
  child.setAttemptRetained();
  exhaustion.lastFailure = failure.response;
  exhaustion.lastFailureText = failure.classificationText;
  exhaustion.toolChoiceRefusalsOnly = (exhaustion.toolChoiceRefusalsOnly ?? true) && isMandatoryToolChoiceRefusal(failure.response);
  mutable.forcedChoiceModel ??= forcedToolChoiceRefusalModel(failure.response);
  const localDeadline = failure.response.status === 504 && upstreamErrorIsLocal(child.childLog);
  if (isDisabledProviderFailure(failure)) {
    if (exhaustion.localRefusalsOnly && (logCtx.attempts ?? [child.attempt]).every(entry => entry.sendCount === 0)) releaseUnusedComboReprobe(comboId, reprobeReservation);
  } else {
    exhaustion.localRefusalsOnly &&= isPolicyCandidateRefusal(failure.response);
    if (!localDeadline) jevPin?.forget();
  }
  const locallyConfirmedExhaustion = isProxyQuotaExhaustion(failure.response);
  const skippedPool = child.attempt.sendCount === 0 && !locallyConfirmedExhaustion && isPoolPlacementRefusal(exhaustion.lastFailure);
  if (!exhaustion.quotaFailure && !replayRefusal && !skippedPool && (exhaustion.lastFailure.status === 429 || exhaustion.lastFailure.status === 402)) {
    exhaustion.quotaFailure = exhaustion.lastFailure;
    exhaustion.quotaFailedChildLog = child.childLog;
  }
  exhaustion.lastFailedChildLog = child.childLog;
  const failedRoute = child.childRoute.route ?? targetRoute;
  child.childLog.comboFailureProvider = failedRoute.providerName;
  child.childLog.comboFailureRoute = child.childLog.requestedAlias ?? `${pick.target.provider}/${pick.target.model}`;
  exhaustion.lastFailedTarget = { provider: failedRoute.providerName, model: failedRoute.modelId };
  exhaustion.lastFailedRetryAfter = failure.retryAfter;
  return { visionDescriptionRefused, replayRefusal, localDeadline, locallyConfirmedExhaustion, skippedPool, failedRoute };
}

export async function advanceComboAfterChildFailure(args: {
  admitted: ComboAdmittedState;
  exhaustion: ComboExhaustionState;
  pick: ComboPick;
  reprobeReservation: ComboPick["cooldownReprobeTargets"];
  targetResolvedProvider: ComboResolvedTargetProvider;
  targetRoute: RouteResult;
  child: PreparedComboChildAttempt;
  response: Response;
  consumedChildFailure?: ConsumedComboFailure;
  preflightModelRefusal?: CodexAccountModelRefusal;
  resolvedAuth?: CodexAuthContext;
}): Promise<{ kind: "next"; pick: ComboPick | null } | { kind: "return"; response: Response }> {
  const { admitted, exhaustion, pick, reprobeReservation, targetResolvedProvider, targetRoute, child, response, consumedChildFailure, preflightModelRefusal, resolvedAuth } = args;
  const { req, rawBody, combo, config, options, admittedBindings, comboSendScope, jevFallback, admittedJevFallback, recoveryEligible, targetEligible, unreadableEncryptedAgentTask, recoverUnreadableEncryptedTask, pickWithWait, toolLoopPin, adoptFailedChildLog, clientOverflowResponse, mutable } = admitted;
  child.callbackGate.discard();
  if (response.status === 499) { child.retainCancelledAttempt(); return { kind: "return", response: clientCancelledResponse() }; }
  let failure: ConsumedComboFailure;
  try {
    failure = consumedChildFailure ?? await consumeComboFailure(response, options.abortSignal, Date.now(), child.childLog);
    if (hasProxyErrorMessage(child.childLog, failure.upstreamMessage ?? "", { type: failure.upstreamType, code: failure.upstreamCode })) markProxyError(failure.response);
    if (preflightModelRefusal !== undefined) failure = { ...failure, codexModelRefusal: preflightModelRefusal };
  } catch (error) {
    return { kind: "return", response: child.handleAttemptException(error, false) };
  }
  if (options.abortSignal?.aborted) { child.retainCancelledAttempt(); return { kind: "return", response: clientCancelledResponse() }; }
  const lateAttributionRefusal = isLateAttributionRefusal(failure);
  if (lateAttributionRefusal) failure = { ...failure, response: lateAttributionLimitResponse() };
  const { visionDescriptionRefused, replayRefusal, localDeadline, locallyConfirmedExhaustion, skippedPool, failedRoute } = recordChildFailureTelemetry({
    admitted, exhaustion, pick, reprobeReservation, targetRoute, child, failure,
  });
  const spentReplacement = !failure.nonReplayable && comboSendScope?.ambiguousResendSpent === true;
  if (spentReplacement) {
    const settled = await settleOperatorReplacement(failure.response, req.signal);
    if (settled !== failure.response) { adoptFailedChildLog(child.childLog); return { kind: "return", response: settled }; }
  }
  const evaluateFailureDecision = () => {
    const budgetRefusal = failure.openRouterWeightExceedsBudget === true && isCanonicalOpenRouterTarget(failedRoute.provider.baseUrl);
    const confirmedExhaustion = (combo.quotaOnlyFallback || admittedJevFallback)
      && confirmedComboExhaustion(failure, { openRouterBudgetAllowed: isCanonicalOpenRouterTarget(failedRoute.provider.baseUrl) });
    const exhaustionOnly = jevFallback.recordFailureOutcome({
      target: pick.target, failedRoute, response: failure.response, accountLogLabel: child.childLog.accountLogLabel,
      resolvedAuth, retryAfter: failure.retryAfter, resetAt: failure.resetAt, confirmedExhaustion,
      childDestinationMoved: child.childDestinationMoved(), budgetRefusal,
    });
    const switchToAgy = toolLoopPin && confirmedExhaustion && !failure.nonReplayable && !spentReplacement
      ? checkToolLoopQuotaSwitchToAgy({ config: admitted.selectionConfig, combo, body: admitted.body, headers: req.headers, eligible: targetEligible })
      : null;
    if (switchToAgy instanceof Response) return switchToAgy;
    mutable.agyToolHandoffOnly ||= switchToAgy === "allow";
    const failureDecision = failure.nonReplayable || spentReplacement || (combo.quotaOnlyFallback && (!confirmedExhaustion || (toolLoopPin && switchToAgy !== "allow")))
      ? "stop"
      : localDeadline || isPolicyCandidateRefusal(failure.response) ? "hop"
      : comboFailureDecision(failure.response.status, failure.classificationText, {
        code: failure.upstreamCode, rootCode: failure.upstreamRootCode, codexModelRefusal: failure.codexModelRefusal,
        verifiedPlanRefusal: failure.verifiedPlanRefusal, malformedResponseFormat: failure.malformedResponseFormat,
        openRouterOpaque400: failure.openRouterOpaque400, unofferedToolCallRefusal: failure.unofferedToolCallRefusal,
        undeclaredToolCallRefusal: failure.undeclaredToolCallRefusal, providerModerationRefusal: failure.providerModerationRefusal,
        providerIntakeRefusal: failure.providerIntakeRefusal, failedAdapter: child.childLog.providerAdapter, confirmedQuotaExhaustion: confirmedExhaustion,
      });
    const rawWantsStream = (rawBody as { stream?: unknown } | null)?.stream === true;
    const classifyOverflow = failure.response.status === 413 && !lateAttributionRefusal
      && (rawWantsStream || (failure.upstreamCode !== "outbound_body_too_large" && failure.upstreamCode !== "translation_buffer_limit"));
    const currentFailure = { response: failure.response, childLog: child.childLog, upstreamCode: failure.upstreamCode, classifiesOverflow: classifyOverflow };
    if (child.attempt.sendCount > 0) exhaustion.lastSentFailure = currentFailure;
    else if (skippedPool && !replayRefusal && failure.response.status === 429) exhaustion.skippedPoolQuota ??= currentFailure;
    exhaustion.exhaustionOwner = skippedPool && exhaustion.lastSentFailure ? exhaustion.lastSentFailure : currentFailure;
    return { budgetRefusal, confirmedExhaustion, exhaustionOnly, failureDecision, classifyOverflow };
  };
  const decision = evaluateFailureDecision();
  if (decision instanceof Response) {
    rememberPinnedComboExhaustion(pick, targetRoute, failure);
    adoptFailedChildLog(child.childLog);
    return { kind: "return", response: decision };
  }
  const { budgetRefusal, confirmedExhaustion, exhaustionOnly, failureDecision, classifyOverflow } = decision;
  const handleStoredPool401Failure = async (): Promise<{ kind: "next"; pick: ComboPick } | { kind: "return"; response: Response }> => {
    if (failureDecision === "hop" && unreadableEncryptedAgentTask && !mutable.comboPayloadReadable) {
      const recoveredTarget = await pickWithWait({
        exclude: pick.attempted,
        eligible: target => {
          if (!recoveryEligible(target)) return false;
          try { const route = routeAdmittedComboTarget(config, admittedBindings, target); return route.codexAccountMode === undefined && !isCanonicalOpenAiForwardProvider(route.provider); }
          catch { return false; }
        },
      });
      if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
      if (recoveredTarget && await recoverUnreadableEncryptedTask()) return { kind: "next", pick: recoveredTarget };
      if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
    }
    adoptFailedChildLog(child.childLog);
    return { kind: "return", response: classifyOverflow && failureDecision === "stop" ? clientOverflowResponse(failure.response) : failure.response };
  };
  if (mutable.storedPool401ReplayDispatched) return handleStoredPool401Failure();
  if (failureDecision === "stop") {
    if (toolLoopPin && confirmedExhaustion && !failure.nonReplayable && !spentReplacement) rememberPinnedComboExhaustion(pick, targetRoute, failure);
    adoptFailedChildLog(child.childLog);
    return { kind: "return", response: classifyOverflow ? clientOverflowResponse(failure.response) : failure.response };
  }
  const failureNow = Date.now();
  const outcome = recordFailureAndComputeNextPick({
    admitted, exhaustion, pick, targetResolvedProvider, targetRoute, failedRoute, child, failure, resolvedAuth,
    localDeadline, locallyConfirmedExhaustion, budgetRefusal, confirmedExhaustion, exhaustionOnly, failureNow,
  });
  if (outcome.stopped) return { kind: "return", response: outcome.stopped };
  const carriedReprobe = pick.cooldownReprobeTargets;
  let nextPick: ComboPick | null = outcome.nextPick ? withComboTargetBinding(admittedBindings, outcome.nextPick) : null;
  if (!nextPick) {
    nextPick = await pickWithWait({
      exclude: pick.attempted, eligible: targetEligible,
      cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined, now: failureNow,
    });
    if (!nextPick && combo.targets.length === 1 && combo.waitForCooldownMs > 0 && exhaustion.comboTargetsDispatched <= 1
      && outcome.failedTargetCooled && !options.abortSignal?.aborted) {
      nextPick = await pickWithWait({
        allowCooldownReprobe: false, cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
        eligible: targetEligible, now: failureNow,
      });
    }
  }
  if (nextPick) return { kind: "next", pick: nextPick };
  return resolvePostExhaustionComboPick({ admitted, exhaustion, child, attemptedTargets: pick.attempted, carriedReprobe, failureNow, visionDescriptionRefused });
}
