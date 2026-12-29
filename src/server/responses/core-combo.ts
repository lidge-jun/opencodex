import { ProviderCapabilityError } from "../../providers/registry";
import { providerCapabilityRefusal } from "../provider-capability-refusal";
import { markInternalRequestBody } from "../request-decompress";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import { admitsHostedAdvisor, scopedAnthropicServerTools } from "../messages-native-scope";
import { expandRequestHistory, selectResponseReplayOwner } from "./replay-owner";
import { isPlaintextV2AgentMessagesEnabled, isPlaintextV2AgentMessagesEnabledForModel } from "../../config/multi-agent-surface";
import { comboLogLabel, comboTargetLogLabel } from "../../combos/resolve";
import { targetSpeedTiersForCombo } from "../../combos/speed";
import { clientFacingModelLabel, clientFacingModelText } from "../../lib/error-destination";
import { carryLocalFailureState, projectLocalModelRefusalLog, recordSyntheticReplayRefusal, upstreamErrorIsLocal } from "../request-log-failure-detail";
import { carryProxyErrorContext, hasProxyErrorMessage, isPausedTurn, isProxyQuotaExhaustion, markProxyError, rememberPausedTurn } from "../../lib/client-error-body";
import { isXaiPrivacyModeRefusal } from "../../providers/xai-privacy-mode";
import { classifyUpstreamCondition } from "../../lib/upstream-condition";
import { effectiveOutputBudget } from "../../adapters/output-budget";
import { resolveOutputCeiling } from "./input-admission";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { isMetaAiResponsesDestination } from "../../responses/muse-tool-name-alias";
import { chatCanPreserveMandatoryToolChoice, hasMandatoryToolChoice } from "./combo-required-tool-contract";
import { carriesCompactionTrigger, claudeRejectsForcedChoice, forcedToolChoiceHandling } from "../../protocols/forced-tool-choice";
import { refuseMandatoryToolChoice, requestUserAgent } from "./mandatory-tool-choice";
import { isComboVisionDescriptionRefusal, isPolicyCandidateRefusal, isPoolPlacementRefusal, isMandatoryToolChoiceRefusal, forcedToolChoiceRefusalModel } from "./policy-request-scope";
import { isCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { parseSyntheticRowId } from "../fast-row";
import { resolveOpenAiVirtualModel } from "../../providers/openai-virtual-models";
import { isDefiniteContextOverflow, type CodexAccountModelRefusal } from "../../combos/failover";
import { fallbackTriggerForStatus, guardFallbackHop } from "../../routing/fallback-policy";
import { isCodexReasoningEffort, isDeclaredReasoningEffort, resolveEffortAtOrBelow } from "../../reasoning-effort";
import { admissionModelDeniedResponse, AdmissionModelDeniedError, earliestReopeningRefusal, projectAdmissionModelDeniedLog, routeAllowedByScope } from "../admission-model-scope";
import { recordAttemptRequestedEffort } from "../request-log";
import { bindLinkTurnChild, failLinkTurnExpansion, markLinkTurnMissing, observeLinkTurnExpansion } from "../link-turn";
import { isRequestExecutionBudget } from "../../lib/request-execution-budget";
import { deriveSendBudgetScope } from "./combo-send-budget-scope";
// The wrapper this PR extracted used to export `deriveSendBudgetScope` from this module;
// the re-export keeps every existing named import of it working while internal calls
// read the extracted implementation (#9163 review: preserve public exports).
export { deriveSendBudgetScope } from "./combo-send-budget-scope";
import { comboExecutionBudgetPolicy, comboTargetSendBudget } from "./combo-send-budget-scope";
export { COMBO_TARGET_BASE_SENDS, comboExecutionBudgetPolicy, comboTargetSendBudget } from "./combo-send-budget-scope";
import type { OcxComboDefaultEffort, OcxConfig, OcxUsage } from "../../types";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions, ResponsesDispatchers, ConsumedComboFailure } from "./core-options";
import type { TranslatorBudget } from "../../lib/translator-budget";
import {
  getCombo, comboRequestHasImageInput, pickComboTargetWithWait, targetKey, concreteComboRequestBody,
  isComboTargetInCooldown, snapshotComboQuotaCooldowns, comboExclusion, comboUnavailableDiagnostics,
  comboTargetUnavailableCause, noteComboSuccess, settleComboReprobeSuccess, releaseUnusedComboReprobe, comboFailureDecision,
  advanceComboAfterFailure, comboFailureCooldownScope, JEV_PROVIDER_ID, jevDecisionBackendFor,
  type ComboPick, type JevCandidate, type JevDecision,
} from "../../combos";
import { formatErrorResponse } from "../../bridge";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../../lib/errors";
import {
  previousResponseRestoredPrefixLength,
  previousResponseReplayFailure,
  previousResponseProviderState,
} from "../../responses/state";
import { hasUnreadableEncryptedAgentTask, readableAgentTaskText } from "./encrypted-payload";
import { eagerCodexToolCatalogSurface, warnEagerCodexToolCatalog } from "./codex-tool-catalog";
import { clampComboCallerEffort, comboCapabilityGate, resolveJevEstimatedInputTokens } from "../../combos/request-capability";
import { comboAdvertisesEffortUnion } from "../../combos/capability-policy";
import {
  requestStartComboConfig, snapshotComboAdmission, snapshotComboAdmissionProvider,
} from "./combo-admission-snapshot";
import { runWithSendAdmission } from "./send-admission";
import { canDescribeComboImages } from "./request-sidecar-auth";
import { captureRouteStaticPolicy, comboDestinationQuotaExhausted, comboRouteDecisionTrace, ComboCodexAccountBindingUnavailableError,
  comboCapabilityError, resolvedComboDestination, routeConcreteModel, type RouteResult } from "../../router";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { admittedBindingSelectionConfig, boundComboTargetRoute, captureComboTargetBindings, resolvedAdmittedComboDestination, routeAdmittedComboTarget, withComboTargetBinding } from "./combo-target-binding";
import { memoryModelRouteReason } from "./memory-models";
import { poolAccountProviderLabel } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { isCanonicalOpenRouterTarget } from "../../providers/openrouter-routing";
import type { AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import { agentTaskRecoveryConfig, discardEncryptedAgentTaskRecovery, recoverEncryptedAgentTaskWithResult } from "./agent-task-recovery";
import { isThreadSpawnRequest, supportedLadderFor } from "../effort-policy";
import { eligibleJevComboChoices, jevChoiceEfforts, type JevComboChoice } from "./jev-combo-choice";
import { applyDroidResponsesReasoningDefault } from "../droid-reasoning-default";
import { isPlainObject } from "../../lib/plain-data";
import {
  clientCancelledResponse, comboModelChangeRefused, comboUnavailable, comboUnavailableResponse, comboMeteredConsentRefused,
  toolLoopQuotaExhaustedResponse, toolLoopTargetUnavailableResponse, targetIncompatibleResponse, unreadableEncryptedAgentTaskResponse,
} from "./core-errors";
import { ModelDeniedError } from "../../lib/denied-models";
import { comboBilledMembers, comboDenialPolicy } from "./combo-model-denial";
import { comboDecisionHop, comboPrimaryHop } from "./combo-hop-check";
import {
  adoptComboFailureLog, publishComboChildTerminalLog, buildComboChildHeaders, comboAccountExhaustionCanAdvance,
  confirmedComboExhaustion, cooledGenericOAuthAccountLabel, cooledPoolAccountLabel, creditRefusedAnthropicAccountLabel,
  dispatchedComboQuotaBinding, rememberPinnedComboExhaustion, isAnthropicPoolLocalRefusal,
  createChildPassthroughCallbackGate, consumeComboFailure, isDisabledProviderFailure, isLateAttributionRefusal,
} from "./core-combo-failure";
import { DisabledProviderError } from "../../features/provider-kill-switch";
import {
  linkRequestSessionLane,
  reasoningReplayConversationIdFromResponsesRequest,
  sessionIdHeaderFromRequest,
  sessionLaneIdFromRequest,
} from "../request-log-conversation";
import type { CodexAuthContext } from "../../codex/auth-context";
import type { ResponsesTerminalStatus } from "../../bridge";
import { beginRequestAttempt, sealRequestAttemptIdentity, finishRequestAttempt, noteAttemptSend } from "../request-log";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import {
  peekComboTargetForLane, recallComboTargetForLane, recallComboTurnEffortForLane, rememberComboForLane, servingModelForLane,
  type ComboTurnEffort,
} from "./combo-session-recall";
import {
  COMBO_TOOL_LOOP_PIN_REASON, comboStillHasTarget, comboToolLoopLane, comboToolLoopRouteIdentity, isToolLoopContinuation, pinnedRouteStillResolves,
  toolLoopPinnedPick,
} from "./combo-tool-loop-pin";
import { JEV_SESSION_PIN_ROUTE_REASON, jevSessionPinScope } from "./jev-session-pin";
import { runTurnAdapterSseResponses } from "./core-lifetime";
import { normalizePersistedJevDecision } from "../../usage/jev-stats";
import {
  isNativePassthroughSseResponse,
  isEagerRelaySseResponse,
  markNativePassthroughSseResponse,
  markEagerRelaySseResponse,
} from "../relay";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import { requiredToolContractOf } from "./combo-required-tool-contract";
import {
  streamingContextOverflowResponse,
  jsonContextOverflowResponse,
  lateAttributionLimitResponse,
  jsonIncompleteResponse,
  streamingIncompleteResponse,
} from "./context-overflow";
import { mandatoryResponsesReasoningReplayUnavailable } from "./core-replay";
import { carryReplayRefusalToClient, isReplayRefusalCode, settleOperatorReplacement, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../../lib/upstream-retry";
import { createComboProtocolLanes, dispatchNativeComboChild } from "./core-combo-native";
import { disabledProviderResponse } from "./vibe-acp-preflight";
import { createJevModelInvoker } from "./jev-model-invoke";
import { createComboKeyScope, createJevSubscriptionGate } from "./jev-subscription-gate";
import { comboRequestedEffortLabel } from "./combo-requested-effort";
import { AUTO_COMPACTION_MANUAL_REQUIRED_CODE, autoCompactionAbortResponse, comboAgyCompactionPolicy, isAgyProviderTarget } from "./gpt-compaction-routing";
import { retireComboAgyLane, type ComboAgyLaneEntry } from "../../task-delegation-combo/combo-agy-session-registry";
import { checkToolLoopQuotaSwitchToAgy, executeComboAgyDelegation, isDecisionModelQuotaExhausted, resolveComboJevDecisionSafe, tryComboAgyActiveFollowup } from "../../task-delegation-combo/combo-agy-delegation";
import { clientWireOf } from "../inference/client-wire";
import { resolveContextPrincipal } from "../auth-cors";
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
  const clientModelLabel = options.clientModelLabel ?? clientFacingModelLabel(undefined);
  const responseModel = clientFacingModelText(clientModelLabel);
  const requestedModel = options.mainHardLockFallbackOverride?.sourceModel
    ?? (typeof (rawBody as { model?: unknown } | null)?.model === "string"
      ? (rawBody as { model: string }).model
      : `combo/${comboId}`);
  if (requestedModel !== responseModel) options = { ...options, clientResponseModelLabel: clientModelLabel };
  Object.assign(logCtx, { requestedModel: responseModel, model: responseModel, provider: "combo", comboId });
  const combo = getCombo(config, comboId);
  if (!combo) return formatErrorResponse(404, "invalid_request_error", "Unknown combo");
  const unsupported = comboCapabilityError(config, combo);
  if (unsupported) return providerCapabilityRefusal(unsupported);
  // Admission reads one detached copy of the request-start config. Mid-request edits to
  // capabilities, sidecars, protocols or the roster apply to the next request. Only spend
  // authority is read live, from the root config that management writes replace.
  const admissionSnapshot = snapshotComboAdmission(config, comboId);
  const admittedBindings = captureComboTargetBindings(admissionSnapshot.codexAccountNamespaces, combo.targets);
  const selectionConfig = admittedBindingSelectionConfig(config, admittedBindings);
  const resolvedAdmittedDestination = (target: { provider: string; model: string }) => resolvedAdmittedComboDestination(config, admittedBindings, target);
  // Every image probe and the child it admits plan with these request-start sidecar settings.
  const comboVisionSidecar = { settings: admissionSnapshot.vision };
  const liveConfig = advisorPlanRootConfig(config);
  // Resolve against the original request once; every bridge candidate receives the same trusted
  // result after its provisional Authorization is removed, including an explicitly keyless result.
  const replayPrincipal = options.replayPrincipal
    ?? { clientPrincipalId: resolveContextPrincipal(req, config, options.admission) };
  const { admissionScope, currentAdmissionScope, keyRemoved } = createComboKeyScope(config, liveConfig, options);
  // Present only when an opted-in ingress supplied a native source; otherwise every child
  // takes the bridge below exactly as before.
  const protocolLanes = createComboProtocolLanes({
    source: options.protocolSource,
    req,
    config,
    logCtx,
    admissionScope,
    droidDefaultEffort: options.droidDefaultEffort,
    comboId,
    targets: combo.targets,
  });
  // The ladder's own scope, derived from what this combo DECLARES. It shares the request-wide
  // counter with the holder that arrived on options -- a combo child already inherited that
  // counter, but nothing read it as a limit across targets -- while its transition and
  // alternate-target ledgers come from the target list rather than from the single-target
  // account-move profile (#4546).
  const comboSendScope = isRequestExecutionBudget(options.sendBudget)
    ? deriveSendBudgetScope(options.sendBudget, comboExecutionBudgetPolicy(combo.targets.length))
    : undefined;
  // Expand previous_response_id before image policy and child dispatch so a
  // continuation that only references prior images still fails closed when
  // imageInput is disabled (and so targets see the full replayed input).
  const inboundClientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() || undefined;
  const inboundOwnThreadId = req.headers.get("thread-id")?.trim() || undefined;
  const strictReplay = options.plaintextV2Decision ?? isPlaintextV2AgentMessagesEnabled(config);
  const { replayOwnerKey, replayConnectionScope } = selectResponseReplayOwner(strictReplay, replayPrincipal.clientPrincipalId, inboundOwnThreadId, options);
  const body = expandRequestHistory(req, rawBody, strictReplay ? inboundOwnThreadId : inboundClientThreadId, replayOwnerKey);
  const replayFailure = previousResponseReplayFailure(body);
  if (replayFailure?.reason === "scope_mismatch") {
    console.warn("[opencodex] refusing continuation because the client task scope does not match replay state");
  }
  // Local replay failures require full client replay.
  if (replayFailure) {
    failLinkTurnExpansion(options.linkTurn, req, logCtx, body, replayFailure.reason);
    return formatErrorResponse(
      400,
      "previous_response_not_found",
      "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
    );
  }
  // Missing state returns the original body without a failure marker. Reject
  // that unresolved continuation for image-disabled combos so a target cannot
  // resolve prior images out of band. A successful expansion yields a new
  // object (still carrying previous_response_id) and must not be treated as
  // unresolved — text-only stored continuations remain allowed.
  const requestedPreviousId = typeof (rawBody as { previous_response_id?: unknown } | null)?.previous_response_id === "string"
    ? (rawBody as { previous_response_id: string }).previous_response_id
    : "";
  const unresolvedPrevious = requestedPreviousId.trim().length > 0 && body === rawBody;
  // Remote Link (design T4 5 and 9.1): the combo's own expansion is the request's one capture point; its
  // children replay a snapshot and skip theirs.
  observeLinkTurnExpansion(options.linkTurn, req, logCtx, body,
    requestedPreviousId.trim().length > 0 ? (unresolvedPrevious ? "unexpanded" : "chained") : "none");
  const jevFallback = createJevSubscriptionGate({ config, liveConfig, combo, comboId, startCombo: admissionSnapshot.rawCombo, admittedBindings, admission: options.admission });
  const { admitted: admittedJevFallback, subscriptionAllowed } = jevFallback;
  // Live metered consent, checked before every paid send.
  const maySpendOnTarget = (target: (typeof combo.targets)[number], route?: ReturnType<typeof routeConcreteModel>): boolean =>
    jevFallback.maySpendOnTarget(target, route, boundComboTargetRoute(config, admittedBindings, target));
  const mayUseTarget = (target: (typeof combo.targets)[number]): boolean =>
    maySpendOnTarget(target) && (combo.strategy !== "jev" || target.provider !== JEV_PROVIDER_ID);
  // The combo ladder owns the whole logical request, so the catalog diagnostic is counted here for
  // combo-routed turns; children run as concrete selections and would otherwise never report it.
  // Counting after the replay expansion keeps restored history out of the tally.
  if ((options.inboundWire ?? "responses") === "responses") {
    warnEagerCodexToolCatalog(body, req.headers, {
      surface: eagerCodexToolCatalogSurface(body, options.compactionRecoveryKind),
      replayPrefixLength: previousResponseRestoredPrefixLength(body),
      logicalRequest: logCtx,
    });
  }
  const comboReplaySnapshot = {
    sourceBody: body,
    previousResponseInputExpanded: body !== rawBody
      && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string",
    providerContinuation: body !== rawBody && requestedPreviousId
      ? previousResponseProviderState(requestedPreviousId)
      : undefined,
    recoveredPlaintext: false,
  };
  const reasoningReplayConversationId = reasoningReplayConversationIdFromResponsesRequest({
    clientThreadId: inboundClientThreadId,
    threadIdHeader: req.headers.get("thread-id"),
    sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
  });
  const reasoningReplayEligible = (target: (typeof combo.targets)[number]): boolean => {
    try {
      const route = routeAdmittedComboTarget(config, admittedBindings, target);
      const unavailable = mandatoryResponsesReasoningReplayUnavailable({
        body,
        clientThreadId: reasoningReplayConversationId,
        clientPrincipalId: replayPrincipal.clientPrincipalId,
        providerName: route.providerName,
        provider: route.provider,
        adapterName: route.provider.adapter,
        modelId: route.modelId,
      });
      return !unavailable;
    } catch {
      // Routing failures are not evidence of replay incompatibility. Keep the target eligible so
      // the existing selection and dispatch path preserves its original routing failure surface.
      return true;
    }
  };
  const adoptFailedChildLog = (childLog: RequestLogContext): void => {
    adoptComboFailureLog(logCtx, childLog, comboId, responseModel);
    if (requestedModel !== responseModel) {
      projectLocalModelRefusalLog(logCtx, clientModelLabel);
      logCtx.model = responseModel; logCtx.requestedModel = responseModel;
      if (options.clientModelLabel) logCtx.jevDecision = undefined;
    }
  };

  const unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask(
    (body as { input?: unknown } | undefined)?.input,
  );
  const canDecryptUnreadableAgentTask = (target: (typeof combo.targets)[number]): boolean => {
    const provider = resolveComboTargetProvider(config, target).provider;
    if (!provider || provider.disabled === true) return false;
    try {
      const route = routeAdmittedComboTarget(config, admittedBindings, target);
      return isCanonicalOpenAiForwardProvider(route.provider);
    } catch {
      return false;
    }
  };
  let comboPayloadReadable = false;
  const payloadEligible = (target: (typeof combo.targets)[number]): boolean =>
    comboPayloadReadable || !unreadableEncryptedAgentTask || canDecryptUnreadableAgentTask(target);
  let forcedChoiceModel: string | undefined;
  const forcedChoiceTargets = new Set<string>();
  const museToolEligible = (target: (typeof combo.targets)[number]): boolean => {
    if (!hasMandatoryToolChoice(body)) return true;
    try {
      const selector = `${target.provider}/${target.model}`, { fastRow, effortRow } = parseSyntheticRowId(selector, config);
      const route = fastRow || effortRow
        ? routeConcreteModel(config, fastRow?.baseId ?? effortRow!.baseId)
        : routeAdmittedComboTarget(config, admittedBindings, target);
      const modelId = resolveOpenAiVirtualModel(route.providerName, route.modelId)?.wireModelId ?? route.modelId;
      const inboundWire = options.inboundWire ?? "responses";
      const policy = captureRouteStaticPolicy(route.providerName, modelId, route.provider,
        route.staticPolicy.effectiveAlias, inboundWire);
      const provider = resolveWireProtocolOverride(route.providerName, modelId, route.provider, inboundWire, policy);
      if (provider.adapter === "agy-acp") return false;
      // Copilot's Auto account may settle on a different wire; the child checks that result.
      if (route.providerName === "github-copilot" && provider.authMode !== "forward") return true;
      // A compaction turn passes here; the member itself decides once the turn is parsed.
      if (claudeRejectsForcedChoice(body, provider.adapter, modelId, options.messagesForcesClientTool) && !carriesCompactionTrigger(body)
        && forcedToolChoiceHandling(config, requestUserAgent(req, options)).action === "refuse") {
        forcedChoiceModel ??= modelId;
        forcedChoiceTargets.add(targetKey(target));
        return false;
      }
      return provider.adapter === "openai-chat" ? chatCanPreserveMandatoryToolChoice(body, provider, modelId)
        : provider.adapter !== "openai-responses" || !isMetaAiResponsesDestination(buildResponsesTransport(provider, { headers: req.headers }).url);
    } catch {
      return true;
    }
  };
  const onlyMuseToolIncompatible = (): boolean => {
    const enabled = combo.targets.filter(target => {
      const provider = resolveComboTargetProvider(config, target).provider;
      return provider !== undefined && provider.disabled !== true;
    });
    return enabled.length > 0 && enabled.every(target => !museToolEligible(target));
  };
  // A mandatory tool_choice no target preserves is unsupported (#7965), but shared exclusion evidence
  // (provider state, quota, live cooldowns) keeps precedence, exactly as in the readable reasons.
  const unsupportedToolChoice = (attempted: number) => comboUnavailableDiagnostics(combo.targets.length, attempted,
    combo.targets.map(target => comboTargetUnavailableCause(config, comboId, target, museToolEligible) ?? "unsupported"));
  const capabilityCandidate = (target: (typeof combo.targets)[number]): boolean =>
    mayUseTarget(target)
    && (!options.internalDecisionCall || !isDecisionModelQuotaExhausted(selectionConfig, target))
    && museToolEligible(target)
    && reasoningReplayEligible(target)
    && (protocolLanes?.pickable(target) ?? true);
  const unservableImageResponse = (): Response =>
    markProxyError(formatErrorResponse(400, "invalid_request_error", "No target of this combo can accept image input"));
  const warnComboImageOmission = (): void =>
    console.warn("[opencodex] combo has no image-capable target; images will be omitted");
  const resolveCapabilityRoute = (target: Pick<(typeof combo.targets)[number], "provider" | "model">) => {
    try {
      const route = routeAdmittedComboTarget(config, admittedBindings, target);
      const provider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, options.inboundWire);
      return { ...route, provider };
    } catch { return undefined; }
  };
  const admitCombo = async () => {
    if (combo.imageInput === "disabled" && unresolvedPrevious) {
      markLinkTurnMissing(logCtx);
      return formatErrorResponse(
        400,
        "previous_response_not_found",
        "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
      );
    }
    if (combo.imageInput === "disabled" && comboRequestHasImageInput(body)) {
      return formatErrorResponse(400, "invalid_request_error", "This combo does not accept image input");
    }
    const metadata = {
      providers: admissionSnapshot.providers,
      customModels: admissionSnapshot.customModels,
      providerContextCaps: admissionSnapshot.providerContextCaps,
      codexAccountNamespaces: admissionSnapshot.codexAccountNamespaces,
      visionSidecar: admissionSnapshot.vision,
    };
    const capability = await comboCapabilityGate(metadata, combo, body,
      target => {
        const route = resolveCapabilityRoute(target);
        return route && {
          providerName: route.providerName, modelId: route.modelId, codexAccountId: route.codexAccountId,
          provider: snapshotComboAdmissionProvider(route.provider),
        };
      },
      (target, route, parsed) => capabilityCandidate(target)
        && (!admissionScope || !!route && routeAllowedByScope(admissionScope, route))
        && (options.anthropicHostedAdvisorSelection !== "selected" || !!route && admitsHostedAdvisor(
          route.provider, scopedAnthropicServerTools(admissionScope, route, options.anthropicServerTools), parsed?.context.tools,
        )),
      (route, parsed) => canDescribeComboImages(
        { config, req, options: { ...options, admissionScope, comboVisionSidecar } }, route, parsed));
    if (capability.unservable === "audio") {
      return formatErrorResponse(400, "invalid_request_error", "No target of this combo can accept audio input");
    }
    if (capability.unservable && combo.onUnservable === "reject") {
      return capability.unservable === "context"
        ? formatErrorResponse(400, "invalid_request_error", "No target of this combo has a context window large enough for this request")
        : unservableImageResponse();
    }
    return capability;
  };
  const capability = await admitCombo().catch(error => {
    if (error instanceof ProviderCapabilityError) return providerCapabilityRefusal(error);
    throw error;
  });
  if (capability instanceof Response) return capability;
  if (capability.unservable === "image") warnComboImageOmission();
  if (capability.unservable === "context") console.warn("[opencodex] combo has no target whose context window fits; sending to the largest");
  const visionRejectedTargets = new Set<string>();
  let omittingImages = capability.unservable === "image";
  const { autoCompactionExcludesAgy, agyEligibleForTurn } = comboAgyCompactionPolicy(selectionConfig,
    options.compactionRoutingOverride, { headers: req.headers, body, inboundTransport: options.inboundTransport, autoCompactionHttpTurn: options.agyAcpAutoCompactionHttpTurn });
  if (options.agyAcpAutoCompactionHttpTurn && combo.targets.some(target => !agyEligibleForTurn(target))) {
    return autoCompactionAbortResponse({ autoCompactionAbort: { status: 503, reason: "unconfigured", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      message: "Automatic compaction cannot delegate this translated request to Antigravity. Run /compact manually." } })!;
  }
  const useImageDegradation = (target: (typeof combo.targets)[number]): boolean =>
    subscriptionAllowed(target) && agyEligibleForTurn(target) && payloadEligible(target) && capabilityCandidate(target) && capability.imageDegradationEligible(target);
  // Recovery can replace unreadable encrypted input, but cannot relax other admission checks.
  const recoveryEligible = (target: (typeof combo.targets)[number]): boolean =>
    subscriptionAllowed(target) && capabilityCandidate(target) && agyEligibleForTurn(target) && (omittingImages && capability.unservable !== "image"
      ? capability.imageDegradationEligible(target)
      : !visionRejectedTargets.has(targetKey(target)) && capability.eligible(target));
  // Operator denials exclude a member from selection like a disabled provider does; the refusal
  // itself is owed only when no permitted destination remains, and echoes the caller's label.
  const denial = comboDenialPolicy(config, responseModel, logCtx, target => routeAdmittedComboTarget(config, admittedBindings, target));
  const comboMembers = comboBilledMembers(combo.targets);
  let agyToolHandoffOnly = false;
  const targetEligible = (target: (typeof combo.targets)[number]): boolean =>
    (!agyToolHandoffOnly || isAgyProviderTarget(selectionConfig, resolvedComboDestination(selectionConfig, target).provider)) && payloadEligible(target) && recoveryEligible(target) && !denial.denies(target.provider, target.model);
  const agySendRefusal = (target: (typeof combo.targets)[number], route: RouteResult) => jevFallback.agySendRefusal(target, route, {
    scope: currentAdmissionScope(), keyRemoved: keyRemoved(), clientModelLabel, requestedModel, logCtx,
  });
  jevFallback.configurePeerCheck({
    scope: currentAdmissionScope,
    candidateEligible: target => capabilityCandidate(target) && agyEligibleForTurn(target)
      && (omittingImages && capability.unservable !== "image" ? capability.imageDegradationEligible(target) : capability.eligible(target)),
  });
  const onlyReplayIncompatibleTargetsRemain = (excluded: Iterable<string> = []): boolean => {
    const excludedKeys = new Set(excluded);
    const remaining = combo.targets.filter(target => {
      const provider = resolveComboTargetProvider(config, target).provider;
      return provider !== undefined && provider.disabled !== true
        && !excludedKeys.has(targetKey(target))
        && payloadEligible(target);
    });
    return remaining.length > 0 && remaining.every(target => !reasoningReplayEligible(target));
  };
  let encryptedTaskRecoveryAttempted = false;
  let recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined;
  let storedPool401ReplayDispatched = false;
  const recovery = agentTaskRecoveryConfig(config);
  const encryptedTaskRecoveryAdmitted = (options.inboundWire ?? "responses") === "responses"
    && isThreadSpawnRequest(req.headers) && !!recovery && !options.comboAttempt;
  const recoverUnreadableEncryptedTask = async (): Promise<boolean> => {
    if (encryptedTaskRecoveryAttempted) return false;
    encryptedTaskRecoveryAttempted = true;
    if (!encryptedTaskRecoveryAdmitted || !recovery) {
      discardEncryptedAgentTaskRecovery(
        req,
        (body as { input?: unknown } | undefined)?.input,
        config,
        { parentThreadId: inboundClientThreadId },
      );
      return false;
    }
    let recovered = false;
    try {
      const result = await recoverEncryptedAgentTaskWithResult(
        req,
        (body as { input?: unknown } | undefined)?.input,
        recovery,
        config,
        { parentThreadId: inboundClientThreadId, abortSignal: options.abortSignal },
      );
      recovered = result.recovered;
      recoveryFailureReason = result.recovered ? undefined : result.reason;
    } catch {
      recovered = false;
      recoveryFailureReason = undefined;
    }
    // Recovery has the same in-place input mutation contract as the direct routed path.
    if (
      !recovered
      || hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input)
    ) {
      discardEncryptedAgentTaskRecovery(
        req,
        (body as { input?: unknown } | undefined)?.input,
        config,
        { parentThreadId: inboundClientThreadId },
      );
      return false;
    }
    comboPayloadReadable = true;
    comboReplaySnapshot.recoveredPlaintext = true;
    return true;
  };
  const initialNow = Date.now();
  const toolLoopLane = comboToolLoopLane(req.headers, combo.quotaOnlyFallback === true, options.claudeBridgePoolSession);
  const quotaExhausted = combo.quotaOnlyFallback
    ? (target: (typeof combo.targets)[number], now: number) => comboDestinationQuotaExhausted(selectionConfig, target, now) : undefined;
  let blockedByConsent = false;
  const pickWithWait = (pickOptions: {
    exclude?: Iterable<string>;
    eligible?: (target: NonNullable<typeof combo>["targets"][number]) => boolean;
    allowCooldownReprobe?: boolean;
    /** This request's own cooldown-reprobe reservation, carried through its failover hops. */
    cooldownReprobeTargets?: Iterable<readonly [string, number]>;
    now?: number;
  }) => {
    blockedByConsent = false;
    return pickComboTargetWithWait(selectionConfig, comboId, {
      ...pickOptions,
      quotaExhausted,
      eligible: target => {
        const spendAllowed = maySpendOnTarget(target);
        const allowed = spendAllowed && subscriptionAllowed(target);
        if (!spendAllowed && (combo.quotaOnlyFallback || jevFallback.blockedByPaidConsent(target))) blockedByConsent = true;
        return allowed && (pickOptions.eligible?.(target) ?? true);
      },
      exhaustionRecoveryEligible: target => jevFallback.recoveryAllowed(target),
      waitForCooldownMs: combo.waitForCooldownMs,
      abortSignal: options.abortSignal,
    }).then(pick => withComboTargetBinding(admittedBindings, pick));
  };
  // An in-flight tool loop stays on the target that issued its calls while that target is still
  // selectable (#7298). Override routes never record a lane target, so they never pin either.
  // The model that served the lane's last turn is read first, since an unusable pin can forget its lane.
  const overrideRoute = Boolean(options.compactionRoutingOverride || options.mainHardLockFallbackOverride);
  const jevPin = overrideRoute ? undefined
    : jevSessionPinScope({ combo, comboId, admission: options.admission, lane: sessionLaneIdFromRequest(req.headers) });
  let replacing: ComboAgyLaneEntry | undefined;
  if (!overrideRoute && !autoCompactionExcludesAgy && toolLoopLane) {
    const activeAgyResponse = await tryComboAgyActiveFollowup({
      req, body, comboId, combo, config: selectionConfig, responseModel, lane: toolLoopLane,
      ownerPrincipal: replayPrincipal.clientPrincipalId ?? "anonymous", admission: options.admission, abortSignal: options.abortSignal,
      targetEligible, resolveTarget: target => denial.route(target.provider, target.model), sendRefusal: agySendRefusal,
      sendBudget: comboSendScope, onNewTask: active => { replacing = active; },
      onFirstOutput: () => {
        if (logCtx.activeAttempt && logCtx.activeAttemptStartedAt !== undefined) {
          logCtx.activeAttempt.firstOutputMs = Math.max(0, Date.now() - logCtx.activeAttemptStartedAt);
        }
        options.onFirstOutput?.();
      },
      onPrompt: (target, route) => {
        const attempts = logCtx.attempts ??= [];
        const attempt = beginRequestAttempt(attempts.length + 1, route.providerName, route.modelId, "agy-acp");
        noteAttemptSend(attempt, undefined);
        attempts.push(attempt);
        Object.assign(logCtx, { comboId, comboTarget: target, providerAdapter: "agy-acp", resolvedModel: route.modelId,
          activeAttempt: attempt, activeAttemptStartedAt: Date.now() });
      },
      onSuccess: info => { logCtx.usage = info.usage; options.onResponseComplete?.(info.model); },
    });
    if (activeAgyResponse) {
      if (!activeAgyResponse.ok && logCtx.activeAttempt?.sendCount) jevPin?.forget();
      if (options.protocolSource?.inbound === "messages" && activeAgyResponse.ok) options.protocolSource.onChildCommitted?.(logCtx, false);
      return activeAgyResponse;
    }
  }
  const recordedServingModel = overrideRoute || !isToolLoopContinuation(body) ? undefined : servingModelForLane(toolLoopLane, comboId);
  // A quota-only pin that only lacks paid-call consent is refused for consent, as a new turn is.
  let pinBlockedByConsent = false;
  let pinBlockedByForcedChoice: string | undefined;
  const toolLoopPinRawInner = options.compactionRoutingOverride || options.mainHardLockFallbackOverride
    ? undefined
    : toolLoopPinnedPick({
      config: selectionConfig,
      comboId,
      lane: toolLoopLane,
      body,
      eligible: target => {
        const allowed = maySpendOnTarget(target) && subscriptionAllowed(target);
        if (!allowed && combo.quotaOnlyFallback) pinBlockedByConsent = true;
        if (allowed && !museToolEligible(target) && forcedChoiceTargets.has(targetKey(target))) pinBlockedByForcedChoice = target.model;
        return allowed && targetEligible(target);
      },
      exhaustionRecoveryEligible: target => jevFallback.recoveryAllowed(target),
      quotaExhausted,
      now: initialNow,
    });
  const toolLoopPinRaw = withComboTargetBinding(admittedBindings, toolLoopPinRawInner);
  const toolLoopQuotaSwitch = toolLoopPinRaw === "quota-exhausted" && !options.abortSignal?.aborted
    ? checkToolLoopQuotaSwitchToAgy({ config: selectionConfig, combo, body, headers: req.headers, eligible: targetEligible })
    : null;
  if (toolLoopQuotaSwitch instanceof Response) return toolLoopQuotaSwitch;
  agyToolHandoffOnly = toolLoopQuotaSwitch === "allow";
  const toolLoopPin = agyToolHandoffOnly ? undefined : toolLoopPinRaw;
  const toolLoopExhaustedKey = toolLoopQuotaSwitch === "allow" ? recallComboTargetForLane(config, toolLoopLane, comboId) : undefined;
  if (toolLoopPin === "quota-exhausted") {
    return options.abortSignal?.aborted ? clientCancelledResponse() : toolLoopQuotaExhaustedResponse();
  }
  if (!toolLoopPin && combo.quotaOnlyFallback && isToolLoopContinuation(body) && toolLoopQuotaSwitch !== "allow") {
    if (options.abortSignal?.aborted) return clientCancelledResponse();
    if (pinBlockedByForcedChoice) return refuseMandatoryToolChoice(logCtx, options, pinBlockedByForcedChoice);
    return pinBlockedByConsent ? comboMeteredConsentRefused() : toolLoopTargetUnavailableResponse();
  }
  const pinnedRouteIdentity = toolLoopPin && combo.quotaOnlyFallback
    ? recallComboTargetForLane(config, toolLoopLane, comboId)?.routeIdentity : undefined;
  let pick = toolLoopPin ?? await pickWithWait({
    exclude: toolLoopExhaustedKey ? [targetKey(toolLoopExhaustedKey)] : undefined,
    eligible: targetEligible,
    now: initialNow,
  });
  if (!pick && blockedByConsent && !options.abortSignal?.aborted) return comboMeteredConsentRefused();
  // A tool-loop continuation never asks JEV again, so under `decide` it keeps the effort the
  // decision set for its turn while the target still offers it. Without this the rest of the
  // turn ran at the caller's effort and only the first request at the decided one.
  let toolLoopTurnEffort: ComboTurnEffort | undefined;
  if (toolLoopPin && combo.strategy === "jev" && combo.jevEffortMode !== "client") {
    const carried = recallComboTurnEffortForLane(sessionLaneIdFromRequest(req.headers), comboId, toolLoopPin.target);
    const offered = carried ? jevChoiceEfforts(config, toolLoopPin.target, false)?.reasoningEfforts : undefined;
    if (carried && offered && (carried.effort === null ? offered.length === 0 : offered.includes(carried.effort))) {
      toolLoopTurnEffort = carried;
    }
  }

  if (unreadableEncryptedAgentTask && !pick) {
    pick = await pickWithWait({
      eligible: recoveryEligible,
      allowCooldownReprobe: encryptedTaskRecoveryAdmitted,
      now: initialNow,
    });
    if (!pick) {
      discardEncryptedAgentTaskRecovery(
        req,
        (body as { input?: unknown } | undefined)?.input,
        config,
        { parentThreadId: inboundClientThreadId },
      );
      if (!options.abortSignal?.aborted && onlyMuseToolIncompatible()) {
        if (forcedChoiceModel) return refuseMandatoryToolChoice(logCtx, options, forcedChoiceModel);
        return comboUnavailableResponse("No available targets for combo; targets cannot preserve mandatory tool_choice",
          { diagnostics: unsupportedToolChoice(0) });
      }
      return options.abortSignal?.aborted
        ? clientCancelledResponse()
        : comboUnavailable(comboId, undefined,
          comboExclusion(config, comboId, recoveryEligible));
    }
    if (!(await recoverUnreadableEncryptedTask())) {
      return options.abortSignal?.aborted
        ? clientCancelledResponse()
        : unreadableEncryptedAgentTaskResponse(recoveryFailureReason);
    }
  }

  if (!pick) {
    // Every enabled candidate skipped as unrepresentable: the ingress refusal, with no send.
    const protocolRefusal = protocolLanes?.refusal();
    if (protocolRefusal) return protocolRefusal;
    if (onlyReplayIncompatibleTargetsRemain()) return targetIncompatibleResponse();
    if (!options.abortSignal?.aborted && onlyMuseToolIncompatible()) {
      if (forcedChoiceModel) return refuseMandatoryToolChoice(logCtx, options, forcedChoiceModel);
      return comboUnavailableResponse("No available targets for combo; targets cannot preserve mandatory tool_choice",
        { diagnostics: unsupportedToolChoice(0) });
    }
    // A ladder whose only usable members were denied is a policy answer, not an availability one:
    // 403 `model_denied` names what the operator refused, where `combo_unavailable` would read as
    // a transient outage and invite a retry at the same denied destination.
    const denied = denial.response(comboMembers);
    if (denied) return denied;
    return options.abortSignal?.aborted
      ? clientCancelledResponse()
      : comboUnavailable(comboId, undefined, comboExclusion(config, comboId, targetEligible, initialNow, quotaExhausted));
  }
  // OCX-11: an ordered failover combo that starts on a later target than its first one, for any
  // reason (cooling down, provider disabled, cached quota spent, ineligible for this request),
  // makes a proactive hop, so the fallback policy decides before anything is sent. Both ends are
  // the resolved destinations, after provider aliases and blockedModelRedirects.
  const primaryTarget = combo.targets[0];
  // A continuation keeps the model that issued its tool calls, as its lane recorded it when that turn completed,
  // even when the target can no longer be selected or its selector now resolves elsewhere. Override routes never
  // record a lane target.
  const servingRecord = overrideRoute || !isToolLoopContinuation(body) ? undefined : peekComboTargetForLane(config, toolLoopLane, comboId);
  const modelLockTarget = servingRecord ?? primaryTarget;
  const preservedModel = combo.preserveFallbackModel && modelLockTarget
    ? recordedServingModel ?? resolvedComboDestination(config, modelLockTarget).model : undefined;
  // An allowed hop is recorded only once its dispatch is admitted below.
  let pendingHopCommit: (() => void) | undefined;
  // A skip before the first send can replace the picked target; recheck the proactive hop
  // against the replacement once it clears the loop's local admission checks.
  let primaryHopRecheck = false;
  if (!toolLoopPin && (combo.strategy ?? "failover") === "failover" && primaryTarget
    && targetKey(primaryTarget) !== targetKey(pick.target)) {
    // A continuation's lock follows the model of the target its lane remembers, not the first target's.
    if (preservedModel !== undefined
      && resolvedAdmittedDestination(pick.target).model !== preservedModel) {
      return comboModelChangeRefused();
    }
    const proactive = comboPrimaryHop(config, comboId, requestedModel, primaryTarget, pick.target,
      { quotaOnlyFallback: combo.quotaOnlyFallback, admission: options.admission,
        resolveDestination: resolvedAdmittedDestination }, initialNow);
    if (proactive && !proactive.ok) return proactive.response;
    pendingHopCommit = proactive?.commit;
  }
  const reprobeReservation = pick.cooldownReprobeTargets; // Later picks copy the targets, not the reservation.
  let jevDecision: JevDecision | undefined;
  let failedPinEffortDecision: JevDecision | undefined;
  const scopeRefusals: AdmissionModelDeniedError[] = []; // Scope-closed targets, for the earliest-reopening refusal.
  if (combo.strategy === "jev" && !toolLoopPin) {
    // Live spend authority only: consent and the key's current scope.
    const spendAllowed = (scope: typeof admissionScope) => (target: (typeof combo.targets)[number]): boolean => {
      if (!maySpendOnTarget(target) || !subscriptionAllowed(target)) return false;
      if (!scope) return true;
      try {
        const route = routeAdmittedComboTarget(config, admittedBindings, target);
        if (!routeAllowedByScope(scope, route)) scopeRefusals.push(new AdmissionModelDeniedError(clientModelLabel, route, scope));
        return routeAllowedByScope(scope, route);
      } catch (error) {
        if (error instanceof ModelDeniedError) { denial.observe(error); }
        return false;
      }
    };
    // The decision call is a paid send: offer only members that live consent and scope still admit.
    const decisionScope = currentAdmissionScope();
    const bindingForTarget = (target: Pick<{ provider: string; model: string }, "provider" | "model">) => admittedBindings.get(targetKey(target));
    const choices = eligibleJevComboChoices(selectionConfig, comboId,
      target => targetEligible(target) && spendAllowed(decisionScope)(target), Date.now(), pick.cooldownReprobeTargets,
      bindingForTarget, target => jevFallback.recoveryAllowed(target));
    const first = jevFallback.firstChoice(choices);
    if (!first) {
      if (scopeRefusals.length > 0) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(earliestReopeningRefusal(scopeRefusals), logCtx));
      return comboUnavailable(comboId, undefined, comboExclusion(config, comboId, target =>
        targetEligible(target) && target.provider !== JEV_PROVIDER_ID && jevChoiceEfforts(config, target, false) !== undefined));
    }
    const fallbackFor = (choice: JevComboChoice): Pick<JevDecision, "targetKey" | "effort"> => {
      const effort = resolveEffortAtOrBelow("medium", choice.candidate.reasoningEfforts);
      return {
        targetKey: choice.candidate.key,
        effort: effort && isCodexReasoningEffort(effort) ? effort as OcxComboDefaultEffort : null,
      };
    };
    const fallback = fallbackFor(first);
    const decisionStartedAt = Date.now();
    const pinReuse = jevPin?.reuse(
      choices.map(choice => choice.candidate),
      combo.decisionQuotaSignals === true ? { config, tiers: combo.decisionQuotaTiers } : undefined,
    );
    const plaintextTasks = strictReplay && isPlaintextV2AgentMessagesEnabledForModel(config, requestedModel);
    const decide = (candidates: JevCandidate[], fallbackDecision: Pick<JevDecision, "targetKey" | "effort">) =>
      resolveComboJevDecisionSafe({
        combo,
        body,
        readAgentText: (text, fromSlot) => fromSlot && !plaintextTasks ? "" : readableAgentTaskText(text),
        candidates,
        fallback: fallbackDecision,
        config,
        isDestinationAllowed: (providerName, modelId) => routeAllowedByScope(
          decisionScope, { providerName, modelId },
        ),
        ...(combo.decisionQuotaSignals === true ? { decisionQuotaSignals: true, decisionQuotaTiers: combo.decisionQuotaTiers } : {}),
        ...(combo.decisionTrustModelProfiles === true ? { decisionTrustModelProfiles: true } : {}),
        ...(combo.decisionProvider ? { decisionProvider: combo.decisionProvider } : {}),
        ...(combo.decisionModel
          ? {
            decisionModel: combo.decisionModel,
            invokeModel: createJevModelInvoker({
              req,
              config,
              options: { ...options, admissionScope: decisionScope },
              handleResponses: requestDispatchers.handleResponses,
            }),
          }
          : {}),
        ...(combo.decisionTimeoutMs !== undefined ? { timeoutMs: combo.decisionTimeoutMs } : {}),
        estimatedInputTokens: resolveJevEstimatedInputTokens(config, combo, capability, body),
        signal: options.abortSignal,
      });
    let decision: JevDecision;
    let awaitedPinEffort = false;
    if (pinReuse?.decision) {
      const pinned = pinReuse.decision;
      decision = pinned;
      // `effort: "per-turn"` keeps the pinned target and asks only for its effort, offering the
      // pinned target alone. Anything but an applied answer for that target keeps the pinned effort.
      const pinnedChoice = combo.sessionPin?.effort === "per-turn" && combo.jevEffortMode !== "client"
        ? choices.find(choice => choice.candidate.key === pinned.targetKey)
        : undefined;
      if (pinnedChoice && pinnedChoice.candidate.reasoningEfforts.length > 1) {
        awaitedPinEffort = true;
        decision = { ...pinned, pinReason: "session_effort" };
        const fallback = { targetKey: pinned.targetKey, effort: pinned.effort };
        try {
          const effortDecision = await decide([pinnedChoice.candidate], fallback);
          if (effortDecision.gate === "apply" && effortDecision.targetKey === pinned.targetKey) {
            decision = { ...effortDecision, pinned: true, pinReason: "session_effort" };
          } else {
            failedPinEffortDecision = {
              ...effortDecision, ...fallback,
              gate: effortDecision.gate === "apply" ? "invalid" : effortDecision.gate,
            };
          }
        } catch {
          if (options.abortSignal?.aborted) return clientCancelledResponse();
          failedPinEffortDecision = {
            ...fallback, backend: jevDecisionBackendFor(combo), gate: "network",
            latencyMs: Math.max(0, Date.now() - decisionStartedAt),
          };
        }
      }
    } else try {
      decision = await decide(choices.map(choice => choice.candidate), fallback);
    } catch (error) {
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      if (error instanceof DisabledProviderError) { releaseUnusedComboReprobe(comboId, reprobeReservation); return disabledProviderResponse(error.refusal, logCtx); }
      decision = {
        backend: jevDecisionBackendFor(combo),
        ...fallback,
        gate: "network",
        latencyMs: Math.max(0, Date.now() - decisionStartedAt),
      };
    }
    let selected = choices.find(choice => choice.candidate.key === decision.targetKey) ?? first;
    // The target the decision itself chose, before revalidation can reassign `selected`. The hop
    // a later reselection makes is measured from here, not from the replacement.
    const decidedTarget = selected.pick.target;
    const recordDecision = (observedDecision: JevDecision) => logCtx.jevDecision = !options.clientModelLabel || requestedModel === responseModel ? normalizePersistedJevDecision({
      version: 1,
      comboId,
      selected: {
        provider: selected.pick.target.provider,
        model: selected.pick.target.model,
        effort: decision.effort,
      },
      gate: observedDecision.gate,
      latencyMs: observedDecision.latencyMs,
      backend: observedDecision.backend,
      ...(observedDecision.confidence !== undefined ? { confidence: observedDecision.confidence } : {}),
      ...(observedDecision.chosenProbability !== undefined
        ? { chosenProbability: observedDecision.chosenProbability }
        : {}),
      ...(observedDecision.usage ? { usage: observedDecision.usage } : {}),
      ...(observedDecision.quota ? { quota: observedDecision.quota } : {}),
      ...(decision.pinned ? { pinned: true } : {}),
      ...(decision.pinReason ? { pinReason: decision.pinReason } : {}),
    }) : undefined;
    let selectionUnavailable = false;
    if ((!pinReuse?.decision || pick.cooldownReprobeTargets || awaitedPinEffort) && !options.abortSignal?.aborted) {
      // Record the paid decision before anything below can refuse or throw.
      recordDecision(failedPinEffortDecision ?? decision);
      // The decided choices were admitted against the request-start snapshot. Recheck only what
      // can change their spend: availability (cooldowns, reprobe reservations), live consent and
      // the key's current scope. Capability edits made meanwhile apply to the next request.
      let currentChoices: typeof choices;
      try {
        const available = new Set(eligibleJevComboChoices(requestStartComboConfig(selectionConfig, comboId, admissionSnapshot.rawCombo),
          comboId, spendAllowed(currentAdmissionScope()), Date.now(), pick.cooldownReprobeTargets, bindingForTarget,
          target => jevFallback.recoveryAllowed(target))
          .map(choice => choice.candidate.key));
        currentChoices = choices.filter(choice => available.has(choice.candidate.key));
      } catch {
        return options.abortSignal?.aborted ? clientCancelledResponse() : comboUnavailable(comboId);
      }
      const current = currentChoices.find(choice => choice.candidate.key === decision.targetKey
        && (decision.effort === null ? choice.candidate.reasoningEfforts.length === 0
          : choice.candidate.reasoningEfforts.includes(decision.effort)));
      const available = current ?? currentChoices[0];
      if (available) selected = available;
      else selectionUnavailable = true;
      if (!current) {
        // Keep completed decision usage even when no target remains. Old scores and quota
        // selection describe neither a fail-open replacement nor a rejected selection.
        decision = {
          backend: decision.backend,
          ...(available ? fallbackFor(available) : { targetKey: decision.targetKey, effort: decision.effort }),
          gate: decision.gate === "apply" ? "invalid" : decision.gate,
          latencyMs: decision.latencyMs,
          ...(decision.usage ? { usage: decision.usage } : {}),
        };
      }
    }
    if (pinReuse?.released) decision = { ...decision, pinReason: pinReuse.released };
    jevDecision = decision;
    pick = { ...selected.pick, attempted: [targetKey(selected.pick.target)] };
    // Keep effort-call telemetry and take pin attribution from the final selection.
    const observedDecision = failedPinEffortDecision ?? decision;
    recordDecision(observedDecision);
    console.debug("[combo] JEV decision", {
      backend: observedDecision.backend,
      target: comboTargetLogLabel(config, comboId, pick.target),
      effort: decision.effort,
      gate: observedDecision.gate,
      latencyMs: observedDecision.latencyMs,
      ...(decision.pinReason ? { pinReason: decision.pinReason } : {}),
      ...(observedDecision.confidence !== undefined ? { confidence: observedDecision.confidence } : {}),
      ...(observedDecision.chosenProbability !== undefined
        ? { chosenProbability: observedDecision.chosenProbability }
        : {}),
      ...(observedDecision.usage ? { usage: observedDecision.usage } : {}),
    });
    // A completed decision belongs to the parent log even if no model can be dispatched.
    if (selectionUnavailable) {
      return denial.response(comboMembers) ?? comboUnavailable(comboId, undefined, comboExclusion(config, comboId, target =>
        targetEligible(target) && target.provider !== JEV_PROVIDER_ID && jevChoiceEfforts(config, target, false) !== undefined));
    }
    // A reselection the decision made is a hop the pre-loop guard never saw: it ran against the
    // original pick, before the decision. The policy decides the replacement before it is sent.
    if (!toolLoopPin) {
      const hop = comboDecisionHop(config, comboId, requestedModel, decidedTarget, pick.target,
        options.admission);
      if (!hop.ok) return hop.response;
      pendingHopCommit = hop.commit;
    }
  }
  // One immutable combo selection trace, before any child dispatch; child
  // adoption below must never replace it with a concrete child route trace.
  const decision = comboRouteDecisionTrace(config, comboId, pick, responseModel);
  const selectedReason = options.memoryModelPhase
    ? memoryModelRouteReason(options.memoryModelPhase)
    : toolLoopPin ? COMBO_TOOL_LOOP_PIN_REASON : jevDecision?.pinned ? JEV_SESSION_PIN_ROUTE_REASON : undefined;
  logCtx.routeDecision = selectedReason
    ? { ...decision, selected: { ...decision.selected, reason: selectedReason } }
    : decision;

  const originalReasoning = body && typeof body === "object" && !Array.isArray(body)
    ? (body as { reasoning?: unknown }).reasoning
    : undefined;
  const originalRequestedEffortValue = originalReasoning && typeof originalReasoning === "object" && !Array.isArray(originalReasoning)
    ? (originalReasoning as { effort?: unknown }).effort
    : undefined;
  const originalRequestedEffort = typeof originalRequestedEffortValue === "string"
    && isDeclaredReasoningEffort(originalRequestedEffortValue)
    ? originalRequestedEffortValue
    : undefined;
  const restoreOriginalRequestedEffort = (childLog: RequestLogContext, forcedEffort?: string | null): void => {
    if (originalRequestedEffort === undefined) return;
    childLog.requestedEffort = comboRequestedEffortLabel(originalRequestedEffort, childLog.requestedEffort, forcedEffort);
    recordAttemptRequestedEffort(childLog);
  };

  let lastFailure: Response | null = null;
  // Dispatched targets, not attempted picks: it indexes the declared target list so the clamp
  // below can tell how many targets are still entitled to a send.
  let comboTargetsDispatched = 0;
  // A refused hop uses the current child even if exhaustion would report another target.
  let lastFailedChildLog: RequestLogContext | undefined;
  // The target behind `lastFailure`, so the next dispatch can tell a hop from a same-target retry.
  let lastFailedTarget: { provider: string; model: string } | undefined;
  let lastFailedRetryAfter: string | undefined;
  // A skipped Pool target owns the hop decision, but the last dispatched target
  // still owns the answer. Keep its log and overflow classification together (#4149).
  type FailureOwner = {
    response: Response;
    childLog: RequestLogContext;
    upstreamCode?: string;
    classifiesOverflow: boolean;
  };
  let lastSentFailure: FailureOwner | undefined;
  // This is useful only when no target sent. It is never evidence of upstream exhaustion.
  let skippedPoolQuota: FailureOwner | undefined;
  let exhaustionOwner: FailureOwner | undefined;
  const clientOverflowResponse = (source: Response, message?: string): Response => carryReplayRefusalToClient(source,
    (rawBody as { stream?: unknown } | null)?.stream === true
      ? streamingContextOverflowResponse(responseModel, options.translatorBudget, message)
      : jsonContextOverflowResponse(message));
  let zeroOutputLimitFailure: { childLog: RequestLogContext; usage?: OcxUsage } | undefined;
  let lastFailureText: string | undefined;
  const wantsStream = (rawBody as { stream?: unknown } | null)?.stream === true || (body as { stream?: unknown } | null)?.stream === true;
  // Local input admission refusals (#1524), while every failed target so far was one: such a
  // target sent nothing, so an exhausted ladder must not be reported as a provider rejection.
  let localAdmissionRefusals: string[] | undefined = [];
  let toolChoiceRefusalsOnly: boolean | undefined, localRefusalsOnly = true;
  // The first quota/rate-limit refusal of the ladder. A fallback that then refuses its own
  // credential or plan (401/403, or a 400 the ladder hopped past) says nothing about why the
  // request failed: the primary target ran out. Returning that fallback refusal told clients
  // "OpenAI account pool has no usable account credential" while every Claude account was spent.
  let quotaFailure: Response | undefined;
  let quotaFailedChildLog: RequestLogContext | undefined;
  let contextFailure: { response: Response; childLog: RequestLogContext } | undefined;
  let xaiPrivacyFailure: { response: Response; childLog: RequestLogContext } | undefined;
  // Snapshotted before dispatch: a 401/403 inside this ladder cools its own provider, and that
  // fresh cooldown is not a reason the request found no target.
  const quotaCooldownSnapshot = snapshotComboQuotaCooldowns(config, comboId);
  const exhaustedFailure = (targetsExhausted = false): Response => {
    const terminal = exhaustionOwner?.response ?? lastFailure;
    const finalize = (response: Response, childLog = exhaustionOwner?.childLog ?? lastFailedChildLog): Response => {
      if (childLog) adoptFailedChildLog(childLog);
      // A denied reservation normally preserves the immediate failure verbatim.
      // After a Pool skip, the earlier 413 needs the same conversion as at loop end.
      if ((targetsExhausted || response !== lastFailure) && response === exhaustionOwner?.response
        && response.status === 413 && exhaustionOwner.classifiesOverflow) {
        if (localAdmissionRefusals?.length) logCtx.errorCode = "input_admission_refused";
        const localMessage = localAdmissionRefusals?.length
          ? `opencodex refused this turn locally; nothing was sent upstream. No target of this combo `
            + `that was tried can fit its input: ${localAdmissionRefusals.join(" ")} Compact the conversation before retrying.`
          : undefined;
        return clientOverflowResponse(response, localMessage);
      }
      return response;
    };
    if (combo.quotaOnlyFallback && lastFailure) return finalize(lastFailure, lastFailedChildLog);
    if (contextFailure) {
      return finalize(contextFailure.response, contextFailure.childLog);
    }
    if (exhaustionOwner?.upstreamCode === "zero_output_token_limit" && zeroOutputLimitFailure) {
      adoptFailedChildLog(zeroOutputLimitFailure.childLog);
      // The terminal builder normalizes wire usage even when the child supplied none.
      logCtx.clientResponseUsage = "synthetic";
      return wantsStream
        ? streamingIncompleteResponse(responseModel, zeroOutputLimitFailure.usage, "max_output_tokens", options.translatorBudget)
        : jsonIncompleteResponse(responseModel, zeroOutputLimitFailure.usage, "max_output_tokens");
    }
    if (targetsExhausted && toolChoiceRefusalsOnly === true && forcedChoiceModel) return finalize(refuseMandatoryToolChoice(logCtx, options, forcedChoiceModel));
    if (targetsExhausted && toolChoiceRefusalsOnly === true) return finalize(comboUnavailableResponse("No available targets for combo; attempted targets cannot preserve mandatory tool_choice", { diagnostics: unsupportedToolChoice(comboTargetsDispatched) }));
    if (terminal?.status === 429 || terminal?.status === 402) return finalize(terminal);
    // Even without a send, an input refusal needs the client's overflow handling.
    if (!lastSentFailure && skippedPoolQuota && !quotaFailure && !xaiPrivacyFailure && terminal?.status !== 413) {
      return finalize(skippedPoolQuota.response, skippedPoolQuota.childLog);
    }
    const privacyOrLastFailure = () => xaiPrivacyFailure
      ? finalize(xaiPrivacyFailure.response, xaiPrivacyFailure.childLog)
      : finalize(terminal!);
    if (!terminal || ![400, 401, 403].includes(terminal.status)) return privacyOrLastFailure();
    if (quotaFailure) return finalize(quotaFailure, quotaFailedChildLog);
    // The quota-refused target was cooled before this request picked, so the ladder never saw
    // its refusal. The cooldown, with its Retry-After, is still the honest answer.
    let quotaCooldownUntil: number | undefined;
    let quotaCooledTargets = 0;
    const now = Date.now();
    for (const { target, cooldownUntil } of quotaCooldownSnapshot) {
      if (cooldownUntil <= now) continue;
      try {
        if (!targetEligible(target)) continue;
      } catch {
        // An eligibility check can exhaust the translator budget; it is not quota evidence.
        continue;
      }
      quotaCooldownUntil = Math.min(quotaCooldownUntil ?? cooldownUntil, cooldownUntil);
      quotaCooledTargets += 1;
    }
    const remainingQuotaCooldownMs = quotaCooldownUntil === undefined ? 0 : quotaCooldownUntil - Date.now();
    return remainingQuotaCooldownMs > 0
      ? finalize(comboUnavailableResponse("No available targets for combo", {
        retryAfter: String(Math.max(1, Math.ceil(remainingQuotaCooldownMs / 1000))),
        // Only quota-cooled eligible targets can produce this answer, so its class is quota.
        diagnostics: comboUnavailableDiagnostics(combo.targets.length, comboTargetsDispatched,
          Array.from({ length: quotaCooledTargets }, () => "quota" as const)),
      })) : privacyOrLastFailure();
  };
  // The caller's output ceiling, captured once so a floor applied to one target never
  // leaks into the next. An established parent estimate wins; otherwise (combo dispatch
  // precedes request preparation) the caller's own positive cap is reserved.
  const callerBudget = isPlainObject(body) ? body.max_output_tokens : undefined;
  const callerOutputCeilingTokens = logCtx.spendOutputCeilingTokens
    ?? (typeof callerBudget === "number" && Number.isFinite(callerBudget) && callerBudget > 0
      ? Math.trunc(callerBudget) : undefined);
  while (pick) {
    if (options.abortSignal?.aborted) return clientCancelledResponse();
    const firstComboTarget = comboTargetsDispatched === 0;
    // The physical destination after provider aliases and blockedModelRedirects: hops are
    // classified by where the request really goes, not by the selector the combo names. Null when
    // the destination is denied (recorded by `denial.route`); a denied pick is never dispatched.
    const targetResolvedProvider = resolveComboTargetProvider(config, pick.target);
    let targetRoute: ReturnType<typeof denial.route>;
    let bindingUnavailable = false;
    try {
      targetRoute = denial.route(pick.target.provider, pick.target.model);
    } catch (error) {
      // An admitted namespace binding that became unusable is a skipped member, not a ladder failure.
      if (!(error instanceof ComboCodexAccountBindingUnavailableError)) throw error;
      targetRoute = null;
      bindingUnavailable = true;
    }
    if (agyToolHandoffOnly && targetRoute?.provider.adapter !== "agy-acp") return toolLoopTargetUnavailableResponse();
    const dispatchScope = currentAdmissionScope();
    const scopeAllowed = targetRoute !== null && routeAllowedByScope(dispatchScope, targetRoute);
    let paidSource: RouteResult | undefined;
    if (targetRoute === null || !scopeAllowed || !maySpendOnTarget(pick.target, targetRoute)
      || !subscriptionAllowed(pick.target, targetRoute, source => { paidSource = source; })) {
      if (scopeAllowed && combo.quotaOnlyFallback) return comboMeteredConsentRefused();
      if (!scopeAllowed && targetRoute !== null) scopeRefusals.push(new AdmissionModelDeniedError(clientModelLabel, targetRoute, dispatchScope));
      const skipped: ComboPick = pick;
      pick = combo.quotaOnlyFallback && !bindingUnavailable ? null : await pickWithWait({
        exclude: skipped.attempted,
        eligible: targetEligible,
        allowCooldownReprobe: false,
        cooldownReprobeTargets: Object.entries(skipped.cooldownReprobeTargets ?? {}),
      });
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      if (!pick) {
        // A scope refusal keeps the child's own 403; a consent refusal ends like any exhausted ladder.
        if (!scopeAllowed && targetRoute !== null) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(earliestReopeningRefusal(scopeRefusals), logCtx));
        // A member that was permitted and attempted owns the answer here: the policy refusal
        // belongs to a ladder with no permitted destination left, so lastFailure comes first.
        if (lastFailure) return exhaustedFailure();
        return denial.response(comboMembers) ?? comboUnavailable(comboId);
      }
      if (firstComboTarget) primaryHopRecheck = true;
      jevDecision = undefined;
      toolLoopTurnEffort = undefined;
      continue;
    }
    if (admittedJevFallback && firstComboTarget) jevFallback.setSelectedModel(targetRoute.modelId);
    if (firstComboTarget) {
      const hop = jevFallback.checkFirstPaidHop(requestedModel, paidSource, targetRoute, pendingHopCommit);
      if (!hop.ok) return hop.response;
      pendingHopCommit = hop.commit;
    }
    if (preservedModel !== undefined && targetRoute.modelId !== preservedModel) {
      if (lastFailedChildLog) adoptFailedChildLog(lastFailedChildLog);
      return comboModelChangeRefused();
    }
    if (firstComboTarget && primaryHopRecheck) {
      primaryHopRecheck = false;
      if (!toolLoopPin && (combo.strategy ?? "failover") === "failover" && primaryTarget) {
        const proactive = targetKey(primaryTarget) === targetKey(pick.target) ? undefined
          : comboPrimaryHop(config, comboId, requestedModel, primaryTarget, pick.target,
            { quotaOnlyFallback: combo.quotaOnlyFallback, admission: options.admission,
              resolveDestination: resolvedAdmittedDestination }, Date.now());
        if (proactive && !proactive.ok) return proactive.response;
        pendingHopCommit = proactive?.commit;
      }
    }
    // Selection-free hard-lock preflight grants no hop. Enforce this actual first destination
    // against the locked source, after aliases and redirects resolve.
    if (firstComboTarget && options.mainHardLockFallbackOverride) {
      const hop = guardFallbackHop(config, {
        site: "combo",
        route: `combo/${comboId}`,
        aliases: [requestedModel],
        from: { provider: OPENAI_CODEX_PROVIDER_ID, model: options.mainHardLockFallbackOverride.sourceModel },
        to: { provider: targetRoute.providerName, model: targetRoute.modelId },
        trigger: "hard_lock",
        admission: options.admission,
      });
      if (!hop.ok) return hop.response;
      const declaredCommit = pendingHopCommit;
      pendingHopCommit = declaredCommit ? () => { declaredCommit(); hop.commit(); } : hop.commit;
    }
    // OCX-11: every later dispatch after a failure is a hop when the target changed. One check
    // here covers the ordinary failover pick and the recovery picks alike.
    if (!firstComboTarget && lastFailure && lastFailedTarget) {
      const hop = guardFallbackHop(config, {
        site: "combo",
        route: `combo/${comboId}`,
        aliases: [requestedModel],
        from: lastFailedTarget,
        to: { provider: targetRoute.providerName, model: targetRoute.modelId },
        trigger: combo.quotaOnlyFallback || (admittedJevFallback && !jevFallback.paidRetryBlocked)
          ? "quota_exhausted" : fallbackTriggerForStatus(lastFailure.status, lastFailureText),
        admission: options.admission,
        failureStatus: lastFailure.status,
        retryAfter: lastFailedRetryAfter ?? null,
      });
      if (!hop.ok) {
        if (lastFailedChildLog) adoptFailedChildLog(lastFailedChildLog);
        return hop.response;
      }
      pendingHopCommit = hop.commit;
    }
    // The inherited spend tracker observes this parent log, before the child has its own label.
    logCtx.spendPoolId = targetRoute.providerName;
    // Combo prepays before its child normalizes the route; the parent tracker must
    // already see this target's effective cap rather than a previous target's cap.
    const spendProvider = resolveWireProtocolOverride(targetRoute.providerName, targetRoute.modelId,
      targetRoute.provider, options.inboundWire ?? "responses", targetRoute.staticPolicy);
    const outputBudget = effectiveOutputBudget(spendProvider, callerBudget,
      options.inboundWire === "anthropic" || options.inboundWire === "chat");
    if (outputBudget !== callerBudget && typeof outputBudget === "number" && outputBudget > 0) {
      logCtx.spendOutputCeilingTokens = Math.trunc(outputBudget);
    } else if (callerOutputCeilingTokens === undefined) {
      delete logCtx.spendOutputCeilingTokens;
    } else {
      logCtx.spendOutputCeilingTokens = callerOutputCeilingTokens;
    }
    // Derive the target's allowance before booking its initial send; the booking occupies it.
    const targetSendBudget = comboSendScope
      ? comboTargetSendBudget(comboSendScope, combo.targets.length - 1 - comboTargetsDispatched)
      : options.sendBudget;
    // Every target prepays one send. Only its child may consume that booking; later targets
    // remain bounded by the shared total, transition ledger and per-target holdback.
    // `countedExternally` is required: the child charges its own physical sends against this
    // booking through the exact permit, and charging here as well would halve the cap.
    const hopDecision = comboSendScope?.reserveDispatch({
      sendClass: firstComboTarget ? "initial" : "combo-failover",
      targetKey: `${pick.target.provider}/${pick.target.model}`,
      countedExternally: true,
    });
    if (hopDecision && !hopDecision.allowed && firstComboTarget) {
      // A refused initial reservation authorizes no child send and has no upstream failure to return.
      return formatErrorResponse(429, SEND_BUDGET_EXHAUSTED_CODE, "request send budget exhausted before combo dispatch");
    }
    else if (hopDecision && !hopDecision.allowed) {
      // Out of budget is not this target's failure. The established exhaustion contract is to
      // return the last real upstream answer with its status, headers and any quota body
      // intact rather than to mint a synthetic error, and a later target only exists because
      // an earlier one already recorded one.
      return exhaustedFailure();
    }
    // Admitted: only now is a guarded hop to this target recorded as taken.
    pendingHopCommit?.();
    pendingHopCommit = undefined;
    const initialSend = hopDecision?.allowed ? { permit: hopDecision.permit, producerOwned: false } : undefined;
    try {
    comboTargetsDispatched += 1;
    const targetOutputCeiling = resolveOutputCeiling(
      targetRoute.provider,
      targetRoute.providerName,
      targetRoute.modelId,
    );
    const childLog: RequestLogContext = {
      model: pick.target.model,
      provider: pick.target.provider,
      comboTarget: pick.target,
      comboWriterGeneration: pick.writerGeneration,
      comboTargetOutputCeiling: targetOutputCeiling,
      comboQuotaOnlyFallback: combo.quotaOnlyFallback,
      ...(logCtx.conversationId ? { conversationId: logCtx.conversationId, conversationIdIsHermesFallback: logCtx.conversationIdIsHermesFallback } : {}),
      ...(logCtx.affinityLane ? { affinityLane: logCtx.affinityLane } : {}),
      ...(logCtx.surface ? { surface: logCtx.surface } : {}),
    };
    // A link turn's child reads its upstream only as the client drains, as the parent would (#8601).
    bindLinkTurnChild(logCtx, childLog);
    const targetReasoningEfforts = supportedLadderFor({
      provider: targetRoute.provider,
      modelId: targetRoute.modelId,
    });
    const initialJevDecision = firstComboTarget ? jevDecision : undefined;
    // The effort a decision owns on this dispatch: its own first request, or the turn a
    // tool-loop continuation resumes. Failover targets keep ordinary Combo policy either way.
    const turnEffort: ComboTurnEffort | undefined = initialJevDecision
      ?? (firstComboTarget ? toolLoopTurnEffort : undefined);
    // `client` keeps the decision's target but not its tier: the caller and the target ladder
    // own the wire effort, so a provider whose effort swaps the upstream model id is never
    // re-tiered mid-session and its prompt cache survives the turn.
    const jevEffortApplies = turnEffort !== undefined && combo.jevEffortMode !== "client";
    const childInput = options.droidDefaultEffort && isPlainObject(body) ? { ...body } : body;
    applyDroidResponsesReasoningDefault(childInput, options.droidDefaultEffort, {
      provider: targetRoute.provider,
      modelId: targetRoute.modelId,
    });
    const childBody = concreteComboRequestBody(
      childInput,
      pick.target,
      jevEffortApplies ? turnEffort.effort : combo.defaultEffort,
      jevEffortApplies && turnEffort.effort === null ? [] : targetReasoningEfforts,
      combo.reasoningEffortMode,
      jevEffortApplies
        ? (turnEffort.effort === null ? "fallback" : "force")
        : combo.defaultEffortMode,
    );
    if (comboAdvertisesEffortUnion(combo.capabilityPolicy, combo.reasoningEffortMode)) {
      clampComboCallerEffort(childBody, targetReasoningEfforts, pick.target);
    }
    if (turnEffort) {
      if (jevEffortApplies) delete childBody.service_tier;
      if (jevEffortApplies && turnEffort.effort !== null) {
        const childReasoning = childBody.reasoning;
        const preservedReasoning = childReasoning && typeof childReasoning === "object" && !Array.isArray(childReasoning)
          ? childReasoning as Record<string, unknown>
          : {};
        childBody.reasoning = { ...preservedReasoning, effort: turnEffort.effort };
        delete childBody.reasoning_effort;
        delete childBody.thinking_budget;
        delete childBody.thinking;
      }
    }
    const childHeaders = buildComboChildHeaders(req.headers);
    const childRequest = new Request(req.url, {
      method: req.method,
      headers: childHeaders,
      body: JSON.stringify(childBody),
    });
    linkRequestSessionLane(req, markInternalRequestBody(childRequest));
    let resolvedAuth: CodexAuthContext | undefined;
    let terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
    const started = Date.now();
    const attempt = beginRequestAttempt(
      (logCtx.attempts?.length ?? 0) + 1,
      targetResolvedProvider.namespaced ? targetResolvedProvider.providerName : pick.target.provider,
      // The id the child wire will actually send, not the selector the combo named. A target may
      // be an alias, and `routeConcreteModel` above is where it becomes the provider's native id;
      // recording the alias here would describe a request that never left (the adapter resolves
      // the id before it reads any per-model list).
      targetRoute.modelId,
      targetResolvedProvider.provider?.adapter ?? targetRoute.provider.adapter,
    );
    childLog.activeAttempt = attempt;
    if (originalRequestedEffort !== undefined) {
      childLog.requestedEffort = originalRequestedEffort;
      recordAttemptRequestedEffort(childLog);
    }
    childLog.activeAttemptStartedAt = started;
    childLog.attempts = logCtx.attempts ??= [];
    childLog.attempts.push(attempt);
    // A key or account rotation inside this target seals the previous segment as its own attempt
    // and moves `childLog.activeAttemptStartedAt` forward (noteProviderAttemptSend). Timing the
    // live segment from the target's start would count every sealed segment a second time.
    const segmentStartedAt = (): number => childLog.activeAttemptStartedAt ?? started;
    let attemptRetained = false;
    const retainCancelledAttempt = (): void => {
      if (attemptRetained) return;
      sealRequestAttemptIdentity(
        attempt,
        childLog.provider,
        childLog.providerAdapter ?? attempt.adapter,
        childLog.accountLogLabel,
      );
      finishRequestAttempt(attempt, 499, Date.now() - segmentStartedAt(), childLog.usage);
      attemptRetained = true;
    };
    // The row is written from `logCtx`, which copies `childLog` only when the child commits. A
    // bridge child binds its usage later, at the terminal frame, so the binding is forwarded here
    // after that point. Left on `childLog`, the row would re-read the bridged wire instead of the
    // adapter's usage, and that wire has no providerCredits and a context-derived input count.
    // A binding that arrives before the commit waits for it, and a child that never commits
    // forwards nothing: both flags belong to this target only.
    let childCommitted = false;
    let childUsageBound = false;
    const forwardChildUsage = (): void => {
      if (!childCommitted || !childUsageBound) return;
      logCtx.usageFromBridge = true;
      if (childLog.usage) logCtx.usage = childLog.usage;
      if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
    };
    const completedTarget = { provider: pick.target.provider, model: pick.target.model };
    const writerGeneration = pick.writerGeneration;
    const servingPick = pick;
    let comboSuccessSettled = false;
    const settleServingSuccess = (): void => {
      if (comboSuccessSettled) return;
      comboSuccessSettled = true;
      if (replacing) retireComboAgyLane(replacing);
      noteComboSuccess(comboId, combo, servingPick.target, writerGeneration);
      settleComboReprobeSuccess(servingPick);
    };
    let hostedWebSearchStream = false;
    let consumedChildFailure: ConsumedComboFailure | undefined;
    let nativeChildDispatched = false;
    let preflightModelRefusal: CodexAccountModelRefusal | undefined;
    // Filled by a bridge child with the route it settled on. A native child sends to the planned route.
    const childRoute: { route?: RouteResult; identity?: string } = {};
    // The transport sends to the live row of its destination's provider, so a child that settled on the planned
    // provider, model and Codex account sends where this attempt planned. Another destination means a redirect
    // or an account binding changed while the child prepared.
    const childDestinationMoved = (): boolean => childRoute.route !== undefined
      && (childRoute.route.providerName !== targetRoute.providerName || childRoute.route.modelId !== targetRoute.modelId
        || childRoute.route.codexAccountId !== targetRoute.codexAccountId);
    const callbackGate = createChildPassthroughCallbackGate({
      ...options,
      onResponseComplete: model => {
        if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
        if (hostedWebSearchStream) settleServingSuccess();
        // The live config can change while the child is streaming. Never retain credentials.
        const currentCombo = getCombo(config, comboId);
        const provider = resolveComboTargetProvider(config, completedTarget).provider;
        if (!options.compactionRoutingOverride && !options.mainHardLockFallbackOverride
          && provider && provider.disabled !== true
          && currentCombo?.targets.some(target => targetKey(target) === targetKey(completedTarget))) {
          const childMoved = childDestinationMoved();
          const servedRouteIdentity = childMoved ? childRoute.identity : comboToolLoopRouteIdentity(targetRoute);
          rememberComboForLane(
            toolLoopLane, comboId, completedTarget, model, writerGeneration,
            jevEffortApplies ? turnEffort : undefined,
            combo.quotaOnlyFallback ? servedRouteIdentity : undefined,
            childMoved ? childRoute.route?.modelId : targetRoute.modelId,
          );
          // A failed effort decision only refreshes the live pin, which another turn may have updated.
          jevPin?.complete(targetKey(completedTarget), failedPinEffortDecision ? undefined : initialJevDecision, writerGeneration);
        }
        options.onResponseComplete?.(model);
      },
      onNativePassthroughTerminal: status => {
        // A committed stream can acquire terminal metadata after preflight copied
        // the child log. Publish it before the outer logger finalizes, but only
        // through the gate: discarded attempts must never affect the parent.
        publishComboChildTerminalLog(logCtx, childLog);
        if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
        // A committed stream that ends failed is a target failure too; incomplete is an answer.
        if (status === "failed") jevPin?.forget();
        else settleServingSuccess();
        options.onNativePassthroughTerminal?.(status);
      },
    });
    let response: Response;
    let sendRefused = false;
    if (spendProvider.adapter === "agy-acp") {
      const agyOutcome = await executeComboAgyDelegation({
        req, body: childBody, comboId, config: selectionConfig, target: pick.target, targetRoute, responseModel, lane: toolLoopLane,
        ownerPrincipal: replayPrincipal.clientPrincipalId ?? "anonymous", admission: options.admission, effort: jevEffortApplies ? turnEffort?.effort : combo.defaultEffort,
        abortSignal: options.abortSignal, replacing,
        sendRefusal: () => agySendRefusal(pick!.target, targetRoute), dispatchPermit: initialSend?.permit, onPrompt: () => noteAttemptSend(attempt, undefined),
        onFirstOutput: () => {
          attempt.firstOutputMs = Math.max(0, Date.now() - segmentStartedAt());
          options.onFirstOutput?.();
        },
        onSuccess: info => { settleServingSuccess(); if (!overrideRoute) { rememberComboForLane(toolLoopLane, comboId, completedTarget, info.model, writerGeneration, jevEffortApplies ? turnEffort : undefined, combo.quotaOnlyFallback ? comboToolLoopRouteIdentity(targetRoute) : undefined, targetRoute.modelId); jevPin?.complete(targetKey(completedTarget), failedPinEffortDecision ? undefined : initialJevDecision, writerGeneration); } },
      });
      if (agyOutcome.ok) {
        Object.assign(childLog, { provider: targetRoute.providerName, providerAdapter: "agy-acp",
          model: targetRoute.modelId, resolvedModel: targetRoute.modelId, usage: agyOutcome.usage });
        Object.assign(logCtx, childLog, { model: responseModel, provider: "combo", comboId, comboTarget: pick.target,
          activeAttempt: attempt, activeAttemptStartedAt: segmentStartedAt() });
        if (options.protocolSource?.inbound === "messages") options.protocolSource.onChildCommitted?.(childLog, false);
        if (!agyOutcome.incomplete) options.onResponseComplete?.(targetRoute.modelId);
        attemptRetained = true;
        return agyOutcome.response;
      }
      if (!agyOutcome.retryable) {
        if (attempt.sendCount) jevPin?.forget();
        finishRequestAttempt(attempt, agyOutcome.status, Date.now() - segmentStartedAt(), childLog.usage);
        adoptFailedChildLog(childLog);
        attemptRetained = true;
        return agyOutcome.response;
      }
      response = agyOutcome.response;
    } else try {
      const currentTargetProvider = pick.target.provider;
      const remainingTargets = combo.strategy === "jev"
        ? combo.targets.filter(target => !pick!.attempted.includes(targetKey(target)))
        : combo.targets.slice(pick.targetIndex + 1);
      const deferCodexResetDerivedCooldown = (combo.strategy === "failover" || combo.strategy === "jev")
        && remainingTargets.some(target =>
          target.provider === currentTargetProvider
          && targetEligible(target)
          && !isComboTargetInCooldown(comboId, target),
        );
      const comboSpeedTiers = targetSpeedTiersForCombo(combo.targets, pick.target, targetRoute.credentialDomainRewrite);
      const nativeChild = protocolLanes?.nativeChild(
        pick.target, targetRoute, targetSendBudget, turnEffort, jevEffortApplies, comboSpeedTiers, combo.jevQuotaPacing === true,
      );
      nativeChildDispatched = nativeChild !== undefined;
      // The child still waits on preparation and provider pacing, so its physical send checks the
      // key's live scope and paid consent again. The live Combo rule, target and destination row count as
      // well as the admitted ones, so a target marked paid, a quota-only rule turned on or a destination that
      // became a paid API during the wait needs consent.
      const admittedTarget = pick.target;
      const pinnedSend = pinnedRouteIdentity !== undefined && pick === toolLoopPin;
      // A pinned continuation must reach the target that issued its calls: the route this attempt planned and the
      // selector's live resolution must still be the recorded one, and the bridge child must not have moved.
      const pinnedRouteChanged = (): boolean => comboToolLoopRouteIdentity(targetRoute) !== pinnedRouteIdentity
        || childDestinationMoved()
        || !comboStillHasTarget(liveConfig, comboId, admittedTarget)
        || !pinnedRouteStillResolves(selectionConfig, targetKey(admittedTarget), pinnedRouteIdentity);
      const sendRefusal = (): Response | undefined => {
        if (keyRemoved() || !routeAllowedByScope(currentAdmissionScope(), targetRoute)) {
          return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(clientModelLabel, targetRoute, currentAdmissionScope()), logCtx));
        }
        const jevSendRefusal = jevFallback.sendRefusal(
          admittedTarget, nativeChild?.route ?? childRoute.route ?? targetRoute, requestedModel, () => comboUnavailable(comboId),
        );
        if (jevSendRefusal) return jevSendRefusal;
        if (pinnedSend && pinnedRouteChanged()) return toolLoopTargetUnavailableResponse();
        // The model lock also covers the model the bridge child settled on.
        if (preservedModel !== undefined && childRoute.route !== undefined && childRoute.route.modelId !== preservedModel) {
          return comboModelChangeRefused();
        }
        // The bridge child resolves its own route, so the destination it settled on needs consent as well.
        return jevFallback.sendConsentRefusal(admittedTarget, targetRoute, childRoute.route);
      };
      const admitted = await runWithSendAdmission(sendRefusal, async () => nativeChild ? await dispatchNativeComboChild({
        source: options.protocolSource!,
        plan: nativeChild,
        comboDispatchPermit: hopDecision?.allowed ? hopDecision.permit : undefined,
        logCtx,
        childLog,
        attempt,
        startedAt: started,
        ...(options.turnAdmissionLease ? { turnAdmissionLease: options.turnAdmissionLease } : {}),
        // Attempt-relative TTFT, recorded here for the same reason as the bridge child below.
        onFirstOutput: () => {
          if (!sealedCredentialRefusals.has(attempt) && attempt.firstOutputMs === undefined) {
            attempt.firstOutputMs = Math.max(0, Date.now() - segmentStartedAt());
          }
          options.onFirstOutput?.();
        },
        callbacks: {
          onTerminal: callbackGate.onTerminal,
          onCancel: callbackGate.onCancel,
          onResponseComplete: callbackGate.onResponseComplete,
        },
      }) : await requestDispatchers.handleResponses(childRequest, config, childLog, {
        ...options,
        admissionScope: dispatchScope,
        plaintextV2Decision: strictReplay,
        replayPrincipal,
        // A bridge child is a concrete route; the native source belongs to this loop only.
        ...(options.protocolSource ? { protocolSource: undefined } : {}),
        // After the spread: the child must run on THIS target's ladder, not on the holder the
        // parent arrived with.
        sendBudget: targetSendBudget,
        comboAttempt: true,
        ...(targetRoute.codexAccountNamespace !== undefined && targetRoute.codexAccountId !== undefined
          ? { comboExpectedCodexAccount: {
            namespace: targetRoute.codexAccountNamespace,
            accountId: targetRoute.codexAccountId,
          } }
          : {}),
        comboSpeedTiers,
        jevQuotaPacing: combo.jevQuotaPacing === true,
        comboChildRoute: childRoute,
        comboVisionSidecar,
        ...(omittingImages ? { comboOmitImages: true }
          : capability.requiresVisionPlan(admittedTarget) ? { comboRequiresVisionPlan: true } : {}),
        ...(capability.unservable === "context" ? { comboContextDegraded: true } : {}),
        comboInitialSend: initialSend,
        comboDispatchPermit: hopDecision?.allowed ? hopDecision.permit : undefined,
        comboReplaySnapshot,
        deferCodexResetDerivedCooldown,
        onBridgeUsageBound: () => {
          childUsageBound = true;
          forwardChildUsage();
        },
        onHostedWebSearchStream: () => { hostedWebSearchStream = true; },
        onWebSearchLocalFailure: () => {
          if (childCommitted) carryLocalFailureState(childLog, logCtx);
        },
        // Attempt-relative TTFT is recorded HERE (not via childLog.firstOutputMs — a later
        // Object.assign(logCtx, childLog) would overwrite the request-relative value).
        onFirstOutput: () => {
          if (!sealedCredentialRefusals.has(attempt) && attempt.firstOutputMs === undefined) {
            attempt.firstOutputMs = Math.max(0, Date.now() - segmentStartedAt());
          }
          options.onFirstOutput?.();
        },
        onCodexAuthContextResolved: value => { resolvedAuth = value; },
        setTerminalOutcomeRecorder: value => { terminalRecorder = value; },
        onConsumedComboFailure: value => { consumedChildFailure = value; },
        onStoredPool401ReplayDispatched: () => { storedPool401ReplayDispatched = true; },
        onNativePassthroughTerminal: callbackGate.onTerminal,
        onNativePassthroughCancel: callbackGate.onCancel,
        onResponseComplete: callbackGate.onResponseComplete,
      }));
      sendRefused = admitted.refused;
      response = admitted.response;
      // Both lanes applied the initial choice before provider pins/caps; retain those transitions.
      restoreOriginalRequestedEffort(childLog, jevEffortApplies ? turnEffort?.effort : undefined);
    } catch (error) {
      callbackGate.discard();
      if (options.abortSignal?.aborted) {
        retainCancelledAttempt();
        return clientCancelledResponse();
      }
      jevPin?.forget();
      finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), childLog.usage);
      throw error;
    }

    if (options.abortSignal?.aborted) {
      callbackGate.discard();
      retainCancelledAttempt();
      return clientCancelledResponse();
    }

    if (sendRefused) {
      callbackGate.discard();
      finishRequestAttempt(attempt, response.status, Date.now() - segmentStartedAt(), childLog.usage);
      return response;
    }

    // A native Chat child reports a pre-stream failure by status before any byte, so its body
    // is never peeked; a non-OK one takes the ordinary failure path below.
    if (response.ok && !runTurnAdapterSseResponses.has(response) && clientWireOf(response) === undefined) {
      const nativePassthrough = isNativePassthroughSseResponse(response);
      const eagerRelay = isEagerRelaySseResponse(response);
      let preflight;
      try {
        preflight = await preflightComboStreamResponse(response, childLog, undefined, {
          signal: options.abortSignal,
          requiredToolPrelude: childLog.providerAdapter === "openai-responses" && requiredToolContractOf(rawBody) !== undefined,
          degeneratePrelude: true,
        });
      } catch (error) {
        callbackGate.discard();
        if (options.abortSignal?.aborted) {
          retainCancelledAttempt();
          return clientCancelledResponse();
        }
        jevPin?.forget();
        finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), childLog.usage);
        throw error;
      }
      if (preflight.kind === "failed") {
        callbackGate.discard();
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
      callbackGate.discard();
      await response.body?.cancel().catch(() => undefined);
      retainCancelledAttempt();
      return clientCancelledResponse();
    }

    if (response.ok) {
      sealRequestAttemptIdentity(
        attempt,
        childLog.provider,
        childLog.providerAdapter ?? attempt.adapter,
        childLog.accountLogLabel,
      );
      attemptRetained = true;
      // Native SSE can carry a failed verdict after HTTP acceptance, including after preflight.
      // A hosted web-search stream settles only when the loop reports a completed response.
      if (!isNativePassthroughSseResponse(response) && !hostedWebSearchStream) settleServingSuccess();
      carryProxyErrorContext(childLog, logCtx);
      const servingWireModel = childLog.wireModel ?? childLog.model;
      Object.assign(logCtx, childLog, {
        client: logCtx.client,
        requestedModel: responseModel,
        requestedAlias: logCtx.requestedAlias,
        model: responseModel,
        provider: "combo",
        comboId,
        comboTarget: pick.target,
        comboWriterGeneration: pick.writerGeneration,
        comboTargetOutputCeiling: targetOutputCeiling,
        routeDecision: logCtx.routeDecision,
        attempts: logCtx.attempts,
        activeAttempt: attempt,
        activeAttemptStartedAt: segmentStartedAt(),
        wireModel: servingWireModel && servingWireModel !== responseModel ? servingWireModel : undefined,
        resolvedModel: childLog.resolvedModel ?? childLog.model,
      });
      carryLocalFailureState(childLog, logCtx);
      options.onCodexAuthContextResolved?.(resolvedAuth);
      options.setTerminalOutcomeRecorder?.((status, httpStatusOverride) => {
        if (isPausedTurn(childLog)) rememberPausedTurn(logCtx);
        if (status !== "failed" && !hostedWebSearchStream) settleServingSuccess();
        terminalRecorder?.(status, httpStatusOverride);
      });
      if (options.protocolSource?.inbound === "messages") {
        options.protocolSource.onChildCommitted?.(childLog, clientWireOf(response) === "messages");
      }
      callbackGate.commit();
      childCommitted = true;
      forwardChildUsage();
      return response;
    }

    callbackGate.discard();
    if (response.status === 499) {
      retainCancelledAttempt();
      return clientCancelledResponse();
    }
    let failure: ConsumedComboFailure;
    try {
      failure = consumedChildFailure
        ?? await consumeComboFailure(response, options.abortSignal, Date.now(), childLog);
      if (hasProxyErrorMessage(childLog, failure.upstreamMessage ?? "", { type: failure.upstreamType, code: failure.upstreamCode })) markProxyError(failure.response);
      if (preflightModelRefusal !== undefined) failure = { ...failure, codexModelRefusal: preflightModelRefusal };
    } catch (error) {
      if (options.abortSignal?.aborted) {
        retainCancelledAttempt();
        return clientCancelledResponse();
      }
      jevPin?.forget();
      finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), childLog.usage);
      throw error;
    }
    if (options.abortSignal?.aborted) {
      retainCancelledAttempt();
      return clientCancelledResponse();
    }
    // A member's local late-attribution refusal reaches the client only as the literal constant
    // envelope: swap the response, keep every classification input, and skip the overflow rewrite.
    const lateAttributionRefusal = isLateAttributionRefusal(failure);
    if (lateAttributionRefusal) failure = { ...failure, response: lateAttributionLimitResponse() };
    sealRequestAttemptIdentity(
      attempt,
      childLog.provider,
      childLog.providerAdapter ?? attempt.adapter,
      childLog.accountLogLabel,
    );
    finishRequestAttempt(
      attempt,
      failure.response.status,
      Date.now() - segmentStartedAt(),
      failure.usage ?? childLog.usage,
    );
    if (failure.nonReplayable && options.protocolSource?.inbound === "messages") {
      options.protocolSource.onChildFailed?.(childLog, nativeChildDispatched);
    }
    const visionDescriptionRefused = isComboVisionDescriptionRefusal(failure.response);
    if (visionDescriptionRefused) visionRejectedTargets.add(targetKey(pick.target));
    const replayRefusal = recordSyntheticReplayRefusal(childLog, failure.response);
    if (replayRefusal) {
      childLog.errorCode = isReplayRefusalCode(failure.upstreamCode) ? failure.upstreamCode : UPSTREAM_RESET_REPLAY_REFUSED_CODE;
      if (!sealedCredentialRefusals.has(attempt)) attempt.errorCode = childLog.errorCode;
    }
    if (failure.upstreamCode === "input_admission_refused" && attempt.sendCount === 0) {
      attempt.errorCode = failure.upstreamCode;
      localAdmissionRefusals?.push(failure.upstreamMessage ?? "");
    } else {
      localAdmissionRefusals = undefined;
    }
    attemptRetained = true;
    lastFailure = failure.response;
    lastFailureText = failure.classificationText;
    toolChoiceRefusalsOnly = (toolChoiceRefusalsOnly ?? true) && isMandatoryToolChoiceRefusal(failure.response);
    forcedChoiceModel ??= forcedToolChoiceRefusalModel(failure.response);
    const localDeadline = failure.response.status === 504 && upstreamErrorIsLocal(childLog);
    // A real target failure ends the session pin (#7525). A kill switch is not one.
    if (isDisabledProviderFailure(failure)) { if (localRefusalsOnly && (logCtx.attempts ?? [attempt]).every(entry => entry.sendCount === 0)) releaseUnusedComboReprobe(comboId, reprobeReservation); }
    else { localRefusalsOnly &&= isPolicyCandidateRefusal(failure.response); if (!localDeadline) jevPin?.forget(); }
    const locallyConfirmedExhaustion = isProxyQuotaExhaustion(failure.response);
    const skippedPool = attempt.sendCount === 0 && !locallyConfirmedExhaustion && isPoolPlacementRefusal(lastFailure);
    if (!quotaFailure && !replayRefusal && !skippedPool && (lastFailure.status === 429 || lastFailure.status === 402)) {
      quotaFailure = lastFailure;
      quotaFailedChildLog = childLog;
    }
    lastFailedChildLog = childLog;
    // The failed child's resolved destination, so the next hop compares physical targets.
    const failedRoute = childRoute.route ?? targetRoute;
    // The returned failure can belong to an earlier child. Keep its provider and route with its log.
    childLog.comboFailureProvider = failedRoute.providerName;
    childLog.comboFailureRoute = childLog.requestedAlias
      ?? `${pick.target.provider}/${pick.target.model}`;
    lastFailedTarget = { provider: failedRoute.providerName, model: failedRoute.modelId };
    lastFailedRetryAfter = failure.retryAfter;
    // A replacement that answers 200 is unmarked, and its zero-output failure only exists once
    // preflight has rebuilt the stream as a fresh Response. A spent grant never hops: a status the
    // client would resend becomes the refusal, and anything else reaches the client as it is.
    const spentReplacement = !failure.nonReplayable && comboSendScope?.ambiguousResendSpent === true;
    if (spentReplacement) {
      const settled = await settleOperatorReplacement(failure.response, req.signal);
      if (settled !== failure.response) {
        adoptFailedChildLog(childLog);
        return settled;
      }
    }
    // A non-replayable failure can come from a committed provider terminal or a send whose
    // outcome is ambiguous. Neither permits another target, regardless of the HTTP status.
    // The request-local budget verdict belongs to the canonical OpenRouter destination that
    // priced this request. Another configured upstream echoing the wording earns no exception.
    const budgetRefusal = failure.openRouterWeightExceedsBudget === true
      && isCanonicalOpenRouterTarget(failedRoute.provider.baseUrl);
    const confirmedExhaustion = (combo.quotaOnlyFallback || admittedJevFallback)
      && confirmedComboExhaustion(failure, { openRouterBudgetAllowed: isCanonicalOpenRouterTarget(failedRoute.provider.baseUrl) });
    const exhaustionOnly = jevFallback.recordFailureOutcome({
      target: pick.target, failedRoute, response: failure.response, accountLogLabel: childLog.accountLogLabel,
      resolvedAuth, retryAfter: failure.retryAfter, resetAt: failure.resetAt,
      confirmedExhaustion, childDestinationMoved: childDestinationMoved(), budgetRefusal,
    });
    const toolLoopHopCheck = toolLoopPin && confirmedExhaustion && !failure.nonReplayable && !spentReplacement
      ? checkToolLoopQuotaSwitchToAgy({ config: selectionConfig, combo, body, headers: req.headers, eligible: targetEligible })
      : null;
    if (toolLoopHopCheck instanceof Response) { if (toolLoopPin && confirmedExhaustion && !failure.nonReplayable && !spentReplacement) rememberPinnedComboExhaustion(pick, targetRoute, failure); adoptFailedChildLog(childLog); return toolLoopHopCheck; }
    agyToolHandoffOnly ||= toolLoopHopCheck === "allow";
    const failureDecision = failure.nonReplayable || spentReplacement || (combo.quotaOnlyFallback && (!confirmedExhaustion || (toolLoopPin && toolLoopHopCheck !== "allow")))
      ? "stop"
      : localDeadline || isPolicyCandidateRefusal(failure.response) ? "hop"
      : comboFailureDecision(failure.response.status, failure.classificationText, {
        code: failure.upstreamCode,
        rootCode: failure.upstreamRootCode,
        codexModelRefusal: failure.codexModelRefusal,
        verifiedPlanRefusal: failure.verifiedPlanRefusal,
        malformedResponseFormat: failure.malformedResponseFormat,
        openRouterOpaque400: failure.openRouterOpaque400,
        unofferedToolCallRefusal: failure.unofferedToolCallRefusal,
        undeclaredToolCallRefusal: failure.undeclaredToolCallRefusal,
        providerModerationRefusal: failure.providerModerationRefusal,
        providerIntakeRefusal: failure.providerIntakeRefusal,
        // The adapter the failed leg actually resolved: a configured `kiro` provider can route a
        // model through another wire via `modelAdapters`, and an unresolved leg grants no hop.
        failedAdapter: childLog.providerAdapter,
        confirmedQuotaExhaustion: confirmedExhaustion,
      });
    const wantsStream = (rawBody as { stream?: unknown } | null)?.stream === true;
    // Local byte admission has its own diagnostic; do not relabel it as an upstream refusal.
    const classifyOverflow = failure.response.status === 413 && !lateAttributionRefusal
      && (wantsStream || (failure.upstreamCode !== "outbound_body_too_large"
        && failure.upstreamCode !== "translation_buffer_limit"));
    const currentFailure = {
      response: failure.response, childLog, upstreamCode: failure.upstreamCode, classifiesOverflow: classifyOverflow,
    };
    if (attempt.sendCount > 0) lastSentFailure = currentFailure;
    else if (skippedPool && !replayRefusal && failure.response.status === 429) skippedPoolQuota ??= currentFailure;
    exhaustionOwner = skippedPool && lastSentFailure ? lastSentFailure : currentFailure;
    if (storedPool401ReplayDispatched) {
      if (failureDecision === "hop" && unreadableEncryptedAgentTask && !comboPayloadReadable) {
        const recoveredTarget = await pickWithWait({
          exclude: pick.attempted,
          eligible: target => {
            if (!recoveryEligible(target)) return false;
            try {
              const route = routeAdmittedComboTarget(config, admittedBindings, target);
              return route.codexAccountMode === undefined
                && !isCanonicalOpenAiForwardProvider(route.provider);
            } catch {
              return false;
            }
          },
        });
        if (options.abortSignal?.aborted) return clientCancelledResponse();
        if (recoveredTarget && await recoverUnreadableEncryptedTask()) {
          pick = recoveredTarget;
          continue;
        }
        if (options.abortSignal?.aborted) return clientCancelledResponse();
      }
      // Keep the spent Pool budget sticky even after a recovered routed child:
      // no later failure may reopen ordinary combo/native account hopping.
      adoptFailedChildLog(childLog);
      if (classifyOverflow && failureDecision === "stop") {
        return clientOverflowResponse(failure.response);
      }
      return lastFailure;
    }
    if (failureDecision === "stop") {
      if (toolLoopPin && confirmedExhaustion && !failure.nonReplayable && !spentReplacement) {
        rememberPinnedComboExhaustion(pick, targetRoute, failure);
      }
      adoptFailedChildLog(childLog);
      if (classifyOverflow) {
        return clientOverflowResponse(failure.response);
      }
      return lastFailure;
    }
    const xaiPrivacyRefusal = isXaiPrivacyModeRefusal(failure.response);
    if (xaiPrivacyRefusal) xaiPrivacyFailure = { response: failure.response, childLog };
    // Retain a confirmed target context refusal when later retryable failures exhaust the ladder.
    // Hard stops above still return their own verdict, and every attempt keeps its own usage.
    if (!contextFailure && failure.response.status === 400 && isDefiniteContextOverflow(400, failure.classificationText)) {
      contextFailure = { childLog, response: formatErrorResponse(400, "invalid_request_error",
        failure.upstreamMessage ?? failure.classificationText, { code: "context_length_exceeded", classified: true }) };
    }
    if (failure.upstreamCode === "zero_output_token_limit") {
      zeroOutputLimitFailure = {
        childLog,
        usage: failure.usage ?? childLog.usage,
      };
    }
    // A bare status made a revoked credential read as a provider outage. Log the classified
    // condition (a closed member), never upstream-authored code or message text.
    const failureReason = localDeadline ? undefined : classifyUpstreamCondition({
      status: failure.response.status, code: failure.upstreamCode, type: failure.upstreamType, message: failure.upstreamMessage,
    });
    console.warn(
      `[combo] ${comboLogLabel(config, comboId)}: ${comboTargetLogLabel(config, comboId, pick.target)} failed with ${failure.response.status}`
        + ` after ${Date.now() - started}ms${failureReason ? `: ${failureReason}` : ""}`,
    );
    const failureNow = Date.now();
    const attemptedTargets = pick.attempted;
    // Legacy privacy mode is specific to the serving account.
    const failureCooldownScope = localDeadline || xaiPrivacyRefusal || isPolicyCandidateRefusal(failure.response) ? "none" : comboFailureCooldownScope(failure.response.status, failure.classificationText, {
      code: failure.upstreamCode,
      malformedResponseFormat: failure.malformedResponseFormat,
      openRouterOpaque400: failure.openRouterOpaque400,
      unofferedToolCallRefusal: failure.unofferedToolCallRefusal,
      undeclaredToolCallRefusal: failure.undeclaredToolCallRefusal,
      providerModerationRefusal: failure.providerModerationRefusal,
      openRouterWeightExceedsBudget: budgetRefusal || undefined,
      budgetVerdictAuthoritative: failure.upstreamCompleteMessage !== undefined,
    });
    const failedTargetKey = targetKey(pick.target);
    let failedTargetCooldownRecorded = false;
    // The dispatch rewrote this to name the pool account that actually served the turn.
    // The pool logs its main account under the bare provider name and carries "main" only as the
    // account label, which is stamped for pool and main-pool contexts alone (#8880).
    const failureProviderName = targetResolvedProvider.namespaced ? targetResolvedProvider.providerName : pick.target.provider;
    const poolAccountLabel = poolAccountProviderLabel(childLog.provider, failureProviderName)
      ?? (childLog.accountLogLabel === "main" ? `${failureProviderName}-main` : undefined);
    // On 400 and 402 only a credit-balance refusal names an account, and the helper checks the body.
    const failedAccount = failure.response.status === 400 || failure.response.status === 402
      ? creditRefusedAnthropicAccountLabel(
        config, failureProviderName, pick.target.model, poolAccountLabel, failure.classificationText, failure.upstreamCode,
        failure.response,
      )
      : cooledPoolAccountLabel(config, failureProviderName, pick.target.model, poolAccountLabel)
      ?? (failure.response.status === 429 && failureCooldownScope === "target"
      ? cooledGenericOAuthAccountLabel(config, failureProviderName, pick.target.model, childLog.accountLogLabel, failure.retryAfter,
        confirmedComboExhaustion(failure, { openRouterBudgetAllowed: isCanonicalOpenRouterTarget(failedRoute.provider.baseUrl) }))
      : undefined);
    if (combo.quotaOnlyFallback
      && !comboAccountExhaustionCanAdvance(config, childRoute.route ?? targetRoute, failure.response, childLog.accountLogLabel, failureNow, resolvedAuth, budgetRefusal)) {
      adoptFailedChildLog(childLog);
      return lastFailure;
    }
    // The target still cools on the pool's own refusal (the anti-hammer guard), but for the local
    // fallback rather than the pool's restated per-account Retry-After.
    const poolLocalRefusal = isAnthropicPoolLocalRefusal(
      config, failureProviderName, failure.response.status, failedAccount, failureNow,
    );
    const codexLocalRefusal = isCodexAccountCooldownResponse(failure.response);
    const nextPick = advanceComboAfterFailure(selectionConfig, pick, {
      quotaExhausted,
      retryAfter: poolLocalRefusal || codexLocalRefusal ? undefined : failure.retryAfter,
      resetAt: codexLocalRefusal ? undefined : failure.resetAt,
      cooldownMs: combo.cooldownMs,
      now: failureNow,
      recordFailure: !localDeadline && !(combo.quotaOnlyFallback && locallyConfirmedExhaustion),
      cooldownScope: failureCooldownScope,
      eligible: targetEligible,
      exhaustionRecoveryEligible: target => jevFallback.recoveryAllowed(target),
      status: failure.response.status,
      code: failure.upstreamCode,
      message: failure.classificationText,
      // A child that settled on another destination got the refusal there, so the planned target keeps no cooldown.
      quotaBinding: confirmedExhaustion && !poolLocalRefusal && !codexLocalRefusal && !childDestinationMoved()
        ? dispatchedComboQuotaBinding(pick, targetRoute) : undefined,
      failedAccount, exhaustionOnly,
      onCooldownRecorded: target => {
        failedTargetCooldownRecorded ||= targetKey(target) === failedTargetKey;
      },
    });
    // A sibling cooldown is not this failure's write: stale-generation removal can
    // refuse recording even for a cooldown-producing classification. Require both.
    const failedTargetCooled = failureCooldownScope !== "none"
      && failedTargetCooldownRecorded
      && isComboTargetInCooldown(comboId, pick.target, failureNow);
    // Drop exclusions for the single-target retry, but wait for normal cooldown
    // expiry: an in-flight request cannot reserve a fresh recovery pass, though the
    // reservation it already owns still applies to entries unchanged since it was made.
    const carriedReprobe: ComboPick["cooldownReprobeTargets"] = pick.cooldownReprobeTargets;
    const retryAfterCooldown = (): Promise<ComboPick | null> =>
      pickWithWait({
        allowCooldownReprobe: false,
        cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
        eligible: targetEligible,
        now: failureNow,
      });
    if (nextPick) {
      pick = withComboTargetBinding(admittedBindings, nextPick);
    } else {
      pick = await pickWithWait({
        exclude: pick.attempted,
        eligible: targetEligible,
        cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
        now: failureNow,
      });
      // A single-target combo with waitForCooldownMs has no alternate target to fail over to,
      // but can recover if it waits for its brief cooldown. The initial attempt accumulated into
      // pick.attempted, so the first pickWithWait above excluded it. retryAfterCooldown below is
      // the same selector with `exclude` deliberately dropped, so the single cooled target
      // becomes eligible again once its cooldown expires.
      // Termination is double-guarded:
      // 1) comboSendScope?.reserveDispatch refuses a second failover hop via comboExecutionBudgetPolicy
      //    (maxAlternateTargetSends: 1 for a single declared target).
      // 2) comboTargetsDispatched <= 1 bounds it locally so the retry never loops or waits unnecessarily
      //    even if sendBudget scope is absent.
      if (
        !pick
        && combo.targets.length === 1
        && combo.waitForCooldownMs > 0
        && comboTargetsDispatched <= 1
        && failedTargetCooled
        && !options.abortSignal?.aborted
      ) {
        pick = await retryAfterCooldown();
      }
    }
    if (!pick) {
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      if (blockedByConsent) { adoptFailedChildLog(childLog); return comboMeteredConsentRefused(); }
      if (onlyReplayIncompatibleTargetsRemain(attemptedTargets)) {
        if (contextFailure || xaiPrivacyFailure) return exhaustedFailure();
        adoptFailedChildLog(childLog);
        return targetIncompatibleResponse();
      }
      if (unreadableEncryptedAgentTask && !comboPayloadReadable) {
        const recoveredTarget = await pickWithWait({
          exclude: attemptedTargets,
          eligible: recoveryEligible,
          cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
          now: failureNow,
        });
        if (recoveredTarget && await recoverUnreadableEncryptedTask()) {
          pick = recoveredTarget;
          continue;
        }
      }
      // Waiting or recovery may have observed cancellation after the check above.
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      if (visionRejectedTargets.size > 0 && !omittingImages) {
        if (combo.onUnservable !== "reject") {
          // These children refused before sending the primary turn, so they can still serve it
          // with omission. Keep exclusions for every target that did attempt the primary turn.
          pick = await pickWithWait({
            exclude: attemptedTargets.filter(key => !visionRejectedTargets.has(key)),
            eligible: useImageDegradation,
            cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
          });
          if (options.abortSignal?.aborted) return clientCancelledResponse();
          if (pick) {
            omittingImages = true;
            warnComboImageOmission();
          }
        }
        if (!pick && visionDescriptionRefused) return unservableImageResponse();
      }
    }
    } finally {
      // External receipts make release a no-op after real work. runTurn owns its asynchronous
      // producer; core transfers cleanup there before returning a streaming response.
      if (!initialSend?.producerOwned) initialSend?.permit.release();
    }
  }
  return exhaustedFailure(true);
}
