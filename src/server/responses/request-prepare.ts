import { formatErrorResponse } from "../../bridge";
import { codexTurnStartsNewHistory } from "../../adapters/anthropic/per-message-effort";
import { reconcileMainCodexAccountRuntimeState } from "../../codex/account-lifecycle";
import { codexRequestAffinityKey, previewCodexPoolLineage } from "../../codex/auth-context";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { cachedDeniedCodexAccountIdsForModel, resolveCodexModelEntitlements } from "../../codex/model-entitlements";
import { codexQuotaScopeForModel, previewCodexAccountForRequest } from "../../codex/routing";
import { applySubagentModelFallback, maybePrimeSubagentQuota, resolveSubagentFallbackChain, type SubagentModelEligibleAccountIds, type SubagentPoolAccountPreview } from "../../codex/subagent-model-fallback";
import { acquireUpstreamHostAdmission } from "../../codex/upstream-host-health";
import { resolveNativeReasoningRetention } from "../../config/schema/native-reasoning-retention";
import { markProxyError } from "../../lib/client-error-body";
import type { ClientToolCatalogRestriction } from "../../lib/empty-tool-catalog";
import type { ClientFacingModelLabel } from "../../lib/error-destination";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { anthropicSessionKeyFromParts } from "../../oauth/anthropic-routing";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { slugsEquivalent } from "../../providers/slug-codec";
import { parseRequest } from "../../responses/parser";
import type { ConnectionReplayScope } from "../../responses/state/connection-scope";
import { markBodyNonPersistable, previousResponseProviderState } from "../../responses/state";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import type { PersistedUsageAttempt } from "../../usage/log";
import { resolveAdmissionModelScope } from "../admission-model-scope";
import { parseSyntheticRowId } from "../fast-row";
import { codexAccountSelectionForTurn } from "../lifecycle";
import { rebindCacheDiagnosticBody } from "../request-log";
import { collectDeclaredBareCustomWireToolNames, collectDeclaredWireToolNames, collectTranslatedHostedToolNames, currentTurnWireToolCatalogBody, hasExplicitEmptyToolCatalog } from "../responses-undeclared-tool-guard";
import { conversationCarriesUploadedFiles } from "./account-change-state";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import { agentTaskRecoveryConfig, type AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import { blueAccountSelection, prepareDaybreakSelection } from "./codex-daybreak-wire";
import { buildToolBridgeMaps } from "./collaboration";
import { resolveResponsesCodexAuth } from "./core-auth";
import { preAuthUpstreamHostCircuitKey, upstreamHostCircuitOpenResponse } from "./core-codex-account";
import { clientCancelledResponse } from "./core-errors";
import { canPassThroughEncryptedV2AgentTask, resolveSubagentFallbackModelEligibility } from "./core-normalize";
import type { HandleResponsesOptions, ResponsesAdmissionState, ResponsesDispatchers, ResponsesRequestContext } from "./core-options";
import { hasUnreadableEncryptedAgentTask } from "./encrypted-payload";
import { acpResumeOwner, httpAcpClientScope, httpAcpResumeOwner } from "./replay-owner";
import { annotateParsedRequestConversationAndLog, finalizeResolvedCodexAuth, normalizeAndValidatePreparedRoute } from "./request-prepare-auth";
import { leaveDirectLaneIfRerouted, restoreDirectRequestConversation } from "./request-prepare-direct-lane";
import { createInboundRouteResolver, decodeAndApplyIngressOverrides, mapRouteResolutionError, type SubagentFallback } from "./request-prepare-routing";
import { computeCodexPreviewOwnership, enforcePostRecoveryEncryptedAndContinuationGuards, expandAndSanitizeRequestHistory, recordSubagentFallbackLog, runEncryptedAgentTaskRecovery } from "./request-prepare-subagent";
import { refreshConversationProvider } from "./shadow-follow-conversation";
import { disabledRouteResponse } from "./vibe-acp-preflight";
import { isAutoCompactionLunaRoute } from "./gpt-compaction-routing";
import { wrapAutoCompactionGpt6LunaErrorResponse } from "./auto-compaction-error";

function applySyntheticRowOverrides(parsed: OcxParsedRequest, config: OcxConfig): void {
  const { fastRow, effortRow } = parseSyntheticRowId(parsed.modelId, config);
  if (fastRow) { parsed.modelId = fastRow.baseId; parsed.options.serviceTier = "priority"; Object.assign(parsed._rawBody as Record<string, unknown>, { model: fastRow.baseId, service_tier: "priority" }); }
  if (effortRow) {
    parsed.modelId = effortRow.baseId; parsed.options.reasoning = effortRow.effort;
    const raw = parsed._rawBody as Record<string, unknown>;
    raw.model = effortRow.baseId;
    raw.reasoning = { ...(raw.reasoning && typeof raw.reasoning === "object" && !Array.isArray(raw.reasoning) ? raw.reasoning as Record<string, unknown> : {}), effort: effortRow.effort };
  }
}

function parseAndAnnotateResponsesRequest(args: {
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">;
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>; body: unknown; originalBody: unknown;
  replayPrincipal?: string; promotedSessionId?: string; inboundClientThreadId?: string; inboundOwnThreadId?: string;
  cursorClientThreadId?: string; strictReplay: boolean; previousResponseInputExpanded: boolean;
}) {
  const { options, config, req, logCtx } = args.requestContext;
  const { inboundWire, body, originalBody, replayPrincipal, promotedSessionId, inboundClientThreadId, inboundOwnThreadId, cursorClientThreadId, strictReplay, previousResponseInputExpanded } = args;
  let parsed: OcxParsedRequest;
  let toolBridgeMaps: ReturnType<typeof buildToolBridgeMaps>;
  let clientToolCatalogRestriction: ClientToolCatalogRestriction | undefined;
  try {
    parsed = parseRequest(body);
    if (options.directRequest) parsed = options.directRequest.decode(parsed);
    parsed._nativeReasoningRetention = resolveNativeReasoningRetention(config);
    parsed._admissionPrincipalId = replayPrincipal;
    parsed._acpResumeOwner = options.inboundTransport === "websocket"
      ? acpResumeOwner(replayPrincipal, inboundOwnThreadId, options.acpResumeConnection, config)
      : httpAcpResumeOwner(replayPrincipal, inboundOwnThreadId, config, originalBody, httpAcpClientScope(req.headers, originalBody, options));
    const catalogBody = options.directRequest && parsed.context.tools?.length
      ? { tools: parsed.context.tools.map(tool => ({ type: "function", name: tool.name })) } : parsed._rawBody;
    const currentCatalog = currentTurnWireToolCatalogBody(catalogBody, parsed._replayPrefixLen);
    const translatedHostedNames = collectTranslatedHostedToolNames(currentCatalog);
    clientToolCatalogRestriction = {
      declaredToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog), ...translatedHostedNames]),
      bareCustomToolNames: collectDeclaredBareCustomWireToolNames(currentCatalog),
      canonicalToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog, { canonicalOnly: true }), ...translatedHostedNames]),
      enforceDeclaredToolNames: (inboundWire === "responses" && (parsed._replayPrefixLen ?? 0) > 0)
        || options.clientDeclaredEmptyToolCatalog === true || hasExplicitEmptyToolCatalog(currentCatalog),
    };
    if (options.inboundWire === "anthropic") {
      parsed._nativeReasoningReplay = options.nativeReasoningReplay;
      parsed._nativeReasoningMint = options.nativeReasoningMint;
      parsed._anthropicServerTools = options.anthropicServerTools;
      if (options.anthropicHostedAdvisorSelection) { parsed.options.explicitRootFunctionChoices = []; parsed.options.explicitClientToolChoices = []; }
      parsed._anthropicServerReplay = options.anthropicServerReplay;
      parsed._anthropicSystemCachePrefix = options.anthropicSystemCachePrefix;
      parsed._anthropicInbound = true;
      if (parsed.options.textFormat?.type === "json_schema") parsed._structuredOutputConformance = true;
    }
    if (options.inboundWire === "chat") parsed._chatInbound = true;
    if (options.advisorInternal || options.internalSidecarCall || options.internalDecisionCall) parsed._proxyOwnedSystemPrompt = true;
    parsed._codexNewHistory = codexTurnStartsNewHistory(body, req.headers, options.inboundTransport);
    parsed._promptCacheKeyIsSharedCohort = options.promptCacheKeyIsSharedCohort;
    if (promotedSessionId && options.promptCacheKeyIsSharedCohort !== false) parsed._promotedPromptCacheSessionId = promotedSessionId;
    rebindCacheDiagnosticBody(parsed._rawBody, logCtx.cacheDiagnosticDraft);
    applySyntheticRowOverrides(parsed, config);
    if (options.comboReplaySnapshot?.recoveredPlaintext) markBodyNonPersistable(parsed._rawBody);
    toolBridgeMaps = buildToolBridgeMaps(parsed, options.translatorBudget);
    if (previousResponseInputExpanded) parsed._previousResponseInputExpanded = true;
    const providerContinuationCandidate = options.comboReplaySnapshot ? options.comboReplaySnapshot.providerContinuation : previousResponseProviderState(parsed.previousResponseId);
    if (providerContinuationCandidate) parsed._providerContinuationCandidate = providerContinuationCandidate;
    if (inboundOwnThreadId) parsed._codexOwnThreadId = inboundOwnThreadId;
    if (inboundClientThreadId) parsed._clientThreadId = inboundClientThreadId;
    else if (options.inboundWire === "anthropic" && options.promptCacheKeyIsSharedCohort !== true && typeof parsed.options.promptCacheKey === "string" && parsed.options.promptCacheKey.trim().length > 0) {
      const normalizedCacheKey = anthropicSessionKeyFromParts({ promptCacheKey: parsed.options.promptCacheKey, promptCacheKeyIsSharedCohort: false });
      if (normalizedCacheKey) parsed._reasoningReplayScope = { clientThreadId: normalizedCacheKey };
    }
    if (cursorClientThreadId) parsed._cursorClientThreadId = cursorClientThreadId;
    if (options.shadowCallIntercepted === true) parsed._cursorIsolateConversation = true;
    if (options.memoryModelPhase !== undefined) { parsed._memoryModelPhase = options.memoryModelPhase; parsed._cursorIsolateConversation = true; }
    if (options.advisorSessionIdentity) parsed._advisorSessionIdentity = options.advisorSessionIdentity;
  } catch (err) {
    if (isTranslatorBudgetExceededError(err)) {
      return markProxyError(formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", { code: "translation_buffer_limit" }));
    }
    return formatErrorResponse(400, "invalid_request_error", err instanceof Error ? err.message : String(err));
  }
  parsed._plaintextV2Decision = strictReplay;
  options.onRequestBodyRead?.();
  const resolvedConversationId = annotateParsedRequestConversationAndLog(req, config, logCtx, options, parsed);
  return { parsed, toolBridgeMaps, clientToolCatalogRestriction, resolvedConversationId };
}

function createResponseStateOptions(
  args: { replayOwnerKey: string | null | undefined; replayConnectionScope?: ConnectionReplayScope; strictReplay: boolean; inboundOwnThreadId?: string },
  getParsed: () => OcxParsedRequest,
) {
  const { replayOwnerKey, replayConnectionScope, strictReplay, inboundOwnThreadId } = args;
  return (force = false) => {
    const currentParsed = getParsed();
    const clientThreadId = strictReplay ? inboundOwnThreadId : currentParsed._clientThreadId;
    return {
      replayOwnerKey, ...(replayConnectionScope ? { connectionScope: replayConnectionScope } : {}),
      compiledPlaintext: currentParsed._plaintextV2EverPrepared === true, ...(force ? { force: true } : {}),
      ...(clientThreadId ? { clientThreadId } : {}),
    };
  };
}

async function runInitialSubagentFallback(args: {
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">;
  parsed: OcxParsedRequest; route: RouteResult; inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>;
  inboundSelector: ClientFacingModelLabel; threadSpawn: boolean; hasUnexpandedPreviousResponse: boolean;
  unreadableEncryptedAgentTask: boolean; credentialDomainWasRewritten: boolean;
  shadowConversation: Parameters<typeof refreshConversationProvider>[0]; resolver: ReturnType<typeof createInboundRouteResolver>;
}) {
  const { requestContext, parsed, inboundWire, inboundSelector, threadSpawn, hasUnexpandedPreviousResponse, unreadableEncryptedAgentTask, shadowConversation, resolver } = args;
  const { options, config, req, logCtx } = requestContext;
  let route = args.route;
  let credentialDomainWasRewritten = args.credentialDomainWasRewritten;
  const initialSubagentFallbackChain = threadSpawn && !options.comboAttempt ? resolveSubagentFallbackChain(parsed, config) : null;
  const shouldEvaluateSubagent = threadSpawn && !options.comboAttempt && (route.codexAccountId === undefined || initialSubagentFallbackChain !== null);
  const previewSelectionAdmission = shouldEvaluateSubagent ? codexAccountSelectionForTurn(options.turnAdmissionLease)?.() : undefined;
  const previewOwnership = computeCodexPreviewOwnership({
    req, route, options, credentialDomainWasRewritten, config, mainProfileDraining: previewSelectionAdmission?.mainProfileDraining === true,
  });
  const nativeMainReadsForbidden = previewOwnership.nativeMainReadsForbidden;
  const previewSelectionOptions = {
    nativeMainSelectionOnly: previewOwnership.nativeMainSelectionOnly,
    requestOwnedMainCredential: previewOwnership.requestScopedMainCredential,
    isMainAccountTokenLive: previewOwnership.isMainAccountTokenLive,
    retainAccountForUploadedFiles: conversationCarriesUploadedFiles(parsed._rawBody),
  };
  let subagentFallbackAccountId = config.activeCodexAccountId ?? null;
  let subagentFallbackSelected = false;
  let subagentFallbackModelEligibleAccountIdsForModel: SubagentModelEligibleAccountIds | undefined;
  let subagentQuotaFailureModel = parsed.modelId;
  const poolLineage = previewCodexPoolLineage(previewOwnership.authHeaders, options.codexAuthPolicy ?? config, {
    accountId: route.codexAccountId, modelId: route.modelId, admission: options.admission, requestScopedMainCredential: previewOwnership.requestScopedMainCredential,
  });
  const runSubagentPreflight = async (): Promise<Response | undefined> => {
    const switchedOff = disabledRouteResponse(route, logCtx); if (switchedOff) return switchedOff;
    if (threadSpawn && route.codexAccountId === undefined && !(hasUnexpandedPreviousResponse && isCanonicalOpenAiForwardProvider(route.provider))) {
      await maybePrimeSubagentQuota(config, Date.now(), { nativeMainReadsForbidden });
    }
    return threadSpawn && !options.comboAttempt && route.codexAccountId !== undefined && initialSubagentFallbackChain === null
      ? resolver.pinnedSubagentFallback(route, null)?.refusal : undefined;
  };
  try {
    const preflightRefusal = await runSubagentPreflight();
    if (preflightRefusal) return preflightRefusal;
    if (shouldEvaluateSubagent) {
      subagentFallbackModelEligibleAccountIdsForModel = await resolveSubagentFallbackModelEligibility({
        config, fallbackChain: initialSubagentFallbackChain, nativeMainReadsForbidden, resolver: options.resolveCodexModelEntitlements ?? resolveCodexModelEntitlements,
      });
      const fallbackNow = Date.now();
      if (!nativeMainReadsForbidden) reconcileMainCodexAccountRuntimeState();
      let subagentFallbackAccountPreview: SubagentPoolAccountPreview;
      subagentFallbackAccountPreview = (modelId, previewNow, modelEligibleAccountIds) => previewCodexAccountForRequest(
        codexRequestAffinityKey(previewOwnership.authHeaders, config, options.codexAuthPolicy ?? config, { accountId: route.codexAccountId, modelId, admission: options.admission, requestScopedMainCredential: previewOwnership.requestScopedMainCredential }) ?? null,
        config, previewNow, codexQuotaScopeForModel(modelId),
        {
          ...previewSelectionOptions, modelEligibleAccountIds,
          deniedModelAccountIds: cachedDeniedCodexAccountIdsForModel(modelId, previewNow, { excludeAccountIds: nativeMainReadsForbidden ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined }),
          observedDeniedModelAccountIds: cachedDeniedCodexAccountIdsForModel(modelId, previewNow, { excludeAccountIds: nativeMainReadsForbidden ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined, observedOnly: true }),
        },
        modelId, poolLineage,
      );
      const previewAccountId = route.codexAccountId ?? subagentFallbackAccountPreview(route.modelId, fallbackNow, subagentFallbackModelEligibleAccountIdsForModel?.(route.modelId));
      subagentFallbackAccountId = previewAccountId ?? config.activeCodexAccountId ?? null;
      const { captureInboundRoutePolicy, routeSelector } = resolver;
      const fallback: SubagentFallback | null = resolver.pinnedSubagentFallback(route, initialSubagentFallbackChain) ?? applySubagentModelFallback(
        parsed, req.headers, config, previewAccountId, fallbackNow, unreadableEncryptedAgentTask, previewSelectionOptions,
        subagentFallbackAccountPreview, subagentFallbackModelEligibleAccountIdsForModel, initialSubagentFallbackChain,
        candidateRoute => canPassThroughEncryptedV2AgentTask(candidateRoute, inboundWire), options.admission,
      );
      if (fallback?.refusal) return fallback.refusal;
      if (fallback) { if (fallback.to !== fallback.from) subagentFallbackSelected = true; recordSubagentFallbackLog(logCtx, fallback); }
      subagentQuotaFailureModel = fallback?.to ?? parsed.modelId;
      if (fallback?.to && (fallback.pinned || !slugsEquivalent(fallback.to, route.modelId))) {
        try {
          route = captureInboundRoutePolicy(routeSelector(fallback.to));
          refreshConversationProvider(shadowConversation, route.providerName, options.abortSignal?.aborted || req.signal.aborted);
          leaveDirectLaneIfRerouted(options, route, parsed, logCtx);
          credentialDomainWasRewritten = true; logCtx.routeDecision = route.routeDecision; logCtx.policyEligibility = route.policyEligibility;
        } catch (err) { return mapRouteResolutionError(err, logCtx, inboundSelector); }
      }
    }
  } finally {
    previewSelectionAdmission?.release();
  }
  return { route, credentialDomainWasRewritten, subagentFallbackAccountId, subagentFallbackSelected, subagentFallbackModelEligibleAccountIdsForModel, subagentQuotaFailureModel };
}

function runPostRecoverySubagentFallback(args: {
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">;
  parsed: OcxParsedRequest;
  route: RouteResult;
  inboundSelector: ClientFacingModelLabel;
  threadSpawn: boolean;
  credentialDomainWasRewritten: boolean;
  shadowConversation: Parameters<typeof refreshConversationProvider>[0];
  resolver: ReturnType<typeof createInboundRouteResolver>;
  subagentFallbackModelEligibleAccountIdsForModel?: SubagentModelEligibleAccountIds;
}) {
  const { requestContext, parsed, inboundSelector, threadSpawn, shadowConversation, resolver, subagentFallbackModelEligibleAccountIdsForModel } = args;
  const { options, config, req, logCtx } = requestContext;
  const { captureInboundRoutePolicy, routeSelector } = resolver;
  let route = args.route;
  let credentialDomainWasRewritten = args.credentialDomainWasRewritten;
  const recoverySelectionAdmission = codexAccountSelectionForTurn(options.turnAdmissionLease)?.();
  let fallback: SubagentFallback | null;
  try {
    const recOwn = computeCodexPreviewOwnership({
      req, route, options, credentialDomainWasRewritten, config, mainProfileDraining: recoverySelectionAdmission?.mainProfileDraining === true,
    });
    const recoveryNativeMainBlocked = recOwn.nativeMainBlocked;
    const recoverySelectionOptions = {
      nativeMainSelectionOnly: recOwn.nativeMainSelectionOnly,
      requestOwnedMainCredential: recOwn.requestScopedMainCredential,
      isMainAccountTokenLive: recOwn.isMainAccountTokenLive,
      retainAccountForUploadedFiles: conversationCarriesUploadedFiles(parsed._rawBody),
    };
    const recoveryNow = Date.now();
    if (!recOwn.nativeMainReadsForbidden) reconcileMainCodexAccountRuntimeState();
    const subagentFallbackAccountPreview = (modelId: string | undefined, previewNow: number, modelEligibleAccountIds?: ReadonlySet<string>) => previewCodexAccountForRequest(
      codexRequestAffinityKey(recOwn.authHeaders, config, options.codexAuthPolicy ?? config, { accountId: route.codexAccountId, modelId, admission: options.admission, requestScopedMainCredential: recOwn.requestScopedMainCredential }) ?? null,
      config, previewNow, codexQuotaScopeForModel(modelId),
      {
        ...recoverySelectionOptions, modelEligibleAccountIds,
        deniedModelAccountIds: cachedDeniedCodexAccountIdsForModel(modelId, previewNow, {
          excludeAccountIds: recOwn.requestScopedMainCredential || recoveryNativeMainBlocked || recoverySelectionAdmission?.mainProfileDraining === true ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined,
        }),
        observedDeniedModelAccountIds: cachedDeniedCodexAccountIdsForModel(modelId, previewNow, {
          excludeAccountIds: recOwn.requestScopedMainCredential || recoveryNativeMainBlocked || recoverySelectionAdmission?.mainProfileDraining === true ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined,
          observedOnly: true,
        }),
      },
      modelId,
      previewCodexPoolLineage(recOwn.authHeaders, options.codexAuthPolicy ?? config, { accountId: route.codexAccountId, modelId, admission: options.admission, requestScopedMainCredential: recOwn.requestScopedMainCredential }),
    );
    const recoveryPreviewAccountId = subagentFallbackAccountPreview(parsed.modelId, recoveryNow, subagentFallbackModelEligibleAccountIdsForModel?.(parsed.modelId));
    fallback = (threadSpawn ? resolver.pinnedSubagentFallback(route, resolveSubagentFallbackChain(parsed, config)) : undefined) ?? applySubagentModelFallback(
      parsed, req.headers, config, recoveryPreviewAccountId, recoveryNow, false, recoverySelectionOptions,
      subagentFallbackAccountPreview, subagentFallbackModelEligibleAccountIdsForModel, undefined, undefined, options.admission,
    );
  } finally {
    recoverySelectionAdmission?.release();
  }
  if (fallback?.refusal) return fallback.refusal;
  let subagentFallbackSelected = false;
  if (fallback) { if (fallback.to !== fallback.from) subagentFallbackSelected = true; recordSubagentFallbackLog(logCtx, fallback); }
  const subagentQuotaFailureModel = fallback?.to ?? parsed.modelId;
  if (fallback?.to && (fallback.pinned || !slugsEquivalent(fallback.to, route.modelId))) {
    try {
      route = captureInboundRoutePolicy(routeSelector(fallback.to));
      refreshConversationProvider(shadowConversation, route.providerName, options.abortSignal?.aborted || req.signal.aborted);
      leaveDirectLaneIfRerouted(options, route, parsed, logCtx);
      credentialDomainWasRewritten = true; logCtx.routeDecision = route.routeDecision; logCtx.policyEligibility = route.policyEligibility;
    } catch (err) { return mapRouteResolutionError(err, logCtx, inboundSelector); }
  }
  return { route, subagentFallbackSelected, credentialDomainWasRewritten, subagentQuotaFailureModel };
}

async function maybeRecoverEncryptedTaskAndFallback(args: {
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">;
  body: unknown; inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>; inboundSelector: ClientFacingModelLabel;
  threadSpawn: boolean; hasUnexpandedPreviousResponse: boolean; resolvedConversationId?: string;
  policyScope: NonNullable<HandleResponsesOptions["policyRequestScope"]>;
  agentTaskRecovery: ReturnType<typeof agentTaskRecoveryConfig>;
  shadowConversation: Parameters<typeof refreshConversationProvider>[0];
  resolver: ReturnType<typeof createInboundRouteResolver>;
  subagentFallbackModelEligibleAccountIdsForModel?: SubagentModelEligibleAccountIds;
  parsed: OcxParsedRequest; setParsed: (next: OcxParsedRequest) => void; route: RouteResult;
  unreadableEncryptedAgentTask: boolean; credentialDomainWasRewritten: boolean;
  subagentFallbackSelected: boolean; subagentQuotaFailureModel: string;
}): Promise<Response | {
  route: RouteResult; unreadableEncryptedAgentTask: boolean;
  recoveryFailureReason?: AgentTaskRecoveryFailureReason; recoveryAttempts?: PersistedUsageAttempt[];
  credentialDomainWasRewritten: boolean; subagentFallbackSelected: boolean; subagentQuotaFailureModel: string;
}> {
  const { requestContext, body, inboundWire, inboundSelector, threadSpawn, hasUnexpandedPreviousResponse, resolvedConversationId, policyScope, agentTaskRecovery, shadowConversation, resolver } = args;
  const { options, config, req, logCtx } = requestContext;
  let { route, unreadableEncryptedAgentTask, credentialDomainWasRewritten, subagentFallbackSelected, subagentQuotaFailureModel } = args;
  if (inboundWire !== "responses" || !agentTaskRecovery || isCanonicalOpenAiForwardProvider(route.provider)
    || options.comboAttempt || canPassThroughEncryptedV2AgentTask(route, inboundWire)) {
    return { route, unreadableEncryptedAgentTask, credentialDomainWasRewritten, subagentFallbackSelected, subagentQuotaFailureModel };
  }
  const recovered = await runEncryptedAgentTaskRecovery({
    req, body, route, config, options, logCtx, policyScope, agentTaskRecovery,
    parentThreadId: req.headers.get("x-codex-parent-thread-id")?.trim() ?? null, hasUnexpandedPreviousResponse, parsed: args.parsed, resolvedConversationId,
  });
  if (recovered instanceof Response) return recovered;
  unreadableEncryptedAgentTask = recovered.unreadableEncryptedAgentTask;
  const { recoveryFailureReason, recoveryAttempts, parsed } = recovered;
  args.setParsed(parsed);
  if (recovered.recovered && !unreadableEncryptedAgentTask) {
    try {
      const postFallback = runPostRecoverySubagentFallback({
        requestContext, parsed, route, inboundSelector, threadSpawn, credentialDomainWasRewritten, shadowConversation, resolver,
        subagentFallbackModelEligibleAccountIdsForModel: args.subagentFallbackModelEligibleAccountIdsForModel,
      });
      if (postFallback instanceof Response) return postFallback;
      route = postFallback.route;
      subagentFallbackSelected ||= postFallback.subagentFallbackSelected;
      credentialDomainWasRewritten ||= postFallback.credentialDomainWasRewritten;
      subagentQuotaFailureModel = postFallback.subagentQuotaFailureModel;
    } catch {
      unreadableEncryptedAgentTask = true;
    }
  }
  return { route, unreadableEncryptedAgentTask, recoveryFailureReason, recoveryAttempts, credentialDomainWasRewritten, subagentFallbackSelected, subagentQuotaFailureModel };
}

function canSkipCodexPoolSelection(
  previousResponseInputExpanded: boolean,
  recoveryAttempts: { length: number } | undefined,
  options: HandleResponsesOptions,
  logCtx: ResponsesRequestContext["logCtx"],
  policyScope: { eligibility?: unknown },
): boolean {
  return !previousResponseInputExpanded && !recoveryAttempts?.length
    && (options.comboAttempt ? !logCtx.comboQuotaOnlyFallback : Boolean(policyScope.eligibility));
}

export async function prepareResponsesRequest(
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">,
  admissionState: ResponsesAdmissionState,
  requestDispatchers: ResponsesDispatchers,
) {
  const { options, config, req, logCtx } = requestContext;
  const policyScope = options.policyRequestScope ?? { triedDestinations: new Set<string>() };
  const concreteSelection = options.comboAttempt || options.policyFallbackCandidate !== undefined;
  const inboundWire = options.inboundWire ?? "responses";
  const agentTaskRecovery = agentTaskRecoveryConfig(config);
  const ingress = await decodeAndApplyIngressOverrides(requestContext, concreteSelection, inboundWire);
  if (ingress instanceof Response) return ingress;
  const { originalSelector, inboundSelector, promotedSessionId, memoryModelPhase, memoryModelTarget, memoryModelApplies, memoryModelComboRouted, shadowCallIntercepted, shadowCallMatches, threadSpawn, preserveShadowModel, replayPrincipal, shadowLocalScope, shadowConversation, shadowTargetModel, comboId } = ingress;
  const dispatchCombo = (activeComboId: string) => {
    options.onRequestBodyRead?.();
    restoreDirectRequestConversation(options, ingress.body, logCtx);
    return requestDispatchers.handleComboResponses(req, ingress.body, activeComboId, config, logCtx, {
      ...options, ...(promotedSessionId ? { promotedPromptCacheSessionId: promotedSessionId } : {}),
      ...(shadowLocalScope ? { shadowFollowLocalScope: shadowLocalScope } : {}),
      shadowCallIntercepted, memoryModelPhase: memoryModelComboRouted ? memoryModelPhase : undefined, onRequestBodyRead: undefined,
    });
  };
  if (comboId) return dispatchCombo(comboId);
  let unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((ingress.body as { input?: unknown } | undefined)?.input);
  const expanded = expandAndSanitizeRequestHistory({ req, config, logCtx, options, body: ingress.body, concreteSelection, inboundWire, replayPrincipal, memoryModelApplies, shadowCallMatches });
  if (expanded instanceof Response) return expanded;
  const annotated = parseAndAnnotateResponsesRequest({ requestContext, inboundWire, ...expanded, replayPrincipal, promotedSessionId });
  if (annotated instanceof Response) return annotated;
  let { parsed } = annotated;
  const { toolBridgeMaps, clientToolCatalogRestriction, resolvedConversationId } = annotated;
  const responseStateOptions = createResponseStateOptions(expanded, () => parsed);

  const admissionScope = options.admissionScope ?? resolveAdmissionModelScope(config, options.admission);
  const admittedKeyId = options.admission?.kind === "configured" ? options.admission.keyId : undefined;
  const admittedKeyListed = (current: OcxConfig): boolean => admittedKeyId !== undefined && (current.apiKeys ?? []).some(key => key.id === admittedKeyId);
  const keyListedAtAdmission = admittedKeyListed(advisorPlanRootConfig(config));
  const resolver = createInboundRouteResolver({ req, config, logCtx, options, body: expanded.body, getParsed: () => parsed, inboundWire, concreteSelection, policyScope, admissionScope, inboundSelector });
  const initialRoute = resolver.resolveInitialRoute({ memoryModelApplies, memoryModelPhase, memoryModelTarget, preserveShadowModel, shadowTargetModel, shadowConversation });
  if (initialRoute instanceof Response) return initialRoute;
  const hasUnexpandedPreviousResponse = Boolean(parsed.previousResponseId) && parsed._previousResponseInputExpanded !== true;
  const initialFallback = await runInitialSubagentFallback({
    requestContext, parsed, route: initialRoute.route, inboundWire, inboundSelector, threadSpawn, hasUnexpandedPreviousResponse,
    unreadableEncryptedAgentTask, credentialDomainWasRewritten: initialRoute.credentialDomainWasRewritten, shadowConversation, resolver,
  });
  if (initialFallback instanceof Response) return initialFallback;
  let { route, credentialDomainWasRewritten, subagentFallbackSelected, subagentQuotaFailureModel } = initialFallback;
  const switchedOff = disabledRouteResponse(route, logCtx); if (switchedOff) return switchedOff;

  const recoveredTask = await maybeRecoverEncryptedTaskAndFallback({
    requestContext, body: expanded.body, inboundWire, inboundSelector, threadSpawn, hasUnexpandedPreviousResponse,
    resolvedConversationId, policyScope, agentTaskRecovery, shadowConversation, resolver,
    subagentFallbackModelEligibleAccountIdsForModel: initialFallback.subagentFallbackModelEligibleAccountIdsForModel,
    parsed, setParsed: next => { parsed = next; }, route, unreadableEncryptedAgentTask,
    credentialDomainWasRewritten, subagentFallbackSelected, subagentQuotaFailureModel,
  });
  if (recoveredTask instanceof Response) return recoveredTask;
  ({ route, unreadableEncryptedAgentTask, credentialDomainWasRewritten, subagentFallbackSelected, subagentQuotaFailureModel } = recoveredTask);
  const { recoveryFailureReason, recoveryAttempts } = recoveredTask;
  if (options.abortSignal?.aborted) return clientCancelledResponse();
  const guardRefusal = enforcePostRecoveryEncryptedAndContinuationGuards({
    body: expanded.body, parsed, route, inboundWire, options, logCtx, unreadableEncryptedAgentTask, recoveryFailureReason, recoveryAttempts, hasUnexpandedPreviousResponse,
  });
  if (guardRefusal) return guardRefusal; // includes previous_response_not_found refusal

  const clientRequestedStream = parsed.stream;
  if (options.compactionRoutingOverride?.autoGptFallback && !isAutoCompactionLunaRoute(route)) {
    return wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, new Response(null, { status: 503 }));
  }
  const validated = await normalizeAndValidatePreparedRoute({
    parsed, route, config, req, logCtx, options, inboundWire, inboundSelector, policyScope, admissionScope, clientRequestedStream, translatorBudget: options.translatorBudget,
  });
  if (validated instanceof Response) return validated;
  const preAuthHostKey = preAuthUpstreamHostCircuitKey(route, config);
  if (preAuthHostKey) {
    const admission = acquireUpstreamHostAdmission(preAuthHostKey, config.upstreamHostCircuitThreshold);
    if (admission.kind === "blocked") return upstreamHostCircuitOpenResponse(admission.retryAfterSeconds);
    admissionState.pendingHostAdmissionLease = admission.lease;
  }
  const { aliasBlue, nativeBlue, restored } = prepareDaybreakSelection(
    req, route, config, logCtx, parsed._rawBody,
    inboundWire === "responses" && options.admission?.kind === "loopback" && !credentialDomainWasRewritten
      && !options.compactionRoutingOverride && !options.mainHardLockFallbackOverride ? originalSelector : undefined,
  );
  if (restored) { parsed._rawBody = { ...parsed._rawBody as object, access_programs: restored }; rebindCacheDiagnosticBody(parsed._rawBody, logCtx.cacheDiagnosticDraft); }
  const canSkipPool = canSkipCodexPoolSelection(expanded.previousResponseInputExpanded, recoveryAttempts, options, logCtx, policyScope);
  const finalAuth = await resolveResponsesCodexAuth(
    req, config, route, options, credentialDomainWasRewritten, conversationCarriesUploadedFiles(parsed._rawBody), parsed.options.serviceTier,
    nativeBlue || aliasBlue ? blueAccountSelection(nativeBlue ? route.modelId : route.provider.codexDaybreakModel, nativeBlue, logCtx) : undefined,
    canSkipPool ? parsed._rawBody : undefined,
  );
  if (!finalAuth.ok) return finalAuth.response;
  admissionState.authCtx = finalAuth.authCtx;
  return finalizeResolvedCodexAuth({
    req, parsed, route, config, logCtx, options, admissionState, inboundSelector, policyScope, admissionScope,
    scopedDestination: validated.scopedDestination, inputRefusal: validated.inputRefusal,
    keyListedAtAdmission, admittedKeyListed, comboRouteAdmissions: resolver.comboRouteAdmissions, toolLoopPinnedRoutes: resolver.toolLoopPinnedRoutes,
    headers: finalAuth.headers, callerAuthHeaders: finalAuth.callerAuthHeaders,
    substituteMainCredential: finalAuth.substituteMainCredential, nativeBlue, aliasBlue,
    inboundWire, turnMembership: expanded.turnMembership, commitSkillsSnapshot: expanded.commitSkillsSnapshot,
    clientToolCatalogRestriction, replayPrincipal, toolBridgeMaps, responseStateOptions,
    subagentQuotaFailureModel, subagentFallbackSelected, clientRequestedStream,
  });
}

export type PreparedResponsesRequest = Exclude<Awaited<ReturnType<typeof prepareResponsesRequest>>, Response>;
