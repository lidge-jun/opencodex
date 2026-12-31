import type { MessagesSseErrorFilter } from "./messages-sse-error-filter";
import { MessagesSseFrameContext, messagesSseLocalFrame, type MessagesSseLocalOrigin } from "../lib/messages-sse-error-presentation";
import { idleDeadline } from "../lib/abort";
import { redactSecretString } from "../lib/redact";
import { isTranslatorBudgetExceededError } from "../lib/translator-budget";
import type { RequestLogContext } from "./request-log";
import { recordLocalFailureDetail } from "./request-log-failure-detail";
import type { OcxConfig } from "../types";
import { createMessagesSseInspection } from "./messages-sse-inspection";

export interface PassthroughBodyGuard {
  /** Idle window in ms — raw upstream-byte inactivity while a read is pending. 0 disables. */
  stallMs: number;
  /** Cumulative body byte cap. 0 disables. */
  maxBytes: number;
  /** Client request signal for deterministic cancel classification. */
  reqSignal?: AbortSignal;
  /** Lets an observer before frame buffering refresh the tap's pending-read deadline. */
  rawActivity?: { refresh?: () => void };
  eofTolerant?: boolean;
}

export type PassthroughCloseReason = "terminal" | "client_cancel" | "body_stall" | "body_overflow";
type PassthroughFinalizeMeta = { closeReason: PassthroughCloseReason; terminalStatus?: "failed" | "incomplete" };

const DEFAULT_BODY_STALL_SEC = 90;
const DEFAULT_BODY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Normalize the claudeCode body-guard config (devlog 260716_passthrough_followups/010).
 * Policy: exactly 0 disables; finite positive values are honored (stall clamped to
 * min 1s); negative/non-finite/absent values fall back to the defaults.
 */
export function resolvePassthroughBodyGuard(config: OcxConfig, reqSignal?: AbortSignal): PassthroughBodyGuard {
  const rawSec = config.claudeCode?.bodyStallSec;
  const stallSec = rawSec === 0
    ? 0
    : typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec > 0
      ? Math.max(1, rawSec)
      : DEFAULT_BODY_STALL_SEC;
  const rawBytes = config.claudeCode?.bodyMaxBytes;
  const maxBytes = rawBytes === 0
    ? 0
    : typeof rawBytes === "number" && Number.isFinite(rawBytes) && rawBytes > 0
      ? Math.floor(rawBytes)
      : DEFAULT_BODY_MAX_BYTES;
  return { stallMs: stallSec * 1000, maxBytes, ...(reqSignal ? { reqSignal } : {}) };
}

// Tap an Anthropic-vocabulary SSE stream for the request log (usage + terminal), bounding body
// occupancy: idle (silence-only, timed ONLY while a reader.read() is pending so downstream
// backpressure never counts as upstream inactivity) and a cumulative byte cap.
export function tapAnthropicSseForLog(
  upstream: ReadableStream<Uint8Array>,
  logCtx: RequestLogContext,
  finalize: (status: number, meta: PassthroughFinalizeMeta) => void,
  guard?: PassthroughBodyGuard,
  frames?: MessagesSseFrameContext,
  clientFilter?: MessagesSseErrorFilter,
): ReadableStream<Uint8Array> {
  const inspection = createMessagesSseInspection(logCtx);
  const { inspect, flushTail, recordUsage } = inspection;
  const encoder = new TextEncoder();
  const reader = upstream.getReader();
  let settled = false;
  let bodyBytes = 0;
  let tapController: ReadableStreamDefaultController<Uint8Array> | undefined;

  let deliveryFailed = false;
  const enqueue = (bytes: Uint8Array): number => {
    let count = 0;
    try {
      if (clientFilter) clientFilter.push(bytes, value => { tapController!.enqueue(value); count++; });
      else { tapController!.enqueue(bytes); count++; }
      return count;
    } catch (error) {
      deliveryFailed = clientFilter !== undefined;
      clientFilter?.dispose();
      throw error;
    }
  };
  const close = () => { clientFilter?.finish(value => tapController!.enqueue(value)); tapController!.close(); };
  const closeWithErrorFrame = (errType: string, message: string, origin: MessagesSseLocalOrigin) => {
    const payload = JSON.stringify({ type: "error", error: { type: errType, message } });
    try {
      // Leading blank line terminates any partial SSE block so the frame parses cleanly
      // (relaySseWithFailedTail policy, Anthropic wire shape).
      const bytes = encoder.encode(`\n\nevent: error\ndata: ${payload}\n\n`);
      frames?.register(bytes, { client: messagesSseLocalFrame(origin, message) });
      enqueue(bytes);
      close();
    } catch { /* client already torn down */ }
  };
  const failBody = (closeReason: "body_stall" | "body_overflow", errType: string, message: string) => {
    if (settled) return;
    settled = true;
    idle.cancel();
    detachAbort();
    const { terminalInTail } = flushTail();
    recordUsage();
    if (inspection.terminalSeen) {
      // The turn already ended (message_stop or an upstream error event): an upstream that then
      // idles or keeps sending did not cut it short. Same rule as the read-error branch,
      // including the restored blank line for a terminal found only in the tail.
      finalize(200, { closeReason: "terminal" });
      try {
        if (terminalInTail) enqueue(encoder.encode("\n\n"));
        close();
      } catch { /* client already torn down */ }
    } else {
      // A cut-short turn, logged as the Responses relay logs a stall-timeout incomplete
      // (httpStatusForRequestLogTerminal: only a max_output_tokens incomplete is a 200). A 200
      // row with no terminalStatus also lost its failure diagnostics in usage.jsonl.
      recordLocalFailureDetail(logCtx, message, closeReason === "body_stall"
        ? { code: "body_stall", value: guard?.stallMs ?? 0 } : { code: "body_overflow", value: guard?.maxBytes ?? 0 });
      finalize(502, { terminalStatus: "incomplete", closeReason });
      closeWithErrorFrame(errType, message, closeReason === "body_stall" ? "stall" : "cap");
    }
    reader.cancel(new DOMException(message, closeReason === "body_stall" ? "TimeoutError" : "QuotaExceededError")).catch(() => {});
  };
  const idle = idleDeadline(guard?.stallMs ?? 0, () => {
    failBody(
      "body_stall",
      "timeout_error",
      `anthropic passthrough body stalled: no upstream bytes for ${Math.round((guard?.stallMs ?? 0) / 1000)}s`,
    );
  });
  const rawActivity = guard?.rawActivity;
  // Deterministic client-cancel classification: Bun may surface a client abort as a
  // reader.read() rejection OR a resolved done (src/lib/abort.ts cancelBodyOnAbort
  // rationale), so the listener performs first-wins settlement itself instead of
  // relying on which shape the read takes.
  const onClientAbort = () => {
    if (settled) return;
    settled = true;
    idle.cancel();
    detachAbort();
    recordUsage();
    finalize(499, { closeReason: "client_cancel" });
    clientFilter?.dispose();
    try { tapController?.close(); } catch { /* downstream already torn down */ }
    reader.cancel(guard?.reqSignal?.reason).catch(() => {});
  };
  const detachAbort = (() => {
    const signal = guard?.reqSignal;
    if (!signal) return () => {};
    if (signal.aborted) {
      queueMicrotask(onClientAbort);
      return () => {};
    }
    signal.addEventListener("abort", onClientAbort, { once: true });
    return () => signal.removeEventListener("abort", onClientAbort);
  })();

  const finishRead = () => {
    // Bun can resolve a cancelled read as done before the abort listener runs: a client
    // that left is a cancel, not a cut upstream.
    if (guard?.reqSignal?.aborted) {
      onClientAbort();
      return;
    }
    settled = true;
    idle.cancel();
    detachAbort();
    const { terminalInTail, tailClean } = flushTail();
    recordUsage();
    const failure = inspection.terminalSeen
      ? null
      : inspection.lastDeliveredStop === "error"
        ? 'upstream ended the turn with stop_reason "error"'
        : !tailClean
          ? "anthropic passthrough upstream stream ended before message_stop"
          : inspection.lastDeliveredStop !== null || guard?.eofTolerant === true
            ? null
            : "anthropic passthrough upstream stream ended before message_stop";
    if (failure === null) {
      finalize(200, { closeReason: "terminal" });
      if (terminalInTail) enqueue(encoder.encode("\n\n"));
      close();
      return;
    }
    // A body that stopped short is a failed turn, logged and surfaced like a mid-stream
    // reset (below), so the client never reads a partial answer as a finished message.
    logCtx.transportPhase = "mid_stream";
    logCtx.terminalSource = "synthetic";
    recordLocalFailureDetail(logCtx, failure, { code: inspection.lastDeliveredStop === "error" ? "stream_error_stop" : "stream_ended_early" });
    if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
    finalize(502, { terminalStatus: "failed", closeReason: "terminal" });
    closeWithErrorFrame("api_error", failure, inspection.lastDeliveredStop === "error" ? "stop-error" : "eof");
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      tapController = controller;
    },
    async pull(controller) {
      if (settled) return;
      try {
        for (;;) {
          idle.reset();
          if (rawActivity) rawActivity.refresh = idle.reset;
          const { done, value } = await reader.read();
          if (rawActivity) rawActivity.refresh = undefined;
          idle.pause();
          if (settled) return; // stall/overflow/abort won the race while we awaited
          if (done) return finishRead();
          if (value.byteLength > 0) {
            bodyBytes += value.byteLength;
            if (guard && guard.maxBytes > 0 && bodyBytes > guard.maxBytes) {
              failBody(
                "body_overflow",
                "api_error",
                `anthropic passthrough body exceeded ${guard.maxBytes} bytes`,
              );
              return;
            }
          }
          inspect(value);
          if (enqueue(value) > 0) return;
        }
      } catch (err) {
        if (rawActivity) rawActivity.refresh = undefined;
        if (settled) return;
        // Bun can settle a fetch body read before it dispatches the abort listeners
        // (consumeForInspection in relay.ts): read the signal itself before calling this
        // rejection an upstream failure.
        if (guard?.reqSignal?.aborted) {
          onClientAbort();
          return;
        }
        settled = true;
        idle.cancel();
        detachAbort();
        const { terminalInTail } = flushTail();
        recordUsage();
        if (isTranslatorBudgetExceededError(err)) {
          // A local cap, not an upstream failure: the non-streaming native Messages fold
          // maps this error to a 413 itself, so it still errors the stream.
          finalize(200, { closeReason: "terminal" });
          clientFilter?.dispose();
          try { controller.error(err); } catch { /* torn down */ }
          return;
        }
        if (inspection.terminalSeen) {
          // Only the transport trailer was lost; the client already has the turn's terminal.
          // The Responses relay likewise reports a read error only without a seen terminal.
          finalize(200, { closeReason: "terminal" });
          try {
            // An SSE parser drops an event that EOF cuts off before its blank line, so restore
            // the delimiter when the terminal was only found in that unterminated tail.
            if (deliveryFailed) controller.error(err);
            else {
              if (terminalInTail) enqueue(encoder.encode("\n\n"));
              close();
            }
          } catch { /* torn down */ }
          reader.cancel(err).catch(() => {});
          return;
        }
        // A reset after the 200 needs an error frame so the client can distinguish it from a complete turn.
        const message = redactSecretString(`anthropic passthrough upstream stream failed: ${err instanceof Error ? err.message : String(err)}`);
        logCtx.transportPhase = "mid_stream";
        logCtx.terminalSource = "synthetic";
        // The runtime error text stays internal; the row keeps the fixed sentence only.
        recordLocalFailureDetail(logCtx, "anthropic passthrough upstream stream failed", { code: "stream_failed" });
        logCtx.upstreamError = message.slice(0, 500);
        if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
        finalize(502, { terminalStatus: "failed", closeReason: "terminal" });
        if (deliveryFailed) { clientFilter?.dispose(); try { controller.error(err); } catch { /* torn down */ } }
        else closeWithErrorFrame("api_error", message, "read");
        reader.cancel(err).catch(() => {});
      }
    },
    cancel(reason) {
      clientFilter?.dispose();
      if (!settled) {
        settled = true;
        idle.cancel();
        detachAbort();
        recordUsage();
        finalize(499, { closeReason: "client_cancel" });
      }
      reader.cancel(reason).catch(() => {});
    },
  });
}
