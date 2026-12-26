/**
 * Native Anthropic passthrough for a Claude Code subscription credential.
 *
 * `src/server/claude-messages.ts` still owns translate-and-replay. This file owns
 * the path that forwards an unclaimed Claude model to api.anthropic.com with the
 * caller's own credential, including the bounded body read and header deadline.
 */
import { enforceAnthropicImageLimits } from "../adapters/anthropic-image-guard";
import { normalizeAnthropicImages } from "../adapters/anthropic-image-normalize";
import { resolveInboundModel } from "../claude/inbound";
import { normalizeNativeAnthropicBaseUrl, upstreamRelayUrl } from "../claude/intercept/upstream-relay-url";
import { carriesMessageThread, MESSAGE_THREAD_UNSUPPORTED_ERROR_CODE } from "../claude/message-threads";
import { anthropicErrorBody, isThroughputLimitText } from "../claude/outbound";
import { nativeSubscriptionObservationKey, observeWeeklyHeaders, SUBSCRIPTION_PRIORITY_HEADER } from "../claude/subscription-reserve";
import { markProxyError, attachComboFailureEvidence } from "../lib/client-error-body";
import { clearableDeadline, idleDeadline } from "../lib/abort";
import { isLocalUpstream } from "../lib/local-upstream";
import { ownedAnthropicErrorPayload, ownedAnthropicErrorResponse, boundedMessagesDisplayCount, messagesRelayedOverflowPresentation } from "../lib/messages-error-body";
import { MessagesSseFrameContext } from "../lib/messages-sse-error-presentation";
import { redactSecretString } from "../lib/redact";
import { formatClientRetryAfter } from "../lib/retry-after";
import { classifyUpstreamCondition } from "../lib/upstream-condition";
import {
  applyReplayRefusalClientHeaders,
  carryReplayRefusal,
  hasExplicitClientReplayVeto,
  isReplayRefusalResponse,
  replayRefusalProviderErrorVerdict,
  replayRefusalResponse,
  replayRefusedStatus,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  type ReplayRefusalCode,
} from "../lib/upstream-retry";
import { resolveConnectTimeoutMs } from "../stall-timeout";
import type { OcxConfig } from "../types";
import { anthropicRateLimitHeaders } from "./anthropic-rate-limit-headers";
import {
  isApiAuthRequired,
  isDataPlaneAdmissionSecret,
  isProxyAdmissionSecret,
  type RequestPolicyView,
} from "./auth-cors";
import { createFinalRequestLog } from "./inference/final-log";
import { createMessagesSseErrorFilter } from "./messages-sse-error-filter";
import { messagesSelectorTargetsSecondaryInstance } from "./messages-native-selector";
import { messagesSuccessContentType, upstreamMessagesRequestIdHeaders } from "./messages-response-headers";
import {
  anthropicUsageToOcx,
  resolvePassthroughBodyGuard,
  sanitizePassthroughToolCallIds,
  tapAnthropicSseForLog,
  type PassthroughBodyGuard,
  type PassthroughCloseReason,
} from "./messages-shared";
import type { RequestLogContext } from "./request-log";
import { recordLocalFailureDetail, recordSyntheticReplayRefusal, type FailureDetail } from "./request-log-failure-detail";
import { nativeAutoSendObserver, prepareNativeAutoSpeed } from "./native-auto-speed";
import { recordSessionInspectorPayload, wrapSessionInspectorResponse } from "../session-inspector/request-log-hook";

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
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

export function wantsNativePassthrough(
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

export function callerSubscriptionObservationKey(config: OcxConfig, headers: Headers): string | undefined {
  if (config.subscriptionReserve?.enabled !== true) return undefined;
  const authorization = headers.get("authorization");
  const apiKey = headers.get("x-api-key");
  if (!authorization || !shouldForwardNativeHeader("authorization", authorization, config)
    || (apiKey && shouldForwardNativeHeader("x-api-key", apiKey, config))) return undefined;
  const bearer = singleCredentialToken("authorization", authorization);
  return bearer ? nativeSubscriptionObservationKey(nativeAnthropicBaseUrl(config), bearer) : undefined;
}

/** Format a 32-hex cache key as a uuid-shaped session id (version/variant nibbles forced). */
export function uuidFromHex(hex32: string): string {
  const h = (hex32 + "0".repeat(32)).slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Upstream error types a non-stream passthrough failure may report in history. */
const PASSTHROUGH_ERROR_TYPES = [
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error",
  "rate_limit_error", "api_error", "overloaded_error", "request_too_large",
] as const;
const PASSTHROUGH_ERROR_DETAIL_MAX_CHARS = 64 * 1024;

export async function anthropicNativePassthrough(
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

export function translatedMessagesReplayRefusal(response: Response, code: ReplayRefusalCode, bodyVeto = false): Response {
  const explicitVeto = bodyVeto || hasExplicitClientReplayVeto(response);
  const status = replayRefusedStatus(code, explicitVeto);
  const headers = new Headers({ "Content-Type": "application/json" });
  applyReplayRefusalClientHeaders(headers, code, explicitVeto);
  return carryReplayRefusal(response, Response.json(ownedAnthropicErrorPayload({
    status, code, contract: "replay_refused", overflow: false,
    evidence: { status, code },
  }), { status, headers }));
}
