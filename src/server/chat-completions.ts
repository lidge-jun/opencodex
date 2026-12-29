import { ProviderCapabilityError } from "../providers/registry";
import { rethrowRequestContainerCapacity } from "./request-container-budget";
import { withSseIdleKeepalive } from "../lib/sse-idle-keepalive";
import { rememberSessionInspectorIngress } from "../session-inspector/request-log-hook";
import { projectLocalModelRefusalLog } from "./request-log-failure-detail";
import { carryWorkflowRefusal } from "./workflow-refusal";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../lib/error-destination";
import { wasAccountAutoPaused } from "../lib/account-auto-pause-response";
import { ownedChatErrorPayload, isProxyError, carryProxyError, LOCAL_CHAT_ERROR_MESSAGES } from "../lib/client-error-body";
import { ownedChatErrorResponse } from "../chat/outbound";
import type { FailureVerdictSink } from "../chat/failure-verdict";
/**
 * OpenAI Chat Completions inbound (/v1/chat/completions) for GitHub Copilot App
 * and other OpenAI-compatible clients.
 *
 * Ordinary openai-chat routes send directly on the Chat Completions wire. Routes
 * that need Responses-only behavior keep the Chat -> Responses -> Chat bridge.
 */
import { FORWARD_HEADERS } from "../adapters/openai-responses";
import { copyInternalSessionAffinityHeaders } from "../providers/command-code-session";
import {
  assertChatCompletionsRoutingBody,
  chatRawReasoningVisible,
  ChatCompletionsRequestError,
  ChatUnsupportedInputModalityError,
} from "../chat/inbound";
import { chatBodyVideoRefusal } from "../responses/video-input";
import { chatSettingsBody, chatToResponsesBody } from "../protocols/codecs/chat";
import { getCombo } from "../combos/types";
import { chatConversationToIr, chatIrRouteEvidence, withDirectChatConversation, type ChatIrConversation } from "../protocols/codecs/chat-ir";
import { antigravityDirectDeclineReason } from "./antigravity-direct-eligibility";
import { normalizeChatImageParts } from "../chat/image-parts";
import { chatHasInstructionImage } from "../adapters/claude-cli/instruction-images";
import { codexTurnRawRefusal } from "../adapters/codex-app-server/raw-media";
import { isCodexAppServerRefusalCode } from "./responses/codex-app-server-refusal";
import { AGY_ACP_INTERACTIVE_ONLY, AGY_ACP_LOCAL_ONLY, isAutoCompactionTurn, isUnattendedAgyAcpHttpTurn } from "../adapters/agy-acp/policy";
import { CLAUDE_CLI_INTERACTIVE_ONLY, CLAUDE_CLI_LOCAL_ONLY } from "../adapters/claude-cli/delegation";
import {
  chatCompletionsErrorResponse,
  collectChatCompletion,
  isChatCompletionsStreamError,
  responsesJsonToChatCompletion,
  responsesSseToChatCompletionsSse,
} from "../chat/outbound";
import { ADVISOR_INTERNAL_CAPABILITY_HEADER, isInternalCallCapability } from "../lib/local-internal-call-capability";
import type { CapturedAdmissionPolicy } from "../types/admission-policy";
import { ADVISOR_ADMISSION_SCOPE_HEADER, decodeAdvisorAdmissionScope, ADVISOR_ADMISSION_POLICY_HEADER, readAdvisorAdmissionPolicy, readInternalCallRegistration, SIDECAR_ADMISSION_POLICY_HEADER, SIDECAR_INTERNAL_CAPABILITY_HEADER } from "./advisor-admission-scope";
import {
  captureAdmissionPolicy, captureSelfFetchCredentialPolicy, inheritAdmissionPolicy, intersectAdmissionPolicies, selfFetchHostPolicy,
} from "./capture-admission-policy";
import { classifyError, cyberPolicyErrorType, CYBER_POLICY_ERROR_CODE, isCyberPolicyCode, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { redactSecretString } from "../lib/redact";
import { formatClientRetryAfter, resolveClientRetryAfter } from "../lib/retry-after";
import {
  carryReplayRefusal,
  carryReplayRefusalToClient,
  hasExplicitClientReplayVeto,
  isReplayRefusalResponse,
  replayRefusalClientHeaders,
  replayRefusalProviderErrorVerdict,
  replayRefusedStatus,
  requireClientReplayVeto,
  type ReplayRefusalCode,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
} from "../lib/upstream-retry";
import { estimateTokens } from "../lib/token-estimate";
import { AnthropicSecondaryInstanceUnavailableError, captureRouteStaticPolicy, NoEligiblePolicyCandidateError, UnknownRoutingPolicyError, routeModel } from "../router";
import { MODEL_DENIED, modelDeniedResponse, ModelDeniedError, projectModelDeniedLog } from "../lib/denied-models";
import { evidenceFromBody } from "../routing/request-evidence";
import { resolveWireProtocolOverride } from "./adapter-resolve";
import { resolveOpenCodeGoTransport } from "../providers/opencode-go-transport";
import {
  assignNativeLogConversationId,
  fillHermesLogConversationFallback,
  nativeLogConversationIdFromHeaders,
  getOrAllocateRequestSessionLane,
  linkRequestSessionLane,
} from "./request-log-conversation";
import type { OcxConfig } from "../types";
import { DecompressedBodyTooLargeError, UnsupportedContentEncodingError, markInternalRequestBody, readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import {
  addFinalRequestLog,
  cacheDiagnosticsObserving,
  httpStatusForRequestLogTerminal,
  recordFirstOutput,
  type RequestLogContext,
} from "./request-log";
import { createFinalRequestLog } from "./inference/final-log";
import { clientWireLogOf, clientWireOf } from "./inference/client-wire";
import { attachAdvisorReasoning } from "./inference/advisor-diagnostics";
import { directEncodersApply } from "./inference/client-encoder-delivery";
import { responseWithDeferredRequestLog } from "./relay";
import { handleResponses } from "./responses";
import { previewXaiOauthWireModel } from "./responses/core-normalize";
import { providerConsumesCallerAuthorization } from "../providers/caller-authorization";
import { captureExplicitOpenAiCallerAuth } from "../providers/openai-sidecar";
import { captureCallerDirectAuth } from "../providers/caller-authorization";
import type { AdmissionLease } from "../lib/admission";
import {
  admissionModelDeniedResponse, projectAdmissionModelDeniedLog,
  AdmissionModelDeniedError,
  MODEL_NOT_ALLOWED_FOR_KEY,
  assertRouteAllowedByScope,
  resolveAdmissionModelScope,
} from "./admission-model-scope";
import type { DataPlaneAdmission } from "./auth-cors";
import { bridgedConversationScope } from "./responses/shadow-follow-conversation";
import { tryClaimNativeMainProfileForTurn } from "../codex/native-main-admission";
import {
  createTranslatorBudget,
  finalizeTranslatorBudgetResponse,
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
} from "../lib/translator-budget";
import { createNativeChatComboSource, handleNativeChatCompletions, nativeChatDeclineReason } from "./chat-native";
import { upstreamWireForAdapter, type ProtocolReasonCode } from "../protocols/contract";
import { createProtocolEnvelope } from "../protocols/envelope";
import { featuresFromChatBody } from "../protocols/features";
import { credentialDomainFor } from "../protocols/opaque-state";
import { checkRepresentable, unrepresentableMessage } from "../protocols/guard";
import { requestPathForLane } from "../protocols/path";
import { resolveProtocolSettings } from "../protocols/settings";
import { markProtocolBlocked, markProtocolEntry, suppressProtocolTrace } from "../protocols/trace";
import { recordProtocolShadowPlan } from "../protocols/shadow-plan";
import { jsonCompletionSse } from "./chat-native-sse";
import { parseRequestEffortRowId } from "./effort-row";
import { parseSyntheticRowId } from "./fast-row";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE, isCodexReserveHelperUnsupported } from "../codex/loopback-target";
import { applyDroidReasoningDefault, droidReasoningDefault, DROID_DEFAULT_EFFORT_HEADER } from "./droid-reasoning-default";

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

const MAX_DERIVED_SESSION_ID_CHARS = 256;

function normalizeSessionCandidate(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DERIVED_SESSION_ID_CHARS) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

function codebuddyBaggageSessionId(baggageHeader: string | null): string | undefined {
  if (!baggageHeader) return undefined;
  for (const entry of baggageHeader.split(",")) {
    const member = entry.split(";", 1)[0]?.trim();
    if (!member) continue;
    const eq = member.indexOf("=");
    if (eq <= 0) continue;
    if (member.slice(0, eq).trim() !== "codebuddy.session_id") continue;
    const rawVal = member.slice(eq + 1).trim();
    let decoded = rawVal;
    try { decoded = decodeURIComponent(rawVal); } catch { /* keep raw */ }
    const normalized = normalizeSessionCandidate(decoded);
    if (normalized) return normalized;
  }
  return undefined;
}

export function deriveChatSessionId(reqHeaders: Headers, _chatBody: Rec): string | undefined {
  return normalizeSessionCandidate(reqHeaders.get("x-opencode-session"))
    ?? normalizeSessionCandidate(reqHeaders.get("x-session-id"))
    ?? normalizeSessionCandidate(reqHeaders.get("x-conversation-id"))
    ?? codebuddyBaggageSessionId(reqHeaders.get("baggage"));
}
function routingPolicyRefusalMessage(kind: "unknown" | "unavailable", model: ClientFacingModelLabel): string {
  return kind === "unknown" ? `Unknown routing policy: ${clientFacingModelText(model)}`
    : `No eligible candidates for policy profile: ${clientFacingModelText(model)}`;
}
async function readChatBody(req: Request, budget: TranslatorBudget, maxBytes: number): Promise<unknown> {
  try {
    return await readJsonRequestBody(req, budget, maxBytes);
  } catch (err) {
    if (isTranslatorBudgetExceededError(err)) throw err;
    rethrowRequestContainerCapacity(err);
    throw new ChatCompletionsRequestError(err instanceof DecompressedBodyTooLargeError || err instanceof UnsupportedContentEncodingError ? err.message : "Invalid JSON body");
  }
}

interface ChatCompletionsRequestOptions {
  requestId: string;
  start: number;
  turnAdmissionLease?: AdmissionLease;
  admission?: DataPlaneAdmission;
  advisorAdmissionPolicy?: CapturedAdmissionPolicy;
  suppressProtocolTrace?: boolean;
  /** Turn classification from the original native HTTP request before Chat translation. */
  agyAcpUnattendedHttpTurn?: boolean;
  agyAcpAutoCompactionHttpTurn?: boolean;
}

export async function handleChatCompletions(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  logIds?: ChatCompletionsRequestOptions,
): Promise<Response> {
  if (logIds?.suppressProtocolTrace) suppressProtocolTrace(logCtx);
  // Set before routing so pre-dispatch refusals stay correlated. A Hermes-only id is marked as a
  // fallback, so a native id resolved later on the Responses bridge still replaces it.
  rememberSessionInspectorIngress(logCtx, req.headers);
  assignNativeLogConversationId(logCtx, nativeLogConversationIdFromHeaders(req.headers));
  fillHermesLogConversationFallback(logCtx, req.headers);
  const translatorBudget = createTranslatorBudget();
  try {
    let response = await handleChatCompletionsWithBudget(req, config, logCtx, translatorBudget, logIds);
    if (isInternalCallCapability(req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER))) response = attachAdvisorReasoning(response, logCtx);
    return finalizeTranslatorBudgetResponse(
      response,
      translatorBudget,
      req.signal,
    );
  } catch (error) {
    translatorBudget.dispose();
    if (isTranslatorBudgetExceededError(error)) {
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 502, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(502, "upstream translation buffer exceeded the safe limit", "upstream_error", "translation_buffer_limit");
    }
    if (isChatCompletionsStreamError(error)) {
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, error.status, { closeReason: "non_stream" });
      return ownedChatErrorResponse(error.status, error.message, error.type, error.code);
    }
    throw error;
  }
}

async function handleChatCompletionsWithBudget(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  translatorBudget: TranslatorBudget,
  logIds?: ChatCompletionsRequestOptions,
): Promise<Response> {
  const advisorInternal = isInternalCallCapability(req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER));
  const sidecarCapability = req.headers.get(SIDECAR_INTERNAL_CAPABILITY_HEADER);
  const sidecarInternal = isInternalCallCapability(sidecarCapability);
  const sidecarRegistration = readInternalCallRegistration(req.headers.get(SIDECAR_ADMISSION_POLICY_HEADER), sidecarCapability);
  const callerPolicy = advisorInternal
    ? readAdvisorAdmissionPolicy(req.headers.get(ADVISOR_ADMISSION_POLICY_HEADER), req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER))
    : sidecarRegistration?.policy;
  const decodedScope = advisorInternal
    ? decodeAdvisorAdmissionScope(req.headers.get(ADVISOR_ADMISSION_SCOPE_HEADER))
    : undefined;
  // Only a validated internal hop gets its presented credential resolved; loopback admission for
  // every other caller is untouched. An unknown credential fails closed (#7894).
  const selfFetchPolicy = callerPolicy ? captureSelfFetchCredentialPolicy(req, config) : undefined;
  if (selfFetchPolicy === null || (sidecarInternal && !sidecarRegistration)
    || (advisorInternal && (!callerPolicy || (req.headers.has(ADVISOR_ADMISSION_SCOPE_HEADER) && !decodedScope)))) {
    // Refused requests still own a final log row like every other early rejection.
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(403, "invalid inherited advisor admission scope", "permission_error", MODEL_NOT_ALLOWED_FOR_KEY);
  }
  // The listener snapshot was captured at authentication; internal hops add the policy of the
  // credential they selected (which loopback admission never read) and their frozen registration.
  const listenerPolicy = logIds?.advisorAdmissionPolicy ?? captureAdmissionPolicy(config, logIds?.admission);
  const hostPolicy = selfFetchPolicy ? selfFetchHostPolicy(listenerPolicy, selfFetchPolicy, logIds?.admission) : listenerPolicy;
  const advisorAdmissionPolicy = callerPolicy ? intersectAdmissionPolicies(hostPolicy, callerPolicy) : hostPolicy;
  const admission = callerPolicy ? inheritAdmissionPolicy(logIds?.admission, advisorAdmissionPolicy) : logIds?.admission;
  const inheritedAdmissionScope = callerPolicy ? advisorAdmissionPolicy.modelScope : undefined;
  // An internal hop spends on behalf of the request that caused it, so its usage rows, and the
  // budgets of that request's key, name the originating admission instead of this listener's.
  const origin = callerPolicy?.usageAttribution;
  if (origin) {
    logCtx.admissionKind = origin.admissionKind;
    logCtx.apiKeyId = origin.apiKeyId;
  }
  let chatBody: Rec;
  try {
    const rawBody = await readChatBody(req, translatorBudget, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
    assertChatCompletionsRoutingBody(rawBody);
    // Normalize foreign image shapes BEFORE routing. isNativeChatRouteEligible below
    // decides the pipeline from the image parts it can see, and the native path then
    // forwards this body as-is, so both must observe the same parts. A body with no
    // foreign image part is returned by reference and stays byte-identical.
    chatBody = normalizeChatImageParts(rawBody);
  } catch (err) {
    rethrowRequestContainerCapacity(err);
    const overflow = isTranslatorBudgetExceededError(err);
    const status = overflow ? 413 : err instanceof ChatCompletionsRequestError ? 400 : 500;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(
      status,
      overflow ? "request translation buffer exceeded the safe limit" : err instanceof Error ? err.message : String(err),
      overflow ? "request_too_large" : undefined,
      overflow ? "translation_buffer_limit" : undefined,
    );
  }

  const requestedModel = chatBody.model as string;
  const { fastRow, effortRow } = parseSyntheticRowId(requestedModel, config);
  const droidDefaultEffort = effortRow
    ? undefined
    : droidReasoningDefault(req.headers.get(DROID_DEFAULT_EFFORT_HEADER), chatBody);
  // Read the caller's delivery choice before any generation default (Droid effort) is written.
  const rawReasoningVisible = chatRawReasoningVisible(chatBody);
  if (effortRow) chatBody.model = effortRow.baseId;
  if (fastRow) {
    chatBody.model = fastRow.baseId;
    // A caller intent; decideTier rules on it downstream. Unlike an effort row this does NOT
    // block the native-chat shortcut below: native chat carries service_tier itself and runs
    // the same policy, so blocking it would degrade the request for no reason.
    chatBody.service_tier = "priority";
  }
  const stream = chatBody.stream === true;
  const streamOptions = chatBody.stream_options;
  const includeUsage = stream && typeof streamOptions === "object" && streamOptions !== null
    && (streamOptions as Rec).include_usage === true;
  // Best-effort Grok attribution: the managed fence stamps this header on every model
  // it registers (extra_headers, sent verbatim by upstream Grok). Dashboard usage
  // bucketing only — never an auth or billing signal.
  if (req.headers.get("x-opencodex-grok") === "1") logCtx.surface = "grok";
  let callerAuthorizationRoute = false;
  let routeMayChangeCredentialDomain = false;
  let settledRoute: ReturnType<typeof routeModel> | null = null;
  let chatNativeRoute: ReturnType<typeof routeModel> | null = null;
  // Why the native Chat lane was not taken; stays `unknown-model` when routing threw.
  let nativeDecline: ProtocolReasonCode | undefined = "unknown-model";
  try {
    const route = routeModel(config, chatBody.model as string, evidenceFromBody(chatBody));
    // Preserve the routed destination for Go recognition, then settle the wire before
    // deriving protocol-scoped affinity. Recognition must not inspect the flipped adapter.
    const routedProvider = route.provider;
    route.staticPolicy = captureRouteStaticPolicy(
      route.providerName, route.modelId, routedProvider, route.staticPolicy.effectiveAlias, "chat",
    );
    // Native Chat must check its own destination; translated xAI OAuth turns
    // preview the billed Fast lane before their final Responses scope check.
    assertRouteAllowedByScope(inheritedAdmissionScope ?? resolveAdmissionModelScope(config, logIds?.admission), clientFacingModelLabel(requestedModel), {
      providerName: route.providerName,
      modelId: previewXaiOauthWireModel({ options: {
        serviceTier: typeof chatBody.service_tier === "string" ? chatBody.service_tier : undefined,
      } }, route, config, "chat"),
    });
    const wireProvider = resolveWireProtocolOverride(route.providerName, route.modelId, routedProvider, "chat", route.staticPolicy);
    route.provider = resolveOpenCodeGoTransport(
      wireProvider,
      getOrAllocateRequestSessionLane(req),
      routedProvider,
    );
    if (!route.combo && route.routeKind !== "policy") {
      applyDroidReasoningDefault(chatBody, droidDefaultEffort, { provider: route.provider, modelId: route.modelId });
    }
    logCtx.model = route.modelId;
    logCtx.providerAdapter = route.provider.adapter;
    logCtx.requestedModel = requestedModel;
    if (route.routeReason === "model-alias" || route.modelId !== requestedModel && requestedModel.includes("/")) logCtx.requestedAlias = requestedModel;
    logCtx.provider = route.providerName;
    logCtx.routeDecision = route.routeDecision;
    settledRoute = route;
    routeMayChangeCredentialDomain = route.combo !== undefined || route.routeKind === "policy"
      || route.credentialDomainRewrite === true;
    callerAuthorizationRoute = !routeMayChangeCredentialDomain
      && providerConsumesCallerAuthorization(route.provider);
    if (route.provider.adapter === "cursor" || route.provider.adapter === "kiro") {
      // Usage estimation serializes the messages; a refused clip is refused before that copy.
      const videoRefusal = chatBodyVideoRefusal(chatBody);
      if (videoRefusal) throw new ChatUnsupportedInputModalityError(videoRefusal);
      const parts: string[] = [];
      if (chatBody.messages !== undefined) parts.push(JSON.stringify(chatBody.messages));
      if (chatBody.tools !== undefined) parts.push(JSON.stringify(chatBody.tools));
      logCtx.usageLogInputTokens = Math.max(1, estimateTokens(parts.join("\n"), requestedModel));
    }
    // Combos must enter the Responses routing path so child selection, forced default
    // effort, failover, and per-attempt telemetry run before any native Chat send.
    nativeDecline = route.combo ? "combo-or-policy-route"
      : effortRow ? "effort-row"
      : nativeChatDeclineReason(route, chatBody, config, { advisorInternal });
    if (nativeDecline === undefined) {
      chatNativeRoute = route;
      // Reserve an input estimate for spend without recording it as usage: native Chat attempts
      // keep the provider-reported counts, as they did before the reservation existed.
      if (logCtx.usageLogInputTokens === undefined) {
        const parts = [JSON.stringify(chatBody.messages ?? [])];
        if (chatBody.tools !== undefined) parts.push(JSON.stringify(chatBody.tools));
        logCtx.spendInputEstimateTokens = Math.max(1, estimateTokens(parts.join("\n"), requestedModel));
      }
      const outputCeiling = chatBody.max_completion_tokens ?? chatBody.max_tokens;
      if (typeof outputCeiling === "number" && outputCeiling > 0) {
        logCtx.spendOutputCeilingTokens = Math.trunc(outputCeiling);
      }
    }
  } catch (err) {
    if (err instanceof ProviderCapabilityError) {
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(400, err.message, "invalid_request_error", err.code);
    }
    if (err instanceof ChatUnsupportedInputModalityError) {
      logCtx.requestedModel = requestedModel;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(400, err.message, "invalid_request_error", err.code);
    }
    if (err instanceof AnthropicSecondaryInstanceUnavailableError) {
      logCtx.requestedModel = requestedModel;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 401, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(401, err.message, "authentication_error");
    }
    if (err instanceof AdmissionModelDeniedError) {
      logCtx.requestedModel = requestedModel;
      projectAdmissionModelDeniedLog(err, logCtx);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
      return admissionModelDeniedResponse(err);
    }
    if (err instanceof ModelDeniedError) {
      // Operator policy, not a credential or a typo: 403 with its own wire type. `requestedModel`
      // is read before the `--fast`/effort-row rewrite above, so the refusal echoes the selector
      // the caller actually sent rather than the synthetic row's base id.
      const denial = projectModelDeniedLog(err, logCtx, requestedModel);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
      return modelDeniedResponse(denial);
    }
    if (err instanceof UnknownRoutingPolicyError) {
      logCtx.requestedModel = requestedModel;
      const clientModel = clientFacingModelLabel(requestedModel);
      projectLocalModelRefusalLog(logCtx, clientModel);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(404, routingPolicyRefusalMessage("unknown", clientModel), "invalid_request_error");
    }
    if (err instanceof NoEligiblePolicyCandidateError) {
      logCtx.routeDecision = err.trace;
      const clientModel = clientFacingModelLabel(requestedModel);
      projectLocalModelRefusalLog(logCtx, clientModel);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(404, routingPolicyRefusalMessage("unavailable", clientModel), "invalid_request_error");
    }
    /* unknown model: let handleResponses shape the 404 */
  }

  // Off by default: under the legacy policy with `nativeChatCombos` off nothing below is built
  // and the request is unchanged. An effort row keeps its effort on the Responses body only, so
  // its combo stays on the bridge.
  const protocolSettings = resolveProtocolSettings(config);
  const nativeChatCombos = protocolSettings.rollout.nativeChatCombos
    && settledRoute?.combo !== undefined && !effortRow;
  // Antigravity direct lane (off by default): the conversation is decoded straight into the IR
  // and the answer is encoded straight into Chat, with no internal Responses body either way.
  const antigravityDecline = settledRoute && !chatNativeRoute
    ? antigravityDirectDeclineReason(settledRoute, chatBody, config, { cacheDiagnostics: cacheDiagnosticsObserving() })
    : undefined;
  const directRoute = settledRoute && !chatNativeRoute && antigravityDecline === undefined ? settledRoute : null;
  const envelope = protocolSettings.unrepresentable === "reject" || nativeChatCombos
    ? createProtocolEnvelope({ inbound: "chat", body: chatBody, translatorBudget })
    : undefined;
  // Combo and policy children are judged per candidate (PF-07); an unknown model has no route.
  if (envelope && settledRoute && !settledRoute.combo && settledRoute.routeKind !== "policy") {
    const verdict = checkRepresentable({
      inbound: "chat",
      requestPath: chatNativeRoute
        ? requestPathForLane("chat", "native", "chat")
        : requestPathForLane("chat", directRoute ? "direct" : "bridge", upstreamWireForAdapter(settledRoute.provider.adapter)),
      features: envelope.features(),
      policy: "reject",
    });
    if (!verdict.ok) {
      markProtocolBlocked(logCtx, { inbound: "chat", reasonCodes: verdict.reasonCodes, features: verdict.features });
      logCtx.errorCode = "unsupported_feature";
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(400, unrepresentableMessage(verdict.features), "invalid_request_error", "unsupported_feature");
    }
  }
  markProtocolEntry(logCtx, {
    inbound: "chat",
    lane: chatNativeRoute ? "native" : directRoute ? "direct" : "bridge",
    reasonCodes: [
      ...(!chatNativeRoute && !directRoute && nativeDecline ? [nativeDecline] : []),
      // Only a decline that says something about this route: with the switch off or a
      // non-Antigravity target the path reason already explains the bridge.
      ...(antigravityDecline && antigravityDecline !== "rollout-disabled" && antigravityDecline !== "not-migrated"
        ? [antigravityDecline]
        : []),
    ],
    features: envelope ? () => envelope.features() : () => featuresFromChatBody(chatBody),
  });
  recordProtocolShadowPlan(logCtx, config, { inbound: "chat", model: requestedModel });
  if (chatNativeRoute) {
    return handleNativeChatCompletions({
      req,
      config,
      logCtx,
      ...(logIds ? { logIds } : {}),
      route: chatNativeRoute,
      chatBody,
      requestedModel,
      requestedStream: stream,
      translatorBudget,
    });
  }

  // Only a route that is and stays codex app-server has a native input for user audio. A combo or
  // policy route resolves its target later, so it keeps the existing projection rules.
  const allowCodexAppServerUserAudio = settledRoute !== null && !routeMayChangeCredentialDomain
    && settledRoute.provider.adapter === "codex-app-server";
  // The projection below drops blocks and hosted tools it cannot place, so refuse them from the caller's body.
  const codexRefusal = allowCodexAppServerUserAudio ? codexTurnRawRefusal(chatBody) : undefined;
  if (codexRefusal) {
    logCtx.errorCode = codexRefusal.code;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(400, codexRefusal.message, "invalid_request_error", codexRefusal.code);
  }
  let internalBody: Rec;
  let directConversation: ChatIrConversation | undefined;
  try {
    // Validate the full Chat boundary after routing. Native Chat keeps `chatBody` as
    // its wire source; this Responses projection is used only by the fallback path.
    // The direct lane validates the same boundary while decoding the conversation into the IR,
    // and sends the core only the request settings.
    if (directRoute) {
      directConversation = chatConversationToIr(chatBody, chatBody.model as string, { allowUserAudio: allowCodexAppServerUserAudio });
      // Unlike the bridge body below, the settings-only projection does not contain the
      // conversation. Account for the retained IR itself before an adapter materializes it
      // again; reasoning placeholders can be larger than the source Chat message.
      translatorBudget.chargeRetained(
        Buffer.byteLength(JSON.stringify(directConversation), "utf8"),
        { kind: "request_copies" },
      );
      internalBody = chatSettingsBody(chatBody);
    } else {
      internalBody = chatToResponsesBody(chatBody, {
        allowInlineAudio: allowCodexAppServerUserAudio || (settledRoute?.combo !== undefined
          && getCombo(config, settledRoute.combo.comboId)?.capabilityPolicy === "union"),
        // #7429: only a route that is and stays first-party Anthropic may receive signed thinking
        // a Chat client returns; a combo, policy or rewritten route resolves its target later.
        acceptAnthropicReasoningSignatures: settledRoute !== null && !routeMayChangeCredentialDomain
          && settledRoute.provider.adapter === "anthropic"
          && credentialDomainFor(settledRoute.provider)?.firstPartyAnthropic === true,
      });
    }
    if (effortRow) {
      internalBody.reasoning = {
        ...(isRec(internalBody.reasoning) ? internalBody.reasoning : {}),
        effort: effortRow.effort,
      };
    }
  } catch (err) {
    const overflow = isTranslatorBudgetExceededError(err);
    const status = overflow ? 413 : err instanceof ChatCompletionsRequestError ? 400 : 500;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(
      status,
      overflow ? "request translation buffer exceeded the safe limit" : err instanceof Error ? err.message : String(err),
      overflow ? "request_too_large" : undefined,
      overflow ? "translation_buffer_limit" : err instanceof ChatUnsupportedInputModalityError ? err.code : undefined,
    );
  }

  // Routed adapters only support streamed turns; always stream internally and fold
  // for non-streaming clients. Native Chat uses the caller's original stream bit.
  internalBody.stream = true;
  if (settledRoute?.provider.adapter === "openai-responses") {
    // The proxy never wants upstream-side retention for a translated Chat turn, so
    // store stays pinned for every Responses route.
    //
    // The sampling and output-cap restrictions used to be applied here too, keyed on
    // the adapter string. That was wrong twice over. Seven providers share this
    // adapter (openai, openai-apikey, meta-model, meta-muse, zai,
    // zhipu-bigmodel-responses, volcengine-agent-plan), so a generic key gateway lost
    // controls it accepts. And settledRoute is the route settled at INGRESS: a combo
    // or policy route resolves its concrete child later in the Responses pipeline, so
    // deciding here mutates shared intent before the real target is known — a
    // canonical-first combo that falls back to a key gateway had already lost the
    // caller's controls, while a non-canonical-first combo that falls back to
    // canonical still shipped them.
    //
    // Canonical-backend sanitization now happens at the final outgoing body in
    // src/adapters/openai-responses.ts, where the concrete provider is known.
    internalBody.store = false;
  } else if (internalBody.store === undefined) {
    internalBody.store = false;
  }
  if (settledRoute && !settledRoute.combo && settledRoute.routeKind !== "policy"
    && internalBody.reasoning !== undefined) {
    const { stripEmptyLadderEffort, supportedLadderFor } = await import("./effort-policy");
    const ladder = supportedLadderFor({ provider: settledRoute.provider, modelId: settledRoute.modelId });
    const next = stripEmptyLadderEffort(internalBody.reasoning, ladder);
    if (next === undefined) delete internalBody.reasoning;
    else internalBody.reasoning = next;
  }

  const visionDescribeTerminal = req.headers.get("x-opencodex-vision-describe") === "1";
  // Terminal advisor marker: the advisor sidecar's own loopback consultation re-enters through
  // this surface. The bridge rebuilds headers from the FORWARD_HEADERS allowlist, which would
  // drop the raw marker header — so the fact is detected here and carried as an option flag
  // (same structure as the vision-describe fence above, depth cap 1).
  //
  // The header value is NOT evidence by itself: any external caller can send it, and the peer
  // address proves nothing (Docker/WSL/tunnels/port-forwarding end on loopback). Internal
  // authority comes from a process-owned capability minted at random per process and compared in
  // constant time, so a forged header — or a token captured from an older process — is treated
  // as an ordinary external request.
  // Concrete helper targets must fail before optional stored-main credential enrichment.
  // Unresolved combos are checked after their concrete child route is selected in Responses.
  if (settledRoute && !settledRoute.combo && isCanonicalOpenAiForwardProvider(settledRoute.provider)
    && isCodexReserveHelperUnsupported(config, settledRoute.modelId, logIds?.admission, visionDescribeTerminal)) {
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(400, CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE, "invalid_request_error");
  }
  const nativeCallerAuth = captureExplicitOpenAiCallerAuth(req.headers, config);
  // Caller-owned only: stored-main enrichment below is sidecar authority, never Direct authority.
  const callerDirectAuth = captureCallerDirectAuth(req.headers, config);
  let openAiSidecarAuth = nativeCallerAuth;
  const agyAcpUnattendedHttpTurn = logIds?.agyAcpUnattendedHttpTurn === true
    || isUnattendedAgyAcpHttpTurn(req.headers, chatBody);
  const headers = new Headers({ "content-type": "application/json" });
  // Internal bridge metadata; adapters/resolvers scope and hash it before upstream use.
  copyInternalSessionAffinityHeaders(headers, req.headers);
  for (const name of FORWARD_HEADERS) {
    if (routeMayChangeCredentialDomain && (name === "authorization" || name === "chatgpt-account-id")) continue;
    if (name === "authorization" && !callerAuthorizationRoute) continue;
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Derive non-canonical Chat Completions session identity purely internally for advisor task
  // tracking — never mutate `headers` (`session-id`), which FORWARD_HEADERS relays upstream.
  const advisorSessionIdentity = (!headers.has("session_id") && !headers.has("session-id") && !headers.has("thread-id"))
    ? deriveChatSessionId(req.headers, chatBody)
    : undefined;
  // Existing primary enrichment stays on non-caller-auth routes. Caller-auth routes defer
  // optional stored sidecar auth until the final helper plan actually needs it.
  if (!callerAuthorizationRoute) {
    // This enrichment is optional for routed/non-main providers. If native main
    // is fenced, omit it and let auth-context reject only a final physical-main
    // selection while healthy pool/provider routes continue.
    const isCanonicalPool = settledRoute && isCanonicalOpenAiForwardProvider(settledRoute.provider)
      && settledRoute.codexAccountMode === "pool";
    if (!isCanonicalPool && tryClaimNativeMainProfileForTurn(logIds?.turnAdmissionLease)) {
      try {
        const { getMainAccountToken } = await import("../codex/main-account");
        const token = getMainAccountToken();
        if (token) {
          const mainHeaders = new Headers({ authorization: `Bearer ${token.accessToken}`, "chatgpt-account-id": token.chatgptAccountId });
          openAiSidecarAuth ??= captureExplicitOpenAiCallerAuth(mainHeaders, config);
          if (!callerAuthorizationRoute && !routeMayChangeCredentialDomain) {
            headers.set("authorization", `Bearer ${token.accessToken}`);
            headers.set("chatgpt-account-id", token.chatgptAccountId);
          }
        }
      } catch {
        /* optional */
      }
    }
  }

  let internalBodyJson: string;
  try {
    internalBodyJson = JSON.stringify(internalBody);
    translatorBudget.chargeRetained(
      Buffer.byteLength(internalBodyJson, "utf8"),
      { kind: "request_copies" },
    );
  } catch (err) {
    const overflow = isTranslatorBudgetExceededError(err);
    const status = overflow ? 413 : 500;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(
      status,
      overflow ? "request translation buffer exceeded the safe limit" : err instanceof Error ? err.message : String(err),
      overflow ? "request_too_large" : undefined,
      overflow ? "translation_buffer_limit" : undefined,
    );
  }
  const internalReq = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers,
    body: internalBodyJson,
  });
  linkRequestSessionLane(req, markInternalRequestBody(internalReq));

  const finalizeNativeLog = createFinalRequestLog(logIds, logCtx).finish;
  const upstream = await handleResponses(internalReq, config, logCtx, {
    clientModelLabel: clientFacingModelLabel(requestedModel),
    agyAcpUnattendedHttpTurn,
    agyAcpAutoCompactionHttpTurn: logIds?.agyAcpAutoCompactionHttpTurn || isAutoCompactionTurn({ headers: req.headers, body: chatBody }),
    openAiSidecarAuth,
    allowStoredOpenAiSidecarAuth: !!(callerAuthorizationRoute && settledRoute
      && !isCanonicalOpenAiForwardProvider(settledRoute.provider)),
    nativeCallerAuth,
    callerDirectAuth,
    ...(logIds?.turnAdmissionLease ? { turnAdmissionLease: logIds.turnAdmissionLease } : {}),
    // #1686: the Chat surface translates its body and replays here, so the admission fact has
    // to ride along or a bearer-admitted Chat caller would still be refused by Direct.
    ...(admission ? { admission } : {}),
    advisorAdmissionPolicy,
    // The bridge request carries no caller credential, so resolve the replay principal here.
    ...bridgedConversationScope(req, config, logIds?.admission),
    abortSignal: req.signal,
    // Body is Responses-shaped by now, but the client spoke Chat Completions.
    inboundWire: "chat",
    clientUserAgent: req.headers.get("user-agent"),
    chatInstructionImage: chatHasInstructionImage(chatBody),
    chatRawReasoningVisible: rawReasoningVisible,
    // A Chat caller may send an explicit empty `tools` array — a deny-all declaration the
    // translation drops along with the whole catalog. Carried separately so the
    // undeclared-tool guard can still enforce it; absent/partial catalogs stay deferred.
    clientDeclaredEmptyToolCatalog: Array.isArray(chatBody.tools) && chatBody.tools.length === 0,
    ...((settledRoute?.combo || settledRoute?.routeKind === "policy") && droidDefaultEffort
      ? { droidDefaultEffort }
      : {}),
    // PF-07: the combo sends eligible candidates natively from this envelope.
    ...(envelope && nativeChatCombos ? {
      protocolSource: createNativeChatComboSource({
        req, config, envelope, requestedModel, requestedStream: stream, translatorBudget,
        workflowRefusalContext: logCtx,
        // Children run without logIds; the request's admission rides the source so their
        // replay scope resolves the same caller principal as every other surface.
        ...(admission ? { admission } : {}),
      }),
    } : {}),
    // Terminal vision-describe marker (roadmap 180): the bridge rebuilds
    // headers from the FORWARD_HEADERS allowlist, which would drop the raw
    // header — so the fact is detected here and carried as an option flag.
    ...(visionDescribeTerminal ? { visionDescribeTerminal: true } : {}),
    ...(advisorInternal ? { advisorInternal: true } : {}),
    ...(sidecarRegistration ? { internalSidecarCall: true } : {}),
    ...(advisorSessionIdentity ? { advisorSessionIdentity } : {}),
    ...(inheritedAdmissionScope ? { admissionScope: inheritedAdmissionScope } : {}),
    translatorBudget,
    ...(logIds ? { onFirstOutput: () => recordFirstOutput(logCtx, logIds.start) } : {}),
    onNativePassthroughTerminal: status => finalizeNativeLog(httpStatusForRequestLogTerminal(status, logCtx), { terminalStatus: status, closeReason: "terminal" }),
    onNativePassthroughCancel: () => finalizeNativeLog(499, { closeReason: "client_cancel" }),
    // The direct lane answers through the direct encoder whatever `directEncoders` says: the
    // point of the lane is that neither direction passes through the internal Responses body.
    ...(directRoute && directConversation
      ? {
        clientEncoder: { protocol: "chat" as const, stream, includeUsage, model: requestedModel, requestLane: "direct" as const },
        directRequest: {
          protocol: "chat" as const,
          providerName: directRoute.providerName,
          modelId: directRoute.modelId,
          evidence: chatIrRouteEvidence(directConversation),
          decode: base => withDirectChatConversation(base, chatBody, directConversation!, { allowUserAudio: allowCodexAppServerUserAudio }),
          bridgeConversation: () => {
            const bridge = chatToResponsesBody(chatBody);
            return {
              input: bridge.input,
              ...(bridge.instructions !== undefined ? { instructions: bridge.instructions } : {}),
              ...(bridge.tools !== undefined ? { tools: bridge.tools } : {}),
            };
          },
        },
      }
      : directEncodersApply(config, settledRoute)
        ? { clientEncoder: { protocol: "chat" as const, stream, includeUsage, model: requestedModel } }
        : {}),
  });
  // Already in the Chat wire: no conversion. A direct-encoder body (PF-09) reports its own log
  // facts to the deferred request log. A native combo child (PF-07) carries none: its row is
  // written by the terminal callbacks above, and the deferred log's Responses-shaped inspector
  // would misread a Chat stream, so of those only a refusal is wrapped.
  if (clientWireOf(upstream) === "chat") {
    if (!logIds || (upstream.ok && !clientWireLogOf(upstream))) return upstream;
    return responseWithDeferredRequestLog(upstream, logIds.requestId, logIds.start, logCtx);
  }

  // Rewrite non-2xx before deferred logging so /api/logs records the client-facing status
  // (e.g. cyber_policy remapped from a passthrough 5xx to HTTP 400).
  if (!upstream.ok) {
    let message = `upstream error (${upstream.status})`;
    let upstreamCode: string | null | undefined;
    let upstreamType: string | undefined;
    let refusalCode: ReplayRefusalCode | undefined = isReplayRefusalResponse(upstream) ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : undefined;
    let explicitVeto = hasExplicitClientReplayVeto(upstream);
    try {
      const text = await upstream.text();
      try {
        const parsed = JSON.parse(text) as {
          error?: { message?: string; type?: string; code?: string | null } | string;
          message?: string;
          type?: string;
          code?: string | null;
        };
        const verdict = replayRefusalProviderErrorVerdict(parsed);
        refusalCode = verdict.refusalCode ?? refusalCode;
        explicitVeto ||= verdict.explicitVeto;
        const nested = typeof parsed?.error === "object" && parsed.error ? parsed.error : undefined;
        const flat = typeof parsed?.error === "string" ? parsed.error : parsed?.message;
        const rawFallback = text
          ? `upstream error (${upstream.status}): ${redactSecretString(text).slice(0, 400)}`
          : message;
        const upstreamMessage = nested?.message || flat;
        message = upstreamMessage
          ? redactSecretString(upstreamMessage).slice(0, 500)
          : rawFallback;
        const structuredType = nested?.type ?? parsed.type;
        const structuredCode = nested?.code ?? parsed.code;
        if (typeof structuredType === "string") upstreamType = structuredType;
        if (structuredCode === null || typeof structuredCode === "string") upstreamCode = structuredCode;
      } catch {
        if (text) message = `upstream error (${upstream.status}): ${redactSecretString(text).slice(0, 400)}`;
      }
    } catch { /* keep fallback */ }
    const classified = classifyError(
      upstream.status,
      upstreamType
        ?? (upstream.status === 401 ? "authentication_error"
          : upstream.status === 429 ? "rate_limit_error"
          : upstream.status >= 500 ? "server_error"
          : "invalid_request_error"),
      message,
    );
    // The same verdict the native Chat surface reads, from the same two places: the response
    // this wrapper still holds, and the code a body kept through an intermediate formatter.
    // Not the status -- a refusal and a real rate limit are both 429, which is the whole
    // reason this surface used to report one as the other.
    // A denial this proxy authored, as opposed to an upstream 403: it keeps its own identity.
    const proxyModelDenied = upstream.status === 403 && isProxyError(upstream) && upstreamCode === MODEL_DENIED;
    const replayRefusal = refusalCode !== undefined;
    if (refusalCode !== undefined) {
      classified.code = refusalCode;
      // The refusal is this proxy's own no-replay verdict, not a provider rate-limit
      // window: classifyError's 429 remap would otherwise hand the client a rate-limit
      // type with a two-second wait for a turn that may already have run.
      classified.type = "upstream_error";
      // The row must say the same thing the wire does. Without these, the final seam
      // reclassifies the projected 429 as a provider rate limit on both the code and the
      // derived cause. The refusal code is kept as received, and the row does not claim the
      // terminal was written here: a code read from an upstream body is upstream evidence,
      // and the deferred logger already marks a refusal this process built as synthetic.
      logCtx.errorCode = refusalCode;
      logCtx.causeHint = "transport-ambiguous";
    } else if (isCyberPolicyCode(upstreamCode) || classified.code === CYBER_POLICY_ERROR_CODE) {
      classified.code = CYBER_POLICY_ERROR_CODE;
      classified.type = cyberPolicyErrorType(upstreamType);
    } else if (isProxyError(upstream) && upstreamCode === "auto_compaction_manual_required") {
      classified.code = upstreamCode;
    } else if (upstreamCode === "claude_subscription_cooldown") {
      classified.code = "claude_subscription_cooldown";
      classified.type = "rate_limit_error";
    } else if (proxyModelDenied) {
      classified.code = MODEL_DENIED;
      classified.type = MODEL_DENIED;
    } else if (upstreamCode === "model_not_found") {
      // Structured model_not_found must win over classifyError's generic remaps.
      classified.code = "model_not_found";
      classified.type = "invalid_request_error";
    } else if (
      upstream.status === 403
      && isProxyError(upstream)
      && (
        upstreamCode === AGY_ACP_INTERACTIVE_ONLY
        || upstreamCode === AGY_ACP_LOCAL_ONLY
        || upstreamCode === CLAUDE_CLI_INTERACTIVE_ONLY
        || upstreamCode === CLAUDE_CLI_LOCAL_ONLY
      )
    ) {
      classified.code = upstreamCode;
      classified.type = "permission_error";
    } else if (allowCodexAppServerUserAudio && isProxyError(upstream) && isCodexAppServerRefusalCode(upstreamCode)) {
      // The provider's own refusal: the code says whether to change the attachment or the options.
      classified.code = upstreamCode;
    } else if (upstreamCode === UNDECLARED_TOOL_CALL_ERROR_CODE) {
      // The guard's deterministic refusal keeps its wire identity — same code the
      // streamed `response.failed` frame and the Anthropic surface carry.
      classified.code = UNDECLARED_TOOL_CALL_ERROR_CODE;
    } else if (upstreamCode !== undefined && upstreamCode !== null && classified.code == null) {
      classified.code = upstreamCode;
    }
    const status = isCyberPolicyCode(classified.code) ? 400
      : replayRefusal ? replayRefusedStatus(refusalCode, explicitVeto)
      : upstream.status;
    const retryAfter = isCyberPolicyCode(classified.code) || replayRefusal || explicitVeto
      ? undefined
      : resolveClientRetryAfter({
        status: upstream.status,
        message,
        upstreamRetryAfter: upstream.headers.get("retry-after"),
      });
    // A proxy-authored denial names the selector it refused; every other envelope keeps its
    // existing shape, and the ingress refusal carries the same `model` field.
    const legacyEnvelope = JSON.stringify({
      error: {
        message: classified.message,
        type: classified.type,
        param: null,
        code: classified.code,
        ...(proxyModelDenied ? { model: requestedModel } : {}),
      },
    });
    const localReason = logCtx.errorCode ?? (wasAccountAutoPaused(upstream) ? "credentials_paused" : undefined);
    const proxyAuthored = isProxyError(upstream) || LOCAL_CHAT_ERROR_MESSAGES.has(logCtx.errorCode ?? "");
    const rewritten = new Response(proxyAuthored && !replayRefusal ? legacyEnvelope : JSON.stringify(ownedChatErrorPayload({ status, type: classified.type, code: classified.code,
      evidence: { status: upstream.status, type: upstreamType, code: upstreamCode ?? undefined, message },
      contract: replayRefusal ? "replay_refused" : undefined,
      localReason,
    })), {
      status,
      headers: {
        "Content-Type": "application/json",
        ...(formatClientRetryAfter(retryAfter) ? { "Retry-After": formatClientRetryAfter(retryAfter)! } : {}),
        ...(replayRefusal || explicitVeto ? replayRefusalClientHeaders(refusalCode, explicitVeto) : {}),
      },
    });
    carryReplayRefusalToClient(upstream, rewritten);
    carryProxyError(upstream, rewritten);
    carryWorkflowRefusal(upstream, rewritten);
    return logIds
      // Deferred logging re-wraps this response and carries the verdict with it.
      ? responseWithDeferredRequestLog(rewritten, logIds.requestId, logIds.start, logCtx, undefined, legacyEnvelope)
      : rewritten;
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  // JSON is not complete for the client until its Chat projection succeeds.
  // Logging the upstream JSON body here would persist 200 before a later
  // conversion/serialization error, double-counting both the request and usage.
  const response = logIds && contentType.includes("text/event-stream")
    ? responseWithDeferredRequestLog(upstream, logIds.requestId, logIds.start, logCtx)
    : upstream;

  if (contentType.includes("text/event-stream") && response.body) {
    const failureVerdictSink: FailureVerdictSink = {};
    const chatSse = responsesSseToChatCompletionsSse(response.body, requestedModel, { translatorBudget, failureVerdictSink, proxyErrorContext: logCtx, includeUsage });
    if (stream) {
      // Stream failures surface as an error SSE frame then abort the body — never a
      // success completion that embeds `[error] ...` + clean [DONE].
      return new Response(withSseIdleKeepalive(chatSse), {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }
    try {
      const completion = await collectChatCompletion(chatSse, requestedModel, translatorBudget, failureVerdictSink);
      return new Response(JSON.stringify(completion), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      if (isChatCompletionsStreamError(err)) {
        return ownedChatErrorResponse(err.status, err.message, err.type, err.code, failureVerdictSink.contract, failureVerdictSink.proxyAuthored, failureVerdictSink.replayVeto);
      }
      return ownedChatErrorResponse(
        502,
        err instanceof Error ? err.message : String(err),
        "server_error",
      );
    }
  }

  // Defensive: JSON despite stream:true.
  const finishJson = (result: Response): Response => {
    finalizeNativeLog(result.status, { closeReason: "non_stream" });
    return result;
  };
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return finishJson(ownedChatErrorResponse(502, "internal replay returned a non-JSON response", "server_error"));
  }
  const status = (json as Rec)?.status;
  if (status === "failed") {
    const error = (json as { error?: { message?: string; type?: string; code?: string | null } }).error;
    const message = redactSecretString(error?.message ?? "upstream request failed");
    const classified = classifyError(502, error?.type ?? "server_error", message);
    const verdict = replayRefusalProviderErrorVerdict(json);
    if (verdict.explicitVeto) requireClientReplayVeto(upstream);
    if (verdict.refusalCode) {
      const explicitVeto = hasExplicitClientReplayVeto(upstream);
      const refusal = ownedChatErrorResponse(replayRefusedStatus(verdict.refusalCode, explicitVeto),
        message, classified.type, verdict.refusalCode, "replay_refused", false, explicitVeto);
      return finishJson(carryReplayRefusal(upstream, refusal));
    }
    if (error?.code === "translation_buffer_limit") {
      classified.code = "translation_buffer_limit";
      classified.type = "upstream_error";
    } else if (isCyberPolicyCode(error?.code) || classified.code === CYBER_POLICY_ERROR_CODE) {
      classified.code = CYBER_POLICY_ERROR_CODE;
      classified.type = cyberPolicyErrorType(error?.type);
    } else if (error?.code === "model_not_found") {
      // Same deliberate preserve as the non-OK path: structured code beats generic classify.
      classified.code = "model_not_found";
      classified.type = "invalid_request_error";
    }
    return finishJson(carryReplayRefusalToClient(upstream, ownedChatErrorResponse(
      classified.code === "translation_buffer_limit"
        ? 502
        : isCyberPolicyCode(classified.code) ? 400 : 502,
      message,
      classified.type,
      classified.code,
    )));
  }
  const completion = responsesJsonToChatCompletion(json, requestedModel, translatorBudget);
  const body = stream
    ? jsonCompletionSse(completion, requestedModel, translatorBudget)
    : JSON.stringify(completion);
  if (!stream) translatorBudget.chargeRetained(Buffer.byteLength(body) * 2, { kind: "live_transient" });
  return finishJson(new Response(body, {
    status: 200,
    headers: stream
      ? { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" }
      : { "Content-Type": "application/json" },
  }));
}
