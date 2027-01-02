import { formatErrorResponse } from "../../bridge";
import { advisorServerToolDestination } from "../../adapters/anthropic/advisor-tool";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { applyCodexAuthContextToProvider, codexPoolAffinityKey, releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { CodexDaybreakGrantError } from "../../codex/daybreak-model-choice";
import { CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE, CODEX_RESERVE_OPT_IN_REQUIRED_MESSAGE, isCodexReserveHelperUnsupported, isCodexReserveOptInMissing } from "../../codex/loopback-target";
import { formatCodexProviderForLog } from "../../codex/routing";
import { targetKey } from "../../combos";
import { markProxyError } from "../../lib/client-error-body";
import { assertModelNotDenied, ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import type { ClientToolCatalogRestriction } from "../../lib/empty-tool-catalog";
import { clientFacingModelText, type ClientFacingModelLabel } from "../../lib/error-destination";
import { sanitizeLogMetadataString } from "../../lib/redact";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { addProtocolEntryReason } from "../../protocols/trace";
import { bindTurnTerminationScope, rememberDeliveredFinalAnswer } from "../../responses/turn-termination";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import {
  AdmissionModelDeniedError, admissionMayUseMeteredComboTargets, admissionModelDeniedResponse,
  intersectAdmissionModelScopes, projectAdmissionModelDeniedLog, providerReservationScope,
  resolveAdmissionModelScope, routeAllowedByScope, type AdmissionModelScope,
} from "../admission-model-scope";
import { resolveContextPrincipal } from "../auth-cors";
import { completeClaudeBridgePoolIdentity } from "../claude-bridge-pool-session";
import { admitsHostedAdvisor, scopedAnthropicServerTools } from "../messages-native-scope";
import { logAccountNamespaceRoute, readConfiguredCodexServiceTier, requestLogSpeedLabel, type RequestLogContext } from "../request-log";
import { noteCodexSelectionAffinity } from "../request-log-affinity";
import { assignNativeLogConversationId, conversationIdFromResponsesRequest, fillHermesLogConversationFallback, nativeLogConversationIdFromHeaders, reasoningReplayConversationIdFromResponsesRequest, sessionIdHeaderFromRequest } from "../request-log-conversation";
import { accountChangeFileReferenceRefusal, applyAccountChangeConversationStateScrub, conversationStateBindingFromAuth } from "./account-change-state";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { prepareCodexDaybreakWire } from "./codex-daybreak-wire";
import type { buildToolBridgeMaps } from "./collaboration";
import { liveComboSendRequiresConsent } from "./combo-admission-snapshot";
import { rememberComboForLane } from "./combo-session-recall";
import { admittedRouteSelectionConfig, comboExpectedBindingRemoval } from "./combo-target-binding";
import { comboStillHasTarget, comboToolLoopLane, pinnedRouteStillResolves } from "./combo-tool-loop-pin";
import { withClaudeNativeSession } from "./core-auth";
import { codexLogAccountId } from "./core-codex-account";
import { clientCancelledResponse, comboMeteredConsentRefused, ComboToolTargetUnavailableError } from "./core-errors";
import { applyFinalRouteRequestNormalization } from "./core-normalize";
import type { HandleResponsesOptions, ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { preparedInputRefusal } from "./input-admission-response";
import { applyJevQuotaPacing } from "./jev-quota-pacing-apply";
import { assertMandatoryToolChoice, refuseMandatoryToolChoice } from "./mandatory-tool-choice";
import { assertPolicyNormalizedRoute, MandatoryToolChoiceUnavailableError, markPolicyCandidateRefusal, policyCandidateRefusalResponse, recordPolicyPreparedDestination, type PolicyRequestScope } from "./policy-request-scope";
import { leaveDirectLaneIfRerouted } from "./request-prepare-direct-lane";
import type { ComboRouteAdmission } from "./request-prepare-routing";
import { requireSendAdmission } from "./send-admission";
import type { responseTurnMembership } from "./turn-membership";

export async function normalizeAndValidatePreparedRoute(args: {
  parsed: OcxParsedRequest;
  route: RouteResult;
  config: OcxConfig;
  req: Request;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>;
  inboundSelector: ClientFacingModelLabel;
  policyScope: PolicyRequestScope;
  admissionScope: AdmissionModelScope | undefined;
  clientRequestedStream: boolean;
  translatorBudget: TranslatorBudget;
}): Promise<Response | { scopedDestination: { providerName: string; modelId: string }; inputRefusal: () => Response | undefined }> {
  const { parsed, route, config, req, logCtx, options, inboundWire, inboundSelector, policyScope, admissionScope, clientRequestedStream, translatorBudget } = args;
  const admittedPolicyRoute = { providerName: route.providerName, modelId: route.modelId };
  leaveDirectLaneIfRerouted(options, route, parsed, logCtx);
  await applyFinalRouteRequestNormalization({
    parsed, route, config, req, logCtx, inboundWire, inboundTransport: options.inboundTransport,
    claudeGoAffinity: options.claudeGoAffinity, droidDefaultEffort: options.droidDefaultEffort,
    comboSpeedTiers: options.comboSpeedTiers, jevQuotaPacing: options.jevQuotaPacing,
  });
  try {
    assertPolicyNormalizedRoute(policyScope, admittedPolicyRoute, route);
    const copilotNegotiationPending = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
    if (!copilotNegotiationPending) assertMandatoryToolChoice({ parsed, provider: route.provider, modelId: route.modelId, config, req, options, logCtx });
  } catch (error) {
    if (error instanceof MandatoryToolChoiceUnavailableError && !policyScope.eligibility && !options.comboAttempt) {
      return refuseMandatoryToolChoice(logCtx, options, error.claudeModel);
    }
    const policyRefusal = policyCandidateRefusalResponse(error);
    if (policyRefusal) return policyRefusal;
    throw error;
  }
  const scopedDestination = parsed._wireModelOverride === undefined ? route : { providerName: route.providerName, modelId: parsed._wireModelOverride };
  if (options.compactionRoutingOverride || options.mainHardLockFallbackOverride || options.clientResponseModelLabel
    || options.internalDecisionCall || options.memoryModelPhase || options.visionDescribeTerminal
    || options.policyFallbackCandidate || parsed._memoryModelPhase || logCtx.shadowCallRewrittenFrom) {
    parsed._responseModelId = clientFacingModelText(options.clientResponseModelLabel ?? inboundSelector);
  }
  if (!routeAllowedByScope(admissionScope, scopedDestination)) {
    return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(inboundSelector, scopedDestination, admissionScope), logCtx));
  }
  const reservation = providerReservationScope(config, route.providerName, options.turnAdmissionLease);
  if (reservation) {
    return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(inboundSelector, scopedDestination, reservation), logCtx));
  }
  const serverTools = parsed._anthropicServerTools;
  const scopedServerTools = scopedAnthropicServerTools(admissionScope, route, serverTools);
  if (serverTools && scopedServerTools && scopedServerTools.length !== serverTools.length) {
    parsed._anthropicServerTools = scopedServerTools;
    if (advisorServerToolDestination(route.provider)) addProtocolEntryReason(logCtx, "advisor-tool-outside-model-scope");
  }
  if (options.anthropicHostedAdvisorSelection) {
    if (options.anthropicHostedAdvisorSelection === "ambiguous") {
      return markProxyError(formatErrorResponse(400, "invalid_request_error", "The hosted Advisor tool_choice is ambiguous because multiple tools are named advisor."));
    }
    if (!admitsHostedAdvisor(route.provider, scopedServerTools, parsed.context.tools)) {
      return markPolicyCandidateRefusal(markProxyError(formatErrorResponse(400, "invalid_request_error", "The selected hosted Advisor tool is unavailable for this route or model scope.")));
    }
  }
  if (route.codexAccountNamespace) logAccountNamespaceRoute(logCtx, route.providerName, route.codexAccountNamespace);
  if (options.abortSignal?.aborted) return clientCancelledResponse();
  if (isCanonicalOpenAiForwardProvider(route.provider) && isCodexReserveHelperUnsupported(options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE));
  }
  if (inboundWire === "responses" && options.visionDescribeTerminal !== true && isCanonicalOpenAiForwardProvider(route.provider)
    && isCodexReserveOptInMissing(options.codexAuthPolicy ?? config, route.modelId, options.admission)) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", CODEX_RESERVE_OPT_IN_REQUIRED_MESSAGE));
  }
  const inputRefusal = () => preparedInputRefusal(parsed, route, config, options, inboundSelector, clientRequestedStream, translatorBudget, logCtx);
  const aliasLimit = inputRefusal();
  if (aliasLimit) return aliasLimit;
  return { scopedDestination, inputRefusal };
}

interface PreparedAuthCommon {
  req: Request; parsed: OcxParsedRequest; route: RouteResult; config: OcxConfig;
  logCtx: RequestLogContext; options: ResponsesRequestContext["options"]; admissionState: ResponsesAdmissionState;
  inboundSelector: ClientFacingModelLabel; policyScope: PolicyRequestScope;
  admissionScope: AdmissionModelScope | undefined; scopedDestination: { providerName: string; modelId: string };
  inputRefusal: () => Response | undefined; keyListedAtAdmission: boolean;
  admittedKeyListed: (current: OcxConfig) => boolean;
  comboRouteAdmissions: WeakMap<RouteResult, ComboRouteAdmission>; toolLoopPinnedRoutes: WeakSet<RouteResult>;
}

function buildLiveComboSendAdmissionGuard(args: Pick<PreparedAuthCommon, "config" | "route" | "logCtx" | "options" | "inboundSelector" | "admissionScope" | "scopedDestination" | "keyListedAtAdmission" | "admittedKeyListed" | "toolLoopPinnedRoutes"> & {
  daybreakDestination?: { providerName: string; modelId: string };
  admittedPick?: ComboRouteAdmission;
  admittedQuotaOnly: boolean;
}): () => Response | undefined {
  const { config, route, logCtx, options, inboundSelector, admissionScope, scopedDestination, daybreakDestination, keyListedAtAdmission, admittedKeyListed, admittedPick, admittedQuotaOnly, toolLoopPinnedRoutes } = args;
  const collapsedPick = route.combo;
  const admission = options.admission;
  return (): Response | undefined => {
    const liveConfig = advisorPlanRootConfig(config);
    const liveScope = intersectAdmissionModelScopes(admissionScope, resolveAdmissionModelScope(liveConfig, admission));
    if ((keyListedAtAdmission && !admittedKeyListed(liveConfig)) || !routeAllowedByScope(liveScope, scopedDestination)) {
      return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(inboundSelector, scopedDestination, liveScope), logCtx));
    }
    if (daybreakDestination && !routeAllowedByScope(liveScope, daybreakDestination)) {
      return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(inboundSelector, daybreakDestination, liveScope), logCtx));
    }
    const removedBinding = comboExpectedBindingRemoval(options.comboExpectedCodexAccount, route, liveConfig);
    if (removedBinding || !collapsedPick) return removedBinding;
    if (toolLoopPinnedRoutes.has(route) && (!comboStillHasTarget(liveConfig, collapsedPick.comboId, collapsedPick.target)
      || !pinnedRouteStillResolves(admittedRouteSelectionConfig(liveConfig, route), targetKey(collapsedPick.target), admittedPick?.identity))) {
      return new ComboToolTargetUnavailableError().response();
    }
    const requiresConsent = admittedPick?.requiresConsent === true
      || liveComboSendRequiresConsent(liveConfig, collapsedPick.comboId, collapsedPick.target, admittedQuotaOnly, route);
    return requiresConsent && !admissionMayUseMeteredComboTargets(liveConfig, admission, liveConfig.combos?.[collapsedPick.comboId])
      ? comboMeteredConsentRefused() : undefined;
  };
}

async function finalizeCodexAuthAndSendAdmission(args: PreparedAuthCommon & {
  selectedForwardHeaders: Headers; substituteMainCredential: boolean; nativeBlue: boolean; aliasBlue: boolean; poolAffinityKey: string | null;
}): Promise<Response | { subagentFallbackAccountId: string | null; rememberCollapsedComboLane?: (model: string) => void }> {
  const { req, parsed, route, config, logCtx, options, admissionState, selectedForwardHeaders, substituteMainCredential, nativeBlue, aliasBlue, inboundSelector, policyScope, admissionScope, scopedDestination, inputRefusal, poolAffinityKey, keyListedAtAdmission, admittedKeyListed, comboRouteAdmissions, toolLoopPinnedRoutes } = args;
  let daybreakDestination: { providerName: string; modelId: string } | undefined;
  try {
    route.provider = applyCodexAuthContextToProvider(route.provider, admissionState.authCtx, route.codexAccountMode);
  } catch (error) {
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
    const mapped = mapCodexAuthContextErrorToResponse(error, { now: Date.now(), accountSelector: route.codexAccountNamespace });
    if (mapped) return mapped;
    throw error;
  }
  const prepareDaybreakWire = async (): Promise<Response | undefined> => {
    try {
      await prepareCodexDaybreakWire(parsed, route.provider, selectedForwardHeaders, logCtx, admissionState.authCtx, substituteMainCredential, nativeBlue ? route.modelId : undefined);
      daybreakDestination = { providerName: route.providerName, modelId: parsed.modelId };
      if (!routeAllowedByScope(admissionScope, daybreakDestination)) {
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(inboundSelector, daybreakDestination, admissionScope), logCtx));
      }
      const concreteLimit = inputRefusal();
      if (concreteLimit) { releaseCodexAuthContextProbeLease(admissionState.authCtx); return concreteLimit; }
      return undefined;
    } catch (error) {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      if (error instanceof CodexDaybreakGrantError) logCtx.daybreakProgramReason = "no_eligible_account";
      const refusal = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
      if (refusal) return refusal;
      throw error;
    }
  };
  if (nativeBlue || aliasBlue) {
    const daybreakRefusal = await prepareDaybreakWire();
    if (daybreakRefusal) return daybreakRefusal;
  }
  applyJevQuotaPacing(parsed, route, admissionState.authCtx, Date.now(), config, selectedForwardHeaders, options.codexAuthPolicy);
  const wireDestination = { providerName: route.providerName, modelId: parsed._wireModelOverride ?? parsed.modelId };
  try {
    assertModelNotDenied(config.deniedModels, clientFacingModelText(inboundSelector), wireDestination);
    recordPolicyPreparedDestination(policyScope, wireDestination.providerName, wireDestination.modelId);
  } catch (error) {
    const policyRefusal = policyCandidateRefusalResponse(error);
    if (policyRefusal) return policyRefusal;
    if (error instanceof ModelDeniedError) {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      return modelDeniedResponse(projectModelDeniedLog(error, logCtx));
    }
    throw error;
  }
  logCtx.provider = route.codexAccountNamespace
    ? `${route.providerName}-${route.codexAccountNamespace}`
    : formatCodexProviderForLog(route.providerName, codexLogAccountId(admissionState.authCtx), config);
  logCtx.routedProvider = route.codexAccountNamespace ? route.providerName : undefined;
  logCtx.accountLogLabel = codexAuthContextLogLabel(admissionState.authCtx, config);
  noteCodexSelectionAffinity(logCtx, admissionState.authCtx);
  const binding = conversationStateBindingFromAuth(admissionState.authCtx, poolAffinityKey);
  if (binding) {
    const refusal = accountChangeFileReferenceRefusal({ body: parsed._rawBody, bindingKey: binding.bindingKey, servingAccountId: binding.accountId });
    if (refusal) return refusal;
    applyAccountChangeConversationStateScrub({
      body: parsed._rawBody, headers: selectedForwardHeaders, parsed,
      preserveReasoningEncryptedContent: isCanonicalOpenAiForwardProvider(route.provider) && parsed._nativeReasoningRetention?.accountSwitch === true,
      bindingKey: binding.bindingKey, servingAccountId: binding.accountId, logCtx,
    });
  }
  const identityScope = codexLogAccountId(admissionState.authCtx);
  if (identityScope) parsed._cursorIdentityScope = identityScope;
  const subagentFallbackAccountId = admissionState.authCtx.kind === "pool" || admissionState.authCtx.kind === "main-pool"
    ? admissionState.authCtx.accountId : config.activeCodexAccountId ?? null;
  const collapsedCombo = route.combo && config.combos?.[route.combo.comboId];
  const admittedPick = comboRouteAdmissions.get(route);
  const admittedQuotaOnly = admittedPick?.quotaOnly ?? collapsedCombo?.quotaOnlyFallback === true;
  if (options.comboAttempt || route.combo || daybreakDestination) {
    const sendRefusal = buildLiveComboSendAdmissionGuard({
      config, route, logCtx, options, inboundSelector, admissionScope, scopedDestination, daybreakDestination,
      keyListedAtAdmission, admittedKeyListed, admittedPick, admittedQuotaOnly, toolLoopPinnedRoutes,
    });
    const refusal = sendRefusal();
    if (refusal) return refusal;
    requireSendAdmission(sendRefusal);
  }
  let rememberCollapsedComboLane: ((model: string) => void) | undefined;
  const routeIdentity = admittedPick?.identity;
  if (route.combo && admittedQuotaOnly && routeIdentity && !options.compactionRoutingOverride && !options.mainHardLockFallbackOverride) {
    const servingPick = route.combo;
    const lane = comboToolLoopLane(req.headers, true, options.claudeBridgePoolSession);
    rememberCollapsedComboLane = model => rememberComboForLane(lane, servingPick.comboId, servingPick.target, model, servingPick.writerGeneration, undefined, routeIdentity, admittedPick?.model);
  }
  return { subagentFallbackAccountId, rememberCollapsedComboLane };
}

export function annotateParsedRequestConversationAndLog(
  req: Request, config: OcxConfig, logCtx: RequestLogContext, options: HandleResponsesOptions, parsed: OcxParsedRequest,
): string | undefined {
  const resolvedConversationId = conversationIdFromResponsesRequest({
    clientThreadId: parsed._clientThreadId, sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
    threadIdHeader: req.headers.get("thread-id"), cursorConversationId: parsed._cursorConversationId,
  });
  bindTurnTerminationScope(parsed, resolvedConversationId);
  if (!parsed._reasoningReplayScope) {
    const replayConv = reasoningReplayConversationIdFromResponsesRequest({
      clientThreadId: parsed._clientThreadId, threadIdHeader: req.headers.get("thread-id"),
      cursorConversationId: parsed._cursorConversationId, sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
    });
    if (replayConv) parsed._reasoningReplayScope = { clientThreadId: replayConv };
  }
  if (parsed._reasoningReplayScope) {
    const clientPrincipalId = options.replayPrincipal ? options.replayPrincipal.clientPrincipalId : resolveContextPrincipal(req, config, options.admission);
    parsed._reasoningReplayScope = { ...parsed._reasoningReplayScope, clientPrincipalId, keylessLoopback: !clientPrincipalId && options.admission?.kind === "loopback" };
  }
  assignNativeLogConversationId(logCtx, resolvedConversationId ?? nativeLogConversationIdFromHeaders(req.headers));
  fillHermesLogConversationFallback(logCtx, req.headers);
  logCtx.requestedModel = options.compactionRoutingOverride?.sourceModel ?? options.mainHardLockFallbackOverride?.sourceModel ?? parsed.modelId;
  logCtx.requestedEffort = parsed.options.reasoning;
  if (typeof parsed.options.maxOutputTokens === "number" && parsed.options.maxOutputTokens > 0) logCtx.spendOutputCeilingTokens = Math.trunc(parsed.options.maxOutputTokens);
  logCtx.callerServiceTier = sanitizeLogMetadataString(parsed.options.serviceTier);
  logCtx.requestedServiceTier = parsed.options.serviceTier;
  logCtx.requestedSpeedLabel = requestLogSpeedLabel(parsed.options.serviceTier);
  logCtx.configuredServiceTier = readConfiguredCodexServiceTier();
  logCtx.configuredSpeedLabel = requestLogSpeedLabel(logCtx.configuredServiceTier);
  return resolvedConversationId;
}

export async function finalizeResolvedCodexAuth<TResponseStateOptions>(args: PreparedAuthCommon & {
  headers: Headers; callerAuthHeaders: Headers; substituteMainCredential: boolean; nativeBlue: boolean; aliasBlue: boolean;
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>;
  turnMembership: ReturnType<typeof responseTurnMembership>;
  commitSkillsSnapshot?: () => void;
  clientToolCatalogRestriction: ClientToolCatalogRestriction | undefined;
  replayPrincipal?: string;
  toolBridgeMaps: ReturnType<typeof buildToolBridgeMaps>;
  responseStateOptions: TResponseStateOptions;
  subagentQuotaFailureModel: string;
  subagentFallbackSelected: boolean;
  clientRequestedStream: boolean;
}) {
  const { req, parsed, route, options, inboundWire, turnMembership, inboundSelector, admissionScope } = args;
  let selectedForwardHeaders = withClaudeNativeSession(args.headers, route.provider, options.claudeNativeSessionId);
  const callerAuthHeaders = withClaudeNativeSession(args.callerAuthHeaders, route.provider, options.claudeNativeSessionId);
  const poolAffinityKey = codexPoolAffinityKey(completeClaudeBridgePoolIdentity(req.headers, options)) ?? null;
  const finalized = await finalizeCodexAuthAndSendAdmission({ ...args, selectedForwardHeaders, poolAffinityKey });
  if (finalized instanceof Response) return finalized;
  let subagentFallbackAccountId = finalized.subagentFallbackAccountId;
  args.commitSkillsSnapshot?.();
  return {
    inboundWire,
    ...(turnMembership ? { turnMembership } : {}),
    ...(turnMembership && inboundWire === "responses" && parsed.stream && !parsed._compactionRequest ? { completedToolBlocks: true as const } : {}),
    clientDeclaredEmptyToolCatalog: options.clientDeclaredEmptyToolCatalog === true,
    clientToolCatalogRestriction: args.clientToolCatalogRestriction, inboundSelector, admissionScope,
    advisorAdmissionPolicy: options.advisorAdmissionPolicy, advisorCallerPrincipal: args.replayPrincipal,
    translatorBudget: options.translatorBudget, parsed, toolBridgeMaps: args.toolBridgeMaps, responseStateOptions: args.responseStateOptions,
    rememberKiroDeliveredFinalAnswer: (adapterName: string, response: unknown): void => { if (adapterName === "kiro") rememberDeliveredFinalAnswer(parsed, response); },
    route,
    get selectedForwardHeaders(): typeof selectedForwardHeaders { return selectedForwardHeaders; },
    set selectedForwardHeaders(value: typeof selectedForwardHeaders) { selectedForwardHeaders = value; },
    get subagentFallbackAccountId(): typeof subagentFallbackAccountId { return subagentFallbackAccountId; },
    set subagentFallbackAccountId(value: typeof subagentFallbackAccountId) { subagentFallbackAccountId = value; },
    subagentQuotaFailureModel: args.subagentQuotaFailureModel, subagentFallbackSelected: args.subagentFallbackSelected,
    poolAffinityKey, clientRequestedStream: args.clientRequestedStream,
    substituteMainCredential: args.substituteMainCredential, callerAuthHeaders,
    rememberCollapsedComboLane: finalized.rememberCollapsedComboLane,
  };
}
