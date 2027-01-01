import { formatErrorResponse } from "../../bridge";
import { responsesHasFileImage, responsesHasInstructionImage } from "../../adapters/claude-cli/instruction-images";
import { codexPoolAffinityKey, hasCallerCodexBearer, requestOwnedMainCredentialIsLive, requestOwnedMainPinState } from "../../codex/auth-context";
import { isNativeMainTrafficBlocked } from "../../codex/native-profile-startup";
import { codexQuotaScopeForModel } from "../../codex/routing";
import { resolveComboId } from "../../combos";
import { isPlaintextV2AgentMessagesEnabled } from "../../config/multi-agent-surface";
import { markProxyError } from "../../lib/client-error-body";
import { retainReplayRefusal } from "../../lib/upstream-retry";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { PROVIDER_OWNED_CONTINUATION_WIRES, resolvedAdapterWire } from "../../responses/continuation-ownership";
import { hasUnmappedRoutedCustomToolOutput } from "../../responses/custom-tool-compat";
import { parseRequest } from "../../responses/parser";
import { copyPreviousResponseReplayProvenance, markBodyNonPersistable, previousResponseReplayFailure, previousResponseRestoredPrefixLength } from "../../responses/state";
import { bindTurnTerminationScope } from "../../responses/turn-termination";
import { previewRouteModel, type RouteResult } from "../../router";
import { resolvePolicyProfileId } from "../../routing/profile";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import type { PersistedUsageAttempt } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { failLinkTurnExpansion, markLinkTurnMissing, observeLinkTurnExpansion } from "../link-turn";
import { beginRequestAttempt, finishRequestAttempt, markLocalRequestLogRefusal, noteAttemptSend, usageFromResponsesPayload, type RequestLogContext } from "../request-log";
import { attributePhysicalAttempt } from "../request-log-failure-attribution";
import { agentTaskRecoveryConfig, recoverEncryptedAgentTaskWithResult, restoreCachedEncryptedAgentTasks, type AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import { eagerCodexToolCatalogSurface, warnEagerCodexToolCatalog } from "./codex-tool-catalog";
import { codexRouteCredentialDomainHeaders, codexRouteCredentialOwnership } from "./core-auth";
import { unreadableEncryptedAgentTaskResponse } from "./core-errors";
import { canPassThroughEncryptedV2AgentTask } from "./core-normalize";
import type { HandleResponsesOptions } from "./core-options";
import { hasUnreadableEncryptedAgentTask, sanitizeEncryptedContentInPlace, stripAgentMessageCiphertextInPlace } from "./encrypted-payload";
import { refuseForcedChoiceBeforeRecovery } from "./mandatory-tool-choice";
import type { PolicyRequestScope } from "./policy-request-scope";
import { expandRequestHistory, selectResponseReplayOwner } from "./replay-owner";
import type { SubagentFallback } from "./request-prepare-routing";
import { resolveSkillsSnapshotScopeKey, snapshotSkillsCatalogInBody } from "./skills-snapshot";
import { responseTurnMembership } from "./turn-membership";

function attributeStrictReplayFailure(args: {
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  body: unknown;
  code: string;
  concreteSelection: boolean;
  memoryModelApplies: boolean;
  shadowCallMatches: boolean;
}): void {
  const { config, logCtx, options, body, code, concreteSelection, memoryModelApplies, shadowCallMatches } = args;
  logCtx.errorCode = code;
  if (logCtx.attempts?.some(attempt => attempt.sendCount > 0)) logCtx.terminalSource = "synthetic";
  else markLocalRequestLogRefusal(logCtx, code);
  const { model, reasoning } = body as { model?: unknown; reasoning?: unknown };
  try {
    const previewParsed = parseRequest({ model, reasoning });
    logCtx.requestedModel ??= options.compactionRoutingOverride?.sourceModel ?? options.mainHardLockFallbackOverride?.sourceModel ?? previewParsed.modelId;
    logCtx.requestedEffort ??= previewParsed.options.reasoning;
    if (concreteSelection || memoryModelApplies || shadowCallMatches || resolveComboId(config, previewParsed.modelId) || resolvePolicyProfileId(config, previewParsed.modelId)) return;
    const preview = previewRouteModel(config, previewParsed.modelId);
    if (isCanonicalOpenAiForwardProvider(preview.provider)) {
      logCtx.provider = preview.providerName; logCtx.model = preview.modelId; logCtx.routeDecision = preview.routeDecision;
    }
  } catch { /* unavailable attribution does not alter replay refusal */ }
}

export function expandAndSanitizeRequestHistory(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  body: unknown;
  concreteSelection: boolean;
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>;
  replayPrincipal?: string;
  memoryModelApplies: boolean;
  shadowCallMatches: boolean;
}) {
  const { req, config, logCtx, options, concreteSelection, inboundWire, replayPrincipal, memoryModelApplies, shadowCallMatches } = args;
  let body = args.body;
  const inboundClientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() || undefined;
  const inboundOwnThreadId = req.headers.get("thread-id")?.trim() || undefined;
  const strictReplay = options.plaintextV2Decision ?? isPlaintextV2AgentMessagesEnabled(config);
  const { replayOwnerKey, replayConnectionScope } = selectResponseReplayOwner(strictReplay, replayPrincipal, inboundOwnThreadId, options);
  const replayThreadId = strictReplay ? inboundOwnThreadId : inboundClientThreadId;
  const cursorClientThreadId = codexPoolAffinityKey(req.headers);
  const originalBody = body;
  if (options.comboReplaySnapshot) {
    copyPreviousResponseReplayProvenance(options.comboReplaySnapshot.sourceBody, body);
  } else {
    body = expandRequestHistory(req, body, replayThreadId, replayOwnerKey);
    const replayFailure = previousResponseReplayFailure(body);
    if (replayFailure?.reason === "scope_mismatch") console.warn("[opencodex] refusing continuation because the client task scope does not match replay state");
    if (replayFailure) {
      failLinkTurnExpansion(options.linkTurn, req, logCtx, body, replayFailure.reason);
      if (strictReplay) attributeStrictReplayFailure({ config, logCtx, options, body, code: replayFailure.code, concreteSelection, memoryModelApplies, shadowCallMatches });
      return missingContinuationResponse(replayFailure.code, options.compactionRoutingOverride?.autoGptFallback);
    }
  }
  const previousResponseInputExpanded = options.comboReplaySnapshot?.previousResponseInputExpanded
    ?? (body !== originalBody && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string");
  if (!options.comboReplaySnapshot) {
    observeLinkTurnExpansion(options.linkTurn, req, logCtx, body, previousResponseInputExpanded ? "chained"
      : body && typeof body === "object" && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string" ? "unexpanded" : "none");
  }
  options.responsesInstructionImage ||= responsesHasInstructionImage(body);
  options.responsesFileImage ||= responsesHasFileImage(body);
  if (inboundWire === "responses" && !concreteSelection) {
    warnEagerCodexToolCatalog(body, req.headers, {
      surface: eagerCodexToolCatalogSurface(body, options.compactionRecoveryKind),
      replayPrefixLength: previousResponseRestoredPrefixLength(body),
      logicalRequest: logCtx,
    });
  }
  const rewritten = sanitizeEncryptedContentInPlace((body as { input?: unknown } | undefined)?.input, { preserveUnknownOpaqueSlots: true });
  if (rewritten > 0) console.warn(`[opencodex] rewrote ${rewritten} plaintext encrypted_content part(s) to input_text (spawn-message compatibility)`);
  const skillsSnapshotScopeKey = resolveSkillsSnapshotScopeKey({ req, config, admission: options.admission, promptCacheKeyIsSharedCohort: options.promptCacheKeyIsSharedCohort });
  const commitSkillsSnapshot = snapshotSkillsCatalogInBody(body, skillsSnapshotScopeKey, config);
  const turnMembership = responseTurnMembership(req, config, options.admission);
  if (turnMembership && body && typeof body === "object" && "input" in body && Array.isArray(body.input)) {
    body.input = turnMembership.normalize(body.input);
  }
  return { body, originalBody, inboundClientThreadId, inboundOwnThreadId, strictReplay, replayOwnerKey, replayConnectionScope, cursorClientThreadId, previousResponseInputExpanded, commitSkillsSnapshot, turnMembership };
}

export function computeCodexPreviewOwnership(args: {
  req: Request;
  route: RouteResult;
  options: HandleResponsesOptions;
  credentialDomainWasRewritten: boolean;
  config: OcxConfig;
  mainProfileDraining: boolean;
}) {
  const { req, route, options, credentialDomainWasRewritten, config, mainProfileDraining } = args;
  const authHeaders = codexRouteCredentialDomainHeaders(req, route, options, credentialDomainWasRewritten, config);
  const requestScopedMainCredential = codexRouteCredentialOwnership(authHeaders, config, route, options).requestScopedMainCredential
    && hasCallerCodexBearer(authHeaders);
  const nativeMainBlocked = isNativeMainTrafficBlocked();
  const nativeMainReadsForbidden = requestScopedMainCredential || nativeMainBlocked || mainProfileDraining;
  const preserveRequestOwnedMainPin = requestOwnedMainPinState(
    authHeaders, config, options.codexAuthPolicy ?? config, requestScopedMainCredential, route.codexAccountId, codexQuotaScopeForModel(route.modelId),
  ).preserve;
  const requestOwnedMainCredentialLive = requestOwnedMainCredentialIsLive({
    preserveRequestOwnedMainPin,
    requestScopedMainCredential,
    nativeMainTrafficBlocked: nativeMainBlocked,
    mainProfileDraining,
    callerOwnsCooledPoolSubscription: false,
  });
  return {
    authHeaders,
    requestScopedMainCredential,
    nativeMainBlocked,
    nativeMainReadsForbidden,
    nativeMainSelectionOnly: !nativeMainBlocked && mainProfileDraining,
    isMainAccountTokenLive: requestScopedMainCredential ? () => requestOwnedMainCredentialLive : undefined,
  };
}

export function recordSubagentFallbackLog(logCtx: RequestLogContext, fallback: SubagentFallback): void {
  Object.assign(logCtx, { subagentModelFallbackFrom: fallback.from, subagentModelFallbackTo: fallback.to });
  if (isInjectionDebugEnabled()) {
    injectionDebugLog(`[opencodex] subagent model fallback ${fallback.from} -> ${fallback.to}`);
  }
}

function copyReparsedRequestMetadata(parsed: OcxParsedRequest, reparsed: OcxParsedRequest): void {
  if (parsed._plaintextV2Decision !== undefined) reparsed._plaintextV2Decision = parsed._plaintextV2Decision;
  if (parsed._plaintextV2EverPrepared !== undefined) reparsed._plaintextV2EverPrepared = parsed._plaintextV2EverPrepared;
  if (parsed._previousResponseInputExpanded !== undefined) reparsed._previousResponseInputExpanded = parsed._previousResponseInputExpanded;
  if (parsed._providerContinuation !== undefined) reparsed._providerContinuation = parsed._providerContinuation;
  if (parsed._providerContinuationCandidate !== undefined) reparsed._providerContinuationCandidate = parsed._providerContinuationCandidate;
  if (parsed._providerContinuationOwner !== undefined) reparsed._providerContinuationOwner = parsed._providerContinuationOwner;
  if (parsed._cursorConversationId !== undefined) reparsed._cursorConversationId = parsed._cursorConversationId;
  if (parsed._clientThreadId !== undefined) reparsed._clientThreadId = parsed._clientThreadId;
  if (parsed._codexOwnThreadId !== undefined) reparsed._codexOwnThreadId = parsed._codexOwnThreadId;
  if (parsed._promptCacheKeyIsSharedCohort !== undefined) reparsed._promptCacheKeyIsSharedCohort = parsed._promptCacheKeyIsSharedCohort;
  if (parsed._promotedPromptCacheSessionId !== undefined) reparsed._promotedPromptCacheSessionId = parsed._promotedPromptCacheSessionId;
  if (parsed._cursorClientThreadId !== undefined) reparsed._cursorClientThreadId = parsed._cursorClientThreadId;
  if (parsed._reasoningReplayScope !== undefined) reparsed._reasoningReplayScope = parsed._reasoningReplayScope;
  if (parsed._admissionPrincipalId !== undefined) reparsed._admissionPrincipalId = parsed._admissionPrincipalId;
  if (parsed._acpResumeOwner !== undefined) reparsed._acpResumeOwner = parsed._acpResumeOwner;
  if (parsed._nativeReasoningRetention !== undefined) reparsed._nativeReasoningRetention = parsed._nativeReasoningRetention;
  if (parsed._cursorIsolateConversation !== undefined) reparsed._cursorIsolateConversation = parsed._cursorIsolateConversation;
  if (parsed._codexNewHistory !== undefined) reparsed._codexNewHistory = parsed._codexNewHistory;
  if (parsed._proxyOwnedSystemPrompt !== undefined) reparsed._proxyOwnedSystemPrompt = parsed._proxyOwnedSystemPrompt;
}

export async function runEncryptedAgentTaskRecovery(args: {
  req: Request;
  body: unknown;
  route: RouteResult;
  config: OcxConfig;
  options: HandleResponsesOptions;
  logCtx: RequestLogContext;
  policyScope: PolicyRequestScope;
  agentTaskRecovery: NonNullable<ReturnType<typeof agentTaskRecoveryConfig>>;
  parentThreadId: string | null;
  hasUnexpandedPreviousResponse: boolean;
  parsed: OcxParsedRequest;
  resolvedConversationId?: string;
}): Promise<Response | {
  recovered: boolean;
  unreadableEncryptedAgentTask: boolean;
  recoveryFailureReason?: AgentTaskRecoveryFailureReason;
  recoveryAttempts?: PersistedUsageAttempt[];
  parsed: OcxParsedRequest;
}> {
  const { req, body, route, config, options, logCtx, policyScope, agentTaskRecovery, parentThreadId, hasUnexpandedPreviousResponse } = args;
  let recovered = restoreCachedEncryptedAgentTasks(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId, requestRecovery: options.requestTaskRecovery }) > 0;
  let unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input);
  const forcedChoiceRefusal = unreadableEncryptedAgentTask && refuseForcedChoiceBeforeRecovery({ body, route, config, req, options, logCtx, policyCandidate: Boolean(policyScope.eligibility) });
  if (forcedChoiceRefusal) return forcedChoiceRefusal;
  let recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined;
  let recoveryAttempts: PersistedUsageAttempt[] | undefined;
  if (unreadableEncryptedAgentTask) {
    try {
      const result = await recoverEncryptedAgentTaskWithResult(req, (body as { input?: unknown } | undefined)?.input, agentTaskRecovery, config, {
        parentThreadId,
        requestRecovery: options.requestTaskRecovery,
        abortSignal: options.abortSignal,
        onSend: hasUnexpandedPreviousResponse ? ({ model, status, durationMs, usage }) => {
          const attempts = recoveryAttempts ??= [];
          const attempt = beginRequestAttempt((logCtx.attempts?.length ?? 0) + attempts.length + 1, OPENAI_CODEX_PROVIDER_ID, model, "openai-responses");
          noteAttemptSend(attempt, undefined);
          finishRequestAttempt(attempt, status ?? 502, durationMs, usageFromResponsesPayload(usage));
          if (status === undefined) { attempt.failureStage = "pre-header"; attempt.failureCause = "transport-ambiguous"; }
          else attributePhysicalAttempt(attempt);
          attempts.push(attempt);
        } : undefined,
      });
      recovered = result.recovered;
      recoveryFailureReason = result.recovered ? undefined : result.reason;
    } catch {
      recovered = false;
      recoveryFailureReason = undefined;
    }
  }
  let parsed = args.parsed;
  if (recovered) {
    unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input);
    if (!unreadableEncryptedAgentTask) {
      try {
        const reparsed = parseRequest(body);
        copyReparsedRequestMetadata(parsed, reparsed);
        bindTurnTerminationScope(reparsed, args.resolvedConversationId);
        parsed = reparsed;
        markBodyNonPersistable(parsed._rawBody);
      } catch {
        unreadableEncryptedAgentTask = true;
      }
    }
  }
  return { recovered, unreadableEncryptedAgentTask, recoveryFailureReason, recoveryAttempts, parsed };
}

export function enforcePostRecoveryEncryptedAndContinuationGuards(args: {
  body: unknown;
  parsed: OcxParsedRequest;
  route: RouteResult;
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>;
  options: HandleResponsesOptions;
  logCtx: RequestLogContext;
  unreadableEncryptedAgentTask: boolean;
  recoveryFailureReason?: AgentTaskRecoveryFailureReason;
  recoveryAttempts?: PersistedUsageAttempt[];
  hasUnexpandedPreviousResponse: boolean;
}): Response | null {
  const { body, parsed, route, inboundWire, options, logCtx, unreadableEncryptedAgentTask, recoveryFailureReason, recoveryAttempts, hasUnexpandedPreviousResponse } = args;
  if (inboundWire === "responses" && isCanonicalOpenAiForwardProvider(route.provider)) {
    const rewritten = sanitizeEncryptedContentInPlace((body as { input?: unknown } | undefined)?.input);
    if (rewritten > 0) console.warn(`[opencodex] rewrote ${rewritten} non-Fernet encrypted_content part(s) before canonical native replay`);
  }
  const finalRouteCanPassThroughEncryptedTask = !options.comboAttempt && canPassThroughEncryptedV2AgentTask(route, inboundWire);
  if ((route.combo !== undefined || !isCanonicalOpenAiForwardProvider(route.provider)) && !finalRouteCanPassThroughEncryptedTask && unreadableEncryptedAgentTask) {
    return unreadableEncryptedAgentTaskResponse(recoveryFailureReason);
  }
  if (inboundWire === "responses" && !finalRouteCanPassThroughEncryptedTask) {
    const wireProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
    if (wireProvider.adapter === "openai-responses" && !isCanonicalOpenAiForwardProvider(wireProvider)) {
      const repaired = stripAgentMessageCiphertextInPlace((body as { input?: unknown } | undefined)?.input);
      if (repaired > 0) console.warn(`[opencodex] replaced ciphertext in ${repaired} replayed agent message(s) with an omission marker; the selected provider cannot read native ChatGPT ciphertext`);
    }
  }
  if (hasUnexpandedPreviousResponse && isCanonicalOpenAiForwardProvider(route.provider)) {
    markLinkTurnMissing(logCtx);
    const code = "previous_response_not_found";
    logCtx.provider = route.providerName;
    logCtx.model = route.modelId;
    logCtx.errorCode = code;
    if (recoveryAttempts) (logCtx.attempts ??= []).push(...recoveryAttempts);
    if (logCtx.attempts?.some(attempt => attempt.sendCount > 0)) logCtx.terminalSource = "synthetic";
    else markLocalRequestLogRefusal(logCtx, code);
    return missingContinuationResponse(code, options.compactionRoutingOverride?.autoGptFallback);
  }
  if (hasUnexpandedPreviousResponse) {
    const continuationProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
    const continuationWire = resolvedAdapterWire(continuationProvider.adapter);
    const upstreamOwnsOmittedHistory = continuationWire === "openai-responses"
      ? !(continuationProvider.statelessResponses === true || hasUnmappedRoutedCustomToolOutput(parsed._rawBody, continuationProvider.supportsResponsesCustomTools))
      : continuationWire === undefined || PROVIDER_OWNED_CONTINUATION_WIRES.has(continuationWire);
    if (!upstreamOwnsOmittedHistory) {
      markLinkTurnMissing(logCtx);
      return missingContinuationResponse("previous_response_not_found", options.compactionRoutingOverride?.autoGptFallback);
    }
  }
  return null;
}

function missingContinuationResponse(code: string, lunaFallback?: boolean): Response {
  const response = markProxyError(formatErrorResponse(400, code, "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id."));
  // Ordinary combo traversal maps replay refusal markers to upstream reset errors.
  return lunaFallback ? retainReplayRefusal(response) : response;
}
