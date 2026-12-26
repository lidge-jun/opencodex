import {
  carryProxyError,
  proxyErrorCode,
} from "../lib/client-error-body";
import type { ResponsesTerminalStatus } from "../bridge";
import {
  isCyberPolicyCode,
  isTerminalRefusalCode,
  recognizedUpstreamError,
  responsesCompletionError,
} from "../lib/errors";
import { redactSecretString } from "../lib/redact";
import { isTranslatorBudgetExceededError } from "../lib/translator-budget";
import { ExplicitBodyStallError } from "../lib/response-body-inactivity";
import {
  carryPacedStream,
  pacedQueuingStrategy,
} from "../lib/paced-stream";
import { carryReplayRefusal } from "../lib/upstream-retry";
import { recordSyntheticReplayRefusal } from "./request-log-failure-detail";
import { isUsageDebugEnabled } from "../usage/debug";
import {
  addRequestLog,
  addFinalRequestLog,
  httpStatusForRequestLogTerminal,
  inspectResponseLogJson,
  inspectResponseLogSsePayloadParsed,
  recordFirstOutput,
  type RequestLogContext,
  type RequestLogEntry,
} from "./request-log";
import {
  BoundedSseFrameBuffer,
  EMPTY_BYTES,
  joinSseFrameBytes,
  MAX_CLIENT_SSE_FRAME_BYTES,
  SseFrameCountLimitError,
  sseDelimiterLengthAt,
} from "./sse-frame-buffer";
import { sseDataPayload } from "./sse-payload-rewrite";
import { createBoundedResponseLogBody } from "./response-log-body";
import { clientWireLogOf } from "./inference/client-wire";
import { recordClientWireRequestLog } from "./inference/client-wire-log";
import { nativeResponseFingerprint } from "./responses/native-response-json";
import { nativeResponseOutput } from "./responses/native-response-output";
import {
  bareUpstreamError,
  isUntypedBareUpstreamError,
  MAX_BARE_ERROR_MESSAGE_CHARS,
  type BareUpstreamError,
} from "./bare-upstream-error";

import {
  asJsonRecord,
  cyberPolicyTerminalError,
  parseSsePayload,
  isPolicyRewriteType,
  codexSafetyBufferingBlockAction,
  stripCodexSafetyBufferingField,
  rewritePolicyTerminalBlock,
  policyFailurePayload,
  createFirstOutputReporter,
  terminalStatusFromParsed,
  createTerminalStatusTracker,
} from "./relay-sse-policy";
export {
  terminalStatusFromSsePayload,
  isFirstOutputSsePayload,
  firstOutputFromParsed,
  terminalStatusFromParsed,
  createTerminalStatusTracker,
} from "./relay-sse-policy";

import {
  createSseInspector,
  MAX_INSPECTION_SSE_FRAME_BYTES,
  type SseInspector,
  type SseInspectorHandlers,
} from "./relay-inspector";
export {
  createSseInspector,
  getInspectionCounters,
  MAX_COMPLETED_OUTPUT_ITEM_SOURCE_BYTES,
  MAX_COMPLETED_OUTPUT_ITEMS,
  MAX_INSPECTION_SSE_FRAME_BYTES,
  resetInspectionCountersForTest,
  type InspectionCounters,
  type SseInspector,
  type SseInspectorHandlers,
} from "./relay-inspector";

const nativePassthroughSseResponses = new WeakSet<Response>();
const eagerRelaySseResponses = new WeakSet<Response>();
const preinspectedJsonResponses = new WeakSet<Response>();

export const MAX_TAIL_ERROR_MESSAGE_CHARS = MAX_BARE_ERROR_MESSAGE_CHARS;
const ADAPTER_EOF_INCOMPLETE_PAYLOAD = JSON.stringify({
  type: "response.incomplete",
  response: {
    status: "incomplete",
    incomplete_details: { reason: "adapter_eof" },
  },
});
const DONE_SSE_FRAME_TEXT = "data: [DONE]\n\n";

export function adapterEofIncompleteFrame(encoder: TextEncoder): Uint8Array {
  return encoder.encode(`event: response.incomplete\ndata: ${ADAPTER_EOF_INCOMPLETE_PAYLOAD}\n\n`);
}

export function doneFrame(encoder: TextEncoder): Uint8Array {
  return encoder.encode(DONE_SSE_FRAME_TEXT);
}

const FAILED_TAIL_FALLBACK_PAYLOAD = JSON.stringify({
  type: "response.failed",
  response: {
    status: "failed",
    error: {
      type: "upstream_error",
      code: "upstream_reset",
      message: "Upstream stream terminated unexpectedly",
    },
    last_error: {
      type: "upstream_error",
      code: "upstream_reset",
      message: "Upstream stream terminated unexpectedly",
    },
  },
});

export function relayWithAbort(
  body: ReadableStream<Uint8Array> | null,
  upstream: AbortController,
  onClientGone?: (reason?: unknown) => void,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        try { controller.error(err); } catch { /* already torn down */ }
      }
    },
    cancel(reason) {
      // A tee caller may transfer abort ownership to its bounded inspection pump.
      if (onClientGone) onClientGone(reason);
      else upstream.abort(reason);
      reader.cancel(reason).catch(() => {});
    },
  });
}

export function buildFailedTailPayload(err: unknown, maskCredential?: (text: string) => string): string {
  const translatorOverflow = isTranslatorBudgetExceededError(err);
  // The operator's explicit stall budget expired: report the stall terminal the adapter paths use.
  // A guard on a default budget (reset selection with the field unset) keeps its earlier reset tail.
  const stalled = err instanceof ExplicitBodyStallError;
  const raw = translatorOverflow
    ? "upstream translation buffer exceeded the safe limit"
    : stalled ? err.message
    : `Upstream stream terminated unexpectedly: ${err instanceof Error ? err.message : String(err)}`;
  // Exact mask before pattern redaction, which could split a credential and hide it from the mask.
  const message = redactSecretString(maskCredential?.(raw) ?? raw).slice(0, MAX_TAIL_ERROR_MESSAGE_CHARS);
  const failure = {
    type: "upstream_error",
    code: translatorOverflow ? "translation_buffer_limit" : stalled ? "upstream_stall_timeout" : "upstream_reset",
    message,
  };
  return JSON.stringify({
    type: "response.failed",
    response: { status: "failed", error: failure, last_error: failure },
  });
}

function buildFailedTailPayloadOrFallback(err: unknown, maskCredential?: (text: string) => string): string {
  try {
    return buildFailedTailPayload(err, maskCredential);
  } catch {
    // Error.message and String(error) may execute hostile accessors. Preserve a
    // bounded protocol terminal even when diagnostic serialization is unsafe.
    return FAILED_TAIL_FALLBACK_PAYLOAD;
  }
}

export function failedTailFrame(encoder: TextEncoder, err: unknown, maskCredential?: (text: string) => string): Uint8Array {
  const payload = buildFailedTailPayloadOrFallback(err, maskCredential);
  return encoder.encode(`\n\nevent: response.failed\ndata: ${payload}\n\n${DONE_SSE_FRAME_TEXT}`);
}

/**
 * Close a turn the upstream ended without a Responses terminal.
 *
 * `refusalCode` carries the upstream's own verdict when it gave one. Codex
 * classifies this terminal by `error.code` alone and retries everything outside
 * its fatal set (codex-rs/codex-api/src/sse/responses.rs:423-450), so stamping
 * `upstream_server_error` on a refusal delivered it as a retryable disconnect
 * and drove the reconnect loop in #5176. Without a refusal code the terminal
 * carries only recognized client-refusal/rate-limit/overload classes; unknown codes stay generic.
 */
export function upstreamErrorTailFrame(
  encoder: TextEncoder,
  message: string,
  refusalCode?: string,
  maskCredential?: (text: string) => string,
  errorType?: string,
  errorCode?: string,
  verdict?: BareUpstreamError,
  onPayload?: (payload: string, verdict?: BareUpstreamError) => void,
): Uint8Array {
  const payload = upstreamErrorFailedPayload(message, tailIdentity({ refusalCode, errorType, errorCode }, verdict), maskCredential);
  onPayload?.(payload, verdict);
  return encoder.encode(`event: response.failed\ndata: ${payload}\n\n`);
}

/**
 * The wire identity for a bare verdict. A frame the relay parsed uses the identity derived once in
 * `bareUpstreamError`, so the client tail, the request row and the account inspector cannot
 * disagree. A caller that states the fields directly (the exported frame builder) derives them by
 * the same rule.
 */
function tailIdentity(
  verdict: Pick<BareUpstreamError, "refusalCode" | "errorType" | "errorCode">,
  derived?: BareUpstreamError,
): { type: string; code: string; retryable: boolean } {
  if (derived !== undefined) {
    return { type: derived.terminalType, code: derived.terminalCode, retryable: verdict.refusalCode === undefined };
  }
  // A caller that states the fields directly gets the exported frame builder's original mapping:
  // recognized client/rate-limit/overload classes keep their identity, and anything else stays
  // the generic retryable upstream failure.
  const recognized = recognizedUpstreamError({ type: verdict.errorType, code: verdict.errorCode });
  return {
    type: verdict.refusalCode === undefined ? recognized?.type ?? "upstream_error" : "invalid_request_error",
    code: verdict.refusalCode ?? recognized?.code ?? "upstream_server_error",
    retryable: verdict.refusalCode === undefined,
  };
}

function upstreamErrorFailedPayload(
  message: string,
  identity: { type: string; code: string; retryable: boolean },
  maskCredential?: (text: string) => string,
): string {
  // The identity is protocol vocabulary (a recognized class, a refusal code or the generic upstream
  // failure): masking it hides nothing and would blur the class a client acts on. Anything else is
  // still masked.
  const vocabulary = (value: string): boolean => value === "upstream_error" || value === "upstream_server_error"
    || value === "invalid_request_error" || isTerminalRefusalCode(value) || isCyberPolicyCode(value)
    || recognizedUpstreamError({ type: value }) !== undefined || recognizedUpstreamError({ code: value }) !== undefined;
  const error = {
    type: vocabulary(identity.type) ? identity.type : maskCredential?.(identity.type) ?? identity.type,
    code: vocabulary(identity.code) ? identity.code : maskCredential?.(identity.code) ?? identity.code,
    message: redactSecretString(maskCredential?.(message) ?? message).slice(0, MAX_TAIL_ERROR_MESSAGE_CHARS),
  };
  return JSON.stringify({
    type: "response.failed",
    response: {
      status: "failed",
      error,
      last_error: error,
      ...(identity.retryable ? {} : { retryable: false }),
    },
  });
}

/**
 * Terminal for a read that failed after the upstream had already refused.
 *
 * Framed exactly like {@link failedTailFrame} — leading blank line to close a
 * partial block, then the sentinel — but carrying the refusal instead of the
 * generic reset. The refusal is the real outcome of the turn and the socket
 * teardown that followed it is not, so reporting `upstream_reset` here would
 * restart a turn the upstream has already ended (#5176).
 */
export function refusalFailedTailFrame(
  encoder: TextEncoder,
  message: string,
  refusalCode: string | undefined,
  maskCredential?: (text: string) => string,
  errorType?: string,
  errorCode?: string,
  verdict?: BareUpstreamError,
  onPayload?: (payload: string, verdict?: BareUpstreamError) => void,
): Uint8Array {
  const payload = upstreamErrorFailedPayload(message, tailIdentity({ refusalCode, errorType, errorCode }, verdict), maskCredential);
  onPayload?.(payload, verdict);
  return encoder.encode(
    `\n\nevent: response.failed\ndata: ${payload}\n\n${DONE_SSE_FRAME_TEXT}`,
  );
}

import { createSseTerminalOutputBoundary } from "./relay-terminal-boundary";
export {
  createSseTerminalOutputBoundary,
  SseAggregateLimitError,
  type SseTerminalOutputBoundary,
  type SseTerminalOutputBoundaryOptions,
} from "./relay-terminal-boundary";

/**
 * Relay a passthrough SSE body like relayWithAbort, but convert a MID-STREAM failure (upstream
 * reset after headers) into a clean terminal: any partial block is closed off, then a synthetic
 * `response.failed` event and `data: [DONE]` are emitted and the stream closes. Without this the
 * client sees a raw socket teardown with no terminal SSE event. Deliberately NOT a resend: the
 * upstream already committed the request (duplicate-completion risk — same policy as cursor's
 * committed=non-replayable transport retry).
 */
export function relaySseWithFailedTail(
  body: ReadableStream<Uint8Array>,
  upstream: AbortController,
  onClientGone?: (reason?: unknown) => void,
  opts?: { upstreamError?: string; terminalBoundary?: CodexSafetyBufferingFilterOptions; maskCredential?: (text: string) => string;
    /** See {@link SseTerminalOutputBoundaryOptions.redactForwardedEvidence}. */
    redactForwardedEvidence?: (block: string) => string;
    /** Receives the exact payload of every synthesized bare-verdict tail, so a client-stream log can tell it from upstream. */
    onSyntheticTail?: (payload: string, verdict?: BareUpstreamError) => void },
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const encoder = new TextEncoder();
  const terminalBoundary = createSseTerminalOutputBoundary({ ...opts?.terminalBoundary, maskCredential: opts?.maskCredential, redactForwardedEvidence: opts?.redactForwardedEvidence });
  let closed = false;
  const relayChunk = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    value: Uint8Array,
  ): "terminal" | "output" | "buffered" => {
    const outbound = terminalBoundary.feed(value);
    if (outbound.byteLength > 0) controller.enqueue(outbound);
    if (!terminalBoundary.terminalSeen()) return outbound.byteLength > 0 ? "output" : "buffered";

    // A Responses terminal frame is the protocol boundary. Some compatible
    // gateways leave the HTTP connection open after response.completed, which
    // otherwise leaves Codex waiting forever even though the model turn is done.
    // Preserve through the terminal block only, add the conventional sentinel
    // when there was no real [DONE] data event, then stop reading upstream.
    if (!terminalBoundary.doneSeen()) {
      controller.enqueue(doneFrame(encoder));
    }
    closed = true;
    controller.close();
    const reason = "Responses terminal event received";
    // Notify the tee inspection branch as well. It has already received the
    // same terminal-bearing upstream chunk, so its bounded drain records the
    // real terminal and then releases the turn/upstream keep-alive connection.
    onClientGone?.(reason);
    reader.cancel(reason).catch(() => {});
    terminalBoundary.dispose();
    return "terminal";
  };
  return carryPacedStream(body, new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            const tail = terminalBoundary.finish();
            if (tail.byteLength > 0) controller.enqueue(tail);
            if (terminalBoundary.terminalSeen()) {
              if (!terminalBoundary.doneSeen()) controller.enqueue(doneFrame(encoder));
            } else {
              // A clean upstream EOF is still a failed Responses turn when no
              // protocol terminal arrived. Make that state explicit so Codex
              // does not treat HTTP 200 + bare EOF as a retryable disconnect.
              const upstreamError = terminalBoundary.upstreamError() ?? opts?.upstreamError;
              controller.enqueue(upstreamError === undefined
                ? adapterEofIncompleteFrame(encoder)
                : upstreamErrorTailFrame(
                  encoder,
                  upstreamError,
                  terminalBoundary.upstreamRefusalCode(),
                  opts?.maskCredential,
                  terminalBoundary.upstreamErrorType(),
                  terminalBoundary.upstreamErrorCode(),
                  terminalBoundary.upstreamVerdict(),
                  opts?.onSyntheticTail,
                ));
              controller.enqueue(doneFrame(encoder));
            }
            terminalBoundary.dispose();
            controller.close();
            return;
          }
          const result = relayChunk(controller, value);
          if (result !== "buffered") return;
        }
      } catch (err) {
        let partial: Uint8Array = EMPTY_BYTES;
        let tailTerminal = false;
        try {
          partial = terminalBoundary.finish();
          tailTerminal = terminalBoundary.terminalSeen();
        } catch {
          // A near-cap ambiguous delimiter tail may itself overflow at EOF.
          // Preserve the original read/framing failure and continue emitting
          // the bounded failed tail instead of letting cleanup throw again.
        }
        terminalBoundary.dispose();
        if (closed) return;
        try {
          if (partial.byteLength > 0) controller.enqueue(partial);
          if (tailTerminal) {
            if (!terminalBoundary.doneSeen()) controller.enqueue(doneFrame(encoder));
          } else {
            // Leading blank line terminates a partial SSE block so the failed frame parses cleanly.
            const refusalCode = terminalBoundary.upstreamRefusalCode();
            const refusalMessage = terminalBoundary.upstreamError();
            controller.enqueue((refusalCode !== undefined || terminalBoundary.recognizedBareError()) && refusalMessage !== undefined
              ? refusalFailedTailFrame(encoder, refusalMessage, refusalCode, opts?.maskCredential, terminalBoundary.upstreamErrorType(), terminalBoundary.upstreamErrorCode(), terminalBoundary.upstreamVerdict(), opts?.onSyntheticTail)
              : failedTailFrame(encoder, err, opts?.maskCredential));
          }
          controller.close();
        } catch { /* client already torn down */ }
        upstream.abort();
      }
    },
    cancel(reason) {
      terminalBoundary.dispose();
      if (onClientGone) onClientGone(reason);
      else upstream.abort(reason);
      reader.cancel(reason).catch(() => {});
    },
  }, pacedQueuingStrategy(body)));
}

export { nextSseBlock, sseDataPayload } from "./sse-payload-rewrite";

/** Extract the response object from a `response.completed` SSE payload, or null. */
export function completedResponseFromSsePayload(payload: string): { id?: unknown; output?: unknown; status?: unknown } | null {
  if (payload === "[DONE]") return null;
  try {
    const json = JSON.parse(payload) as { type?: unknown; response?: unknown };
    return completedResponseFromParsedEvent(json);
  } catch {
    return null;
  }
}

/** Extract the response object from an already-parsed `response.completed` event, or null. */
export function completedResponseFromParsedEvent(
  json: unknown,
): { id?: unknown; output?: unknown; status?: unknown } | null {
  if (!json || typeof json !== "object" || Array.isArray(json)
    || (json as { type?: unknown }).type !== "response.completed" || responsesCompletionError(json) != null) return null;
  const response = (json as { response?: unknown }).response;
  if (!response || typeof response !== "object" || Array.isArray(response)) return null;
  return response as { id?: unknown; output?: unknown; status?: unknown };
}

export function trackSseForRequestLog(
  body: ReadableStream<Uint8Array>,
  onTerminal: (status: ResponsesTerminalStatus) => void,
  onCancel: () => void,
  logCtx?: RequestLogContext,
  onFirstOutput?: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let terminalReported = false;
  let cancelled = false;

  const reportTerminal = (status: ResponsesTerminalStatus) => {
    if (terminalReported) return;
    terminalReported = true;
    onTerminal(status);
  };
  // Reuse the byte-bounded inspector so translated responses cannot retain an
  // unterminated upstream frame or parse the same event once per observer.
  const inspector = createSseInspector({
    onTerminal: reportTerminal,
    logCtx,
    onFirstOutput,
    collectUsage: () => logCtx?.clientSseUsageAlreadyInspected !== true,
  });

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!cancelled) {
            inspector.finish();
            if (!terminalReported) reportTerminal("incomplete");
          }
          inspector.dispose();
          controller.close();
          return;
        }
        inspector.feed(value);
        controller.enqueue(value);
      } catch (err) {
        // The upstream read rejected: the 200 body died mid-flight. Client
        // cancellation is the caller's separate 499 path, so a cancel-drained
        // pending read (cancelled=true) must not carry the truncation marker.
        if (!cancelled && !terminalReported && logCtx?.activeAttempt) {
          logCtx.activeAttempt.streamAborted = true;
        }
        if (!cancelled && !terminalReported) reportTerminal("incomplete");
        inspector.dispose();
        try { controller.error(err); } catch { /* already torn down */ }
      }
    },
    cancel(reason) {
      cancelled = true;
      inspector.dispose();
      onCancel();
      reader.cancel(reason).catch(() => {});
    },
  });
}

export function responseWithDeferredRequestLog(
  response: Response,
  requestId: string,
  start: number,
  logCtx: RequestLogContext,
  addLog: (entry: RequestLogEntry) => void = addRequestLog,
  inspectionSource?: string,
): Response {
  recordSyntheticReplayRefusal(logCtx, response);
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (isUsageDebugEnabled() && !logCtx.usageDebugContentType && contentType) {
    logCtx.usageDebugContentType = contentType;
  }
  if (isNativePassthroughSseResponse(response)) {
    return response;
  }
  // A body already in the client's wire is not Responses SSE or JSON; its producer reports the
  // facts the tap below would read (PF-09 direct encoders).
  const clientWireLog = clientWireLogOf(response);
  if (clientWireLog) {
    recordClientWireRequestLog(clientWireLog, requestId, start, logCtx, addLog);
    return response;
  }
  if (!response.body || !contentType.includes("text/event-stream")) {
    if (response.body && (contentType.includes("application/json") || response.status >= 400)) {
      // Some delivery paths already parsed the bounded body while constructing the client JSON.
      // Retain EOF/cancel logging there, but do not materialize and parse the same near-limit
      // response a second time merely for metadata the first pass already published.
      const preinspectedJson = contentType.includes("application/json")
        && preinspectedJsonResponses.has(response);
      const body = createBoundedResponseLogBody(response.body, {
        json: contentType.includes("application/json"),
        ...(inspectionSource !== undefined ? { inspectionSource } : {}),
        ...(preinspectedJson ? { maxInspectionBytes: 0 } : {}),
        inspect: preinspectedJson ? () => undefined : text => inspectResponseLogJson(logCtx, text),
        finalize: reason => {
          // Preserve wire status; request history follows the adjacent SSE
          // convention for a client cancellation or upstream read failure.
          const status = reason === "cancel" ? 499 : reason === "read_error" ? 502 : response.status;
          if (reason === "eof") logCtx.errorCode = proxyErrorCode(response) ?? logCtx.errorCode;
          addFinalRequestLog(requestId, start, logCtx, status, {
            ...(reason === "eof" && logCtx.observedTerminalStatus
              ? { terminalStatus: logCtx.observedTerminalStatus }
              : {}),
            closeReason: reason === "cancel" ? "client_cancel" : "non_stream",
          }, addLog);
        },
      });
      // Logging re-wraps the response, and an in-process verdict does not survive a re-wrap on
      // its own. A replay refusal that lost it here would read to a later quota recorder or
      // Retry-After synthesizer as a 429 some upstream produced.
      return carryReplayRefusal(response, carryProxyError(response, new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })));
    }
    if (isUsageDebugEnabled() && logCtx.usageDebugBodyKind === undefined) {
      logCtx.usageDebugBodyKind = response.body ? "other" : "none";
    }
    logCtx.errorCode = proxyErrorCode(response) ?? logCtx.errorCode;
    addFinalRequestLog(requestId, start, logCtx, response.status, { closeReason: "non_stream" }, addLog);
    return response;
  }

  let logged = false;
  const body = trackSseForRequestLog(
    response.body,
    status => {
      if (logged) return;
      logged = true;
      addFinalRequestLog(requestId, start, logCtx, httpStatusForRequestLogTerminal(status, logCtx), {
        terminalStatus: status,
        closeReason: "terminal",
      }, addLog);
    },
    () => {
      if (logged) return;
      logged = true;
      addFinalRequestLog(requestId, start, logCtx, 499, { closeReason: "client_cancel" }, addLog);
    },
    logCtx,
    () => recordFirstOutput(logCtx, start),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function markNativePassthroughSseResponse(response: Response): Response {
  nativePassthroughSseResponses.add(response);
  return response;
}

/** Mark bounded JSON whose request-log metadata was already derived from its source events. */
export function markPreinspectedJsonResponse(response: Response): Response {
  preinspectedJsonResponses.add(response);
  return response;
}

export function isPreinspectedJsonResponse(response: Response): boolean {
  return preinspectedJsonResponses.has(response);
}

export function isNativePassthroughSseResponse(response: Response): boolean {
  return nativePassthroughSseResponses.has(response);
}

export function markEagerRelaySseResponse(response: Response): Response {
  eagerRelaySseResponses.add(response);
  return response;
}

/** Test-only path identity seam; runtime behavior must not branch on this marker. */
export function isEagerRelaySseResponse(response: Response): boolean {
  return eagerRelaySseResponses.has(response);
}

export function relaySseWithHeartbeat(
  body: ReadableStream<Uint8Array> | null,
  upstream: AbortController,
  heartbeatMs = 15_000,
  onTerminal?: (status: ResponsesTerminalStatus) => void,
  options?: { onStart?: () => void; onDone?: () => void },
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const reader = body.getReader();
  const heartbeat = new TextEncoder().encode(": opencodex keepalive\n\n");
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let clientCancelled = false;
  let terminalReported = false;

  const reportTerminal = (status: ResponsesTerminalStatus) => {
    if (terminalReported || clientCancelled || closed) return;
    terminalReported = true;
    onTerminal?.(status);
  };
  const inspector = createSseInspector({ onTerminal: reportTerminal });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    inspector.dispose();
    if (timer) clearInterval(timer);
    timer = undefined;
    options?.onDone?.();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      options?.onStart?.();
      timer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(heartbeat);
        } catch {
          cleanup();
        }
      }, heartbeatMs);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          inspector.finish();
          if (!terminalReported && !clientCancelled) reportTerminal("incomplete");
          cleanup();
          controller.close();
          return;
        }
        inspector.feed(value);
        controller.enqueue(value);
      } catch (err) {
        if (!clientCancelled) reportTerminal("incomplete");
        cleanup();
        try { controller.error(err); } catch { /* already torn down */ }
      }
    },
    cancel(reason) {
      clientCancelled = true;
      cleanup();
      upstream.abort(reason);
      reader.cancel(reason).catch(() => {});
    },
  });
}

export {
  consumeForInspection,
  consumeForResponseLogMetadata,
} from "./relay-inspection";
export type { InspectionConsumerOptions, InspectionDrainBounds } from "./relay-inspection";

import type { CodexSafetyBufferingFilterOptions } from "./relay-passthrough-headers";
export {
  CODEX_SAFETY_BUFFERING_HEADERS,
  codexSafetyBufferingFilterOptions,
  sanitizePassthroughHeaders,
} from "./relay-passthrough-headers";
export type {
  CodexSafetyBufferingFilterOptions,
  PassthroughHeaderOptions,
} from "./relay-passthrough-headers";
