import { transferNativeReplayToBody, translationBufferMessage } from "../claude/native-replay-budget";
import { MessagesSseFrameContext } from "../lib/messages-sse-error-presentation";
import { createMessagesSseErrorFilter } from "./messages-sse-error-filter";
import { normalizeMessagesProxyRefusal, ownedAnthropicErrorPayload, ownedAnthropicErrorResponse, boundedMessagesDisplayCount, messagesOverflowPresentation, messagesRelayedOverflowPresentation } from "../lib/messages-error-body";
import { CLAUDE_CONTEXT_OVERFLOW_MESSAGE, isProxyError, markProxyError, carryProxyError, attachComboFailureEvidence, comboFailureEvidence } from "../lib/client-error-body";
import { collectedMessagesHeaders, type MessagesFailureVerdictSink } from "../claude/failure-verdict";
import { clientFacingModelLabel, clientFacingModelText } from "../lib/error-destination";
import { classifyUpstreamCondition } from "../lib/upstream-condition";
import { CodexInstallationIdUnavailableError } from "../codex/installation-id";
import { recordLocalFailureDetail, recordSyntheticReplayRefusal, type FailureDetail } from "./request-log-failure-detail";
import { nativeAutoSendObserver, prepareNativeAutoSpeed } from "./native-auto-speed";
import { recordSessionInspectorPayload, rememberSessionInspectorIngress, wrapSessionInspectorResponse } from "../session-inspector/request-log-hook";
/**
 * Anthropic Messages inbound (/v1/messages + /v1/messages/count_tokens) for Claude Code.
 *
 * Translate-and-replay (devlog/260711_claude_inbound/010): the Anthropic request is
 * converted to a /v1/responses body and replayed through handleResponses on an
 * internal Request, so routing/OAuth/account-pool/failover/sidecars are inherited
 * unchanged. The Responses output (SSE or JSON) is converted back to Anthropic shape.
 */
import { FORWARD_HEADERS } from "../adapters/openai-responses";
import { copyInternalSessionAffinityHeaders } from "../providers/command-code-session";
import { resolveClaudeBridgePoolSession } from "./claude-bridge-pool-session";
import {
  admissionModelDeniedResponse, projectAdmissionModelDeniedLog,
  AdmissionModelDeniedError,
  assertRouteAllowedByScope,
  resolveAdmissionModelScope,
  routeAllowedByScope,
} from "./admission-model-scope";
import { jsonUtf8Bytes } from "../lib/json-byte-size";
import { redactSecretString } from "../lib/redact";
import { enforceAnthropicImageLimits } from "../adapters/anthropic-image-guard";
import { normalizeAnthropicImages } from "../adapters/anthropic-image-normalize";
import { openAIChatSerializesThinking } from "../adapters/openai-chat/messages";
import { messagesToResponsesTranslation } from "../protocols/codecs/messages";
import {
  messagesDirectPlanHolds,
  messagesDirectRequestOption,
  messagesDirectTraceDecline,
  planMessagesAntigravityDirect,
  type MessagesDirectPlan,
} from "./messages-antigravity-direct";
import { AnthropicRequestError, applyClassifierEffortOverride, callerCacheRetention, DesktopModelMappingUnavailableError, effortFromOutputConfig, extractOcxEffortDirective, extractOcxRouteDirective, nativeAnthropicProjection, resolveClaudeClassifierRoute, resolveInboundModel, type ClaudeCacheKeySource } from "../claude/inbound";
import { nativeReasoningTag, type NativeReasoningOwner } from "../responses/reasoning-replay-cache";
import { isKnownDesktop3pModelId, resolveDesktop3pAlias } from "../claude/desktop-3p";
import { recoverDesktop3pAliasIfNeeded } from "../claude/desktop-3p-startup";
import { reportAutoModeReviewUnavailable, requestsAutoModeReview, withAutoModeReviewHeader } from "../claude/auto-mode-review";
import { resolveAlias, claudeCodeNativeAlias, legacyAliasForNative } from "../claude/alias";
import { rawMessagesJsonSchemaFormat } from "../claude/inbound-model-options";
import { decideReserve, isSubscriptionBackground, nativeSubscriptionObservationKey, observeWeeklyHeaders, SUBSCRIPTION_PRIORITY_HEADER } from "../claude/subscription-reserve";
import { recordDesktopRequest } from "../claude/desktop-health";
import { stripOneMillionMarker } from "../claude/context-windows";
import { applyPersistentModeToSystem, decodeClaudePersistentSelector } from "../claude/persistent-mode";
import { PERSISTENT_REASONING_EFFORT } from "../reasoning-effort";
import { captureAdmissionPolicy } from "./capture-admission-policy";
import type { CapturedAdmissionPolicy } from "../types/admission-policy";
import { captureClaudeInbound } from "../claude/inbound-debug";
import { declaredAnthropicServerTools, hostedAdvisorSelection, replayedAnthropicServerBlocks, systemCachePrefix, type HostedAdvisorSelection } from "../claude/inbound-content-options";
import { linkAdvisorPlanConfig } from "./responses/advisor-plan-slot";
import { claudeCodeForIngress } from "../claude/intercept/model-bindings";
import { classifyInterceptClient } from "../claude/intercept/client-class";
import { analyzeClaudeCompatibility, isClaudeCompatibilityMode } from "../claude/compatibility";
import { carriesMessageThread, MESSAGE_THREAD_UNSUPPORTED_ERROR_CODE, messageThreadUnsupportedResponse } from "../claude/message-threads";
import { normalizeNativeAnthropicBaseUrl, upstreamRelayUrl } from "../claude/intercept/upstream-relay-url";
import {
  applyReplayRefusalClientHeaders,
  applyTerminalRefusalClientHeaders,
  carryReplayRefusal,
  carryReplayRefusalToClient,
  hasExplicitClientReplayVeto,
  isReplayRefusalResponse,
  isTransientUpstreamStatus,
  replayRefusalProviderErrorVerdict,
  replayRefusalResponse,
  requireClientReplayVeto,
  type ReplayRefusalCode,
  replayRefusedStatus,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
} from "../lib/upstream-retry";
import { isClientClosedMessage, recognizedUpstreamError, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { formatClientRetryAfter, resolveClientRetryAfter } from "../lib/retry-after";
import { anthropicRateLimitHeaders } from "./anthropic-rate-limit-headers";
import { messagesSuccessContentType, upstreamMessagesRequestIdHeaders } from "./messages-response-headers";
import {
  anthropicErrorBody,
  anthropicErrorResponse,
  collectAnthropicMessage,
  isContextOverflowError,
  isThroughputLimitText,
  responsesJsonToAnthropicMessage,
  responsesSseToAnthropicSse,
} from "../claude/outbound";
import { clearableDeadline, idleDeadline } from "../lib/abort";
import { isLocalUpstream } from "../lib/local-upstream";
import { resolveConnectTimeoutMs } from "../stall-timeout";
import {
  CLAUDE_NATIVE_THINKING,
  CLAUDE_RESPONSES_THINKING,
  type ClaudeThinkingProjection,
} from "../lib/claude-request-projection";
import { captureRouteStaticPolicy, NoEligiblePolicyCandidateError, previewRouteModel, routedProviderConfig, UnknownRoutingPolicyError, routeModel, type RouteResult } from "../router";
import { evidenceFromBody } from "../routing/request-evidence";
import { resolveWireProtocolOverride } from "./adapter-resolve";
import type { OcxConfig } from "../types";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { addFinalRequestLog, hasFinalRequestLogInterceptor, httpStatusForRequestLogTerminal, recordFirstOutput, type RequestLogContext } from "./request-log";
import { createFinalRequestLog } from "./inference/final-log";
import { deferFinalRequestLogUntilTranslated, markClientBufferedSseDelivery, markClientJsonDelivery, recordClientStreamPreference, startClientTextDelivery } from "./client-delivery";
import { endClientDeliveryLive, registerClientDeliveryLive } from "./client-delivery-live";
import {
  conversationIdFromClaudeMetadata,
  getOrAllocateRequestSessionLane,
  linkRequestSessionLane,
  normalizeLogConversationId,
  sessionLaneIdFromRequest,
} from "./request-log-conversation";
import { responseWithDeferredRequestLog } from "./relay";
import { clientWireOf } from "./inference/client-wire";
import { directEncodersApply } from "./inference/client-encoder-delivery";
import type { ClientEncoderOption } from "./responses/core-options";
import { handleResponses } from "./responses";
import { resolveComboId } from "../combos";
import { previewXaiOauthWireModel } from "./responses/core-normalize";
import { upstreamWireForAdapter } from "../protocols/contract";
import { createProtocolEnvelope, type ProtocolEnvelope } from "../protocols/envelope";
import { featuresFromMessagesBody, type ProtocolFeature } from "../protocols/features";
import { credentialDomainFor, messagesBodyHasOpaqueState } from "../protocols/opaque-state";
import { anthropicRoutingFor, anthropicSessionKeyFromParts } from "../oauth/anthropic-routing";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { messagesSelectorTargetsSecondaryInstance, messagesSecondaryInstanceUnavailable } from "./messages-native-selector";
import { checkRepresentable, unrepresentableMessage } from "../protocols/guard";
import { requestPathForLane } from "../protocols/path";
import { resolveApiSurfaceSettings, resolveProtocolSettings } from "../protocols/settings";
import { markProtocolBlocked, markProtocolEntry } from "../protocols/trace";
import { recordProtocolShadowPlan } from "../protocols/shadow-plan";
import { captureAnthropicClientIdentity } from "../adapters/anthropic/client-identity";
import { nativeMessagesDeclineReason, type NativeMessagesSelector } from "./messages-native-eligibility";
import {
  isApiAuthRequired,
  isDataPlaneAdmissionSecret,
  isProxyAdmissionSecret,
  type RequestPolicyView,
  type DataPlaneAdmission,
} from "./auth-cors";
import { bridgedConversationScope } from "./responses/shadow-follow-conversation";
import type { AdmissionLease } from "../lib/admission";
import { tryClaimNativeMainProfileForTurn } from "../codex/native-main-admission";
import { CODEX_MAIN_PROFILE_MAINTENANCE_MESSAGE } from "../codex/auth-context";
import {
  createTranslatorBudget,
  finalizeTranslatorBudgetResponse,
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
} from "../lib/translator-budget";
import {
  parseRequestEffortRowId,
  type ParsedEffortRowId,
} from "./effort-row";
import {
  parseFastOnlyRowId,
  parseSyntheticRowId,
  type ParsedFastRowId,
} from "./fast-row";

type Rec = Record<string, unknown>;

/** Which listener a Claude Messages request arrived on. Only the intercept ingress honours bindings. */
export interface ClaudeIngressOptions {
  claudeIntercept?: boolean;
}

/**
 * Decode a Claude selector that may carry the fast marker.
 *
 * The exact form is tried first, so a real model whose alias genuinely ends in the marker
 * keeps winning. Only then is the marker treated as synthetic and the bare base decoded:
 * a Desktop 3P alias is a HASH registered WITHOUT the marker, so an exact lookup can never
 * resolve a synthetic one.
 */
function decodeClaudeFastSelector(raw: string, cc?: OcxConfig["claudeCode"]): string {
  const model = stripOneMillionMarker(raw);
  const exact = resolveInboundModel(model, cc);
  if (!model.endsWith("--fast")) return exact;
  const fullMapping = cc?.modelMap?.[model];
  if (resolveAlias(model) || isKnownDesktop3pModelId(model)
    || (typeof fullMapping === "string" && fullMapping.length > 0)) return exact;
  const bare = model.slice(0, -"--fast".length);
  // A classifier fallback is not an exact match for a registered Desktop base.
  // Preserve established non-Desktop fallback behavior while decoding that base first.
  if (exact !== model && !resolveDesktop3pAlias(bare)) return exact;
  const decodedBase = resolveInboundModel(bare, cc);
  return decodedBase === bare ? exact : `${decodedBase}--fast`;
}

/** Restore reversible native Claude picker aliases before Anthropic passthrough checks. */
function decodeNativeClaudePickerAlias(raw: string, cc?: OcxConfig["claudeCode"]): string {
  const decoded = resolveInboundModel(raw, cc);
  if (!decoded.startsWith("claude-")) return raw;
  // A picker value saved before the ocx-claude spelling keeps the native passthrough too.
  return claudeCodeNativeAlias(decoded) === raw || legacyAliasForNative(decoded) === raw ? decoded : raw;
}

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function desktopMappingUnavailableResponse(error: DesktopModelMappingUnavailableError): Response {
  const response = anthropicErrorResponse(503, error.message, "api_error", "desktop_model_mapping_unavailable");
  response.headers.set("Retry-After", "1");
  return response;
}

/** Resolve Claude-only sidecar overrides without mutating the shared server config. */
export function buildClaudeReplayConfig(config: OcxConfig): OcxConfig {
  return {
    ...config,
    webSearchSidecar: {
      ...config.webSearchSidecar,
      ...config.claudeCode?.webSearchSidecar,
    },
    visionSidecar: {
      ...config.visionSidecar,
      ...config.claudeCode?.visionSidecar,
    },
  };
}

/**
 * Messages exposure, shared by /v1/messages and /v1/messages/count_tokens so the two can never
 * disagree. `resolveApiSurfaceSettings` is the only reader: an explicit
 * `apiSurfaces.messages.enabled` wins, a malformed one closes the surface, and absence inherits
 * `claudeCode.enabled`.
 */
function claudeInboundDisabled(config: OcxConfig): Response | null {
  const messages = resolveApiSurfaceSettings(config).messages;
  if (messages.enabled) return null;
  const detail = messages.source === "invalid"
    ? "config.apiSurfaces.messages is not a valid setting, so the surface stays closed"
    : "GUI: API page Messages toggle / config.apiSurfaces.messages.enabled / config.claudeCode.enabled";
  return anthropicErrorResponse(403, `Messages API is disabled (${detail})`, "permission_error");
}

async function readAnthropicBody(req: Request, budget: TranslatorBudget, maxBytes: number): Promise<unknown> {
  try {
    return await readJsonRequestBody(req, budget, maxBytes);
  } catch (err) {
    if (isTranslatorBudgetExceededError(err)) throw err;
    throw markProxyError(new AnthropicRequestError(err instanceof Error && messagesOverflowPresentation(err.message) ? CLAUDE_CONTEXT_OVERFLOW_MESSAGE : "Invalid JSON body"));
  }
}

// ── Native Anthropic passthrough (subscription OAuth pierce) ──────────────────────
// When Claude Code runs with ONLY ANTHROPIC_BASE_URL set (subscription mode — the
// connectors warning stays off), it sends its OWN claude.ai OAuth Bearer to us.
// Requests for genuine claude/anthropic models that no alias/modelMap claims are
// forwarded VERBATIM to api.anthropic.com with the caller's credential and all
// end-to-end headers, so betas/thinking signatures/billing identity stay native.
// (Evidence: teamclaude --no-mitm + Vercel gateway docs, devlog 003/060.)

const PASSTHROUGH_STRIP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
  "proxy-authenticate", "proxy-authorization", "proxy-connection", "host", "content-length",
  "content-encoding", "accept-encoding", "x-opencodex-api-key", "origin", SUBSCRIPTION_PRIORITY_HEADER,
]);

function singleCredentialToken(name: "authorization" | "x-api-key", value: string | null): string | null {
  const raw = value?.trim() ?? "";
  // Fetch Headers comma-joins duplicate fields. Neither Anthropic credential format permits a
  // comma, so treating a joined value as one token could hide an admission secret behind a real
  // provider credential. Ambiguous credential headers fail closed.
  if (!raw || raw.includes(",")) return null;
  if (name === "authorization") {
    const match = /^Bearer\s+(.+)$/i.exec(raw);
    return match?.[1]?.trim() || null;
  }
  return raw;
}

function hasAnthropicNativeCredential(req: Request, config: OcxConfig): boolean {
  const bearer = singleCredentialToken("authorization", req.headers.get("authorization"));
  const apiKey = singleCredentialToken("x-api-key", req.headers.get("x-api-key"));
  return (!!bearer && bearer.startsWith("sk-ant-") && !isProxyAdmissionSecret(bearer, config))
    || (!!apiKey && apiKey.startsWith("sk-ant-") && !isProxyAdmissionSecret(apiKey, config));
}

function wantsNativePassthrough(
  req: Request,
  config: OcxConfig,
  requestPolicy: RequestPolicyView,
  model: unknown,
  cc: OcxConfig["claudeCode"] = config.claudeCode,
  classifierNativePassthrough = false,
): model is string {
  if (cc?.nativePassthrough === false) return false;
  if (typeof model !== "string" || !/^(claude|anthropic)/i.test(model)) return false;
  if (!classifierNativePassthrough && messagesSelectorTargetsSecondaryInstance(config, model, cc)) return false;
  // Authorization and x-api-key both belong to the upstream on this branch. An exposed listener
  // therefore requires the dedicated admission header even though the routed Messages surface
  // keeps accepting all three legacy admission forms.
  if (isApiAuthRequired(requestPolicy)) {
    const dedicated = req.headers.get("x-opencodex-api-key")?.trim() ?? "";
    if (!isDataPlaneAdmissionSecret(dedicated, config)) return false;
  }
  if (!hasAnthropicNativeCredential(req, config)) return false;
  if (classifierNativePassthrough) return true;
  // An alias or modelMap hit means the user asked for a ROUTED model: translate instead.
  // `cc` carries first-party intercept bindings for requests on the claude-intercept ingress.
  return resolveInboundModel(model, cc) === model;
}

function shouldForwardNativeHeader(name: string, value: string, config: OcxConfig): boolean {
  const lowerName = name.toLowerCase();
  if (PASSTHROUGH_STRIP_HEADERS.has(lowerName)) return false;
  if (lowerName !== "authorization" && lowerName !== "x-api-key") return true;
  const token = singleCredentialToken(lowerName, value);
  return !!token && !isProxyAdmissionSecret(token, config);
}

function nativeAnthropicBaseUrl(config: OcxConfig): string {
  return normalizeNativeAnthropicBaseUrl(config.claudeCode?.anthropicBaseUrl ?? "https://api.anthropic.com");
}

function callerSubscriptionObservationKey(config: OcxConfig, headers: Headers): string | undefined {
  if (config.subscriptionReserve?.enabled !== true) return undefined;
  const authorization = headers.get("authorization");
  const apiKey = headers.get("x-api-key");
  if (!authorization || !shouldForwardNativeHeader("authorization", authorization, config)
    || (apiKey && shouldForwardNativeHeader("x-api-key", apiKey, config))) return undefined;
  const bearer = singleCredentialToken("authorization", authorization);
  return bearer ? nativeSubscriptionObservationKey(nativeAnthropicBaseUrl(config), bearer) : undefined;
}

/** Format a 32-hex cache key as a uuid-shaped session id (version/variant nibbles forced). */
function uuidFromHex(hex32: string): string {
  const h = (hex32 + "0".repeat(32)).slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The passthrough accounting layer, shared with the managed native lane. It lives in
 * messages-shared.ts so that lane can take it without importing this module, and this
 * module without importing that lane. Re-exported here because this file was its only
 * home and callers still resolve it from this module.
 */
import {
  anthropicUsageToOcx,
  estimateClaudeRequestTokens,
  resolvePassthroughBodyGuard,
  sanitizePassthroughToolCallIds,
  tapAnthropicSseForLog,
  type PassthroughBodyGuard,
  type PassthroughCloseReason,
} from "./messages-shared";

export {
  anthropicUsageToOcx,
  estimateClaudeRequestTokens,
  resolvePassthroughBodyGuard,
  sanitizePassthroughToolCallIds,
  tapAnthropicSseForLog,
  type PassthroughBodyGuard,
  type PassthroughCloseReason,
  type PassthroughFinalizeMeta,
} from "./messages-shared";

/** Upstream error types a non-stream passthrough failure may report in history. */
const PASSTHROUGH_ERROR_TYPES = [
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error",
  "rate_limit_error", "api_error", "overloaded_error", "request_too_large",
] as const;
const PASSTHROUGH_ERROR_DETAIL_MAX_CHARS = 64 * 1024;

async function anthropicNativePassthrough(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  logIds: { requestId: string; start: number } | undefined,
  body: Rec,
  pathname: string,
): Promise<Response> {
  const model = typeof body.model === "string" ? body.model : "unknown";
  logCtx.model = model;
  logCtx.provider = "anthropic-native";
  logCtx.requestedModel = model;
  const finalize = createFinalRequestLog(logIds, logCtx).finish;
  // Locally generated diagnostics are fixed text plus validated guard limits. Runtime
  // fetch errors retain their existing client response but use a fixed stored reason.
  const fail = (status: number, closeReason: PassthroughCloseReason | "non_stream", message: string, type: string,
    detail: FailureDetail, storedReason = message, originalMessage = message) => {
    const safeMessage = redactSecretString(message);
    recordLocalFailureDetail(logCtx, storedReason, detail);
    finalize(status, { closeReason });
    const legacy = anthropicErrorBody(status, redactSecretString(originalMessage), type);
    return markProxyError(ownedAnthropicErrorResponse({ status, type, evidence: { status }, localError: markProxyError({ message: safeMessage }),
      overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy), closeReason === "body_stall" ? "body_stall" : closeReason === "body_overflow" ? "body_overflow" : undefined);
  };

  const base = nativeAnthropicBaseUrl(config);
  const search = new URL(req.url).search;
  let targetUrl: string;
  try {
    targetUrl = upstreamRelayUrl(base, `https://api.anthropic.com${pathname}${search}`).href;
  } catch {
    // Malformed base URLs fall through to fetchWithHeaderDeadline so the guarded fetch path
    // owns the 502 connection-error response and finalizes the request log identically.
    targetUrl = `${base}${pathname}${search}`;
  }
  // Native passthrough bypasses the anthropic adapter, so the generous image pipeline
  // (devlog/260714_image_normalization_pipeline/040) must run here: tier-normalize then
  // guard the already-Anthropic-wire messages before serialization. Applies to
  // count_tokens too — counts must match what the real send will contain, and the 32MB
  // body cap applies to it equally. Non-message bodies pass through untouched.
  if (Array.isArray(body.messages)) {
    await normalizeAnthropicImages(body.messages, { abortSignal: req.signal });
    enforceAnthropicImageLimits(body.messages);
    sanitizePassthroughToolCallIds(body.messages);
  }
  const headers = new Headers();
  req.headers.forEach((value, name) => {
    if (shouldForwardNativeHeader(name, value, config)) headers.set(name, value);
  });
  headers.set("content-type", "application/json");

  const reserveKey = callerSubscriptionObservationKey(config, headers);
  const auto = pathname === "/v1/messages" ? prepareNativeAutoSpeed(config, body) : undefined;
  if (auto) logCtx.requestedServiceTier = "auto";
  // Caller-forward requests use a direct fetch. The deadline helper checks cancellation first.
  const onWireSend = nativeAutoSendObserver(logCtx, auto?.report);
  const observedFetch = onWireSend && Object.assign((...args: Parameters<typeof fetch>) => {
    onWireSend();
    return fetch(...args);
  }, fetch);
  if (pathname === "/v1/messages") {
    recordSessionInspectorPayload(logCtx, {
      // Record the body that is actually sent: Auto speed may have removed its tier.
      body: auto?.body ?? body,
      headers,
      endpointUrl: `${base}${pathname}`,
      provider: "anthropic-native",
      model,
      wireFormatHint: "anthropic",
      payloadSource: "outbound",
    });
  }
  // Local Anthropic-compatible endpoints (a self-hosted base URL) disable the header deadline
  // when the operator sets none, so a slow local prefill is not cut before the first header.
  const headerTimeoutMs = resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(base) });
  const result = await fetchWithHeaderDeadline(
    targetUrl,
    { method: "POST", headers, body: JSON.stringify(auto?.body ?? body) },
    headerTimeoutMs,
    req.signal,
    undefined,
    observedFetch,
  );
  if (result.kind !== "response" && req.signal.aborted) {
    return fail(499, "client_cancel", "client closed request during anthropic passthrough", "api_error", { code: "client_closed" });
  }
  if (result.kind === "timeout") {
    if (pathname === "/v1/messages") {
      const detail: FailureDetail = { code: "header_timeout", value: headerTimeoutMs };
      const refusal = replayRefusalResponse(detail);
      recordLocalFailureDetail(logCtx, "anthropic passthrough timed out waiting for response headers", detail);
      // A synthetic refusal is a transport verdict; without this the row reads as a provider rate limit.
      recordSyntheticReplayRefusal(logCtx, refusal);
      finalize(refusal.status, { closeReason: "non_stream" });
      return translatedMessagesReplayRefusal(refusal, UPSTREAM_RESET_REPLAY_REFUSED_CODE);
    }
    return fail(504, "non_stream", "anthropic passthrough timed out waiting for response headers", "timeout_error", { code: "header_timeout" });
  }
  if (result.kind === "error") {
    const originalMessage = result.error instanceof Error ? result.error.message : String(result.error);
    return fail(502, "non_stream", "anthropic passthrough failed: upstream connection error", "api_error", { code: "connect_failed" }, "anthropic passthrough failed: upstream connection error", `anthropic passthrough failed: ${originalMessage}`);
  }
  const upstream = result.upstream;

  const contentType = upstream.headers.get("content-type") ?? "application/json";
  if (reserveKey) observeWeeklyHeaders(config, reserveKey, upstream.headers);
  const rateLimitHeaders = {
    ...anthropicRateLimitHeaders(upstream.headers),
    ...(pathname === "/v1/messages" ? upstreamMessagesRequestIdHeaders(upstream.headers) : {}),
  };
  const bodyGuard = resolvePassthroughBodyGuard(config, req.signal);
  if (upstream.ok && contentType.includes("text/event-stream") && upstream.body) {
    const frames = new MessagesSseFrameContext();
    return wrapSessionInspectorResponse(logCtx, new Response(tapAnthropicSseForLog(upstream.body, logCtx, finalize, bodyGuard, frames, createMessagesSseErrorFilter(frames)), {
      status: upstream.status,
      headers: {
        ...rateLimitHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    }), "anthropic");
  }
  // Non-stream (count_tokens, errors, stream:false): relay verbatim under the same
  // idle/size bounds — headers are NOT yet sent here, so real statuses are available.
  const bodyResult = await readBoundedPassthroughBody(upstream, bodyGuard);
  if (bodyResult.kind === "client_cancel") {
    return fail(499, "client_cancel", "client closed request during anthropic passthrough", "api_error", { code: "client_closed" });
  }
  if (bodyResult.kind === "stall") {
    return carryReplayRefusal(upstream, fail(504, "body_stall", boundedMessagesDisplayCount(Math.round(bodyGuard.stallMs / 1000)) !== undefined ? `anthropic passthrough body stalled: no upstream bytes for ${boundedMessagesDisplayCount(Math.round(bodyGuard.stallMs / 1000))}s` : "anthropic passthrough body stalled", "timeout_error",
      { code: "body_stall", value: bodyGuard.stallMs }));
  }
  if (bodyResult.kind === "overflow") {
    return carryReplayRefusal(upstream, fail(502, "body_overflow", boundedMessagesDisplayCount(bodyGuard.maxBytes) !== undefined ? `anthropic passthrough body exceeded ${boundedMessagesDisplayCount(bodyGuard.maxBytes)} bytes` : "anthropic passthrough body exceeded the safe limit", "api_error",
      { code: "body_overflow", value: bodyGuard.maxBytes }));
  }
  const text = bodyResult.text;
  if (upstream.ok) {
    try {
      const parsed = JSON.parse(text) as { usage?: Rec };
      if (isRec(parsed?.usage)) logCtx.usage = anthropicUsageToOcx(parsed.usage);
    } catch { /* count_tokens etc. */ }
  } else if (upstream.status >= 400) {
    // Upstream text is untrusted: retain only a closed type vocabulary in history.
    // Bound parsing work independently of the larger response-relay body limit.
    const statusReason = `Provider error ${upstream.status}`;
    recordLocalFailureDetail(logCtx, statusReason, { code: "provider_error" }, { upstreamEvidence: true });
    if (text.length <= PASSTHROUGH_ERROR_DETAIL_MAX_CHARS) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRec(parsed) && parsed.type === "error" && isRec(parsed.error)) {
          const upstreamType = parsed.error.type;
          const knownType = PASSTHROUGH_ERROR_TYPES.find(type => type === upstreamType);
          if (knownType) {
            recordLocalFailureDetail(logCtx, `${statusReason}: ${knownType}`, { code: "provider_error", type: knownType }, { upstreamEvidence: true });
          }
          // The condition is classified here from the upstream message; only the closed member is kept.
          const upstreamMessage = typeof parsed.error.message === "string" ? parsed.error.message : undefined;
          const code = typeof parsed.error.code === "string" ? parsed.error.code : undefined;
          logCtx.upstreamCondition = classifyUpstreamCondition({ status: upstream.status, type: knownType, code, message: upstreamMessage });
        }
      } catch { /* Malformed errors keep the fixed status-only diagnostic. */ }
    }
  }
  const retryAfter = formatClientRetryAfter(upstream.headers.get("retry-after"));
  if (upstream.ok) {
    finalize(upstream.status, { closeReason: "non_stream" });
    return wrapSessionInspectorResponse(logCtx, new Response(text, {
      status: upstream.status,
      headers: { ...rateLimitHeaders, "Content-Type": messagesSuccessContentType(upstream.headers), ...(retryAfter ? { "Retry-After": retryAfter } : {}) },
    }), "anthropic");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { /* non-JSON errors keep original recognition evidence */ }
  const error = isRec(parsed) && isRec(parsed.error) ? parsed.error : isRec(parsed) ? parsed : {};
  const verdict = replayRefusalProviderErrorVerdict(parsed);
  const refusalCode = verdict.refusalCode ?? (isReplayRefusalResponse(upstream) ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : undefined);
  const code = refusalCode ?? (typeof error.code === "string" ? error.code : undefined);
  const replayRefusal = refusalCode !== undefined;
  const explicitVeto = hasExplicitClientReplayVeto(upstream) || verdict.explicitVeto;
  const status = replayRefusal ? replayRefusedStatus(refusalCode, explicitVeto) : upstream.status;
  finalize(status, { closeReason: "non_stream" });
  const originalMessage = typeof error.message === "string" ? error.message : "";
  const throughput = isThroughputLimitText(originalMessage);
  const overflow = messagesRelayedOverflowPresentation(text, parsed);
  const type = typeof error.type === "string" ? error.type : undefined;
  const upstreamDetails = isRec(error.details) ? error.details : undefined;
  const threadUnsupported = !replayRefusal
    && status >= 400 && status < 500
    && carriesMessageThread(body)
    && upstreamDetails?.error_code === MESSAGE_THREAD_UNSUPPORTED_ERROR_CODE;
  const payload = ownedAnthropicErrorPayload({
    status, type: replayRefusal ? undefined : type, code,
    overflow: !replayRefusal && overflow, ...(throughput ? { condition: "rate_limited" as const } : {}),
    ...(replayRefusal ? { contract: "replay_refused" as const } : {}),
    evidence: { status: upstream.status, type, code, message: originalMessage },
  });
  if (threadUnsupported && isRec(payload.error)) {
    payload.error = { ...payload.error, details: { error_code: MESSAGE_THREAD_UNSUPPORTED_ERROR_CODE } };
  }
  const out = Response.json(payload, {
    status,
    headers: { ...rateLimitHeaders, "Content-Type": "application/json", ...(retryAfter ? { "Retry-After": retryAfter } : {}) },
  });
  if (replayRefusal || explicitVeto) applyReplayRefusalClientHeaders(out.headers, refusalCode, explicitVeto);
  return attachComboFailureEvidence(carryReplayRefusal(upstream, out), text);
}

type BoundedPassthroughBody =
  | { kind: "ok"; text: string }
  | { kind: "stall" }
  | { kind: "overflow" }
  | { kind: "client_cancel" };

/**
 * Bounded replacement for `await upstream.text()` on the non-stream passthrough
 * branch: same idle-only + size-cap semantics as the SSE tap. NOTE: reader.cancel()
 * resolves a pending read as done rather than rejecting, so the stalled flag is
 * re-checked after every read settlement (audit round 3).
 */
export async function readBoundedPassthroughBody(
  upstream: Response,
  guard: PassthroughBodyGuard,
): Promise<BoundedPassthroughBody> {
  if (!upstream.body) return { kind: "ok", text: await upstream.text() };
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let stalled = false;
  let aborted = false;
  const idle = idleDeadline(guard.stallMs, () => {
    stalled = true;
    reader.cancel(new DOMException("anthropic passthrough body stalled", "TimeoutError")).catch(() => {});
  });
  // Deterministic client-abort classification (audit round 4): Bun may surface the
  // abort as a read rejection OR a resolved done, so we cancel the reader ourselves
  // and classify via the flag rather than the read's settlement shape.
  const signal = guard.reqSignal;
  const onAbort = () => {
    aborted = true;
    reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      idle.reset();
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (err) {
        if (aborted) return { kind: "client_cancel" };
        if (stalled) return { kind: "stall" };
        throw err;
      } finally {
        idle.pause();
      }
      if (aborted) return { kind: "client_cancel" };
      if (stalled) return { kind: "stall" };
      if (result.done) break;
      if (result.value.byteLength === 0) continue;
      bytes += result.value.byteLength;
      if (guard.maxBytes > 0 && bytes > guard.maxBytes) {
        reader.cancel(new DOMException("anthropic passthrough body exceeded byte cap", "QuotaExceededError")).catch(() => {});
        return { kind: "overflow" };
      }
      text += decoder.decode(result.value, { stream: true });
    }
    text += decoder.decode();
    return { kind: "ok", text };
  } finally {
    idle.cancel();
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Header-phase fetch guarded by a clearable deadline (PR #136 follow-up hardening).
 *
 * The deadline covers ONLY the wait for response headers; once `fetch` settles —
 * fulfilled OR rejected — the timer must die. The `finally` block guarantees
 * `clear()` on every path (success, upstream reject, deadline expiry), fixing the
 * timer leak where a rejected fetch left the deadline running until expiry.
 * `didExpire()` stays truthful after `clear()` (see src/lib/abort.ts), so timeout
 * classification inside the catch is unaffected by the finally cleanup.
 *
 * `makeDeadline`/`fetchImpl` are injectable for deterministic unit tests.
 */
export type HeaderDeadlineFetchResult =
  | { kind: "response"; upstream: Response }
  | { kind: "timeout" }
  | { kind: "error"; error: unknown };

export async function fetchWithHeaderDeadline(
  input: string | URL,
  init: RequestInit,
  timeoutMs: number,
  parent?: AbortSignal,
  makeDeadline: typeof clearableDeadline = clearableDeadline,
  fetchImpl: typeof fetch = fetch,
): Promise<HeaderDeadlineFetchResult> {
  const deadline = makeDeadline(timeoutMs, parent);
  try {
    if (parent?.aborted) return { kind: "error", error: parent.reason };
    const upstream = await fetchImpl(input, { ...init, redirect: "manual", signal: deadline.signal, timeout: 0 });
    return { kind: "response", upstream };
  } catch (error) {
    if (parent?.aborted) return { kind: "error", error: parent.reason };
    if (deadline.didExpire()) return { kind: "timeout" };
    return { kind: "error", error };
  } finally {
    deadline.clear();
  }
}

export async function handleClaudeMessages(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  logIds?: {
    requestId: string; start: number; turnAdmissionLease?: AdmissionLease; admission?: DataPlaneAdmission;
    advisorAdmissionPolicy?: CapturedAdmissionPolicy;
  },
  requestPolicy: RequestPolicyView = config,
  ingress: ClaudeIngressOptions = {},
): Promise<Response> {
  const translatorBudget = createTranslatorBudget();
  try {
    const response = await handleClaudeMessagesWithBudget(req, config, logCtx, translatorBudget, logIds, requestPolicy, ingress);
    const finalized = carryProxyError(response, finalizeTranslatorBudgetResponse(response, translatorBudget, req.signal));
    const evidence = comboFailureEvidence(response);
    return normalizeMessagesProxyRefusal(req, evidence === undefined ? finalized : attachComboFailureEvidence(finalized, evidence))
      .then(normalized => withAutoModeReviewHeader(normalized, logCtx));
  } catch (error) {
    endClientDeliveryLive(logIds?.requestId);
    translatorBudget.dispose();
    throw error;
  }
}

/** The client answer for a Messages body the translation (or the direct decode) refused. */
function translationFailure(err: unknown, logCtx: RequestLogContext, logIds: { requestId: string; start: number } | undefined, budget: TranslatorBudget): Response {
  const overflow = isTranslatorBudgetExceededError(err);
  const unavailable = err instanceof DesktopModelMappingUnavailableError;
  const status = overflow ? 413 : unavailable ? 503 : err instanceof AnthropicRequestError ? 400 : 500;
  if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
  if (unavailable) return desktopMappingUnavailableResponse(err);
  const originalMessage = err instanceof Error ? err.message : String(err);
  const clientMessage = overflow ? translationBufferMessage(budget)
    : err instanceof Error && isProxyError(err) ? err.message : "The proxy could not translate the Messages request.";
  const code = overflow ? "translation_buffer_limit" : undefined;
  const type = overflow ? "request_too_large" : undefined;
  const legacy = anthropicErrorBody(status, overflow ? clientMessage : originalMessage, type, code);
  return ownedAnthropicErrorResponse({ status, type, code, evidence: { status, message: originalMessage },
    localError: markProxyError({ message: clientMessage }), overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
}

/** Wrap a defensive Responses-JSON error as an Anthropic Messages error response. */
export function anthropicJsonFallbackErrorResponse(message: Rec): Response {
  const error = isRec(message.error) ? message.error : {};
  const structuredOutput = error.code === "structured_output_not_conforming";
  const response = new Response(JSON.stringify(message), {
    status: structuredOutput ? 502 : 529,
    headers: {
      "Content-Type": "application/json",
      ...(structuredOutput ? {} : { "Retry-After": "2" }),
    },
  });
  if (structuredOutput) applyTerminalRefusalClientHeaders(response.headers);
  return response;
}

function translatedMessagesReplayRefusal(response: Response, code: ReplayRefusalCode, bodyVeto = false): Response {
  const explicitVeto = bodyVeto || hasExplicitClientReplayVeto(response);
  const status = replayRefusedStatus(code, explicitVeto);
  const headers = new Headers({ "Content-Type": "application/json" });
  applyReplayRefusalClientHeaders(headers, code, explicitVeto);
  return carryReplayRefusal(response, Response.json(ownedAnthropicErrorPayload({
    status, code, contract: "replay_refused", overflow: false,
    evidence: { status, code },
  }), { status, headers }));
}

/**
 * Translate a Claude Messages request, route it through the Responses pipeline,
 * and translate the reply back. Runs under a translator budget owned by the
 * caller; Go session affinity is derived here and handed to the final Go
 * transport out of band rather than through replay headers.
 */
async function handleClaudeMessagesWithBudget(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  translatorBudget: TranslatorBudget,
  logIds?: {
    requestId: string; start: number; turnAdmissionLease?: AdmissionLease; admission?: DataPlaneAdmission;
    advisorAdmissionPolicy?: CapturedAdmissionPolicy;
  },
  requestPolicy: RequestPolicyView = config,
  ingress: ClaudeIngressOptions = {},
): Promise<Response> {
  logCtx.surface = "claude";
  const disabled = claudeInboundDisabled(config);
  if (disabled) {
    markProtocolBlocked(logCtx, { inbound: "messages", reasonCodes: ["surface-disabled"] });
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
    return disabled;
  }
  // Model resolution reads this view; every other claudeCode setting keeps reading `config`.
  const cc = claudeCodeForIngress(config.claudeCode, ingress.claudeIntercept === true);
  let nativeComboSource = false;

  let anthropicBody: unknown;
  let anthropicHostedAdvisorSelection: HostedAdvisorSelection | undefined;
  let internalBody: Rec;
  let cacheKeySource: ClaudeCacheKeySource = null;
  let nativeReasoningReplay: ReadonlyMap<string, string> | undefined;
  const nativeReasoningMint: { owner?: NativeReasoningOwner } = {};
  let nativeProjectionOnlyError: AnthropicRequestError | undefined;
  let effortOverride: string | null = null;
  let effortRow: ParsedEffortRowId | null = null;
  let fastRow: ParsedFastRowId | null = null;
  let requestedModel = "";
  let clientModelLabel = clientFacingModelLabel(undefined);
  // Antigravity direct lane (off by default): planned before translation, kept only if routing
  // settles on the route the plan was made for.
  let directPlan: MessagesDirectPlan | undefined;
  /** The retained charge for the settings-only body, handed back if the plan is left. */
  let directSettingsBodyBytes = 0;
  // Built only under the reject policy; the legacy default leaves this request untouched.
  let envelope: ProtocolEnvelope | undefined;
  let messagesFeatures: () => Iterable<ProtocolFeature> = () => [];
  // The Advisor caller policy is the admitted snapshot: capture it before the first await (#7859).
  const advisorAdmissionPolicy = logIds?.advisorAdmissionPolicy ?? captureAdmissionPolicy(config, logIds?.admission);
  try {
    anthropicBody = await readAnthropicBody(req, translatorBudget, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
    clientModelLabel = clientFacingModelLabel(isRec(anthropicBody) ? anthropicBody.model : undefined);
    recordClientStreamPreference(logCtx, anthropicBody);
    // Defensive [1m] strip (devlog 138): clients normally remove the context-variant
    // marker themselves; the 1M signal we act on is the anthropic-beta header.
    // Case-insensitive — the CLI matches /\[1m\]/i (audit 021 #7).
    if (isRec(anthropicBody) && typeof anthropicBody.model === "string") {
      const strippedModel = stripOneMillionMarker(anthropicBody.model);
      anthropicBody.model = strippedModel;
      await recoverDesktop3pAliasIfNeeded(strippedModel, config, cc);
    }
    // ocx-route override (devlog 072): injected agent bodies pin their model via a
    // system-prompt directive because 2.1.207 ignores custom ids in agent
    // frontmatter. Must run BEFORE the native-passthrough branch — the CLI sends
    // these subagent turns under a fallback claude model id.
    if (isRec(anthropicBody)) {
      const routeOverride = extractOcxRouteDirective(anthropicBody);
      if (routeOverride && typeof anthropicBody.model === "string") {
        anthropicBody.model = stripOneMillionMarker(routeOverride);
        effortOverride = extractOcxEffortDirective(anthropicBody);
      }
    }
    if (isRec(anthropicBody) && typeof anthropicBody.model === "string") {
      const persistentBase = decodeClaudePersistentSelector(anthropicBody.model, config, cc);
      if (persistentBase) {
        anthropicBody.model = persistentBase;
        effortOverride ??= PERSISTENT_REASONING_EFFORT;
      }
    }
    if (isRec(anthropicBody) && typeof anthropicBody.model === "string") {
      anthropicBody.model = decodeNativeClaudePickerAlias(anthropicBody.model, cc);
    }
    if (isRec(anthropicBody) && typeof anthropicBody.model === "string") {
      requestedModel = anthropicBody.model;
      // Decode for Fast only. A Claude alias is `claude-ocx-<provider>--<model>`, so it
      // already uses `--` as its own separator: stripping the marker off the RAW alias would
      // turn `claude-ocx-p--foo--fast` into `claude-ocx-p--foo` and route a DIFFERENT model.
      // Effort parsing keeps the raw selector, so its behaviour is untouched.
      ({ fastRow, effortRow } = parseSyntheticRowId(
        requestedModel,
        config,
        () => decodeClaudeFastSelector(requestedModel, cc),
      ));
      if (effortRow) {
        anthropicBody.model = effortRow.baseId;
        effortOverride = effortRow.effort;
      }
      if (fastRow) anthropicBody.model = fastRow.baseId;
    }
    // Claude Code Auto Mode 2-stage local classifier routing.
    // Detected strictly by the tool-free security-monitor system prompt (never user messages).
    let classifierNativePassthrough = false;
    let classifierEffortOverride: NonNullable<OcxConfig["claudeCode"]>["classifierEffort"] | null = null;
    const classifierDecision = !effortRow && !fastRow && isRec(anthropicBody) && typeof anthropicBody.model === "string"
      ? resolveClaudeClassifierRoute(anthropicBody, cc)
      : null;
    if (classifierDecision && isRec(anthropicBody) && typeof anthropicBody.model === "string") {
      if (classifierDecision.nativePassthrough) {
        classifierNativePassthrough = true;
      } else if (classifierDecision.target) {
        anthropicBody.model = classifierDecision.target;
      }
      if (classifierDecision.effort) {
        classifierEffortOverride = classifierDecision.effort;
      }
    }
    // Only caller-forward subscription requests may act on caller-forward observations.
    // A selected target deliberately bypasses passthrough, even if its provider starts with "anthropic".
    let reserveDowngraded = false;
    if (config.subscriptionReserve?.enabled === true && !classifierDecision && !effortRow && !fastRow && isRec(anthropicBody)
      && typeof anthropicBody.model === "string" && !anthropicBody.model.includes("/")
      && !carriesMessageThread(anthropicBody)
      && isSubscriptionBackground(req.headers) && wantsNativePassthrough(req, config, requestPolicy, anthropicBody.model, cc)) {
      const key = callerSubscriptionObservationKey(config, req.headers);
      const scope = resolveAdmissionModelScope(config, logIds?.admission);
      const reserve = key && decideReserve(config, key, (target, route) => {
        if (resolveInboundModel(target, cc) !== target) return false;
        if (!scope) return true;
        route.staticPolicy = captureRouteStaticPolicy(
          route.providerName, route.modelId, route.provider, route.staticPolicy.effectiveAlias, "anthropic",
        );
        // Reserve candidates have no Fast-row service-tier override.
        const modelId = previewXaiOauthWireModel({ options: {} }, route, config, "anthropic");
        return routeAllowedByScope(scope, { providerName: route.providerName, modelId });
      });
      if (reserve) {
        const requested = redactSecretString(clientFacingModelText(clientModelLabel));
        console.warn(`[route] requested=${requested} served=${redactSecretString(reserve.target)} fallback=yes reason="${reserve.reason}"`);
        anthropicBody.model = reserve.target;
        reserveDowngraded = true;
      }
    }
    // Debug capture (opt-in allowlist scalars) BEFORE the passthrough branch so
    // native, routed, and disabled-alias paths are all observable (devlog 130 B1).
    captureClaudeInbound(
      "messages",
      anthropicBody,
      isRec(anthropicBody) && typeof anthropicBody.model === "string"
        ? (classifierNativePassthrough ? anthropicBody.model : resolveInboundModel(anthropicBody.model, cc))
        : undefined,
      req.headers.get("anthropic-beta") ?? undefined,
    );
    // Client surface discrimination: Desktop 3P aliases resolve through the
    // desktop registry; Code uses readable aliases or direct model names. The CLI's first-party
    // picker also offers registry aliases, so a CLI-classified User-Agent stays the Code surface.
    if (isRec(anthropicBody) && typeof anthropicBody.model === "string" && resolveDesktop3pAlias(anthropicBody.model)
      && classifyInterceptClient(req.headers.get("user-agent")) !== "cli") {
      logCtx.surface = "claude-desktop";
      recordDesktopRequest();
    }
    rememberSessionInspectorIngress(logCtx, req.headers);
    // Correlate before native passthrough so Anthropic-credential turns still filter/total (#330 / #522).
    if (isRec(anthropicBody)) {
      const claudeConversationId = conversationIdFromClaudeMetadata(
        isRec(anthropicBody.metadata) ? anthropicBody.metadata : undefined,
      );
      if (claudeConversationId) logCtx.conversationId = claudeConversationId;
    }
    // A fast row blocks passthrough, unlike the chat case: native passthrough forwards the
    // caller's body with the caller's credential and never runs the Anthropic adapter, so the
    // proxy-owned `speed` + beta (anthropic-speed wire) and its usage.speed observation would be
    // silently skipped. Translation reaches the adapter, which owns both.
    const messagesBody = anthropicBody;
    // An effort override rewrites the body below, so only an unrewritten body is a replay source;
    // the envelope then keeps it by reference and charges no ingress copy.
    nativeComboSource = !effortOverride && !classifierEffortOverride && isRec(messagesBody) && typeof messagesBody.model === "string"
      && resolveComboId(config, resolveInboundModel(messagesBody.model, cc)) !== null
      && Object.keys(config.providers).some(name => resolveProtocolSettings(config, name).rollout.managedMessagesNative);
    if (isRec(messagesBody) && (resolveProtocolSettings(config).unrepresentable === "reject" || nativeComboSource)) {
      envelope = createProtocolEnvelope({ inbound: "messages", body: messagesBody, translatorBudget });
    }
    const sourceEnvelope = envelope;
    // The bridge entry mark below reads these before an effort override rewrites `thinking`,
    // which also fixes the envelope's cached features on the caller's own settings.
    // Scanned once, like the envelope's cache, so a later mark reports the same features.
    let scannedFeatures: ReadonlySet<ProtocolFeature> | undefined;
    messagesFeatures = sourceEnvelope
      ? () => sourceEnvelope.features()
      : () => (scannedFeatures ??= featuresFromMessagesBody(messagesBody));
    if (!reserveDowngraded && !effortRow && !fastRow && isRec(anthropicBody) && wantsNativePassthrough(req, config, requestPolicy, anthropicBody.model, cc, classifierNativePassthrough)) {
      markProtocolEntry(logCtx, { inbound: "messages", lane: "native", features: messagesFeatures });
      recordProtocolShadowPlan(logCtx, config, { inbound: "messages", model: requestedModel });
      if (classifierEffortOverride) applyClassifierEffortOverride(anthropicBody, classifierEffortOverride);
      let projectedBody: Rec;
      try {
        projectedBody = nativeAnthropicProjection(anthropicBody, translatorBudget);
      } catch (err) {
        if (!isTranslatorBudgetExceededError(err)) throw err;
        if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 413, { closeReason: "non_stream" });
        return anthropicErrorResponse(413, "request translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
      }
      return await anthropicNativePassthrough(req, config, logCtx, logIds, projectedBody, "/v1/messages");
    }
    if (isRec(anthropicBody) && typeof anthropicBody.model === "string"
      && messagesSecondaryInstanceUnavailable(config, anthropicBody.model, cc)) {
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 401, { closeReason: "non_stream" });
      return anthropicErrorResponse(401, "Configured Anthropic OAuth instance is unavailable", "authentication_error");
    }
    // Only Anthropic holds message-thread state; the error makes Claude Code resend the full turn.
    if (carriesMessageThread(anthropicBody)) {
      logCtx.errorCode = "claude_thread_unsupported";
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
      return messageThreadUnsupportedResponse();
    }
    // Capture source semantics before effort rewriting or translation drops fields.
    // This policy is uniform across translated targets, including later fallback attempts.
    const compatibilityMode: unknown = config.claudeCode?.compatibility;
    if (compatibilityMode !== undefined) {
      if (!isClaudeCompatibilityMode(compatibilityMode)) {
        logCtx.errorCode = "claude_compatibility_configuration";
        if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 503, { closeReason: "non_stream" });
        return anthropicErrorResponse(503, "Invalid claudeCode.compatibility setting", "api_error");
      }
      const compatibility = analyzeClaudeCompatibility(anthropicBody, {
        mode: compatibilityMode,
        anthropicBeta: req.headers.get("anthropic-beta") ?? undefined,
      });
      if (compatibility.decision === "reject") {
        markProtocolBlocked(logCtx, { inbound: "messages", reasonCodes: ["compatibility-reject"], features: messagesFeatures });
        logCtx.errorCode = "claude_compatibility_unsupported";
        if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
        return anthropicErrorResponse(400, compatibility.reason!, "invalid_request_error");
      }
      if (compatibility.decision === "shadow") {
        logCtx.claudeCompatibility = {
          decision: "shadow",
          featureCodes: compatibility.featureCodes,
          reason: compatibility.reason,
        };
      }
    }
    // Features are read here, before an effort override rewrites the thinking settings.
    markProtocolEntry(logCtx, {
      inbound: "messages",
      lane: "bridge",
      reasonCodes: effortRow ? ["effort-row"] : fastRow ? ["fast-row"] : [],
      features: messagesFeatures,
    });
    recordProtocolShadowPlan(logCtx, config, { inbound: "messages", model: requestedModel });
    if (isRec(anthropicBody) && classifierEffortOverride) {
      applyClassifierEffortOverride(anthropicBody, classifierEffortOverride);
    } else if (isRec(anthropicBody) && effortOverride) {
      anthropicBody.output_config = {
        ...(isRec(anthropicBody.output_config) ? anthropicBody.output_config : {}),
        effort: effortOverride,
      };
      delete anthropicBody.thinking;
    }
    anthropicHostedAdvisorSelection = hostedAdvisorSelection(anthropicBody);
    // On the direct lane the core receives only the request settings; the conversation is
    // already decoded into the IR. Without a plan the translation below runs as before.
    directPlan = planMessagesAntigravityDirect(anthropicBody, cc, config, translatorBudget);
    let translation = directPlan && {
      body: directPlan.settingsBody,
      cacheKeySource: directPlan.cacheKeySource,
      nativeReasoningReplay: directPlan.conversation.nativeReasoningReplay,
      nativeReplayChargedBytes: 0,
    };
    try {
      translation ??= messagesToResponsesTranslation(anthropicBody, cc, translatorBudget);
    } catch (err) {
      // A native Messages route can discard an undecodable proxy envelope. Keep the
      // original error for any route that ultimately translates to Responses.
      if (!(err instanceof AnthropicRequestError) || err.message !== "malformed ocxr1 reasoning signature"
        || !isRec(anthropicBody)) throw err;
      const projected = nativeAnthropicProjection(anthropicBody, translatorBudget);
      if (projected === anthropicBody) throw err;
      translation = messagesToResponsesTranslation(projected, cc, translatorBudget);
      nativeProjectionOnlyError = err;
    }
    internalBody = translation.body;
    // The Anthropic translator builds its body from model/input/store/stream plus sampling
    // fields only, so the caller intent is applied to the TRANSLATED body rather than the
    // inbound one.
    if (fastRow) internalBody.service_tier = "priority";
    const internalBodyBytes = jsonUtf8Bytes(internalBody);
    transferNativeReplayToBody(translatorBudget, internalBodyBytes, translation.nativeReplayChargedBytes);
    if (directPlan) directSettingsBodyBytes = internalBodyBytes;
    cacheKeySource = translation.cacheKeySource;
    nativeReasoningReplay = translation.nativeReasoningReplay;
  } catch (err) {
    return translationFailure(err, logCtx, logIds, translatorBudget);
  }

  if (!requestedModel) requestedModel = (anthropicBody as Rec).model as string;
  const stream = internalBody.stream === true;
  /**
   * This proxy's count of the prompt it is about to forward, computed at most once per wire.
   *
   * Two readers want it and they want it under different rules. The usage log takes it as a
   * floor only for estimated-usage adapters, because its merge is `max(reported, estimate)` and
   * would otherwise overwrite real usage. `message_start` takes it whenever the upstream sent
   * no confirmed usage before the first frame, where nothing is merged and the terminal
   * `message_delta` still corrects it (#4857).
   */
  let requestTokenFloor: number | undefined;
  /**
   * The `text|signature|redacted` triple `requestTokenFloor` was measured under.
   *
   * The count is not a constant for the request: a combo re-picks its child at dispatch and a
   * retry can rotate the wire, so the pre-dispatch callers and the post-dispatch translator can
   * legitimately want different projections. Keying the memo re-measures when they disagree
   * instead of handing the translator the pre-dispatch measurement, and the estimator still runs
   * at most twice for one request. At most, because a request has one settled wire per phase and
   * the key collapses every repeat of the same answer.
   */
  let requestTokenFloorKey: string | undefined;
  // Routed adapters only support streamed turns; always stream internally and fold
  // the translated Anthropic SSE into a message JSON for non-streaming clients.
  internalBody.stream = true;

  let clientEncoder: ClientEncoderOption | undefined;
  // Native ChatGPT passthrough (openai-responses forward) accepts only Codex-shaped
  // bodies: it 400s on sampling params (verified live 2026-07-11). Every openai-responses
  // route drops temperature/top_p/stop/user below; max_output_tokens is left to
  // stripUnsupportedForwardParams (canonical-forward.ts), which drops it only for that backend.
  let settledRoute: RouteResult | undefined;
  /**
   * Which replayed thinking fields to count for the send that actually happened.
   *
   * Read lazily: routing settles the ingress wire, core may then re-pick it (a combo child, a
   * rotated retry), and this is called both before and after that happens. It therefore reads the
   * physical attempt when one exists and the ingress route only until then.
   */
  const claudeThinkingProjection = (): ClaudeThinkingProjection =>
    thinkingProjectionForDispatch(config, settledRoute, logCtx);
  const claudeRequestTokenFloor = (): number => {
    const thinking = claudeThinkingProjection();
    const key = `${thinking.text}|${thinking.signature}|${thinking.redacted}`;
    if (requestTokenFloor === undefined || requestTokenFloorKey !== key) {
      requestTokenFloor = estimateClaudeRequestTokens(anthropicBody as Rec, requestedModel, thinking);
      requestTokenFloorKey = key;
    }
    return requestTokenFloor;
  };
  /** Leave the direct plan: the core gets the full bridge translation, as without the switch. */
  const leaveDirectPlan = (): unknown => {
    // Hand back everything the plan retained: its decode and the settings-only body it replaces.
    directPlan?.releaseDecodeCharges();
    directPlan = undefined;
    nativeReasoningReplay = undefined;
    translatorBudget.releaseRetained(directSettingsBodyBytes, { kind: "request_copies" });
    directSettingsBodyBytes = 0;
    try {
      const translation = messagesToResponsesTranslation(anthropicBody, cc, translatorBudget);
      internalBody = translation.body;
      if (fastRow) internalBody.service_tier = "priority";
      internalBody.stream = true;
      transferNativeReplayToBody(translatorBudget, jsonUtf8Bytes(internalBody), translation.nativeReplayChargedBytes);
      cacheKeySource = translation.cacheKeySource;
      nativeReasoningReplay = translation.nativeReasoningReplay;
      return undefined;
    } catch (err) {
      return err;
    }
  };
  let directLeaveError: unknown;
  try {
    const route = routeModel(config, internalBody.model as string, directPlan ? directPlan.evidence : evidenceFromBody(internalBody));
    // Settle the wire once so the sampling decision below reads the effective
    // adapter rather than the provider-wide default (#404).
    route.staticPolicy = captureRouteStaticPolicy(
      route.providerName, route.modelId, route.provider, route.staticPolicy.effectiveAlias, "anthropic",
    );
    // Keep native dispatch scoped while translated xAI OAuth requests preview
    // the same billed Fast lane as their final Responses scope check.
    assertRouteAllowedByScope(
      resolveAdmissionModelScope(config, logIds?.admission),
      clientModelLabel,
      { providerName: route.providerName, modelId: previewXaiOauthWireModel({ options: {
        serviceTier: typeof internalBody.service_tier === "string" ? internalBody.service_tier : undefined,
      } }, route, config, "anthropic") },
    );
    route.provider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, "anthropic", route.staticPolicy);
    logCtx.routeDecision = route.routeDecision;
    settledRoute = route;
    // Before any route-specific shaping, so a request that leaves the lane is shaped as the bridge's.
    if (directPlan && !messagesDirectPlanHolds(directPlan, route, anthropicBody as Rec, config)) directLeaveError = leaveDirectPlan();
    if (directEncodersApply(config, route)) {
      clientEncoder = { protocol: "messages", stream, model: clientFacingModelText(clientModelLabel), inputTokenFloor: claudeRequestTokenFloor() };
    }
    if (route.provider.adapter === "openai-responses") {
      // max_output_tokens is the caller's spend cap: the adapter strips it only for the canonical
      // ChatGPT backend that rejects it (#5753), so other Responses gateways keep the cap.
      delete internalBody.temperature;
      delete internalBody.top_p;
      delete internalBody.stop;
      delete internalBody.user;
    }
    // Estimated-usage adapters (cursor/kiro) report no per-turn input tokens; stash a
    // request-side estimate so the log's in:0 rows get a floor. NEVER set this for
    // accurate-usage adapters — the request-log merge is max(reported, estimate) and
    // would overwrite real usage (audit 133 R1#7).
    if (route.provider.adapter === "cursor" || route.provider.adapter === "kiro") {
      logCtx.usageLogInputTokens = claudeRequestTokenFloor();
    }
    // Effort safety valve (devlog 136 B6, audit 139 R2#2): opus-shaped aliases make
    // every routed model look like a reasoning model to Claude clients, so a forced
    // effort (CLAUDE_CODE_ALWAYS_ENABLE_EFFORT) would leak reasoning params to routes
    // that affirmatively expose NO effort control. Strip only on a definitive [] from
    // supportedLadderFor; unknown (undefined) passes through untouched.
    if (internalBody.reasoning !== undefined) {
      const { supportedLadderFor } = await import("./effort-policy");
      const ladder = supportedLadderFor({ provider: route.provider, modelId: route.modelId });
      if (ladder !== undefined && ladder.length === 0) delete internalBody.reasoning;
    }
  } catch (err) {
    if (err instanceof AdmissionModelDeniedError) {
      logCtx.requestedModel = requestedModel;
      projectAdmissionModelDeniedLog(err, logCtx);
      const response = admissionModelDeniedResponse(err);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
      return response;
    }
    if (err instanceof UnknownRoutingPolicyError) {
      logCtx.requestedModel = requestedModel;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      const legacy = anthropicErrorBody(404, err.message, "invalid_request_error");
      return ownedAnthropicErrorResponse({ status: 404, type: "invalid_request_error", evidence: { status: 404 },
        localError: markProxyError({ message: "Unknown routing policy" }), overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
    }
    if (err instanceof NoEligiblePolicyCandidateError) {
      logCtx.routeDecision = err.trace;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      const legacy = anthropicErrorBody(404, err.message, "invalid_request_error");
      return ownedAnthropicErrorResponse({ status: 404, type: "invalid_request_error", evidence: { status: 404 },
        localError: markProxyError({ message: "No eligible candidates for policy profile" }), overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
    }
    /* unknown model: let handleResponses shape the 404 */
  }
  if (directPlan && !settledRoute) directLeaveError ??= leaveDirectPlan();
  if (directLeaveError !== undefined) return translationFailure(directLeaveError, logCtx, logIds, translatorBudget);
  const directRoute = directPlan && settledRoute ? settledRoute : undefined;
  // The direct lane answers through the direct encoder whatever `directEncoders` says: neither
  // direction passes through the internal Responses body.
  if (directRoute) {
    clientEncoder = { protocol: "messages", stream, model: clientFacingModelText(clientModelLabel), inputTokenFloor: claudeRequestTokenFloor(), requestLane: "direct" };
  }

  // PF-08: a managed-key Anthropic route sends its Messages body natively. The caller-forward
  // passthrough above was decided on the caller's own credential and never reaches this point.
  const settledInstance = configuredAnthropicInstance(config, settledRoute?.providerName);
  if (settledRoute?.providerName === "anthropic2" && settledRoute.provider.authMode === "oauth" && !settledInstance) {
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 401, { closeReason: "non_stream" });
    return anthropicErrorResponse(401, "Configured Anthropic OAuth instance is unavailable", "authentication_error");
  }
  const nativeSelector: NativeMessagesSelector = {
    effortRow: !!effortRow, fastRow: !!fastRow, routeSelector: String(internalBody.model ?? ""), claudeCode: cc,
    // PF-10: a stored second OAuth account turns on the bridge's rotation, so it stays there.
    ...(settledRoute?.provider.authMode === "oauth" && settledInstance
      ? { oauthFailoverQuorum: anthropicRoutingFor(settledInstance).hasAnthropicFailoverQuorum() } : {}),
  };
  if (settledRoute && isRec(anthropicBody)
    && nativeMessagesDeclineReason(settledRoute, anthropicBody, config, nativeSelector) === "bridge-only-policy"
    && nativeMessagesDeclineReason(settledRoute, anthropicBody, config, { ...nativeSelector, webSearchBackendAvailable: false }) === undefined) {
    const { parseRequest } = await import("../responses/parser");
    const { planWebSearch, shouldResolveOpenAiWebSearchSidecar } = await import("../web-search");
    const replayConfig = buildClaudeReplayConfig(config);
    const parsed = parseRequest(internalBody);
    let openAiSidecar: import("../providers/openai-sidecar").ResolvedOpenAiForwardSidecar | undefined;
    if (shouldResolveOpenAiWebSearchSidecar(replayConfig, parsed, false)) {
      const { listOpenAiForwardSidecarCandidates, captureExplicitOpenAiCallerAuth, resolveFirstUsableOpenAiSidecar } = await import("../providers/openai-sidecar");
      const candidates = listOpenAiForwardSidecarCandidates(replayConfig);
      const headers = new Headers();
      for (const name of FORWARD_HEADERS) {
        if (name === "authorization" || name === "chatgpt-account-id") continue;
        const value = req.headers.get(name);
        if (value) headers.set(name, value);
      }
      const { codexAccountSelectionForTurn, tryAdmitTurn } = await import("./lifecycle");
      // The probe owns its claim only until selection completes, not for the client turn.
      const probeLease = logIds?.turnAdmissionLease && candidates.length ? tryAdmitTurn() : undefined;
      const errors = await import("../codex/auth-context");
      try {
        req.signal.throwIfAborted();
        if (logIds?.turnAdmissionLease && candidates.length && !probeLease) {
          // No independent admission means availability is unknown; preserve the bridge.
          nativeSelector.webSearchBackendAvailable = true;
        } else {
          if (candidates.some(candidate => candidate.accountMode === "direct") && probeLease) {
            if (!tryClaimNativeMainProfileForTurn(probeLease)) {
              nativeSelector.webSearchBackendAvailable = true;
            } else {
              const { getMainAccountToken } = await import("../codex/main-account");
              const token = getMainAccountToken();
              if (token) {
                const auth = captureExplicitOpenAiCallerAuth(new Headers({ authorization: `Bearer ${token.accessToken}`, "chatgpt-account-id": token.chatgptAccountId }), replayConfig);
                if (auth) { headers.set("authorization", auth.authorization); headers.set("chatgpt-account-id", auth.chatgptAccountId); }
              }
            }
          }
          openAiSidecar = await resolveFirstUsableOpenAiSidecar(candidates, headers, replayConfig, {
            admission: logIds?.admission, codexAuthPolicy: config, signal: req.signal,
            beginCodexAccountSelection: codexAccountSelectionForTurn(probeLease ?? undefined),
          });
          req.signal.throwIfAborted();
          // The bridge can inject main auth into pool selection. Only a negative pool probe
          // needs this extra read; an unavailable claim or present token leaves it uncertain.
          if (!openAiSidecar && probeLease && candidates.some(candidate => candidate.accountMode === "pool")) {
            if (!tryClaimNativeMainProfileForTurn(probeLease)) nativeSelector.webSearchBackendAvailable = true;
            else {
              const { getMainAccountToken } = await import("../codex/main-account");
              if (getMainAccountToken()) nativeSelector.webSearchBackendAvailable = true;
            }
          }
        }
      } catch (err) {
        // Refresh wraps cancellation in CodexAuthContextError; a cancelled request must not continue.
        if (req.signal.aborted) {
          openAiSidecar?.releaseProbeLease?.();
          throw req.signal.reason ?? err;
        }
        if (err instanceof CodexInstallationIdUnavailableError) {
          // An unavailable optional helper cannot displace an independent native route.
          nativeSelector.webSearchBackendAvailable = false;
        } else if (!(err instanceof errors.CodexPoolAuthenticationError) && !(err instanceof errors.CodexAuthContextError)
          && !(err instanceof errors.CodexAccountCooldownError) && !(err instanceof errors.CodexThreadAffinityExpiredError)
          && !(err instanceof errors.CodexMainProfileDrainingError)) {
          openAiSidecar?.releaseProbeLease?.();
          throw err;
        } else if (probeLease && candidates.some(candidate => candidate.accountMode === "pool")) nativeSelector.webSearchBackendAvailable = true;
      } finally { probeLease?.release(); }
    }
    try {
      nativeSelector.webSearchBackendAvailable ??= !!planWebSearch(replayConfig, parsed, false, settledRoute.provider, settledRoute.modelId, openAiSidecar, {
        admission: logIds?.admission, codexAuthPolicy: config, providerName: settledRoute.providerName,
      });
    } finally {
      openAiSidecar?.releaseProbeLease?.();
    }
  }
  const nativeDecline = settledRoute && isRec(anthropicBody)
    ? nativeMessagesDeclineReason(settledRoute, anthropicBody, config, nativeSelector)
    : "rollout-disabled";
  const nativeMessagesRoute = settledRoute && nativeDecline === undefined ? settledRoute : undefined;
  if (nativeProjectionOnlyError && !nativeMessagesRoute) {
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
    return anthropicErrorResponse(400, isProxyError(nativeProjectionOnlyError) ? nativeProjectionOnlyError.message : "The proxy could not translate the Messages request.", "invalid_request_error");
  }
  // With the switch on, a declined route says why on its bridge mark, as native Chat does.
  const antigravityDecline = settledRoute && !nativeMessagesRoute && !directRoute
    ? messagesDirectTraceDecline(settledRoute, anthropicBody, String(internalBody.model ?? ""), config)
    : undefined;
  if (directRoute) {
    markProtocolEntry(logCtx, { inbound: "messages", lane: "direct", features: messagesFeatures });
  } else if ((nativeDecline && nativeDecline !== "rollout-disabled") || antigravityDecline) {
    markProtocolEntry(logCtx, {
      inbound: "messages",
      lane: "bridge",
      reasonCodes: [
        ...(effortRow ? ["effort-row" as const] : fastRow ? ["fast-row" as const] : []),
        ...(nativeDecline && nativeDecline !== "rollout-disabled" ? [nativeDecline] : []),
        ...(antigravityDecline ? [antigravityDecline] : []),
      ],
      features: messagesFeatures,
    });
  }
  // Combo and policy children are judged per candidate (PF-07); an unknown model has no route.
  if (envelope && resolveProtocolSettings(config).unrepresentable === "reject"
    && settledRoute && !settledRoute.combo && settledRoute.routeKind !== "policy") {
    const verdict = checkRepresentable({
      inbound: "messages",
      requestPath: requestPathForLane(
        "messages",
        nativeMessagesRoute ? "native" : directRoute ? "direct" : "bridge",
        upstreamWireForAdapter(settledRoute.provider.adapter),
      ),
      features: envelope.features(),
      policy: "reject",
    });
    if (!verdict.ok) {
      markProtocolBlocked(logCtx, { inbound: "messages", reasonCodes: verdict.reasonCodes, features: verdict.features });
      logCtx.errorCode = "unsupported_feature";
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
      return anthropicErrorResponse(400, unrepresentableMessage(verdict.features), "invalid_request_error");
    }
  }
  // PF-10: opaque thinking state reaches only first-party Anthropic; under `reject` a native
  // route to anyone else refuses the request instead of sending it without that state.
  if (envelope && resolveProtocolSettings(config).unrepresentable === "reject"
    && nativeMessagesRoute && !credentialDomainFor(nativeMessagesRoute.provider)?.firstPartyAnthropic
    && messagesBodyHasOpaqueState(anthropicBody as Rec)) {
    markProtocolBlocked(logCtx, { inbound: "messages", reasonCodes: ["feature-unrepresentable", "opaque-state-stripped"], features: messagesFeatures });
    logCtx.errorCode = "unsupported_feature";
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
    return anthropicErrorResponse(400, "The selected route cannot carry thinking signatures or redacted_thinking blocks", "invalid_request_error");
  }
  if (nativeMessagesRoute) {
    markProtocolEntry(logCtx, { inbound: "messages", lane: "native", features: messagesFeatures });
    let nativeBody: Rec;
    try {
      // Built from the source envelope when there is one, after the managed-client steps above.
      nativeBody = nativeAnthropicProjection(envelope ? envelope.freshBody() : anthropicBody as Rec, translatorBudget);
    } catch (err) {
      if (!isTranslatorBudgetExceededError(err)) throw err;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 413, { closeReason: "non_stream" });
      return anthropicErrorResponse(413, "request translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
    }
    const { handleNativeMessages } = await import("./messages-native");
    return await handleNativeMessages({
      req, config, logCtx, ...(logIds ? { logIds } : {}), admission: logIds?.admission,
      route: nativeMessagesRoute, body: nativeBody, requestedModel: clientFacingModelText(clientModelLabel), translatorBudget, selector: nativeSelector,
      modelScope: resolveAdmissionModelScope(config, logIds?.admission),
      // Compatibility identity is an opaque request-local handle, separate from credentials.
      clientIdentity: captureAnthropicClientIdentity(req.headers),
      callerAnthropicBeta: req.headers.get("anthropic-beta"),
      sessionKey: anthropicSessionKeyFromParts({
        sessionIdHeader: req.headers.get("session_id")?.trim() || req.headers.get("x-claude-code-session-id"),
        threadIdHeader: req.headers.get("thread_id"),
        clientThreadId: conversationIdFromClaudeMetadata(isRec(nativeBody.metadata) ? nativeBody.metadata : undefined),
        promptCacheKey: typeof internalBody.prompt_cache_key === "string" ? internalBody.prompt_cache_key : null,
        promptCacheKeyIsSharedCohort: cacheKeySource === "system",
      }),
    });
  }

  const headers = new Headers({ "content-type": "application/json" });
  copyInternalSessionAffinityHeaders(headers, req.headers);
  let trustedClaudeMainAuth: { authorization: string; chatgptAccountId?: string } | undefined;
  for (const name of FORWARD_HEADERS) {
    // The caller's bearer is the proxy admission token (ocx claude placeholder), never a
    // ChatGPT credential — forwarding it upstream turns into {"detail":"Unauthorized"}.
    if (name === "authorization") continue;
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Routed replays need main ChatGPT auth so OpenAI-backed sidecars remain reachable;
  // native replays have no caller ChatGPT credential. This enrichment is optional:
  // auth-context later rejects a real physical-main selection, while routed/pool
  // traffic continues without reading native credentials during a fence/recovery.
  if (tryClaimNativeMainProfileForTurn(logIds?.turnAdmissionLease)) {
    const { getMainAccountToken } = await import("../codex/main-account");
    const token = getMainAccountToken();
    if (token) {
      const authorization = `Bearer ${token.accessToken}`;
      headers.set("authorization", authorization);
      headers.set("chatgpt-account-id", token.chatgptAccountId);
      trustedClaudeMainAuth = {
        authorization,
        ...(token.chatgptAccountId ? { chatgptAccountId: token.chatgptAccountId } : {}),
      };
    }
  }
  // Carry Go identity out of band: a combo's preflight target may differ from its
  // actual dispatch/fallback target. Never add Go-only identity to replay headers.
  const claudeNativeSessionId = cacheKeySource === "metadata"
    && typeof internalBody.prompt_cache_key === "string"
    && isRec(anthropicBody)
    && conversationIdFromClaudeMetadata(isRec(anthropicBody.metadata) ? anthropicBody.metadata : undefined) !== undefined
    ? uuidFromHex(internalBody.prompt_cache_key)
    : undefined;
  const metadataGoLane = normalizeLogConversationId(claudeNativeSessionId);
  // Without any valid conversation identity, fall back to the request-scoped lane
  // allocated on the admitted client request (#4172): stable across retries and
  // route reconstruction, distinct per request, and never derived from a shared
  // system-prompt cache key or from a later synthesized native session_id header.
  const claudeGoSessionLane = sessionLaneIdFromRequest(headers)
    ?? normalizeLogConversationId(req.headers.get("x-opencode-session"))
    ?? metadataGoLane
    ?? getOrAllocateRequestSessionLane(req);
  const claudeBridgePoolSession = resolveClaudeBridgePoolSession({
    ingress: req.headers, replay: headers, metadataSessionId: claudeNativeSessionId, admission: logIds?.admission,
  });
  const droppedMessagesJsonSchemaFormat = isRec(anthropicBody) && !isRec(internalBody.text)
    ? rawMessagesJsonSchemaFormat(anthropicBody.output_config)
    : undefined;
  let internalReq: Request;
  try {
    // The UTF-16 JSON string and the Request's UTF-8 body coexist until dispatch.
    const bodyBytes = jsonUtf8Bytes(internalBody);
    const reservation = translatorBudget.reserveTransient(3 * bodyBytes, { kind: "request_copies" });
    try {
      internalReq = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers,
        body: JSON.stringify(internalBody),
      });
      linkRequestSessionLane(req, internalReq);
    } finally {
      reservation.release();
    }
    translatorBudget.chargeRetained(bodyBytes, { kind: "request_copies" });
  } catch (err) {
    if (!isTranslatorBudgetExceededError(err)) throw err;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 413, { closeReason: "non_stream" });
    return anthropicErrorResponse(413, translationBufferMessage(translatorBudget), "request_too_large", "translation_buffer_limit");
  }

  // Request-log wiring mirrors the /v1/responses route: native passthrough finalizes
  // via the terminal callbacks; routed streams get the Responses-vocabulary log tap
  // BEFORE translation (the translated Anthropic stream has no response.completed
  // frame, so tapping it records a bogus 502 with no usage/cache detail).
  const finalizeNativeLog = createFinalRequestLog(logIds, logCtx).finish;
  // Translation never carries `safeguards`; a native combo source reports per candidate instead.
  if (requestsAutoModeReview(req.headers.get("anthropic-beta"), anthropicBody) && !(nativeComboSource && envelope && settledRoute?.combo)) {
    reportAutoModeReviewUnavailable(logCtx, "translated");
  }
  if (logIds) registerClientDeliveryLive(logIds.requestId, logIds.start, logCtx);
  // The replay view is a new object; link it so the Advisor factory registered on `config` applies.
  const upstream = await handleResponses(internalReq, linkAdvisorPlanConfig(config, {
    ...buildClaudeReplayConfig(config),
    // Operator config wins; otherwise the caller's explicit TTLs (all 1h, or a pinned 5m) carry
    // over, and TTL-less breakpoints take the destination default.
    cacheRetention: config.cacheRetention ?? callerCacheRetention(anthropicBody),
  }), logCtx, {
    ...(nativeComboSource && envelope && settledRoute?.combo ? {
      protocolSource: (await import("./messages-native")).createNativeMessagesComboSource({
        req, config, logCtx, envelope, requestedModel, translatorBudget, selector: nativeSelector, admission: logIds?.admission,
        echoModel: clientFacingModelText(clientModelLabel),
        modelScope: resolveAdmissionModelScope(config, logIds?.admission),
        callerAnthropicBeta: req.headers.get("anthropic-beta"),
        clientIdentity: captureAnthropicClientIdentity(req.headers),
        sessionKey: anthropicSessionKeyFromParts({
          sessionIdHeader: req.headers.get("session_id")?.trim() || req.headers.get("x-claude-code-session-id"),
          threadIdHeader: req.headers.get("thread_id"),
          clientThreadId: logCtx.conversationId,
          promptCacheKey: typeof internalBody.prompt_cache_key === "string" ? internalBody.prompt_cache_key : null,
          promptCacheKeyIsSharedCohort: cacheKeySource === "system",
        }),
      }),
    } : {}),
    // Routing keeps Claude-only sidecar overrides; admission policy must follow the live owner.
    codexAuthPolicy: config,
    ...(logIds?.admission ? { admission: logIds.admission } : {}),
    advisorAdmissionPolicy,
    // The translated request never forwards the caller credential; resolve the principal first.
    ...bridgedConversationScope(req, config, logIds?.admission),
    ...(logIds?.turnAdmissionLease ? { turnAdmissionLease: logIds.turnAdmissionLease } : {}),
    abortSignal: req.signal,
    promptCacheKeyIsSharedCohort: cacheKeySource === "system",
    // The body is Responses-shaped by now, but the client spoke Anthropic Messages.
    // Without this the replay would look native and a Responses-scoped wire default
    // would fire, disagreeing with the pre-flight decision above.
    inboundWire: "anthropic",
    ...(droppedMessagesJsonSchemaFormat ? { droppedMessagesJsonSchemaFormat } : {}),
    // An explicit empty `tools` array is a deny-all declaration the translation drops with
    // the rest of the catalog; carried separately so the undeclared-tool guard can still
    // enforce it while partial and absent catalogs stay deferred.
    clientDeclaredEmptyToolCatalog: isRec(anthropicBody)
      && Array.isArray(anthropicBody.tools)
      && anthropicBody.tools.length === 0,
    nativeReasoningReplay,
    nativeReasoningMint,
    // Out of body like the replay above: the core hands these to an Anthropic destination only.
    anthropicServerTools: declaredAnthropicServerTools(anthropicBody),
    anthropicHostedAdvisorSelection,
    anthropicServerReplay: replayedAnthropicServerBlocks(anthropicBody),
    anthropicSystemCachePrefix: isRec(anthropicBody) ? systemCachePrefix(anthropicBody.system) : undefined,
    // Preserve the original catalog through late fallback; only the physical adapter projects it.
    anthropicToolLoadingSource: cacheKeySource === "metadata" && isRec(anthropicBody)
      && ((Array.isArray(cc?.appendOnlyToolLoadingModels) && cc.appendOnlyToolLoadingModels.length > 0)
        || (Array.isArray(cc?.chatToolDispatchModels) && cc.chatToolDispatchModels.length > 0))
      ? { tools: anthropicBody.tools, messages: anthropicBody.messages, tool_choice: anthropicBody.tool_choice } : undefined,
    claudeGoAffinity: { sessionLane: claudeGoSessionLane },
    claudeNativeSessionId,
    ...(claudeBridgePoolSession ? { claudeBridgePoolSession } : {}),
    stripClaudeMainAuthForNoncanonicalForward: true,
    ...(trustedClaudeMainAuth ? { trustedClaudeMainAuth } : {}),
    // Claude's internal stored-main enrichment is not an original caller credential.
    nativeCallerAuth: null,
    callerDirectAuth: null,
    translatorBudget,
    ...(logIds ? { onFirstOutput: () => recordFirstOutput(logCtx, logIds.start) } : {}),
    onNativePassthroughTerminal: status => finalizeNativeLog(httpStatusForRequestLogTerminal(status, logCtx), { terminalStatus: status, closeReason: "terminal" }),
    onNativePassthroughCancel: () => finalizeNativeLog(499, { closeReason: "client_cancel" }),
    clientModelLabel,
    ...(clientEncoder ? { clientEncoder } : {}),
    ...(directRoute && directPlan
      ? { directRequest: messagesDirectRequestOption(directPlan, anthropicBody, cc, translatorBudget) }
      : {}),
  });
  const directMessagesWire = clientWireOf(upstream) === "messages";
  // Native combo children report through gated callbacks, not the Responses log inspector.
  if (directMessagesWire && upstream.ok && settledRoute?.combo) return upstream;
  // The non-SSE branch parses the collected body as JSON and synthesizes SSE when stream:true.
  // Hold its final row until the branch knows whether it produced an answer: the wrapper can
  // finalize a non-JSON body before mode is decided, while a discarded or unparseable failure
  // body must not claim buffered_sse/json. An outer owner that already intercepts keeps the row.
  const bufferedContentType = upstream.headers.get("content-type") ?? "";
  const bufferedResponse = !directMessagesWire && upstream.ok && !!upstream.body
    && !bufferedContentType.includes("text/event-stream");
  const ownsBufferedFinalLog = bufferedResponse && !!logIds && !hasFinalRequestLogInterceptor(logCtx);
  const settleBufferedLog = ownsBufferedFinalLog && logIds
    ? deferFinalRequestLogUntilTranslated(logIds, logCtx)
    : undefined;
  if (bufferedResponse && !ownsBufferedFinalLog) {
    if (stream) markClientBufferedSseDelivery(logCtx);
    else markClientJsonDelivery(logCtx);
  }
  const response = logIds ? responseWithDeferredRequestLog(upstream, logIds.requestId, logIds.start, logCtx) : upstream;
  // Already in the Messages wire (direct encoder): no conversion. The final-row writer ends
  // live tracking, so the active snapshot remains visible while the stream is in flight.
  if (directMessagesWire) return response;

  if (!response.ok) {
    // Read the shared provenance verdict before consuming and re-wrapping the body. A refusal
    // and an ordinary provider rate limit are both 429, so the status cannot distinguish them.
    let refusalCode: ReplayRefusalCode | undefined = isReplayRefusalResponse(response) ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : undefined;
    let explicitVeto = hasExplicitClientReplayVeto(response);
    // Re-shape the OpenAI-style error envelope into the Anthropic one, preserving status.
    let message = `upstream error (${response.status})`;
    let contextError = false;
    let catalogRefusal = false;
    let originalType: string | undefined;
    let originalCode: string | undefined;
    try {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string; type?: string; code?: unknown } | string; message?: string };
        const verdict = replayRefusalProviderErrorVerdict(parsed);
        refusalCode = verdict.refusalCode ?? refusalCode;
        explicitVeto ||= verdict.explicitVeto;
        catalogRefusal = typeof parsed?.error === "object" && parsed.error?.code === UNDECLARED_TOOL_CALL_ERROR_CODE;
        const nested = typeof parsed?.error === "object" && parsed.error ? parsed.error.message : undefined;
        const flat = typeof parsed?.error === "string" ? parsed.error : parsed?.message;
        message = nested || flat || (text ? `upstream error (${response.status}): ${text.slice(0, 400)}` : message);
        const errorObject = typeof parsed?.error === "object" && parsed.error ? parsed.error : {};
        originalType = typeof errorObject.type === "string" ? errorObject.type : undefined;
        originalCode = typeof errorObject.code === "string" ? errorObject.code : undefined;
        // An uncoded overflow counts too (#8127); a rate-limit or credential status never does.
        contextError = errorObject.code === "context_length_exceeded"
          || (![401, 403, 429].includes(response.status) && Boolean(nested || flat)
            && isContextOverflowError(errorObject, message));
      } catch {
        // A plain-text gateway body carries the same verdict with no envelope to read a code from.
        const inspected = text.trim().slice(0, 16_384);
        const plain = inspected.slice(0, 400);
        contextError = Boolean(inspected) && ![401, 402, 403, 429].includes(response.status)
          && isContextOverflowError({}, inspected);
        if (text) message = contextError ? plain : `upstream error (${response.status}): ${text.slice(0, 400)}`;
      }
    } catch { /* keep fallback message */ }
    const replayRefusal = refusalCode !== undefined;
    const upstreamRetryAfter = response.headers.get("retry-after");
    const retryAfter = replayRefusal || explicitVeto || contextError
      ? undefined
      : resolveClientRetryAfter({
          status: response.status,
          message,
          upstreamRetryAfter,
        })
        // Instant-retry "0" is a valid client directive but rejected by cooldown parsers.
        // Preserve it so it still wins over the transient "2" fallback (claude-529 mapping).
        ?? (upstreamRetryAfter?.trim() === "0" ? "0" : undefined);
    // Transient upstream 5xx (already retried pre-stream, 010): reclassify as Anthropic
    // 529 overloaded_error so the Claude Code client applies its built-in backoff retry
    // instead of dying on a fatal api_error (260716 sol-builder incident). The request
    // log keeps the upstream status (captured in the deferred-log closure before this
    // rewrite): log = upstream truth, client = retry signal.
    // Retryable 429s also get Retry-After (#507) so Codex-shaped clients and Claude Code
    // share a backoff hint when the upstream omitted the header.
    const nativeMainFence = response.status === 503
      && upstreamRetryAfter?.trim() === "1"
      && message === CODEX_MAIN_PROFILE_MAINTENANCE_MESSAGE;
    // The undeclared-tool guard's refusal is deterministic: the same request produces the
    // same verdict, so it must not arrive as a retryable overload like a transient 5xx.
    const localComboUnavailable = response.status === 503 && originalCode === "combo_unavailable" && isProxyError(response);
    const transient = !localComboUnavailable && !replayRefusal && !nativeMainFence && !contextError && !catalogRefusal
      && isTransientUpstreamStatus(response.status);
    const outStatus = replayRefusal
      ? replayRefusedStatus(refusalCode, explicitVeto)
      : nativeMainFence ? 503 : contextError ? 400 : transient ? 529 : response.status;
    const outHeaders = new Headers({ "Content-Type": "application/json" });
    const clientRetryAfter = formatClientRetryAfter(retryAfter);
    if (clientRetryAfter) outHeaders.set("Retry-After", clientRetryAfter);
    else if (transient) outHeaders.set("Retry-After", "2");
    if (replayRefusal || explicitVeto) applyReplayRefusalClientHeaders(outHeaders, refusalCode, explicitVeto);
    const decidedCode = refusalCode ?? (contextError ? "context_length_exceeded" : catalogRefusal ? UNDECLARED_TOOL_CALL_ERROR_CODE : localComboUnavailable ? originalCode : undefined);
    const legacy = anthropicErrorBody(outStatus, message, undefined, decidedCode);
    const legacyBody = JSON.stringify(legacy);
    const out = new Response(JSON.stringify(ownedAnthropicErrorPayload({
      status: outStatus,
      evidence: { status: response.status, type: originalType, code: originalCode, message },
      code: decidedCode,
      overflow: !replayRefusal && messagesOverflowPresentation((legacy.error as Rec).message),
      ...(contextError && isThroughputLimitText(message) ? { condition: "rate_limited" as const } : {}),
      ...(replayRefusal ? { contract: "replay_refused" as const } : {}),
      ...(isProxyError(response) ? { localError: carryProxyError(response, { message }) } : {}),
    })), {
      status: outStatus,
      headers: outHeaders,
    });
    return attachComboFailureEvidence(carryProxyError(response, carryReplayRefusalToClient(response, out)), legacyBody);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") && response.body) {
    const failureVerdictSink: MessagesFailureVerdictSink = {};
    // #9692: count visible text where it is enqueued for an SSE client; a collected body is JSON by design.
    const onTextDelta = stream ? startClientTextDelivery(logCtx, logIds?.start ?? Date.now()) : undefined;
    if (!stream) markClientJsonDelivery(logCtx);
    const onSettled = stream && logIds ? deferFinalRequestLogUntilTranslated(logIds, logCtx) : undefined;
    let anthropicSse: ReadableStream<Uint8Array>;
    try {
      anthropicSse = responsesSseToAnthropicSse(response.body, clientFacingModelText(clientModelLabel), {
      translatorBudget,
      nativeReasoningTagFor: blob => nativeReasoningTag(nativeReasoningMint.owner, blob),
      failureVerdictSink: stream ? undefined : failureVerdictSink, proxyErrorContext: logCtx,
      // Only a floor, and only for the first frame: an upstream that reports usage early wins
      // over it inside the translator, and the terminal `message_delta` carries the
      // authoritative count either way (#4857).
      inputTokenFloor: claudeRequestTokenFloor(),
      ...(onTextDelta ? { onTextDelta } : {}),
      ...(onSettled ? { onSettled } : {}),
      });
    } catch (error) {
      // No translator will settle, so release the held row before the error leaves this path.
      onSettled?.();
      throw error;
    }
    if (stream) {
      return new Response(anthropicSse, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }
    let message: Rec;
    try {
      message = await collectAnthropicMessage(anthropicSse, clientFacingModelText(clientModelLabel), translatorBudget, failureVerdictSink);
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) {
        const legacy = anthropicErrorBody(413, error.message, "request_too_large", "translation_buffer_limit");
        return ownedAnthropicErrorResponse({ status: 413, type: "request_too_large", code: "translation_buffer_limit",
          evidence: { status: 413, message: error.message }, overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
      }
      const message = error instanceof Error ? error.message : String(error);
      const legacy = anthropicErrorBody(502, message, "api_error");
      return ownedAnthropicErrorResponse({ status: 502, type: "api_error", evidence: { status: 502, message },
        contract: "transport_failed", overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
    }
    const replayRefusalCode = failureVerdictSink.collectedReplayRefusalCode;
    const vetoStatus = failureVerdictSink.collectedReplayVetoStatus;
    if (replayRefusalCode) return translatedMessagesReplayRefusal(response, replayRefusalCode, vetoStatus !== undefined);
    if (vetoStatus !== undefined) {
      const refusal = Response.json(message, { status: vetoStatus, headers: { "Content-Type": "application/json" } });
      applyTerminalRefusalClientHeaders(refusal.headers);
      return refusal;
    }
    const legacy = failureVerdictSink.collected ?? message;
    const isError = legacy.type === "error";
    const translatedError = isError && typeof legacy.error === "object"
      ? (legacy as { error: { code?: unknown; message?: unknown } }).error
      : undefined;
    if (translatedError?.code === "translation_buffer_limit") {
      const originalMessage = typeof translatedError.message === "string" ? translatedError.message : "upstream translation buffer exceeded the safe limit";
      const legacy = anthropicErrorBody(413, originalMessage, "request_too_large", "translation_buffer_limit");
      return ownedAnthropicErrorResponse({ status: 413, type: "request_too_large", code: "translation_buffer_limit",
        evidence: { status: 413, message: originalMessage }, overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
    }
    // A declared client refusal keeps its 4xx: as a 502 Claude Code retries a verdict that cannot
    // change. Server classes and rate limits keep the 502 this path has always answered. A 400
    // worded as a client close answers the 499 httpStatusFromTerminalError logs for it.
    const refusalStatus = recognizedUpstreamError(translatedError ?? {})?.httpStatus;
    return new Response(JSON.stringify(message), {
      status: isError
        ? translatedError?.code === "context_length_exceeded" ? 400
          : refusalStatus !== undefined && refusalStatus < 429
            ? refusalStatus === 400 && isClientClosedMessage(String(translatedError?.message ?? "")) ? 499 : refusalStatus
            : 502
        : 200,
      headers: collectedMessagesHeaders(failureVerdictSink, message),
    });
  }

  // Defensive: some passthrough paths may answer JSON despite stream:true.
  const markBufferedAnswer = () => {
    if (stream) markClientBufferedSseDelivery(logCtx);
    else markClientJsonDelivery(logCtx);
  };
  try {
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return anthropicErrorResponse(502, "internal replay returned a non-JSON response", "api_error");
    }
    const status = (json as Rec)?.status;
    if (status === "failed") {
      const error = (json as { error?: { message?: string; type?: string; code?: string } }).error;
      const verdict = replayRefusalProviderErrorVerdict(json);
      if (verdict.explicitVeto) requireClientReplayVeto(response);
      if (verdict.refusalCode) {
        return translatedMessagesReplayRefusal(response, verdict.refusalCode);
      }
      if (error?.code === "translation_buffer_limit") {
        const originalMessage = error.message ?? "upstream translation buffer exceeded the safe limit";
        const legacy = anthropicErrorBody(413, originalMessage, "request_too_large", "translation_buffer_limit");
        return carryReplayRefusalToClient(response, ownedAnthropicErrorResponse({ status: 413, type: "request_too_large", code: "translation_buffer_limit",
          evidence: { status: 413, message: originalMessage }, overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy));
      }
      const originalMessage = typeof error?.message === "string" ? error.message : "";
      if (error && isContextOverflowError(error, originalMessage)) {
        const throughput = isThroughputLimitText(originalMessage);
        const legacy = anthropicErrorBody(400, originalMessage, "invalid_request_error", "context_length_exceeded");
        return carryReplayRefusalToClient(response, Response.json(ownedAnthropicErrorPayload({
          status: 400, type: "invalid_request_error", code: "context_length_exceeded", overflow: messagesOverflowPresentation((legacy.error as Rec).message),
          ...(throughput ? { condition: "rate_limited" as const } : {}), evidence: { status: 400, message: originalMessage },
        }), { status: 400 }));
      }
      const legacy = anthropicErrorBody(502, originalMessage, "api_error");
      return carryReplayRefusalToClient(response, Response.json(ownedAnthropicErrorPayload({ status: 502, type: "api_error",
        overflow: messagesOverflowPresentation((legacy.error as Rec).message),
        evidence: { status: 502, message: error?.message, type: error?.type, code: error?.code } }), { status: 502 }));
    }
    let message: Rec;
    try {
      message = responsesJsonToAnthropicMessage(json, clientFacingModelText(clientModelLabel), translatorBudget, blob => nativeReasoningTag(nativeReasoningMint.owner, blob));
    } catch (err) {
      if (!isTranslatorBudgetExceededError(err)) throw err;
      return anthropicErrorResponse(413, "upstream translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
    }
    if ((message as Rec).type === "error") {
      return anthropicJsonFallbackErrorResponse(message);
    }
    markBufferedAnswer();
    if (!stream) {
      return new Response(JSON.stringify(message), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Streaming client + JSON upstream: synthesize a minimal valid Anthropic stream.
    const encoder = new TextEncoder();
    const frames: string[] = [];
    const emit = (name: string, data: Rec) => frames.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    emit("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
    const blocks = Array.isArray((message as Rec).content) ? (message as Rec).content as Rec[] : [];
    blocks.forEach((block, index) => {
      emit("content_block_start", { type: "content_block_start", index, content_block: block });
      emit("content_block_stop", { type: "content_block_stop", index });
    });
    emit("message_delta", { type: "message_delta", delta: { stop_reason: (message as Rec).stop_reason ?? "end_turn", stop_sequence: null }, usage: (message as Rec).usage ?? {} });
    emit("message_stop", { type: "message_stop" });
    return new Response(encoder.encode(frames.join("")), {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    });
  } finally {
    settleBufferedLog?.();
  }
}

/**
 * The projection for a route that has already settled.
 *
 * Responses excludes opaque replay from the estimate without removing it from the send.
 * Chat estimates the replay it can serialize; an unknown route keeps the full estimate.
 */
function thinkingProjectionForRoute(route: RouteResult | undefined): ClaudeThinkingProjection {
  if (route?.provider.adapter === "openai-responses") return CLAUDE_RESPONSES_THINKING;
  if (route?.provider.adapter !== "openai-chat") return CLAUDE_NATIVE_THINKING;
  return openAIChatSerializesThinking(route.provider, route.modelId);
}

/**
 * The projection for the wire that will physically carry the request.
 *
 * The ingress route is not the last word on that wire. A combo re-picks its child at dispatch,
 * and a retry can rotate the adapter mid-turn, so the ingress pick can name a different provider
 * — and therefore a different body — than the one that is sent. `logCtx.activeAttempt` is the
 * send that actually happened (`sealRequestAttemptIdentity` keeps its adapter current), so it
 * wins once it exists; before the first send the ingress route is the only authority there is.
 *
 * A Chat identity is re-derived through `routedProviderConfig`, not read off the raw config row:
 * `preserveReasoningContentModels` is registry-merged, so a row that omits it would otherwise
 * price a preserve-listed model as if the wire dropped its reasoning.
 */
function thinkingProjectionForDispatch(
  config: OcxConfig,
  route: RouteResult | undefined,
  logCtx: Pick<RequestLogContext, "providerAdapter" | "activeAttempt">,
): ClaudeThinkingProjection {
  const attempt = logCtx.activeAttempt;
  const adapter = attempt?.adapter ?? logCtx.providerAdapter;
  // No send to describe yet: the ingress route is the best available answer, and for the
  // Anthropic-native wire (which drops nothing) it is already the right one.
  if (adapter === undefined) return thinkingProjectionForRoute(route);
  if (adapter === "openai-responses") return CLAUDE_RESPONSES_THINKING;
  if (adapter !== "openai-chat") return CLAUDE_NATIVE_THINKING;
  const providerName = attempt?.provider;
  const modelId = attempt?.model ?? route?.modelId;
  const provider = providerName !== undefined && Object.hasOwn(config.providers, providerName)
    ? config.providers[providerName]
    : undefined;
  // A Chat wire whose destination cannot be named keeps the route's own answer: over-counting on
  // a path that publishes nothing is harmless, under-counting a real prompt is not.
  if (providerName === undefined || modelId === undefined || provider === undefined) {
    return thinkingProjectionForRoute(route);
  }
  try {
    return openAIChatSerializesThinking(routedProviderConfig(providerName, provider), modelId);
  } catch {
    return thinkingProjectionForRoute(route);
  }
}

/**
 * The projection for a route resolved only to MEASURE a body this handler never sends.
 *
 * `previewRouteModel` is the read-only resolver: it advances no combo round-robin state, so a
 * count request cannot steer where the next real turn goes. An unresolvable model keeps the
 * full body, matching the old behavior for models routing cannot place.
 *
 * The wire is settled exactly as the turn path settles it. Routing fills in the provider's
 * registry adapter, and a per-model `modelAdapters` override or a pinned wire is applied later by
 * `resolveWireProtocolOverride` — so skipping it here would price the count against a body the
 * routed adapter never sends.
 */
function thinkingProjectionForPreview(config: OcxConfig, modelId: string): ClaudeThinkingProjection {
  try {
    const route = previewRouteModel(config, modelId);
    route.staticPolicy = captureRouteStaticPolicy(
      route.providerName, route.modelId, route.provider, route.staticPolicy.effectiveAlias, "anthropic",
    );
    route.provider = resolveWireProtocolOverride(
      route.providerName, route.modelId, route.provider, "anthropic", route.staticPolicy,
    );
    return thinkingProjectionForRoute(route);
  } catch {
    return CLAUDE_NATIVE_THINKING;
  }
}

export async function handleClaudeCountTokens(...args: Parameters<typeof handleClaudeCountTokensInner>): Promise<Response> {
  return normalizeMessagesProxyRefusal(args[0], await handleClaudeCountTokensInner(...args));
}
async function handleClaudeCountTokensInner(
  req: Request,
  config: OcxConfig,
  requestPolicy: RequestPolicyView = config,
  ingress: ClaudeIngressOptions = {},
): Promise<Response> {
  const disabled = claudeInboundDisabled(config);
  if (disabled) return disabled;
  const cc = claudeCodeForIngress(config.claudeCode, ingress.claudeIntercept === true);

  let body: unknown;
  const translatorBudget = createTranslatorBudget();
  try {
    body = await readAnthropicBody(req, translatorBudget, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
  } catch (err) {
    if (err instanceof DesktopModelMappingUnavailableError) return desktopMappingUnavailableResponse(err);
    if (err instanceof AnthropicRequestError) return anthropicErrorResponse(400, isProxyError(err) ? err.message : "Invalid JSON body");
    const originalMessage = err instanceof Error ? err.message : String(err);
    const legacy = anthropicErrorBody(500, originalMessage);
    return ownedAnthropicErrorResponse({ status: 500, evidence: { status: 500 },
      localError: markProxyError({ message: "The proxy could not read the Messages request." }),
      overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
  } finally { translatorBudget.dispose(); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return anthropicErrorResponse(400, "request body must be a JSON object");
  }
  const raw = body as Rec;
  if (typeof raw.model !== "string" || raw.model.length === 0) {
    return anthropicErrorResponse(400, "model is required");
  }
  try {
    let model = raw.model;
    // Case-insensitive [1m] strip (audit 021 #7 — the CLI matches /\[1m\]/i).
    const stripped = stripOneMillionMarker(model);
    if (stripped !== model) {
      model = stripped;
      raw.model = model;
    }
    await recoverDesktop3pAliasIfNeeded(model, config, cc);
    // ocx-route override (devlog 072): keep count_tokens consistent with messages.
    const countRoute = extractOcxRouteDirective(raw);
    let countEffort: string | null = null;
    if (countRoute) {
      model = stripOneMillionMarker(countRoute);
      raw.model = model;
      countEffort = extractOcxEffortDirective(raw);
    }
    const countPersistentBase = decodeClaudePersistentSelector(model, config, cc);
    if (countPersistentBase) {
      model = countPersistentBase;
      countEffort ??= PERSISTENT_REASONING_EFFORT;
    }
    model = decodeNativeClaudePickerAlias(model, cc);
    raw.model = model;
    // Fast-only: count_tokens never parsed an effort row, so it must not start. It returns a
    // token estimate and sends no tier, so only the IDENTITY is corrected - without this the
    // synthetic id reaches native passthrough as a model Anthropic has never heard of.
    const countFastRow = parseFastOnlyRowId(
      config, () => decodeClaudeFastSelector(model, cc),
    );
    if (countFastRow) {
      model = countFastRow.baseId;
      raw.model = model;
    }
    const resolvedModel = resolveInboundModel(model, cc);
    captureClaudeInbound("count_tokens", raw, resolvedModel, req.headers.get("anthropic-beta") ?? undefined);
    if (wantsNativePassthrough(req, config, requestPolicy, model, cc)) {
      return await anthropicNativePassthrough(req, config, { model, provider: "anthropic-native", surface: "claude" }, undefined, raw, "/v1/messages/count_tokens");
    }
    // A thread delta would undercount; refuse it exactly as the translated Messages path does.
    if (carriesMessageThread(raw)) return messageThreadUnsupportedResponse();
    const thinkingDisabled = isRec(raw.thinking) && raw.thinking.type === "disabled" && countEffort === null;
    if (!thinkingDisabled && (countEffort ?? effortFromOutputConfig(raw.output_config)) === PERSISTENT_REASONING_EFFORT) {
      applyPersistentModeToSystem(raw, resolvedModel, config, Date.now());
    }
    // PF-08: an eligible managed-key route counts the body the native lane would send.
    const nativeCountBody = (await import("./messages-native")).nativeMessagesCountBody(
      config, cc, raw, { fastRow: countFastRow !== null }, captureAnthropicClientIdentity(req.headers),
    );
    // Use the same wire-specific projection as a turn's `message_start` estimate. The raw
    // caller body can overcount replayed thinking even when opaque state is sent separately.
    const inputTokens = estimateClaudeRequestTokens(
      nativeCountBody ?? raw,
      model,
      thinkingProjectionForPreview(config, resolvedModel),
    );
    return new Response(JSON.stringify({ input_tokens: inputTokens }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    if (error instanceof DesktopModelMappingUnavailableError) return desktopMappingUnavailableResponse(error);
    if (error instanceof AnthropicRequestError) return anthropicErrorResponse(400, isProxyError(error) ? error.message : "The proxy could not translate the Messages request.");
    throw error;
  }
}
