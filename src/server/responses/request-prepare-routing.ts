import { responsesHasFileImage, responsesHasInstructionImage } from "../../adapters/claude-cli/instruction-images";
import { formatErrorResponse } from "../../bridge";
import { assertComboCodexAccountBinding, comboExclusion, comboIdFromRawBody, getCombo, NoAvailableComboTargetsError, pickComboTarget, resolveComboId } from "../../combos";
import { markProxyError } from "../../lib/client-error-body";
import { ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../../lib/error-destination";
import { sanitizeLogMetadataString } from "../../lib/redact";
import { isShadowSourceModel, shadowCallPreservesSelectedModel, shadowSourceModelPrefix, shouldInterceptShadowCall } from "../../lib/shadow-call";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { ProviderCapabilityError } from "../../providers/registry";
import { AnthropicSecondaryInstanceUnavailableError, captureRouteStaticPolicy, comboDestinationQuotaExhausted, NoEligiblePolicyCandidateError, previewRouteModel, resolvedComboDestination, routeBoundComboChildModel, routeComboTargetModel, routeCompactionModel, routeConcreteModel, routeModel, type RouteResult } from "../../router";
import { FallbackRefusedError, guardFallbackHop } from "../../routing/fallback-policy";
import { rememberSessionInspectorIngress } from "../../session-inspector/request-log-hook";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { AdmissionModelDeniedError, admissionMayUseMeteredComboTargets, admissionModelDeniedResponse, assertRouteAllowedByScope, projectAdmissionModelDeniedLog, type AdmissionModelScope } from "../admission-model-scope";
import { contextPrincipalIdOf, resolveContextPrincipal } from "../auth-cors";
import { isThreadSpawnRequest } from "../effort-policy";
import { parseSyntheticRowId } from "../fast-row";
import { providerCapabilityRefusal } from "../provider-capability-refusal";
import { admitParsedJsonRequestBody, readJsonRequestBody, resolveInboundBodyLimitBytes, takeParsedRequestBody } from "../request-decompress";
import { observeCacheDiagnosticInbound, type RequestLogContext } from "../request-log";
import { promotePromptCacheKeySession, sessionLaneIdFromRequest } from "../request-log-conversation";
import { redactHostedImageDisplayPaths } from "../responses-hosted-image-display";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { comboTargetRequiresConsent } from "./combo-admission-snapshot";
import { peekComboTargetForLane, quotaOnlyComboForLane, recallComboForLane } from "./combo-session-recall";
import { COMBO_TOOL_LOOP_PIN_REASON, comboToolLoopLane, comboToolLoopRouteIdentity, isToolLoopContinuation, toolLoopPinnedPick } from "./combo-tool-loop-pin";
import { applyCompactionRoutingOverride, autoCompactionAbortResponse, compactionRoutingKeepsProviderIdentity } from "./compaction-routing";
import { hasRemoteCompactionTrigger } from "./gpt-compaction-routing";
import { mainHardLockFallbackCallerCheck } from "./core-auth";
import { clientCancelledResponse, ComboMeteredConsentRequiredError, ComboModelChangeRefusedError, ComboRouteRefusal, ComboToolTargetQuotaExhaustedError, ComboToolTargetUnavailableError, comboUnavailable, decodeRequestErrorResponse } from "./core-errors";
import { previewXaiOauthWireModel } from "./core-normalize";
import type { HandleResponsesOptions, ResponsesRequestContext } from "./core-options";
import { captureSessionProvenance, recordSessionSelection, requestTurnMetadata } from "./hard-lock-session-provenance";
import { hardLockSideRerouteForResponses } from "./hard-lock-side-reroute";
import { applyMainHardLockFallbackOverride } from "./main-hard-lock-routing";
import { configuredMemoryModel, detectMemoryModelPhase, MEMORY_MODEL_TARGET_UNAVAILABLE_CODE, memoryModelRouteReason, memoryModelTargetUnavailableResponse } from "./memory-models";
import { capturePolicyRequestRoute, policyCandidateRefusalResponse, type PolicyRequestScope } from "./policy-request-scope";
import { leaveDirectLaneIfRerouted, routeEvidence } from "./request-prepare-direct-lane";
import { markFollowedShadowRoute, rememberConversationProvider, resolveConversationRoutingContext, shadowCallTargetModel } from "./shadow-follow-conversation";
import { INTERCEPT_TARGET_UNAVAILABLE_CODE, interceptTargetUnavailableResponse, resolveChosenTarget, resolveShadowCallTarget } from "./shadow-target-availability";
import { rewriteParsedModel, type applySubagentModelFallback } from "../../codex/subagent-model-fallback";

export type SubagentFallback = NonNullable<ReturnType<typeof applySubagentModelFallback>> & { pinned?: true };
export type ComboRouteAdmission = { identity: string; model: string; quotaOnly: boolean; requiresConsent: boolean };

function applySyntheticSelectorToRawBody(raw: Record<string, unknown>, config: OcxConfig): { fastRow: ReturnType<typeof parseSyntheticRowId>["fastRow"]; effortRow: ReturnType<typeof parseSyntheticRowId>["effortRow"] } {
  const rows = typeof raw.model === "string" ? parseSyntheticRowId(raw.model, config) : { fastRow: null, effortRow: null };
  if (rows.fastRow) { raw.model = rows.fastRow.baseId; raw.service_tier = "priority"; }
  if (rows.effortRow) {
    raw.model = rows.effortRow.baseId;
    const prev = raw.reasoning;
    raw.reasoning = { ...(prev && typeof prev === "object" && !Array.isArray(prev) ? prev as Record<string, unknown> : {}), effort: rows.effortRow.effort };
  }
  return rows;
}

export function mapRouteResolutionError(err: unknown, logCtx: RequestLogContext, inboundSelector: ClientFacingModelLabel): Response {
  if (err instanceof ProviderCapabilityError) return providerCapabilityRefusal(err);
  if (err instanceof AnthropicSecondaryInstanceUnavailableError) return markProxyError(formatErrorResponse(401, "authentication_error", err.message));
  const policyRefusal = policyCandidateRefusalResponse(err);
  if (policyRefusal) return policyRefusal;
  if (err instanceof AdmissionModelDeniedError) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(err, logCtx));
  if (err instanceof ModelDeniedError) return modelDeniedResponse(projectModelDeniedLog(err, logCtx, clientFacingModelText(inboundSelector)));
  if (err instanceof NoAvailableComboTargetsError) return comboUnavailable(err.comboId, undefined, err.exclusion);
  if (err instanceof ComboRouteRefusal) return err.response();
  if (err instanceof NoEligiblePolicyCandidateError) logCtx.routeDecision = err.trace;
  return formatErrorResponse(404, "invalid_request_error", err instanceof Error ? err.message : String(err));
}

type DecodedResponsesIngress = {
  body: unknown; originalSelector: unknown; inboundSelector: ClientFacingModelLabel; promotedSessionId?: string;
  memoryModelPhase?: NonNullable<ReturnType<typeof detectMemoryModelPhase>>;
  memoryModelTarget?: ReturnType<typeof configuredMemoryModel>; memoryModelApplies: boolean; memoryModelComboRouted: boolean;
  shadowCallIntercepted: boolean; shadowCallMatches: boolean; threadSpawn: boolean; preserveShadowModel: boolean;
  replayPrincipal?: string; shadowLocalScope: ReturnType<typeof resolveConversationRoutingContext>["shadowLocalScope"];
  shadowConversation: ReturnType<typeof resolveConversationRoutingContext>["shadowConversation"];
  shadowTargetModel?: string; comboId: string | null;
};

async function readIngressBodyAndProvenance(
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">,
  concreteSelection: boolean,
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>,
) {
  const { options, config, req, logCtx } = requestContext;
  let body: unknown;
  try {
    const limit = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
    const attached = takeParsedRequestBody(req);
    body = attached ? admitParsedJsonRequestBody(attached.body, limit, options.translatorBudget) : await readJsonRequestBody(req, options.translatorBudget, limit);
  } catch (err) {
    if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
    return decodeRequestErrorResponse(err, "responses");
  }
  options.responsesInstructionImage ||= responsesHasInstructionImage(body);
  options.responsesFileImage ||= responsesHasFileImage(body);
  const originalSelector = options.compactionRoutingOverride?.sourceModel ?? options.mainHardLockFallbackOverride?.sourceModel
    ?? (options.comboAttempt || options.policyFallbackCandidate || options.internalDecisionCall || options.memoryModelPhase
      || options.visionDescribeTerminal || options.shadowCallIntercepted ? undefined
      : body && typeof body === "object" ? (body as { model?: unknown }).model : undefined);
  const inboundSelector = options.clientModelLabel ??= clientFacingModelLabel(originalSelector);
  redactHostedImageDisplayPaths(body);
  observeCacheDiagnosticInbound(
    logCtx, body, req.headers,
    options.promptCacheKeyIsSharedCohort === true ? "system-derived" : options.promptCacheKeyIsSharedCohort === false ? "metadata-derived" : "caller",
    contextPrincipalIdOf(options.admission),
  );
  const promotedSessionId = inboundWire === "responses" && options.promptCacheKeyIsSharedCohort !== true
    ? (options.promotedPromptCacheSessionId ?? promotePromptCacheKeySession(req.headers, body, options.admission)) : undefined;
  const hardLockProvenance = !concreteSelection && !options.internalDecisionCall && inboundWire === "responses"
    ? captureSessionProvenance(req, config, options, body) : undefined;
  rememberSessionInspectorIngress(logCtx, req.headers, () => hardLockProvenance?.metadata ?? requestTurnMetadata(body, req.headers, options.inboundTransport), promotedSessionId);
  recordSessionSelection(hardLockProvenance, config, (body as { model?: unknown } | null)?.model);
  const translatedAutoCompaction = inboundWire === "chat" && options.agyAcpAutoCompactionHttpTurn;
  if (!concreteSelection && !options.compactionRoutingOverride && (inboundWire === "responses" || translatedAutoCompaction)) {
    options.compactionRoutingOverride = applyCompactionRoutingOverride(body, req.headers, config, {
      endpoint: "responses", transport: options.inboundTransport, autoCompactionHttpTurn: options.agyAcpAutoCompactionHttpTurn,
      ownerPrincipal: options.replayPrincipal ? options.replayPrincipal.clientPrincipalId ?? "anonymous" : resolveContextPrincipal(req, config, options.admission) ?? "anonymous",
    });
    if (options.compactionRoutingOverride?.autoCompactionAbort) return autoCompactionAbortResponse(options.compactionRoutingOverride)!;
  }
  return { body, originalSelector, inboundSelector, promotedSessionId, hardLockProvenance };
}

export async function decodeAndApplyIngressOverrides(
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">,
  concreteSelection: boolean,
  inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>,
): Promise<DecodedResponsesIngress | Response> {
  const { options, config, req, logCtx } = requestContext;
  const base = await readIngressBodyAndProvenance(requestContext, concreteSelection, inboundWire);
  if (base instanceof Response) return base;
  const { body, originalSelector, inboundSelector, promotedSessionId, hardLockProvenance } = base;
  const applyRewrites = async () => {
    const memoryModelPhase = options.internalDecisionCall ? undefined : options.memoryModelPhase
      ?? ((config.memoryModels?.extract || config.memoryModels?.consolidation) && !concreteSelection && !options.compactionRoutingOverride && inboundWire === "responses"
        ? detectMemoryModelPhase(body, req.headers, { transport: options.inboundTransport }) ?? undefined : undefined);
    const memoryModelTarget = memoryModelPhase ? configuredMemoryModel(config, memoryModelPhase) : undefined;
    const memoryModelApplies = memoryModelTarget !== undefined && !concreteSelection;
    options.onRequestBodyParsed?.(body);
    const bodyObj = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
    const comboRows = !concreteSelection && bodyObj ? applySyntheticSelectorToRawBody(bodyObj, config) : { fastRow: null, effortRow: null };
    const isCompactionTrigger = hasRemoteCompactionTrigger(body);
    if (hardLockProvenance && !memoryModelApplies && !options.compactionRoutingOverride?.autoGptFallback) {
      const refusal = await hardLockSideRerouteForResponses(req, config, options, body, hardLockProvenance);
      if (refusal) return refusal;
    }
    if (!concreteSelection && !options.compactionRoutingOverride && bodyObj) {
      const rawModel = bodyObj.model;
      if (typeof rawModel === "string" && !rawModel.includes("/") && isCompactionTrigger
        && !comboRows.fastRow && !comboRows.effortRow && !resolveComboId(config, rawModel)) {
        const recalledComboId = recallComboForLane(config, sessionLaneIdFromRequest(req.headers), rawModel);
        if (recalledComboId) bodyObj.model = `combo/${recalledComboId}`;
      }
    }
    let memoryModelComboRouted = false;
    if (memoryModelApplies && memoryModelTarget && bodyObj) {
      const memoryComboId = resolveComboId(config, memoryModelTarget.model);
      if (memoryComboId && Object.hasOwn(config.combos ?? {}, memoryComboId)) { memoryModelComboRouted = true; bodyObj.model = memoryModelTarget.model; }
    }
    return { memoryModelPhase, memoryModelTarget, memoryModelApplies, memoryModelComboRouted, bodyObj, isCompactionTrigger };
  };
  const rewritten = await applyRewrites();
  if (rewritten instanceof Response) return rewritten;
  const { memoryModelPhase, memoryModelTarget, memoryModelApplies, memoryModelComboRouted, bodyObj, isCompactionTrigger } = rewritten;
  const applyShadowAndHardLock = async () => {
    let shadowCallIntercepted = false, shadowCallMatches = false;
    const threadSpawn = isThreadSpawnRequest(req.headers);
    const preserveShadowModel = shadowCallPreservesSelectedModel(body, req.headers, options.inboundTransport);
    const { replayPrincipal, shadowLocalScope, shadowConversation } = resolveConversationRoutingContext(req, config, options);
    const shadowTargetModel = shadowCallTargetModel(config, shadowConversation, modelId => previewRouteModel(config, modelId));
    if (!concreteSelection && !options.compactionRoutingOverride && !options.internalDecisionCall && !preserveShadowModel && !memoryModelApplies && bodyObj) {
      const shadowIntercept = config.shadowCallIntercept, rawShadowModel = bodyObj.model;
      if (shadowIntercept?.enabled && shadowTargetModel && typeof rawShadowModel === "string"
        && isShadowSourceModel(rawShadowModel, shadowIntercept.sourceModels)) {
        shadowCallMatches = true;
        const shadowComboId = resolveComboId(config, shadowTargetModel);
        if (shadowComboId && Object.hasOwn(config.combos ?? {}, shadowComboId)) {
          shadowCallIntercepted = true;
          bodyObj.model = shadowTargetModel;
          logCtx.shadowCallRewrittenFrom = sanitizeLogMetadataString(shadowSourceModelPrefix(rawShadowModel, shadowIntercept.sourceModels));
        }
      }
    }
    if (!concreteSelection && !options.compactionRoutingOverride && !options.mainHardLockFallbackOverride && !isCompactionTrigger
      && !options.internalDecisionCall && !shadowCallIntercepted && !shadowCallMatches && !memoryModelApplies && !threadSpawn && inboundWire === "responses") {
      try {
        options.mainHardLockFallbackOverride = await applyMainHardLockFallbackOverride(body, config, undefined, mainHardLockFallbackCallerCheck(req, config, options), options.admission);
      } catch (error) {
        if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
        if (error instanceof FallbackRefusedError) return error.response;
        const mapped = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
        if (mapped) return mapped;
        throw error;
      }
    }
    return { shadowCallIntercepted, shadowCallMatches, threadSpawn, preserveShadowModel, replayPrincipal, shadowLocalScope, shadowConversation, shadowTargetModel };
  };
  const shadow = await applyShadowAndHardLock();
  if (shadow instanceof Response) return shadow;
  const comboId = concreteSelection || options.compactionRoutingOverride?.autoGptFallback ? null : comboIdFromRawBody(body, config);
  if (options.internalDecisionCall && comboId && config.combos?.[comboId]?.strategy === "jev") {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", "A JEV decision model cannot be a JEV combo"));
  }
  if (comboId && Object.hasOwn(config.combos ?? {}, comboId) && options.compactionRecoveryTargetProvider !== undefined) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", "Compaction recovery requires a provider model"));
  }
  return {
    body, originalSelector, inboundSelector, promotedSessionId, memoryModelPhase, memoryModelTarget, memoryModelApplies,
    memoryModelComboRouted, ...shadow, comboId: comboId && Object.hasOwn(config.combos ?? {}, comboId) ? comboId : null,
  };
}

type InboundRouteResolverArgs = {
  req: Request; config: OcxConfig; logCtx: RequestLogContext; options: HandleResponsesOptions;
  body: unknown; getParsed: () => OcxParsedRequest; inboundWire: NonNullable<HandleResponsesOptions["inboundWire"]>;
  concreteSelection: boolean; policyScope: PolicyRequestScope;
  admissionScope: AdmissionModelScope | undefined; inboundSelector: ClientFacingModelLabel;
};

type InitialRouteOverrideArgs = {
  memoryModelApplies: boolean; memoryModelPhase?: NonNullable<ReturnType<typeof detectMemoryModelPhase>>;
  memoryModelTarget?: ReturnType<typeof configuredMemoryModel>; preserveShadowModel: boolean;
  shadowTargetModel?: string; shadowConversation: ReturnType<typeof resolveConversationRoutingContext>["shadowConversation"];
};

function selectorTargetsSecondaryAnthropic(config: OcxConfig, selector: string): boolean {
  const slash = selector.indexOf("/");
  if (slash <= 0) return false;
  const qualifier = selector.slice(0, slash);
  if (Object.hasOwn(config.providers, qualifier)) return qualifier === "anthropic2";
  return qualifier === "anthropic2" || config.providers.anthropic2?.alias?.trim().toLowerCase() === qualifier.toLowerCase();
}

function captureInboundRoutePolicyForArgs(
  args: InboundRouteResolverArgs,
  comboRouteAdmissions: WeakMap<RouteResult, ComboRouteAdmission>,
  toolLoopPinnedRoutes: WeakSet<RouteResult>,
  candidate: RouteResult,
  captureRequestPolicy = true,
): RouteResult {
  const { config, options, inboundWire, policyScope, admissionScope, inboundSelector } = args;
  const parsed = args.getParsed();
  assertComboCodexAccountBinding(candidate, options.comboExpectedCodexAccount);
  const recoveryProvider = options.compactionRecoveryTargetProvider;
  if (recoveryProvider !== undefined && (candidate.providerName !== recoveryProvider || candidate.credentialDomainRewrite || candidate.combo || candidate.routeKind === "policy")) {
    throw new Error("Compaction recovery target no longer resolves to the selected provider");
  }
  const collapsed = candidate.combo && config.combos?.[candidate.combo.comboId];
  const metered = (target: NonNullable<RouteResult["combo"]>["target"], route?: RouteResult) => comboTargetRequiresConsent(config, target, collapsed?.quotaOnlyFallback === true, route);
  if (candidate.combo && metered(candidate.combo.target, candidate) && !admissionMayUseMeteredComboTargets(config, options.admission, collapsed)) {
    const repickNow = Date.now();
    const quotaExhausted = (target: NonNullable<RouteResult["combo"]>["target"], now: number) => comboDestinationQuotaExhausted(config, target, now);
    let blockedByConsent = false;
    const pick = pickComboTarget(config, candidate.combo.comboId, {
      eligible: target => { const allowed = !metered(target); blockedByConsent ||= !allowed; return allowed; },
      allowCooldownReprobe: false, quotaExhausted, now: repickNow,
    });
    if (!pick) {
      if (blockedByConsent && collapsed?.quotaOnlyFallback) throw new ComboMeteredConsentRequiredError();
      throw new NoAvailableComboTargetsError(candidate.combo.comboId, comboExclusion(config, candidate.combo.comboId, target => !metered(target), repickNow, quotaExhausted));
    }
    const routed = routeComboTargetModel(config, pick.target);
    candidate = { ...routed, combo: pick, routeKind: "combo", routeReason: routed.routeReason === "blocked-model-redirect" ? "blocked-model-redirect" : "combo-pick" };
  }
  const pickedCombo = candidate.combo && getCombo(config, candidate.combo.comboId);
  const lockedTarget = pickedCombo?.preserveFallbackModel && !toolLoopPinnedRoutes.has(candidate) ? pickedCombo.targets[0] : undefined;
  if (lockedTarget && candidate.modelId !== resolvedComboDestination(config, lockedTarget).model) throw new ComboModelChangeRefusedError();
  if (captureRequestPolicy) capturePolicyRequestRoute(policyScope, candidate);
  candidate.staticPolicy = captureRouteStaticPolicy(candidate.providerName, candidate.modelId, candidate.provider, candidate.staticPolicy.effectiveAlias, inboundWire);
  assertRouteAllowedByScope(admissionScope, inboundSelector, {
    providerName: candidate.providerName,
    modelId: previewXaiOauthWireModel(parsed, candidate, config, inboundWire, options.comboSpeedTiers),
  });
  if (candidate.combo) {
    const quotaOnly = config.combos?.[candidate.combo.comboId]?.quotaOnlyFallback === true;
    comboRouteAdmissions.set(candidate, { identity: comboToolLoopRouteIdentity(candidate), model: candidate.modelId, quotaOnly, requiresConsent: comboTargetRequiresConsent(config, candidate.combo.target, quotaOnly, candidate) });
  }
  return candidate;
}

function resolveInitialMemoryAndShadowOverrides(
  args: InboundRouteResolverArgs,
  initialArgs: InitialRouteOverrideArgs,
  routeInbound: (modelId: string) => RouteResult,
  capturePolicy: (candidate: RouteResult, captureRequestPolicy?: boolean) => RouteResult,
): Response | { memoryRoute?: RouteResult; shadowRoute?: RouteResult; credentialDomainWasRewritten: boolean } {
  const { config, logCtx, options, concreteSelection, policyScope } = args;
  const parsed = args.getParsed();
  let credentialDomainWasRewritten = false;
  let memoryRoute: RouteResult | undefined;
  if (initialArgs.memoryModelApplies && initialArgs.memoryModelPhase && initialArgs.memoryModelTarget) {
    const memoryTarget = resolveChosenTarget(initialArgs.memoryModelTarget.model, modelId => capturePolicy(routeInbound(modelId)));
    if ("unavailable" in memoryTarget) {
      logCtx.errorCode = MEMORY_MODEL_TARGET_UNAVAILABLE_CODE;
      return memoryModelTargetUnavailableResponse(initialArgs.memoryModelPhase);
    }
    credentialDomainWasRewritten = true;
    parsed.modelId = initialArgs.memoryModelTarget.model;
    if (parsed._rawBody && typeof parsed._rawBody === "object") (parsed._rawBody as { model?: string }).model = initialArgs.memoryModelTarget.model;
    parsed._memoryModelPhase = initialArgs.memoryModelPhase;
    parsed._cursorIsolateConversation = true;
    memoryRoute = memoryTarget.route;
  }
  const sci = config.shadowCallIntercept;
  let shadowRoute: RouteResult | undefined;
  if (!concreteSelection && !memoryRoute && !options.memoryModelPhase && !options.compactionRoutingOverride && !options.mainHardLockFallbackOverride
    && !options.internalDecisionCall && !initialArgs.preserveShadowModel && sci?.enabled && initialArgs.shadowTargetModel && isShadowSourceModel(parsed.modelId, sci.sourceModels)) {
    const sourcePrefix = shadowSourceModelPrefix(parsed.modelId, sci.sourceModels)!;
    let sourceIdentity = { providerName: OPENAI_CODEX_PROVIDER_ID, modelId: sourcePrefix };
    try { sourceIdentity = { providerName: routeConcreteModel(config, parsed.modelId).providerName, modelId: sourcePrefix }; }
    catch { /* native Codex helper calls remain OpenAI-owned without an enabled OpenAI route */ }
    const target = resolveShadowCallTarget(initialArgs.shadowTargetModel, modelId => capturePolicy(routeInbound(modelId), false));
    if ("unavailable" in target) {
      logCtx.shadowCallRewrittenFrom = sanitizeLogMetadataString(sourcePrefix);
      logCtx.errorCode = INTERCEPT_TARGET_UNAVAILABLE_CODE;
      return interceptTargetUnavailableResponse(initialArgs.shadowTargetModel, target.unavailable);
    }
    if (shouldInterceptShadowCall(parsed.modelId, sci.sourceModels, sourceIdentity, target.route)) {
      credentialDomainWasRewritten = true;
      const original = parsed.modelId;
      parsed.modelId = initialArgs.shadowTargetModel;
      if (parsed._rawBody && typeof parsed._rawBody === "object") (parsed._rawBody as { model?: string }).model = initialArgs.shadowTargetModel;
      logCtx.shadowCallRewrittenFrom = sanitizeLogMetadataString(shadowSourceModelPrefix(original, sci.sourceModels));
      parsed._cursorIsolateConversation = true;
      shadowRoute = capturePolicyRequestRoute(policyScope, target.route);
      markFollowedShadowRoute(shadowRoute, initialArgs.shadowTargetModel, sci.model);
    }
  }
  return { memoryRoute, shadowRoute, credentialDomainWasRewritten };
}

function finalizeInitialRouteMetadata(
  args: InboundRouteResolverArgs,
  initialArgs: InitialRouteOverrideArgs,
  route: RouteResult,
  overrideHit: boolean,
  credentialDomainWasRewritten: boolean,
): Response | { route: RouteResult; credentialDomainWasRewritten: boolean } {
  const { config, logCtx, options } = args;
  const parsed = args.getParsed();
  const sci = config.shadowCallIntercept;
  if (!overrideHit && !options.shadowCallIntercepted && !options.memoryModelPhase && !options.compactionRoutingOverride
    && !options.internalDecisionCall && (initialArgs.preserveShadowModel || !isShadowSourceModel(parsed.modelId, sci?.sourceModels))) {
    rememberConversationProvider(initialArgs.shadowConversation, route.providerName);
  }
  if (options.comboChildRoute) Object.assign(options.comboChildRoute, { route: { ...route }, identity: comboToolLoopRouteIdentity(route) });
  const hardLockProfileTrace = options.mainHardLockFallbackOverride ? route.routeDecision?.profile : undefined;
  if (hardLockProfileTrace && options.mainHardLockFallbackOverride) {
    const override = options.mainHardLockFallbackOverride;
    const hop = guardFallbackHop(config, {
      site: "routing-profile", route: override.sourceModel, aliases: [`policy/${hardLockProfileTrace.id}`],
      from: { provider: OPENAI_CODEX_PROVIDER_ID, model: override.sourceModel },
      to: { provider: route.providerName, model: route.modelId }, trigger: "hard_lock", admission: options.admission,
    });
    if (!hop.ok) return hop.response;
    hop.commit();
  }
  leaveDirectLaneIfRerouted(options, route, parsed, logCtx);
  if (parsed._memoryModelPhase) {
    const reason = memoryModelRouteReason(parsed._memoryModelPhase);
    route.routeReason = reason;
    if (route.routeDecision) route.routeDecision = { ...route.routeDecision, selected: { ...route.routeDecision.selected, reason } };
  }
  if ((options.compactionRoutingOverride && !compactionRoutingKeepsProviderIdentity(config, options.compactionRoutingOverride, route)) || options.mainHardLockFallbackOverride) {
    credentialDomainWasRewritten = true;
    parsed._stripReasoningEncryptedContent = true;
    parsed._stripNativeCompactionEncryptedContent = true;
    if (parsed._compactionRequest === true) parsed._portableCompaction = true;
  }
  if (options.compactionRecoveryKind === "compaction-v1" && parsed._compactionRequest === true
    && route.provider.adapter === "openai-responses" && route.provider.supportsNativeCompactionTrigger === true && !isCanonicalOpenAiForwardProvider(route.provider)) {
    parsed._portableCompaction = true;
  }
  logCtx.routeDecision = route.routeDecision;
  logCtx.policyEligibility = route.policyEligibility;
  return { route, credentialDomainWasRewritten };
}

export function createInboundRouteResolver(args: InboundRouteResolverArgs) {
  const { req, config, logCtx, options, body, getParsed, concreteSelection, inboundSelector } = args;
  const comboRouteAdmissions = new WeakMap<RouteResult, ComboRouteAdmission>();
  const toolLoopPinnedRoutes = new WeakSet<RouteResult>();
  const pinnedComboContinuation = (selector: string): RouteResult | undefined => {
    const comboId = resolveComboId(config, selector);
    const combo = comboId ? config.combos?.[comboId] : undefined;
    if (!comboId || !combo?.quotaOnlyFallback || !isToolLoopContinuation(body)) return undefined;
    const pinned = toolLoopPinnedPick({
      config, comboId, lane: comboToolLoopLane(req.headers, true, options.claudeBridgePoolSession), body,
      eligible: () => true, quotaExhausted: (target, now) => comboDestinationQuotaExhausted(config, target, now),
    });
    if (pinned === "quota-exhausted") throw new ComboToolTargetQuotaExhaustedError();
    if (!pinned) throw new ComboToolTargetUnavailableError();
    const routed = routeComboTargetModel(config, pinned.target);
    const pinnedRoute: RouteResult = { ...routed, combo: pinned, routeKind: "combo", routeReason: routed.routeReason === "blocked-model-redirect" ? "blocked-model-redirect" : COMBO_TOOL_LOOP_PIN_REASON };
    if (comboTargetRequiresConsent(config, pinned.target, true, pinnedRoute) && !admissionMayUseMeteredComboTargets(config, options.admission, combo)) {
      throw new ComboMeteredConsentRequiredError();
    }
    toolLoopPinnedRoutes.add(pinnedRoute);
    return pinnedRoute;
  };
  const routeSelector = (selector: string): RouteResult => pinnedComboContinuation(selector) ?? routeModel(config, selector, routeEvidence(options, getParsed()));
  const pinnedSubagentFallback = (currentRoute: RouteResult, chain: readonly string[] | null): SubagentFallback | undefined => {
    if (!isToolLoopContinuation(body)) return undefined;
    const lane = comboToolLoopLane(req.headers, true, options.claudeBridgePoolSession);
    const comboId = quotaOnlyComboForLane(lane);
    const combo = comboId === undefined ? undefined : config.combos?.[comboId];
    if (comboId === undefined || (combo && combo.quotaOnlyFallback !== true)) return undefined;
    const currentParsed = getParsed();
    const from = currentParsed.modelId;
    if (!chain && resolveComboId(config, from) === comboId) return undefined;
    const selector = combo && chain?.find(entry => resolveComboId(config, entry) === comboId);
    const target = selector ? peekComboTargetForLane(config, lane, comboId) : undefined;
    if (!selector || !target) return { from, to: from, refusal: new ComboToolTargetUnavailableError().response() };
    const hop = guardFallbackHop(config, {
      site: "subagent", route: from, from: { provider: currentRoute.providerName, model: currentRoute.modelId },
      to: resolvedComboDestination(config, target), trigger: "unavailable", admission: options.admission,
    });
    if (!hop.ok) return { from, to: from, refusal: hop.response };
    hop.commit();
    rewriteParsedModel(currentParsed, selector);
    return { from, to: selector, pinned: true };
  };
  const captureInboundRoutePolicy = (candidate: RouteResult, captureRequestPolicy = true): RouteResult =>
    captureInboundRoutePolicyForArgs(args, comboRouteAdmissions, toolLoopPinnedRoutes, candidate, captureRequestPolicy);

  const resolveInitialRoute = (initialArgs: InitialRouteOverrideArgs): Response | { route: RouteResult; credentialDomainWasRewritten: boolean } => {
    const currentParsed = getParsed();
    const inboundRoutingSelector = options.mainHardLockFallbackOverride?.sourceModel ?? currentParsed.modelId;
    const secondaryProvider = config.providers.anthropic2;
    if (selectorTargetsSecondaryAnthropic(config, inboundRoutingSelector) && (!secondaryProvider || secondaryProvider.disabled === true
      || (secondaryProvider.authMode === "oauth" && configuredAnthropicInstance(config, "anthropic2") !== "anthropic2"))) {
      return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 requires an enabled configured provider"));
    }
    try {
      const routeInbound = (modelId: string) => {
        const liveParsed = getParsed();
        const resolved = routeBoundComboChildModel(config, modelId, options.comboExpectedCodexAccount)
          ?? (concreteSelection || options.compactionRoutingOverride?.autoGptFallback ? routeConcreteModel(config, modelId) : liveParsed._compactionRequest === true
            ? routeCompactionModel(config, modelId, routeEvidence(options, liveParsed)) : routeSelector(modelId));
        const operatorRedirect = resolved.routeReason === "blocked-model-redirect" && resolved.credentialDomainRewrite === true;
        if (selectorTargetsSecondaryAnthropic(config, modelId) && resolved.providerName !== "anthropic2" && !operatorRedirect) {
          throw new Error("Anthropic Pool 2 selector cannot use the default provider");
        }
        return resolved;
      };
      const overrides = resolveInitialMemoryAndShadowOverrides(args, initialArgs, routeInbound, captureInboundRoutePolicy);
      if (overrides instanceof Response) return overrides;
      if (currentParsed._compactionRequest === true || options.compactionRoutingOverride) currentParsed._cursorIsolateConversation = true;
      const route = overrides.memoryRoute ?? overrides.shadowRoute ?? captureInboundRoutePolicy(routeInbound(options.policyFallbackCandidate
        ? `${options.policyFallbackCandidate.provider}/${options.policyFallbackCandidate.model}` : currentParsed.modelId));
      return finalizeInitialRouteMetadata(args, initialArgs, route, Boolean(overrides.shadowRoute || overrides.memoryRoute), overrides.credentialDomainWasRewritten);
    } catch (err) {
      return mapRouteResolutionError(err, logCtx, inboundSelector);
    }
  };
  return { comboRouteAdmissions, toolLoopPinnedRoutes, routeSelector, pinnedSubagentFallback, captureInboundRoutePolicy, resolveInitialRoute };
}
