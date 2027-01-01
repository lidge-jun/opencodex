import type { ResponsesTerminalStatus } from "../../bridge";
import type { CodexAuthContext } from "../../codex/auth-context";
import { targetKey, type JevDecision } from "../../combos";
import { executeComboAgyDelegation } from "../../task-delegation-combo/combo-agy-delegation";
import { rememberComboForLane } from "./combo-session-recall";
import { comboToolLoopRouteIdentity } from "./combo-tool-loop-pin";
import { isPlainObject } from "../../lib/plain-data";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { isDeclaredReasoningEffort } from "../../reasoning-effort";
import { comboRouteDecisionTrace } from "../../router";
import type { OcxConfig } from "../../types";
import type { AdmissionModelDeniedError } from "../admission-model-scope";
import { finishRequestAttempt, noteAttemptSend, recordAttemptRequestedEffort, type RequestLogContext } from "../request-log";
import { carryLocalFailureState } from "../request-log-failure-detail";
import { prepareComboIngressAndAdmission } from "./combo-admission";
import { admitComboTargetHop, createComboExhaustionState, prepareComboChildAttempt } from "./combo-child-attempt";
import { advanceComboAfterChildFailure, preflightAndCommitComboChild } from "./combo-failure-advance";
import { resolveJevComboSelection } from "./combo-jev-decision";
import { comboRequestedEffortLabel } from "./combo-requested-effort";
export { COMBO_TARGET_BASE_SENDS, comboExecutionBudgetPolicy, comboTargetSendBudget, deriveSendBudgetScope } from "./combo-send-budget-scope";
import { COMBO_TOOL_LOOP_PIN_REASON } from "./combo-tool-loop-pin";
import { dispatchNativeComboChild } from "./core-combo-native";
import { clientCancelledResponse } from "./core-errors";
import type { ConsumedComboFailure, HandleResponsesOptions, ResponsesDispatchers } from "./core-options";
import { JEV_SESSION_PIN_ROUTE_REASON } from "./jev-session-pin";
import { memoryModelRouteReason } from "./memory-models";
import { runWithSendAdmission } from "./send-admission";

type AdmittedComboHop = Extract<Awaited<ReturnType<typeof admitComboTargetHop>>, { kind: "admitted" }>;

async function dispatchComboChildTarget(args: {
  admitted: Exclude<Awaited<ReturnType<typeof prepareComboIngressAndAdmission>>, Response>;
  pick: NonNullable<Exclude<Awaited<ReturnType<typeof prepareComboIngressAndAdmission>>, Response>["initialPick"]>;
  targetRoute: AdmittedComboHop["targetRoute"];
  dispatchScope: AdmittedComboHop["dispatchScope"];
  targetSendBudget: AdmittedComboHop["targetSendBudget"];
  hopDecision: AdmittedComboHop["hopDecision"];
  initialSend: AdmittedComboHop["initialSend"];
  child: ReturnType<typeof prepareComboChildAttempt>;
  originalRequestedEffort?: string;
  requestDispatchers: ResponsesDispatchers;
}): Promise<{
  response: Response;
  sendRefused: boolean;
  resolvedAuth?: CodexAuthContext;
  terminalRecorder?: (status: ResponsesTerminalStatus, httpStatusOverride?: number) => void;
  consumedChildFailure?: ConsumedComboFailure;
}> {
  const { admitted, pick, targetRoute, dispatchScope, targetSendBudget, hopDecision, initialSend, child, originalRequestedEffort, requestDispatchers } = args;
  const { combo, config, logCtx, strictReplay, replayPrincipal, comboVisionSidecar, comboReplaySnapshot, capability, mutable } = admitted;
  const { deferCodexResetDerivedCooldown, comboSpeedTiers, nativeChild, sendRefusal } = child.planDispatch();
  let resolvedAuth: CodexAuthContext | undefined;
  let terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  let consumedChildFailure: ConsumedComboFailure | undefined;
  const result = await runWithSendAdmission(sendRefusal, async () => nativeChild
    ? await dispatchNativeComboChild({
      source: admitted.options.protocolSource!, plan: nativeChild,
      comboDispatchPermit: hopDecision?.allowed ? hopDecision.permit : undefined,
      logCtx, childLog: child.childLog, attempt: child.attempt, startedAt: child.started,
      ...(admitted.options.turnAdmissionLease ? { turnAdmissionLease: admitted.options.turnAdmissionLease } : {}),
      onFirstOutput: child.onFirstOutput,
      callbacks: { onTerminal: child.callbackGate.onTerminal, onCancel: child.callbackGate.onCancel, onResponseComplete: child.callbackGate.onResponseComplete },
    })
    : await requestDispatchers.handleResponses(child.childRequest, config, child.childLog, {
      ...admitted.options, admissionScope: dispatchScope, plaintextV2Decision: strictReplay, replayPrincipal,
      ...(admitted.options.protocolSource ? { protocolSource: undefined } : {}),
      sendBudget: targetSendBudget, comboAttempt: true,
      ...(targetRoute.codexAccountNamespace !== undefined && targetRoute.codexAccountId !== undefined
        ? { comboExpectedCodexAccount: { namespace: targetRoute.codexAccountNamespace, accountId: targetRoute.codexAccountId } } : {}),
      comboSpeedTiers, jevQuotaPacing: combo.jevQuotaPacing === true,
      comboChildRoute: child.childRoute, comboVisionSidecar,
      ...(mutable.omittingImages ? { comboOmitImages: true }
        : capability.requiresVisionPlan(pick.target) ? { comboRequiresVisionPlan: true } : {}),
      ...(capability.unservable === "context" ? { comboContextDegraded: true } : {}),
      comboInitialSend: initialSend, comboDispatchPermit: hopDecision?.allowed ? hopDecision.permit : undefined,
      comboReplaySnapshot, deferCodexResetDerivedCooldown,
      onBridgeUsageBound: child.markBridgeUsageBound, onHostedWebSearchStream: child.markHostedWebSearchStream,
      onWebSearchLocalFailure: () => { if (child.isCommitted()) carryLocalFailureState(child.childLog, logCtx); },
      onFirstOutput: child.onFirstOutput,
      onCodexAuthContextResolved: value => { resolvedAuth = value; },
      setTerminalOutcomeRecorder: value => { terminalRecorder = value; },
      onConsumedComboFailure: value => { consumedChildFailure = value; },
      onStoredPool401ReplayDispatched: () => { mutable.storedPool401ReplayDispatched = true; },
      onNativePassthroughTerminal: child.callbackGate.onTerminal,
      onNativePassthroughCancel: child.callbackGate.onCancel,
      onResponseComplete: child.callbackGate.onResponseComplete,
    }));
  if (originalRequestedEffort !== undefined) {
    child.childLog.requestedEffort = comboRequestedEffortLabel(originalRequestedEffort, child.childLog.requestedEffort, child.jevEffortApplies ? child.turnEffort?.effort : undefined);
    recordAttemptRequestedEffort(child.childLog);
  }
  return { response: result.response, sendRefused: result.refused, resolvedAuth, terminalRecorder, consumedChildFailure };
}

function requestedComboEffort(body: unknown): string | undefined {
  const reasoning = isPlainObject(body) ? body.reasoning : undefined;
  const effort = isPlainObject(reasoning) ? reasoning.effort : undefined;
  return typeof effort === "string" && isDeclaredReasoningEffort(effort) ? effort : undefined;
}

function comboOutputCeiling(logCtx: RequestLogContext, budget: unknown): number | undefined {
  return logCtx.spendOutputCeilingTokens
    ?? (typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? Math.trunc(budget) : undefined);
}

/** Dispatch a Responses combo within its shared send budget and preserve terminal child failures. */
export async function executeComboResponses(
  req: Request,
  rawBody: unknown,
  comboId: string,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget },
  requestDispatchers: ResponsesDispatchers,
): Promise<Response> {
  const admitted = await prepareComboIngressAndAdmission({ req, rawBody, comboId, config, logCtx, options });
  if (admitted instanceof Response) return admitted;
  const { body, combo, responseModel, toolLoopPin } = admitted;
  let pick: typeof admitted.initialPick | null = admitted.initialPick;
  let toolLoopTurnEffort = admitted.toolLoopTurnEffort;
  const reprobeReservation = pick.cooldownReprobeTargets;
  const scopeRefusals: AdmissionModelDeniedError[] = [];
  let jevDecision: JevDecision | undefined;
  let failedPinEffortDecision: JevDecision | undefined;
  if (combo.strategy === "jev" && !toolLoopPin) {
    const resolved = await resolveJevComboSelection({ admitted, pick, reprobeReservation, scopeRefusals, requestDispatchers });
    if (resolved instanceof Response) return resolved;
    pick = resolved.pick; jevDecision = resolved.jevDecision; failedPinEffortDecision = resolved.failedPinEffortDecision;
  }
  const decision = comboRouteDecisionTrace(config, comboId, pick, responseModel);
  const selectedReason = admitted.options.memoryModelPhase ? memoryModelRouteReason(admitted.options.memoryModelPhase)
    : toolLoopPin ? COMBO_TOOL_LOOP_PIN_REASON : jevDecision?.pinned ? JEV_SESSION_PIN_ROUTE_REASON : undefined;
  logCtx.routeDecision = selectedReason ? { ...decision, selected: { ...decision.selected, reason: selectedReason } } : decision;
  const originalRequestedEffort = requestedComboEffort(body);
  const exhaustion = createComboExhaustionState(admitted);
  const callerBudget = isPlainObject(body) ? body.max_output_tokens : undefined;
  const callerOutputCeilingTokens = comboOutputCeiling(logCtx, callerBudget);

  while (pick) {
    const activePick = pick;
    if (admitted.options.abortSignal?.aborted) return clientCancelledResponse();
    const hop = await admitComboTargetHop({ admitted, exhaustion, pick: activePick, scopeRefusals, callerBudget, callerOutputCeilingTokens });
    if (hop.kind === "return") return hop.response;
    if (hop.kind === "skip") { pick = hop.nextPick; jevDecision = undefined; toolLoopTurnEffort = undefined; continue; }
    const { firstComboTarget, targetResolvedProvider, targetRoute, dispatchScope, targetSendBudget, hopDecision, initialSend } = hop;
    try {
      exhaustion.comboTargetsDispatched += 1;
      const child = prepareComboChildAttempt({
        admitted, pick: activePick, firstComboTarget, targetResolvedProvider, targetRoute, targetSendBudget,
        jevDecision, failedPinEffortDecision, toolLoopTurnEffort, originalRequestedEffort,
      });
      let dispatched: Awaited<ReturnType<typeof dispatchComboChildTarget>>;
      try {
        if (hop.agyDelegation) {
          const { req, selectionConfig, toolLoopLane, replayPrincipal, replayOwnerKey, replayConnectionScope,
            strictReplay, inboundOwnThreadId, inboundClientThreadId, jevPin, replacing } = admitted;
          const { attempt, childLog, segmentStartedAt, turnEffort, jevEffortApplies } = child;
          const { target, writerGeneration } = activePick;
          const outcome = await executeComboAgyDelegation({
            allowLocalPolicyFallback: targetResolvedProvider.provider?.restrictToLocalInteractive,
            req, body: child.childBody, comboId, config: selectionConfig, target, targetRoute, responseModel, lane: toolLoopLane,
            ownerPrincipal: replayPrincipal.clientPrincipalId ?? "anonymous", admission: options.admission,
            effort: jevEffortApplies ? turnEffort?.effort : combo.defaultEffort, replayOwnerKey, replayConnectionScope,
            clientThreadId: strictReplay ? inboundOwnThreadId : inboundClientThreadId,
            retainResponseState: true, abortSignal: options.abortSignal, replacing,
            sendRefusal: () => admitted.agySendRefusal(target, targetRoute), dispatchPermit: initialSend?.permit, sendBudget: targetSendBudget,
            onPrompt: () => noteAttemptSend(attempt, undefined), onFirstOutput: child.onFirstOutput,
            onSuccess: info => {
              child.settleServingSuccess();
              if (options.compactionRoutingOverride || options.mainHardLockFallbackOverride) return;
              rememberComboForLane(toolLoopLane, comboId, target, info.model, writerGeneration, jevEffortApplies ? turnEffort : undefined,
                combo.quotaOnlyFallback ? comboToolLoopRouteIdentity(targetRoute) : undefined, targetRoute.modelId);
              jevPin?.complete(targetKey(target), child.pinDecision, writerGeneration);
            },
          });
          if (outcome.ok) {
            Object.assign(childLog, { provider: targetRoute.providerName, providerAdapter: "agy-acp",
              model: targetRoute.modelId, resolvedModel: targetRoute.modelId, usage: outcome.usage });
            Object.assign(logCtx, childLog, { model: responseModel, provider: "combo", comboId, comboTarget: target,
              activeAttempt: attempt, activeAttemptStartedAt: segmentStartedAt() });
            if (options.protocolSource?.inbound === "messages") options.protocolSource.onChildCommitted?.(childLog, false);
            if (!outcome.incomplete) options.onResponseComplete?.(targetRoute.modelId);
            child.setAttemptRetained();
            return outcome.response;
          }
          if (!outcome.retryable) {
            if (attempt.sendCount) jevPin?.forget();
            finishRequestAttempt(attempt, outcome.status, Date.now() - segmentStartedAt(), childLog.usage);
            admitted.adoptFailedChildLog(childLog);
            child.setAttemptRetained();
            return outcome.response;
          }
          dispatched = { response: outcome.response, sendRefused: false };
        } else dispatched = await dispatchComboChildTarget({
          admitted, pick: activePick, targetRoute, dispatchScope, targetSendBudget, hopDecision, initialSend, child, originalRequestedEffort, requestDispatchers,
        });
      } catch (error) {
        return child.handleAttemptException(error);
      }
      if (admitted.options.abortSignal?.aborted) { child.callbackGate.discard(); child.retainCancelledAttempt(); return clientCancelledResponse(); }
      if (dispatched.sendRefused) {
        child.callbackGate.discard();
        finishRequestAttempt(child.attempt, dispatched.response.status, Date.now() - child.segmentStartedAt(), child.childLog.usage);
        return dispatched.response;
      }
      const settled = await preflightAndCommitComboChild({
        admitted, pick: activePick, child, response: dispatched.response,
        resolvedAuth: dispatched.resolvedAuth, terminalRecorder: dispatched.terminalRecorder,
      });
      if (settled.kind === "return") return settled.response;
      const advanced = await advanceComboAfterChildFailure({
        admitted, exhaustion, pick: activePick, reprobeReservation, targetResolvedProvider, targetRoute, child,
        response: settled.response, consumedChildFailure: dispatched.consumedChildFailure,
        preflightModelRefusal: settled.preflightModelRefusal, resolvedAuth: dispatched.resolvedAuth,
      });
      if (advanced.kind === "return") return advanced.response;
      pick = advanced.pick;
    } finally {
      if (!initialSend?.producerOwned) initialSend?.permit.release();
    }
  }
  return exhaustion.exhaustedFailure(true);
}
