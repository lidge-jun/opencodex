import { formatErrorResponse } from "../../bridge";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { comboCapabilityGate } from "../../combos/request-capability";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { comboExclusion, comboRequestHasImageInput, comboTargetUnavailableCause, comboUnavailableDiagnostics, getCombo, JEV_PROVIDER_ID, pickComboTargetWithWait, targetKey, type ComboPick } from "../../combos";
import { isPlaintextV2AgentMessagesEnabled } from "../../config/multi-agent-surface";
import { markProxyError } from "../../lib/client-error-body";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../../lib/error-destination";
import { isRequestExecutionBudget } from "../../lib/request-execution-budget";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { carryReplayRefusalToClient } from "../../lib/upstream-retry";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { resolveOpenAiVirtualModel } from "../../providers/openai-virtual-models";
import { ProviderCapabilityError } from "../../providers/registry";
import { carriesCompactionTrigger, claudeRejectsForcedChoice, forcedToolChoiceHandling } from "../../protocols/forced-tool-choice";
import { isMetaAiResponsesDestination } from "../../responses/muse-tool-name-alias";
import { previousResponseProviderState, previousResponseReplayFailure, previousResponseRestoredPrefixLength } from "../../responses/state";
import { captureRouteStaticPolicy, comboCapabilityError, comboDestinationQuotaExhausted, resolvedComboDestination, routeConcreteModel, type RouteResult } from "../../router";
import { checkToolLoopQuotaSwitchToAgy, isDecisionModelQuotaExhausted, routesToAgy, tryComboAgyActiveFollowup } from "../../task-delegation-combo/combo-agy-delegation";
import type { ComboAgyLaneEntry } from "../../task-delegation-combo/combo-agy-session-registry";
import type { OcxConfig } from "../../types";
import { routeAllowedByScope, type AdmissionModelScope } from "../admission-model-scope";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { resolveContextPrincipal } from "../auth-cors";
import { parseSyntheticRowId } from "../fast-row";
import { isThreadSpawnRequest } from "../effort-policy";
import { failLinkTurnExpansion, markLinkTurnMissing, observeLinkTurnExpansion } from "../link-turn";
import { admitsHostedAdvisor, scopedAnthropicServerTools } from "../messages-native-scope";
import { providerCapabilityRefusal } from "../provider-capability-refusal";
import { beginRequestAttempt, noteAttemptSend, type RequestLogContext } from "../request-log";
import { reasoningReplayConversationIdFromResponsesRequest, sessionIdHeaderFromRequest, sessionLaneIdFromRequest } from "../request-log-conversation";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import { agentTaskRecoveryConfig, discardEncryptedAgentTaskRecovery, recoverEncryptedAgentTaskWithResult, type AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import { eagerCodexToolCatalogSurface, warnEagerCodexToolCatalog } from "./codex-tool-catalog";
import { snapshotComboAdmission, snapshotComboAdmissionProvider } from "./combo-admission-snapshot";
import { comboPrimaryHop } from "./combo-hop-check";
import { comboBilledMembers, comboDenialPolicy } from "./combo-model-denial";
import { chatCanPreserveMandatoryToolChoice, hasMandatoryToolChoice } from "./combo-required-tool-contract";
import { comboExecutionBudgetPolicy, deriveSendBudgetScope } from "./combo-send-budget-scope";
import { peekComboTargetForLane, recallComboTargetForLane, recallComboTurnEffortForLane, servingModelForLane, type ComboTurnEffort } from "./combo-session-recall";
import { admittedBindingSelectionConfig, boundComboTargetRoute, captureComboTargetBindings, resolvedAdmittedComboDestination, routeAdmittedComboTarget, withComboTargetBinding } from "./combo-target-binding";
import { comboToolLoopLane, isToolLoopContinuation, toolLoopPinnedPick } from "./combo-tool-loop-pin";
import { jsonContextOverflowResponse, streamingContextOverflowResponse } from "./context-overflow";
import { adoptComboFailureLog } from "./combo-failure-log";
import { createComboProtocolLanes } from "./core-combo-native";
import { clientCancelledResponse, comboMeteredConsentRefused, comboModelChangeRefused, comboUnavailable, comboUnavailableResponse, targetIncompatibleResponse, toolLoopQuotaExhaustedResponse, toolLoopTargetUnavailableResponse, unreadableEncryptedAgentTaskResponse } from "./core-errors";
import type { HandleResponsesOptions } from "./core-options";
import { mandatoryResponsesReasoningReplayUnavailable } from "./core-replay";
import { hasUnreadableEncryptedAgentTask } from "./encrypted-payload";
import { jevChoiceEfforts } from "./jev-combo-choice";
import { jevSessionPinScope } from "./jev-session-pin";
import { createComboKeyScope } from "./combo-key-scope";
import { createJevSubscriptionGate } from "./jev-subscription-gate";
import { AUTO_COMPACTION_MANUAL_REQUIRED_CODE, autoCompactionAbortResponse, comboAgyCompactionPolicy } from "./gpt-compaction-routing";
import { refuseMandatoryToolChoice, requestUserAgent } from "./mandatory-tool-choice";
import { expandRequestHistory, selectResponseReplayOwner } from "./replay-owner";
import { canDescribeComboImages } from "./request-sidecar-auth";

const comboReplayUnavailableResponse = (): Response => formatErrorResponse(400, "previous_response_not_found", "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.");
export const unservableComboImageResponse = (): Response => markProxyError(formatErrorResponse(400, "invalid_request_error", "No target of this combo can accept image input"));

export const warnComboImageOmission = (): void =>
  console.warn("[opencodex] combo has no image-capable target; images will be omitted");

export async function prepareComboIngressAndAdmission(args: {
  req: Request;
  rawBody: unknown;
  comboId: string;
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget };
}) {
  const { req, rawBody, comboId, config, logCtx } = args;
  let options = args.options;
  const clientModelLabel: ClientFacingModelLabel = options.clientModelLabel ?? clientFacingModelLabel(undefined);
  const responseModel = clientFacingModelText(clientModelLabel);
  const requestedModel = options.mainHardLockFallbackOverride?.sourceModel
    ?? (typeof (rawBody as { model?: unknown } | null)?.model === "string" ? (rawBody as { model: string }).model : `combo/${comboId}`);
  if (requestedModel !== responseModel) options = { ...options, clientResponseModelLabel: clientModelLabel };
  Object.assign(logCtx, { requestedModel: responseModel, model: responseModel, provider: "combo", comboId });
  const combo = getCombo(config, comboId);
  if (!combo) return formatErrorResponse(404, "invalid_request_error", "Unknown combo");
  const unsupported = comboCapabilityError(config, combo);
  if (unsupported) return providerCapabilityRefusal(unsupported);
  const admissionSnapshot = snapshotComboAdmission(config, comboId);
  const admittedBindings = captureComboTargetBindings(admissionSnapshot.codexAccountNamespaces, combo.targets);
  const selectionConfig = admittedBindingSelectionConfig(config, admittedBindings);
  const resolvedAdmittedDestination = (target: { provider: string; model: string }) =>
    resolvedAdmittedComboDestination(config, admittedBindings, target);
  const comboVisionSidecar = { settings: admissionSnapshot.vision };
  const liveConfig = advisorPlanRootConfig(config);
  const replayPrincipal = options.replayPrincipal ?? { clientPrincipalId: resolveContextPrincipal(req, config, options.admission) };
  const { admissionScope, currentAdmissionScope, keyRemoved } = createComboKeyScope(config, liveConfig, options);
  const protocolLanes = createComboProtocolLanes({
    source: options.protocolSource, req, config, logCtx, admissionScope, droidDefaultEffort: options.droidDefaultEffort, comboId, targets: combo.targets,
  });
  const comboSendScope = isRequestExecutionBudget(options.sendBudget)
    ? deriveSendBudgetScope(options.sendBudget, comboExecutionBudgetPolicy(combo.targets.length))
    : undefined;
  const inboundClientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() || undefined;
  const inboundOwnThreadId = req.headers.get("thread-id")?.trim() || undefined;
  const strictReplay = options.plaintextV2Decision ?? isPlaintextV2AgentMessagesEnabled(config);
  const { replayOwnerKey, replayConnectionScope } = selectResponseReplayOwner(strictReplay, replayPrincipal.clientPrincipalId, inboundOwnThreadId, options);
  const body = expandRequestHistory(req, rawBody, strictReplay ? inboundOwnThreadId : inboundClientThreadId, replayOwnerKey);
  const replayFailure = previousResponseReplayFailure(body);
  if (replayFailure?.reason === "scope_mismatch") console.warn("[opencodex] refusing continuation because the client task scope does not match replay state");
  if (replayFailure) {
    failLinkTurnExpansion(options.linkTurn, req, logCtx, body, replayFailure.reason);
    return comboReplayUnavailableResponse();
  }
  const requestedPreviousId = typeof (rawBody as { previous_response_id?: unknown } | null)?.previous_response_id === "string"
    ? (rawBody as { previous_response_id: string }).previous_response_id : "";
  const unresolvedPrevious = requestedPreviousId.trim().length > 0 && body === rawBody;
  observeLinkTurnExpansion(options.linkTurn, req, logCtx, body, requestedPreviousId.trim().length > 0 ? (unresolvedPrevious ? "unexpanded" : "chained") : "none");
  const jevFallback = createJevSubscriptionGate({ config, liveConfig, combo, comboId, startCombo: admissionSnapshot.rawCombo, admittedBindings, admission: options.admission });
  const { admitted: admittedJevFallback, subscriptionAllowed } = jevFallback;
  const maySpendOnTarget = (target: (typeof combo.targets)[number], route?: ReturnType<typeof routeConcreteModel>): boolean =>
    jevFallback.maySpendOnTarget(target, route, boundComboTargetRoute(config, admittedBindings, target));
  const mayUseTarget = (target: (typeof combo.targets)[number]): boolean =>
    maySpendOnTarget(target) && (combo.strategy !== "jev" || target.provider !== JEV_PROVIDER_ID);
  if ((options.inboundWire ?? "responses") === "responses") {
    warnEagerCodexToolCatalog(body, req.headers, {
      surface: eagerCodexToolCatalogSurface(body, options.compactionRecoveryKind),
      replayPrefixLength: previousResponseRestoredPrefixLength(body),
      logicalRequest: logCtx,
    });
  }
  const comboReplaySnapshot = {
    sourceBody: body,
    previousResponseInputExpanded: body !== rawBody && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string",
    providerContinuation: body !== rawBody && requestedPreviousId ? previousResponseProviderState(requestedPreviousId) : undefined,
    recoveredPlaintext: false,
  };
  return buildComboEligibilityAndInitialPick({
    req, rawBody, body, comboId, combo, config, liveConfig, selectionConfig, logCtx, options,
    clientModelLabel, responseModel, requestedModel, admissionSnapshot, admittedBindings,
    resolvedAdmittedDestination, comboVisionSidecar, replayPrincipal, admissionScope, currentAdmissionScope,
    keyRemoved, protocolLanes, comboSendScope, inboundClientThreadId, inboundOwnThreadId, replayOwnerKey, replayConnectionScope,
    strictReplay, unresolvedPrevious, jevFallback, admittedJevFallback, subscriptionAllowed,
    maySpendOnTarget, mayUseTarget, comboReplaySnapshot,
  });
}

interface ComboIngressBase {
  req: Request; rawBody: unknown; body: unknown; comboId: string;
  combo: NonNullable<ReturnType<typeof getCombo>>; config: OcxConfig; liveConfig: OcxConfig; selectionConfig: OcxConfig;
  logCtx: RequestLogContext; options: HandleResponsesOptions & { translatorBudget: TranslatorBudget };
  clientModelLabel: ClientFacingModelLabel; responseModel: string; requestedModel: string;
  admissionSnapshot: ReturnType<typeof snapshotComboAdmission>; admittedBindings: ReturnType<typeof captureComboTargetBindings>;
  resolvedAdmittedDestination: (target: { provider: string; model: string }) => { provider: string; model: string };
  comboVisionSidecar: { settings: ReturnType<typeof snapshotComboAdmission>["vision"] };
  replayPrincipal: Readonly<{ clientPrincipalId: string | undefined }>;
  admissionScope: AdmissionModelScope | undefined; currentAdmissionScope: () => AdmissionModelScope | undefined;
  keyRemoved: () => boolean;
  protocolLanes: ReturnType<typeof createComboProtocolLanes>; comboSendScope: ReturnType<typeof deriveSendBudgetScope> | undefined;
  inboundClientThreadId?: string; inboundOwnThreadId?: string;
  replayOwnerKey: ReturnType<typeof selectResponseReplayOwner>["replayOwnerKey"];
  replayConnectionScope: ReturnType<typeof selectResponseReplayOwner>["replayConnectionScope"];
  strictReplay: boolean; unresolvedPrevious: boolean;
  jevFallback: ReturnType<typeof createJevSubscriptionGate>; admittedJevFallback: boolean;
  subscriptionAllowed: ReturnType<typeof createJevSubscriptionGate>["subscriptionAllowed"];
  maySpendOnTarget: (target: NonNullable<ReturnType<typeof getCombo>>["targets"][number], route?: ReturnType<typeof routeConcreteModel>) => boolean;
  mayUseTarget: (target: NonNullable<ReturnType<typeof getCombo>>["targets"][number]) => boolean;
  comboReplaySnapshot: { sourceBody: unknown; previousResponseInputExpanded: boolean; providerContinuation: ReturnType<typeof previousResponseProviderState>; recoveredPlaintext: boolean };
}

function createComboMuseToolEligibility(args: ComboIngressBase, mutable: { forcedChoiceModel: string | undefined }) {
  const { req, body, comboId, combo, config, logCtx, options, admittedBindings } = args;
  const forcedChoiceTargets = new Set<string>();
  const museToolEligible = (target: (typeof combo.targets)[number]): boolean => {
    if (!hasMandatoryToolChoice(body)) return true;
    try {
      const selector = `${target.provider}/${target.model}`, { fastRow, effortRow } = parseSyntheticRowId(selector, config);
      const route = fastRow || effortRow ? routeConcreteModel(config, fastRow?.baseId ?? effortRow!.baseId) : routeAdmittedComboTarget(config, admittedBindings, target);
      const modelId = resolveOpenAiVirtualModel(route.providerName, route.modelId)?.wireModelId ?? route.modelId;
      const inboundWire = options.inboundWire ?? "responses";
      const policy = captureRouteStaticPolicy(route.providerName, modelId, route.provider, route.staticPolicy.effectiveAlias, inboundWire);
      const provider = resolveWireProtocolOverride(route.providerName, modelId, route.provider, inboundWire, policy);
      if (provider.adapter === "agy-acp") return false;
      if (route.providerName === "github-copilot" && provider.authMode !== "forward") return true;
      if (claudeRejectsForcedChoice(body, provider.adapter, modelId, options.messagesForcesClientTool) && !carriesCompactionTrigger(body)
        && forcedToolChoiceHandling(config, requestUserAgent(req, options)).action === "refuse") {
        mutable.forcedChoiceModel ??= modelId;
        forcedChoiceTargets.add(targetKey(target));
        return false;
      }
      return provider.adapter === "openai-chat" ? carriesCompactionTrigger(body) || chatCanPreserveMandatoryToolChoice(body, provider, modelId)
        : provider.adapter !== "openai-responses" || !isMetaAiResponsesDestination(buildResponsesTransport(provider, { headers: req.headers }).url);
    } catch { return true; }
  };
  const onlyMuseToolIncompatible = (): boolean => {
    const enabled = combo.targets.filter(target => { const provider = resolveComboTargetProvider(config, target).provider; return provider !== undefined && provider.disabled !== true; });
    return enabled.length > 0 && enabled.every(target => !museToolEligible(target));
  };
  const unsupportedToolChoice = (attempted: number) => comboUnavailableDiagnostics(combo.targets.length, attempted,
    combo.targets.map(target => comboTargetUnavailableCause(config, comboId, target, museToolEligible) ?? "unsupported"));
  const museToolIncompatibleResponse = (): Response => mutable.forcedChoiceModel
    ? refuseMandatoryToolChoice(logCtx, options, mutable.forcedChoiceModel)
    : comboUnavailableResponse("No available targets for combo; targets cannot preserve mandatory tool_choice", { diagnostics: unsupportedToolChoice(0) });
  return { forcedChoiceTargets, museToolEligible, onlyMuseToolIncompatible, unsupportedToolChoice, museToolIncompatibleResponse };
}

async function evaluateComboEligibility(args: ComboIngressBase) {
  const { req, body, comboId, combo, config, selectionConfig, logCtx, options, responseModel, requestedModel, admissionSnapshot, admittedBindings, comboVisionSidecar, replayPrincipal, admissionScope, currentAdmissionScope, protocolLanes, inboundClientThreadId, unresolvedPrevious, jevFallback, subscriptionAllowed, mayUseTarget } = args;
  const reasoningReplayConversationId = reasoningReplayConversationIdFromResponsesRequest({
    clientThreadId: inboundClientThreadId, threadIdHeader: req.headers.get("thread-id"), sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
  });
  const reasoningReplayEligible = (target: (typeof combo.targets)[number]): boolean => {
    try {
      const route = routeAdmittedComboTarget(config, admittedBindings, target);
      return !mandatoryResponsesReasoningReplayUnavailable({
        body, clientThreadId: reasoningReplayConversationId, clientPrincipalId: replayPrincipal.clientPrincipalId,
        providerName: route.providerName, provider: route.provider, adapterName: route.provider.adapter, modelId: route.modelId,
      });
    } catch { return true; }
  };
  const adoptFailedChildLog = (childLog: RequestLogContext): void => {
    adoptComboFailureLog(logCtx, childLog, comboId, responseModel);
    if (requestedModel !== responseModel) {
      projectLocalModelRefusalLog(logCtx, args.clientModelLabel);
      logCtx.model = responseModel; logCtx.requestedModel = responseModel;
      if (options.clientModelLabel) logCtx.jevDecision = undefined;
    }
  };
  const unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input);
  const canDecryptUnreadableAgentTask = (target: (typeof combo.targets)[number]): boolean => {
    const provider = resolveComboTargetProvider(config, target).provider;
    if (!provider || provider.disabled === true) return false;
    try { return isCanonicalOpenAiForwardProvider(routeAdmittedComboTarget(config, admittedBindings, target).provider); }
    catch { return false; }
  };
  const mutable = {
    comboPayloadReadable: false, forcedChoiceModel: undefined as string | undefined, omittingImages: false,
    blockedByConsent: false, storedPool401ReplayDispatched: false, pendingHopCommit: undefined as (() => void) | undefined, primaryHopRecheck: false, agyToolHandoffOnly: false,
  };
  const payloadEligible = (target: (typeof combo.targets)[number]): boolean =>
    mutable.comboPayloadReadable || !unreadableEncryptedAgentTask || canDecryptUnreadableAgentTask(target);
  const muse = createComboMuseToolEligibility(args, mutable);
  const capabilityCandidate = (target: (typeof combo.targets)[number]): boolean =>
    mayUseTarget(target) && (!options.internalDecisionCall || !isDecisionModelQuotaExhausted(selectionConfig, target))
    && muse.museToolEligible(target) && reasoningReplayEligible(target) && (protocolLanes?.pickable(target) ?? true);
  const resolveCapabilityRoute = (target: Pick<(typeof combo.targets)[number], "provider" | "model">) => {
    try {
      const route = routeAdmittedComboTarget(config, admittedBindings, target);
      return { ...route, provider: resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, options.inboundWire) };
    } catch { return undefined; }
  };
  const capability = await (async () => {
    if (combo.imageInput === "disabled" && unresolvedPrevious) { markLinkTurnMissing(logCtx); return comboReplayUnavailableResponse(); }
    if (combo.imageInput === "disabled" && comboRequestHasImageInput(body)) return formatErrorResponse(400, "invalid_request_error", "This combo does not accept image input");
    const cap = await comboCapabilityGate({
      providers: admissionSnapshot.providers, customModels: admissionSnapshot.customModels, providerContextCaps: admissionSnapshot.providerContextCaps,
      codexAccountNamespaces: admissionSnapshot.codexAccountNamespaces, visionSidecar: admissionSnapshot.vision,
    }, combo, body,
      target => { const route = resolveCapabilityRoute(target); return route && { providerName: route.providerName, modelId: route.modelId, codexAccountId: route.codexAccountId, provider: snapshotComboAdmissionProvider(route.provider) }; },
      (target, route, parsed) => capabilityCandidate(target) && (!admissionScope || (!!route && routeAllowedByScope(admissionScope, route)))
        && (options.anthropicHostedAdvisorSelection !== "selected" || (!!route && admitsHostedAdvisor(route.provider, scopedAnthropicServerTools(admissionScope, route, options.anthropicServerTools), parsed?.context.tools))),
      (route, parsed) => canDescribeComboImages({ config, req, options: { ...options, admissionScope, comboVisionSidecar } }, route, parsed));
    if (cap.unservable === "audio") return formatErrorResponse(400, "invalid_request_error", "No target of this combo can accept audio input");
    if (cap.unservable && combo.onUnservable === "reject") {
      return cap.unservable === "context" ? formatErrorResponse(400, "invalid_request_error", "No target of this combo has a context window large enough for this request") : unservableComboImageResponse();
    }
    return cap;
  })().catch(error => { if (error instanceof ProviderCapabilityError) return providerCapabilityRefusal(error); throw error; });
  if (capability instanceof Response) return capability;
  if (capability.unservable === "image") warnComboImageOmission();
  if (capability.unservable === "context") console.warn("[opencodex] combo has no target whose context window fits; sending to the largest");
  const visionRejectedTargets = new Set<string>();
  mutable.omittingImages = capability.unservable === "image";
  const { autoCompactionExcludesAgy, agyEligibleForTurn } = comboAgyCompactionPolicy(selectionConfig,
    options.compactionRoutingOverride, { headers: req.headers, body, inboundTransport: options.inboundTransport, autoCompactionHttpTurn: options.agyAcpAutoCompactionHttpTurn });
  if (options.agyAcpAutoCompactionHttpTurn && combo.targets.some(target => !agyEligibleForTurn(target))) {
    return autoCompactionAbortResponse({ autoCompactionAbort: { status: 503, reason: "unconfigured", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      message: "Automatic compaction cannot delegate this translated request to Antigravity. Run /compact manually." } })!;
  }
  const useImageDegradation = (target: (typeof combo.targets)[number]): boolean =>
    subscriptionAllowed(target) && agyEligibleForTurn(target) && payloadEligible(target) && capabilityCandidate(target) && capability.imageDegradationEligible(target);
  const recoveryEligible = (target: (typeof combo.targets)[number]): boolean =>
    subscriptionAllowed(target) && capabilityCandidate(target) && agyEligibleForTurn(target) && (mutable.omittingImages && capability.unservable !== "image"
      ? capability.imageDegradationEligible(target) : !visionRejectedTargets.has(targetKey(target)) && capability.eligible(target));
  const denial = comboDenialPolicy(config, responseModel, logCtx, target => routeAdmittedComboTarget(config, admittedBindings, target));
  const comboMembers = comboBilledMembers(combo.targets);
  const targetEligible = (target: (typeof combo.targets)[number]): boolean =>
    (!mutable.agyToolHandoffOnly || routesToAgy(selectionConfig, target)) && payloadEligible(target) && recoveryEligible(target) && !denial.denies(target.provider, target.model);
  const agySendRefusal = (target: (typeof combo.targets)[number], route: RouteResult) => jevFallback.agySendRefusal(target, route, {
    scope: currentAdmissionScope(), keyRemoved: args.keyRemoved(), clientModelLabel: args.clientModelLabel, requestedModel, logCtx,
  });
  jevFallback.configurePeerCheck({
    scope: currentAdmissionScope,
    candidateEligible: target => capabilityCandidate(target) && agyEligibleForTurn(target) && (mutable.omittingImages && capability.unservable !== "image" ? capability.imageDegradationEligible(target) : capability.eligible(target)),
  });
  const onlyReplayIncompatibleTargetsRemain = (excluded: Iterable<string> = []): boolean => {
    const excludedKeys = new Set(excluded);
    const remaining = combo.targets.filter(target => {
      const provider = resolveComboTargetProvider(config, target).provider;
      return provider !== undefined && provider.disabled !== true && !excludedKeys.has(targetKey(target)) && payloadEligible(target);
    });
    return remaining.length > 0 && remaining.every(target => !reasoningReplayEligible(target));
  };
  return {
    ...muse, capability, visionRejectedTargets, useImageDegradation, recoveryEligible, denial, comboMembers, targetEligible,
    onlyReplayIncompatibleTargetsRemain, unreadableEncryptedAgentTask, adoptFailedChildLog, mutable, autoCompactionExcludesAgy, agySendRefusal,
  };
}

function buildComboEncryptedRecoveryAndPicker(
  args: ComboIngressBase,
  elig: Exclude<Awaited<ReturnType<typeof evaluateComboEligibility>>, Response>,
) {
  const { req, body, comboId, combo, config, selectionConfig, options, admittedBindings, inboundClientThreadId, jevFallback, subscriptionAllowed, maySpendOnTarget, comboReplaySnapshot } = args;
  const { mutable } = elig;
  let encryptedTaskRecoveryAttempted = false;
  let recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined;
  const recovery = agentTaskRecoveryConfig(config);
  const encryptedTaskRecoveryAdmitted = (options.inboundWire ?? "responses") === "responses" && isThreadSpawnRequest(req.headers) && !!recovery && !options.comboAttempt;
  const recoverUnreadableEncryptedTask = async (): Promise<boolean> => {
    if (encryptedTaskRecoveryAttempted) return false;
    encryptedTaskRecoveryAttempted = true;
    if (!encryptedTaskRecoveryAdmitted || !recovery) {
      discardEncryptedAgentTaskRecovery(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId: inboundClientThreadId });
      return false;
    }
    let recovered = false;
    try {
      const result = await recoverEncryptedAgentTaskWithResult(req, (body as { input?: unknown } | undefined)?.input, recovery, config, { parentThreadId: inboundClientThreadId, abortSignal: options.abortSignal });
      recovered = result.recovered;
      recoveryFailureReason = result.recovered ? undefined : result.reason;
    } catch { recovered = false; recoveryFailureReason = undefined; }
    if (!recovered || hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input)) {
      discardEncryptedAgentTaskRecovery(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId: inboundClientThreadId });
      return false;
    }
    mutable.comboPayloadReadable = true;
    comboReplaySnapshot.recoveredPlaintext = true;
    return true;
  };
  const toolLoopLane = comboToolLoopLane(req.headers, combo.quotaOnlyFallback === true, options.claudeBridgePoolSession);
  const quotaExhausted = combo.quotaOnlyFallback ? (target: (typeof combo.targets)[number], now: number) => comboDestinationQuotaExhausted(selectionConfig, target, now) : undefined;
  const pickWithWait = (pickOptions: { exclude?: Iterable<string>; eligible?: (target: NonNullable<typeof combo>["targets"][number]) => boolean; allowCooldownReprobe?: boolean; cooldownReprobeTargets?: Iterable<readonly [string, number]>; now?: number }) => {
    mutable.blockedByConsent = false;
    return pickComboTargetWithWait(selectionConfig, comboId, {
      ...pickOptions, quotaExhausted,
      eligible: target => {
        const spendAllowed = maySpendOnTarget(target);
        const allowed = spendAllowed && subscriptionAllowed(target);
        if (!spendAllowed && (combo.quotaOnlyFallback || jevFallback.blockedByPaidConsent(target))) mutable.blockedByConsent = true;
        return allowed && (pickOptions.eligible?.(target) ?? true);
      },
      exhaustionRecoveryEligible: target => jevFallback.recoveryAllowed(target),
      waitForCooldownMs: combo.waitForCooldownMs, abortSignal: options.abortSignal,
    }).then(pick => withComboTargetBinding(admittedBindings, pick));
  };
  return {
    encryptedTaskRecoveryAdmitted,
    getRecoveryFailureReason: () => recoveryFailureReason,
    recoverUnreadableEncryptedTask, toolLoopLane, quotaExhausted, pickWithWait,
  };
}

async function buildComboEligibilityAndInitialPick(args: ComboIngressBase) {
  const { req, rawBody, body, comboId, combo, config, selectionConfig, logCtx, options, responseModel, requestedModel, admittedBindings, resolvedAdmittedDestination, protocolLanes, inboundClientThreadId, jevFallback, subscriptionAllowed, maySpendOnTarget } = args;
  const elig = await evaluateComboEligibility(args);
  if (elig instanceof Response) return elig;
  const { capability, visionRejectedTargets, useImageDegradation, recoveryEligible, denial, comboMembers, targetEligible, onlyReplayIncompatibleTargetsRemain, unreadableEncryptedAgentTask, forcedChoiceTargets, museToolEligible, onlyMuseToolIncompatible, unsupportedToolChoice, museToolIncompatibleResponse, adoptFailedChildLog, mutable, autoCompactionExcludesAgy, agySendRefusal } = elig;
  const { encryptedTaskRecoveryAdmitted, getRecoveryFailureReason, recoverUnreadableEncryptedTask, toolLoopLane, quotaExhausted, pickWithWait } = buildComboEncryptedRecoveryAndPicker(args, elig);
  const initialNow = Date.now();
  const overrideRoute = Boolean(options.compactionRoutingOverride || options.mainHardLockFallbackOverride);
  const jevPin = overrideRoute ? undefined : jevSessionPinScope({ combo, comboId, admission: options.admission, lane: sessionLaneIdFromRequest(req.headers) });
  let replacing: ComboAgyLaneEntry | undefined;
  if (!overrideRoute && !autoCompactionExcludesAgy && toolLoopLane) {
    const activeAgyResponse = await tryComboAgyActiveFollowup({
      retainResponseState: true, replayOwnerKey: args.replayOwnerKey, replayConnectionScope: args.replayConnectionScope,
      clientThreadId: args.strictReplay ? args.inboundOwnThreadId : inboundClientThreadId,
      req, body, comboId, combo, config: selectionConfig, responseModel, lane: toolLoopLane,
      ownerPrincipal: args.replayPrincipal.clientPrincipalId ?? "anonymous", admission: options.admission, abortSignal: options.abortSignal,
      targetEligible, resolveTarget: target => denial.route(target.provider, target.model), sendRefusal: agySendRefusal,
      sendBudget: args.comboSendScope, onNewTask: active => { replacing = active; },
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
  const resolveInitialPick = async (): Promise<Response | { toolLoopPin: ComboPick | undefined; pinnedRouteIdentity: string | undefined; pick: ComboPick; jevPin: ReturnType<typeof jevSessionPinScope>; toolLoopTurnEffort: ComboTurnEffort | undefined }> => {
    let pinBlockedByConsent = false;
    let pinBlockedByForcedChoice: string | undefined;
    const toolLoopPinRaw = withComboTargetBinding(admittedBindings, overrideRoute ? undefined : toolLoopPinnedPick({
      config: selectionConfig, comboId, lane: toolLoopLane, body,
      eligible: target => {
        const allowed = maySpendOnTarget(target) && subscriptionAllowed(target);
        if (!allowed && combo.quotaOnlyFallback) pinBlockedByConsent = true;
        if (allowed && !museToolEligible(target) && forcedChoiceTargets.has(targetKey(target))) pinBlockedByForcedChoice = target.model;
        return allowed && targetEligible(target);
      },
      exhaustionRecoveryEligible: target => jevFallback.recoveryAllowed(target), quotaExhausted, now: initialNow,
    }));
    const toolLoopQuotaSwitch = toolLoopPinRaw === "quota-exhausted" && !options.abortSignal?.aborted
      ? checkToolLoopQuotaSwitchToAgy({ config: selectionConfig, combo, body, headers: req.headers, eligible: targetEligible }) : null;
    if (toolLoopQuotaSwitch instanceof Response) return toolLoopQuotaSwitch;
    mutable.agyToolHandoffOnly = toolLoopQuotaSwitch === "allow";
    const toolLoopPin = mutable.agyToolHandoffOnly ? undefined : toolLoopPinRaw;
    const toolLoopExhaustedKey = toolLoopQuotaSwitch === "allow" ? recallComboTargetForLane(config, toolLoopLane, comboId) : undefined;
    if (toolLoopPin === "quota-exhausted") return options.abortSignal?.aborted ? clientCancelledResponse() : toolLoopQuotaExhaustedResponse();
    if (!toolLoopPin && combo.quotaOnlyFallback && isToolLoopContinuation(body) && toolLoopQuotaSwitch !== "allow") {
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      if (pinBlockedByForcedChoice) return refuseMandatoryToolChoice(logCtx, options, pinBlockedByForcedChoice);
      return pinBlockedByConsent ? comboMeteredConsentRefused() : toolLoopTargetUnavailableResponse();
    }
    const pinnedRouteIdentity = toolLoopPin && combo.quotaOnlyFallback ? recallComboTargetForLane(config, toolLoopLane, comboId)?.routeIdentity : undefined;
    let pick: ComboPick | null = toolLoopPin ?? await pickWithWait({ exclude: toolLoopExhaustedKey ? [targetKey(toolLoopExhaustedKey)] : undefined, eligible: targetEligible, now: initialNow });
    if (!pick && mutable.blockedByConsent && !options.abortSignal?.aborted) return comboMeteredConsentRefused();
    let toolLoopTurnEffort: ComboTurnEffort | undefined;
    if (toolLoopPin && combo.strategy === "jev" && combo.jevEffortMode !== "client") {
      const carried = recallComboTurnEffortForLane(sessionLaneIdFromRequest(req.headers), comboId, toolLoopPin.target);
      const offered = carried ? jevChoiceEfforts(config, toolLoopPin.target, false)?.reasoningEfforts : undefined;
      if (carried && offered && (carried.effort === null ? offered.length === 0 : offered.includes(carried.effort))) toolLoopTurnEffort = carried;
    }
    const resolveFallbackOrMissingPick = async (): Promise<Response | ComboPick> => {
      if (unreadableEncryptedAgentTask) {
        const recoveredPick = await pickWithWait({ eligible: recoveryEligible, allowCooldownReprobe: encryptedTaskRecoveryAdmitted, now: initialNow });
        if (!recoveredPick) {
          discardEncryptedAgentTaskRecovery(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId: inboundClientThreadId });
          if (!options.abortSignal?.aborted && onlyMuseToolIncompatible()) return museToolIncompatibleResponse();
          return options.abortSignal?.aborted ? clientCancelledResponse() : comboUnavailable(comboId, undefined, comboExclusion(config, comboId, recoveryEligible));
        }
        if (!(await recoverUnreadableEncryptedTask())) return options.abortSignal?.aborted ? clientCancelledResponse() : unreadableEncryptedAgentTaskResponse(getRecoveryFailureReason());
        return recoveredPick;
      }
      const protocolRefusal = protocolLanes?.refusal();
      if (protocolRefusal) return protocolRefusal;
      if (onlyReplayIncompatibleTargetsRemain()) return targetIncompatibleResponse();
      if (!options.abortSignal?.aborted && onlyMuseToolIncompatible()) return museToolIncompatibleResponse();
      const denied = denial.response(comboMembers);
      if (denied) return denied;
      return options.abortSignal?.aborted ? clientCancelledResponse() : comboUnavailable(comboId, undefined, comboExclusion(config, comboId, targetEligible, initialNow, quotaExhausted));
    };
    if (!pick) {
      const fallbackPick = await resolveFallbackOrMissingPick();
      if (fallbackPick instanceof Response) return fallbackPick;
      pick = fallbackPick;
    }
    return { toolLoopPin, pinnedRouteIdentity, pick, jevPin, toolLoopTurnEffort };
  };
  const resolved = await resolveInitialPick();
  if (resolved instanceof Response) return resolved;
  const { toolLoopPin, pinnedRouteIdentity, pick, toolLoopTurnEffort } = resolved;
  const primaryTarget = combo.targets[0];
  const servingRecord = overrideRoute || !isToolLoopContinuation(body) ? undefined : peekComboTargetForLane(config, toolLoopLane, comboId);
  const modelLockTarget = servingRecord ?? primaryTarget;
  const preservedModel = combo.preserveFallbackModel && modelLockTarget ? recordedServingModel ?? resolvedComboDestination(config, modelLockTarget).model : undefined;
  const checkProactivePrimaryHop = (target: ComboPick["target"], now: number): Response | undefined => {
    if (toolLoopPin || (combo.strategy ?? "failover") !== "failover" || !primaryTarget) return undefined;
    if (targetKey(primaryTarget) === targetKey(target)) { mutable.pendingHopCommit = undefined; return undefined; }
    if (preservedModel !== undefined && resolvedAdmittedDestination(target).model !== preservedModel) return comboModelChangeRefused();
    const proactive = comboPrimaryHop(config, comboId, requestedModel, primaryTarget, target,
      { quotaOnlyFallback: combo.quotaOnlyFallback, admission: options.admission, resolveDestination: resolvedAdmittedDestination }, now);
    if (proactive && !proactive.ok) return proactive.response;
    mutable.pendingHopCommit = proactive?.commit;
    return undefined;
  };
  const initialPrimaryRefusal = checkProactivePrimaryHop(pick.target, initialNow);
  if (initialPrimaryRefusal) return initialPrimaryRefusal;
  const clientOverflowResponse = (source: Response, message?: string): Response => carryReplayRefusalToClient(
    source,
    (rawBody as { stream?: unknown } | null)?.stream === true
      ? streamingContextOverflowResponse(responseModel, options.translatorBudget, message)
      : jsonContextOverflowResponse(message),
  );
  return {
    ...args,
    capability, visionRejectedTargets, useImageDegradation, recoveryEligible, denial, comboMembers, targetEligible,
    onlyReplayIncompatibleTargetsRemain, unreadableEncryptedAgentTask, recoverUnreadableEncryptedTask,
    toolLoopLane, quotaExhausted, pickWithWait, toolLoopPin, pinnedRouteIdentity, initialPick: pick,
    jevPin, toolLoopTurnEffort, primaryTarget, preservedModel, checkProactivePrimaryHop,
    adoptFailedChildLog, clientOverflowResponse, unsupportedToolChoice, mutable, replacing, agySendRefusal,
  };
}

export type ComboAdmittedState = Exclude<Awaited<ReturnType<typeof prepareComboIngressAndAdmission>>, Response>;
