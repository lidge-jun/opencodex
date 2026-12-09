/**
 * One Cursor turn's inbound stream pipeline, split out of the live transport so each turn owns its
 * own listeners, Connect backlog, decompression, frame work and terminal settler (#8986).
 *
 * The transport dials and writes the run request; `attachCursorStreamPipeline` attaches everything that
 * reads the response for one binding (event state, push, fail, finish, abort signal). `detach()`
 * removes all of it without settling, so a held run can hand the same HTTP/2 stream to a later
 * request's pipeline without any closure from the earlier turn still reaching it.
 */
import type http2 from "node:http2";
import { fromBinary } from "@bufbuild/protobuf";
import { CONNECT_FLAG_END_STREAM, CONNECT_FRAME_HEADER_BYTES, ConnectFrameError, consumeConnectFrames } from "./framing";
import { connectFrameDecompressionLimit, connectFrameEncoding, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES, decompressConnectFramePayload } from "./connect-decompress";
import { CursorFrameWork } from "./frame-work";
import {
  CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES,
  CURSOR_MAX_PENDING_FRAMES,
  CURSOR_TRANSPORT_MAX_BUFFERED_BYTES,
  TranslatorBudgetExceededError,
} from "../../lib/translator-budget";
import { createCursorProtobufEventState, finalizeTurnEvents, hasBufferedTextToolCalls } from "./protobuf-events";
import { AgentServerMessageSchema, type AgentServerMessage } from "./gen/agent_pb";
import { debugProviderDiagnostic } from "../../lib/debug";
import { classifyCursorError, safeCursorErrorMessage } from "./cursor-errors";
import { formatCursorConnectErrorObject, formatCursorGrpcTrailerError } from "./error-details";
import { CursorHttp1BidiConnection } from "./http1-bidi";
import type { CursorServerMessage } from "./types";
import type { OcxProviderConfig } from "../../types";
import type { LiveCursorTransport } from "./live-transport";

export interface CursorStreamBinding {
  state: ReturnType<typeof createCursorProtobufEventState>;
  push: (message: CursorServerMessage) => void;
  fail: (error: Error) => void;
  finish: () => void;
  signal?: AbortSignal;
  /**
   * A parked held run's reader: decoded messages go here instead of the turn mapper, and the
   * pipeline arms no first-frame timer, no stream-health watchdog and no abort listener.
   */
  onMessage?: (message: AgentServerMessage) => Promise<void>;
  /** Ends the request's generator when its run is parked, without the finish closure's releases. */
  parkComplete?: () => void;
}

export interface CursorStreamIo {
  useHttp1: boolean;
  baseUrl: string;
  requestId: string;
  session?: http2.ClientHttp2Session;
  stream?: http2.ClientHttp2Stream;
}

export interface CursorStreamPipeline {
  /** The request signal was already aborted when the pipeline attached; nothing may be written. */
  aborted: boolean;
  detach: () => void;
}

export const CURSOR_CLIENT_VERSION = "cli-2026.07.08-0c04a8a";
export const CURSOR_FIRST_FRAME_TIMEOUT_MS = 30_000;
export const CURSOR_TIMEOUT_DESTROY_GRACE_MS = 1_000;

/**
 * Single-shot terminal settlement for one Cursor turn: whichever of fail/finish wins first owns
 * the terminal; later calls are no-ops. Prevents double-terminal mutation when multiple sources
 * race (stream error + session error, end + late session error, timeout + destroy error).
 * Exported for direct unit testing — the callbacks are otherwise private to run()/open().
 */
export function createTerminalSettler(hooks: {
  fail: (error: Error) => void;
  finish: () => void;
  clearTimer: () => void;
}): { settleFail: (error: Error) => void; settleFinish: () => void; settled: () => boolean } {
  let settled = false;
  return {
    settleFail(error) {
      if (settled) return;
      settled = true;
      hooks.clearTimer();
      hooks.fail(error);
    },
    settleFinish() {
      if (settled) return;
      settled = true;
      hooks.clearTimer();
      hooks.finish();
    },
    settled: () => settled,
  };
}

/**
 * Arm the post-close destroy fallback for a timed-out turn: close() waits for in-flight frames,
 * but a dead socket can ignore it, leaving a stalled TLS session past the timeout. Exported for
 * unit testing with fakes. The timer is unref'd so it never holds the process open.
 */
export function armTimeoutDestroyFallback(
  stream: { destroyed: boolean; destroy: () => void },
  session: { destroyed: boolean; destroy: () => void },
  graceMs: number,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    try { if (!stream.destroyed) stream.destroy(); } catch { /* gone */ }
    try { if (!session.destroyed) session.destroy(); } catch { /* gone */ }
  }, graceMs);
  timer.unref?.();
  return timer;
}

/**
 * Classify a Connect end-stream (trailer) frame. Cursor terminates EVERY stream with this
 * frame; success is signalled by the ABSENCE of an `error` field (typically `{}`), not by the
 * absence of the frame. Returns null on success, an Error only on a real Connect error.
 * Mirrors jawcode `parseConnectEndStream` (see devlog 350.98). Exported for unit testing.
 */
export function parseConnectEndStreamError(payload: Uint8Array): Error | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (parsed?.error) {
      return formatCursorConnectErrorObject(parsed.error);
    }
    return null;
  } catch {
    return new Error("Cursor Connect end-stream error");
  }
}

/**
 * Re-check the drain guard at grace-timer fire time and finalize turn 1 only if still drained. A
 * sibling client tool call announced after the timer was armed reopens `openToolCalls`, so this
 * returns `[]` (the pending finalize is revoked); a later drain re-arms it. Pure for unit testing.
 */
export function finalizeAfterDrain(state: ReturnType<typeof createCursorProtobufEventState>): CursorServerMessage[] {
  if (state.terminated) return [];
  if (state.openToolCalls.size > 0) return [];
  return finalizeTurnEvents(state);
}

/** Redact a Cursor error message for diagnostic output. Cursor error strings can carry raw
 * credential key=value pairs beyond what redactSecretString covers; safeCursorErrorMessage
 * already applies the full sanitizer plus the classified prefix, so reuse it verbatim. */
export function redactCursorForLog(message: string): string {
  return safeCursorErrorMessage(message).slice(0, 300);
}

/** Extract the Connect end-stream `error.code` from the raw trailer frame payload without
 * surfacing the (potentially secret-bearing) message — used for `[ocx:cursor:connect-end-stream]`
 * diagnostics. Returns undefined when the payload is not the expected Connect error shape. */
export function cursorConnectErrorCode(payload: Uint8Array): string | undefined {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as { error?: { code?: string } };
    return parsed?.error?.code;
  } catch {
    return undefined;
  }
}
export function attachCursorStreamPipeline(
  host: LiveCursorTransport,
  io: CursorStreamIo,
  binding: CursorStreamBinding,
): CursorStreamPipeline {
    const { state, push, fail, finish, signal } = binding;
    const { useHttp1, baseUrl, requestId, session, stream } = io;
    const frameAbort = new AbortController();
    host.frameAbort = frameAbort;
    const listeners: Array<() => void> = [];
    const on = (emitter: NodeJS.EventEmitter, event: string, listener: Parameters<NodeJS.EventEmitter["on"]>[1]): void => {
      emitter.on(event, listener);
      listeners.push(() => { emitter.removeListener(event, listener); });
    };
    // Single-shot terminal owner for this turn (createTerminalSettler): stream error, session
    // error, trailers, end, abort, and the first-frame timeout all race into it, and only the
    // first wins. The first-frame timer is cleared by any settlement so it can never leak.
    let contentEncoding: string | undefined;
    let detachAbortListener: (() => void) | undefined;
    const settler = createTerminalSettler({
      fail: error => {
        fail(error);
        host.http1Connection?.close();
      },
      finish,
      clearTimer: () => {
        frameAbort.abort();
        if (host.frameAbort === frameAbort) {
          host.afterReceivedFrames = undefined;
          host.finishSuspendedRun = undefined;
        }
        detachAbortListener?.();
        detachAbortListener = undefined;
        void host.startShellCleanup();
        host.clearFirstFrameTimer();
        host.clearStreamHealthTimer();
      },
    });
    const failAndClear = (error: Error) => {
      releaseBacklogLease();
      if (host.expectedClose) {
        // We already emitted a terminal `done` and cancelled the run (client-tool suspension). The
        // RST_STREAM CANCEL surfaces here as a stream error/abort; it is expected, not a failure.
        debugProviderDiagnostic("cursor", "stream-cancel-expected", {
          code: (error as { code?: unknown }).code,
          message: redactCursorForLog(error.message),
          framesReceived: host.framesReceived,
          elapsedMs: Date.now() - host.turnStartedAt,
        });
        settler.settleFinish();
        return;
      }
      settler.settleFail(error);
    };
    // Session-level errors (TLS/socket/GOAWAY) do not always propagate to the stream listener;
    // without this handler they could bypass orderly failure reporting entirely.
    const onSessionError = (err: unknown) => {
      const realErr = err instanceof Error ? err : new Error(String(err));
      debugProviderDiagnostic("cursor", "session-error", {
        code: String((realErr as { code?: unknown }).code ?? ""),
        message: redactCursorForLog(realErr.message),
        elapsedMs: Date.now() - host.turnStartedAt,
      });
      failAndClear(realErr);
    };
    if (!binding.onMessage) host.firstFrameTimer = setTimeout(() => {
      host.firstFrameTimer = undefined;
      debugProviderDiagnostic("cursor", "first-frame-timeout", { timeoutMs: host.input.firstFrameTimeoutMs ?? CURSOR_FIRST_FRAME_TIMEOUT_MS });
      try { stream?.close(); } catch { /* already closing */ }
      try { session?.close(); } catch { /* already closing */ }
      host.http1Connection?.close();
      if (stream && session) {
        // close() waits for in-flight frames; a dead socket can ignore it — force-destroy shortly
        // after so a stalled TLS session cannot linger past the timeout.
        armTimeoutDestroyFallback(stream, session, host.input.timeoutDestroyGraceMs ?? CURSOR_TIMEOUT_DESTROY_GRACE_MS);
      }
      releaseBacklogLease();
      settler.settleFail(new Error("Cursor transport timed out before first response"));
    }, host.input.firstFrameTimeoutMs ?? CURSOR_FIRST_FRAME_TIMEOUT_MS);

    // Raw Connect backlog with a parse cursor: appends copy only the incoming
    // chunk (amortized capacity growth), the consumed prefix is reclaimed
    // lazily, and the RAW used length (headers included) is what the 32 MiB
    // transport cap bounds — payload-only accounting let tiny-frame/header
    // floods slip through.
    let backlog = new Uint8Array();
    let backlogStart = 0;
    let backlogEnd = 0;
    let decompressedTurnBytes = 0;
    const BACKLOG_COMPACT_MIN_SAVINGS = 64 * 1024;
    const appendBacklog = (chunk: Uint8Array): void => {
      const used = backlogEnd - backlogStart;
      let start = backlogStart;
      let end = backlogEnd;
      // Reclaim the consumed prefix when it is large or needed for capacity.
      if (start > 0 && (start >= BACKLOG_COMPACT_MIN_SAVINGS || end + chunk.byteLength > backlog.byteLength)) {
        backlog = backlog.slice(start, end);
        start = 0;
        end = used;
      }
      if (end + chunk.byteLength > backlog.byteLength) {
        const capacity = Math.max(8192, backlog.byteLength * 2, end + chunk.byteLength);
        const next = new Uint8Array(Math.min(CURSOR_TRANSPORT_MAX_BUFFERED_BYTES, capacity));
        next.set(backlog.subarray(start, end), 0);
        backlog = next;
      }
      backlog.set(chunk, end);
      backlogStart = start;
      backlogEnd = end + chunk.byteLength;
    };
    const frameWork = new CursorFrameWork(err => failAndClear(err instanceof Error ? err : new Error(String(err))));
    // Idempotent terminal owner for the backlog lease: every settle/close path
    // must leave the raw charge at zero instead of relying on budget disposal.
    let backlogLeaseReleased = false;
    const releaseBacklogLease = () => {
      if (backlogLeaseReleased) return;
      backlogLeaseReleased = true;
      const leftover = backlogEnd - backlogStart;
      if (leftover > 0) host.releaseTransportBytes(leftover);
      backlog = new Uint8Array();
      backlogStart = 0;
      backlogEnd = 0;
    };
    // Tool suspension already emitted its terminal event. A failed HTTP/1 body may
    // suppress later close callbacks, so finish here without waiting for transport EOF.
    host.finishSuspendedRun = () => {
      releaseBacklogLease();
      settler.settleFinish();
    };
    const dispatchFrame = async (flags: number, framePayload: Uint8Array) => {
      host.framesReceived++;
      if ((flags & CONNECT_FLAG_END_STREAM) === CONNECT_FLAG_END_STREAM) {
        const endError = parseConnectEndStreamError(framePayload);
        debugProviderDiagnostic("cursor", "connect-end-stream", endError ? {
          code: cursorConnectErrorCode(framePayload),
          message: redactCursorForLog(endError.message),
          classified: classifyCursorError(endError.message),
          framesReceived: host.framesReceived,
          elapsedMs: Date.now() - host.turnStartedAt,
        } : { framesReceived: host.framesReceived, elapsedMs: Date.now() - host.turnStartedAt });
        if (endError) {
          failAndClear(endError);
          return;
        }
        // Connect's clean END_STREAM envelope is the protocol terminal. Cursor's RunSSE body can
        // remain open after this frame (or close through an AbortError), so waiting for HTTP EOF
        // strands an otherwise completed turn until the outer bridge stall watchdog fires.
        //
        // Earlier frames in this serialized frameWork chain have already run. Preserve their real
        // turnEnded terminal when present; otherwise finalize the clean protocol end once so open
        // tool calls still fail closed, a text-only turn receives its normal done event, and a
        // drained client-tool turn does not lose the pending terminal when protocol cleanup clears
        // its grace timer.
        const hasPendingClientToolFinalization = host.pendingFinalize !== undefined;
        if (
          !host.expectedClose
          && !state.terminated
          && !host.emittedTerminal
          && (
            state.openToolCalls.size > 0
            || host.sawAssistantText
            || hasPendingClientToolFinalization
            || hasBufferedTextToolCalls(state)
          )
        ) {
          const terminal = hasPendingClientToolFinalization && state.openToolCalls.size === 0
            ? finalizeAfterDrain(state)
            : finalizeTurnEvents(state);
          for (const event of terminal) push(event);
        }
        host.markProtocolComplete();
        releaseBacklogLease();
        settler.settleFinish();
        return;
      }
      const decoded = fromBinary(AgentServerMessageSchema, framePayload);
      // T04: every decoded frame refreshes the silence clock; only non-liveness frames
      // refresh the progress clock. First decoded frame arms the watchdog (the first-frame
      // timer owned everything before this point).
      const decodedUpdate = decoded.message.case === "interactionUpdate" ? decoded.message.value.message?.case : undefined;
      const livenessOnly = decodedUpdate === "heartbeat" || decoded.message.case === "conversationCheckpointUpdate";
      if (!binding.onMessage && !host.streamHealthFail) {
        const now = host.streamHealthClock.now();
        host.lastInboundFrameAt = now;
        host.lastMeaningfulFrameAt = now;
        host.streamHealthFail = failAndClear;
      }
      if (binding.onMessage) {
        await binding.onMessage(decoded);
        return;
      }
      host.noteInboundFrame(livenessOnly);
      await host.handleServerMessage(decoded, state, push);
    };
    const handleFrame = async (frame: ReturnType<typeof consumeConnectFrames>["frames"][number], encoding?: string) => {
      if (encoding === undefined || encoding === "identity") {
        if (frameAbort.signal.aborted) return;
        const payload = encoding === undefined ? frame.payload
          : await decompressConnectFramePayload(frame.payload, encoding, connectFrameDecompressionLimit(frame.payload.byteLength,
            CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES - decompressedTurnBytes), frameAbort.signal);
        if (!frameAbort.signal.aborted) {
          if (encoding === "identity") decompressedTurnBytes += payload.byteLength;
          await dispatchFrame(frame.flags, payload);
        }
        return;
      }
      let payload: Uint8Array;
      try {
        if (frameAbort.signal.aborted) return;
        const frameCeiling = connectFrameDecompressionLimit(frame.payload.byteLength,
          CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES - decompressedTurnBytes);
        const ceiling = Math.min(frameCeiling, host.translatorBudget.availableTurnBytes(),
          CURSOR_TRANSPORT_MAX_BUFFERED_BYTES - host.transportBufferedBytes);
        // Reserve before starting the asynchronous codec. Its native minimum output allowance is one byte.
        const transportAllowance = host.transportBufferedBytes + ceiling;
        if (ceiling < 1) throw new TranslatorBudgetExceededError("cursor_transport", transportAllowance);
        host.reserveTransportBytes(ceiling);
        const bidi = host.http1Connection;
        bidi?.setDecodeReservation(ceiling);
        try {
          payload = await decompressConnectFramePayload(frame.payload, encoding, ceiling, frameAbort.signal);
        } catch (error) {
          if (ceiling < frameCeiling && error instanceof ConnectFrameError && error.code === "payload_too_large") {
            throw new TranslatorBudgetExceededError("cursor_transport", transportAllowance);
          }
          throw error;
        } finally { host.releaseTransportBytes(ceiling); }
        // Replace the ceiling with actual retained output in the same synchronous turn.
        if (frameAbort.signal.aborted) return;
        // CPU allowance is cumulative even when decoded buffers are released after mapping.
        decompressedTurnBytes += payload.byteLength;
        host.reserveTransportBytes(payload.byteLength);
        bidi?.setDecodeReservation(0);
      } finally {
        host.pendingCompressedDecodes--;
      }
      try {
        // A slow native handler must not keep the decoder-only pause after output admission.
        host.updateTransportFlowControl();
        if (!frameAbort.signal.aborted) await dispatchFrame(frame.flags, payload);
      } finally {
        host.releaseTransportBytes(payload.byteLength);
      }
    };
    const drainPendingFrames = () => {
      if (frameAbort.signal.aborted) return;
      const availableSlots = CURSOR_MAX_PENDING_FRAMES - host.pendingTransportFrames;
      const used = backlogEnd - backlogStart;
      if (availableSlots <= 0 || used === 0) {
        host.transportBacklogPartialOnly = used === 0;
        if (used === 0) frameWork.noCompleteFrameRemaining();
        host.updateTransportFlowControl();
        return;
      }
      // Cursor decode, zero-copy: frame payloads are views into the backlog, so
      // the charge TRANSFERS — only consumed header bytes leave the counter
      // (payload bytes stay charged and are released when each frame's work
      // finishes). An exact 16 MiB payload therefore peaks at 16 MiB + 5, not
      // at double its size.
      const decoded = consumeConnectFrames(
        backlog.subarray(backlogStart, backlogEnd),
        CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES,
        availableSlots,
      );
      host.transportBacklogPartialOnly = decoded.frames.length < availableSlots;
      if (decoded.frames.length > 0) {
        backlogStart += decoded.consumedBytes;
        host.releaseTransportBytes(decoded.consumedBytes - decoded.frames.reduce((n, frame) => n + frame.payload.byteLength, 0));
      }
      for (const frame of decoded.frames) {
        host.pendingTransportFrames += 1;
        // Stop the next socket/read-loop chunk before it can spend the serial decoder's headroom.
        // A partial frame has no entry here, so its remaining bytes can still arrive.
        const encoding = frame.compressed ? connectFrameEncoding(frame.payload, contentEncoding) : undefined;
        if (encoding !== undefined && encoding !== "identity") host.pendingCompressedDecodes++;
        host.updateTransportFlowControl();
        frameWork.frame(CONNECT_FRAME_HEADER_BYTES + frame.payload.byteLength, async () => {
          try { await handleFrame(frame, encoding); }
          catch (err) { failAndClear(err instanceof Error ? err : new Error(String(err))); }
          finally {
            host.releaseTransportBytes(frame.payload.byteLength);
            host.pendingTransportFrames = Math.max(0, host.pendingTransportFrames - 1);
            host.updateTransportFlowControl();
            drainPendingFrames();
          }
        });
      }
      if (decoded.frames.length < availableSlots) frameWork.noCompleteFrameRemaining();
    };
    const afterReceivedFrames = (run: () => void) => {
      if (frameAbort.signal.aborted) return;
      frameWork.afterReceived(backlogEnd - backlogStart, () => { if (!frameAbort.signal.aborted) run(); });
      drainPendingFrames();
    };
    host.afterReceivedFrames = afterReceivedFrames;
    const onData = (chunk: string | Uint8Array) => {
      host.clearFirstFrameTimer();
      // Once the turn has settled, late network bytes must never be charged —
      // the backlog lease is already released and nobody would own these.
      if (settler.settled() || frameAbort.signal.aborted) return;
      if (!host.firstFrameLogged) {
        host.firstFrameLogged = true;
        host.firstFrameAt = Date.now();
        debugProviderDiagnostic("cursor", "first-frame", { latencyMs: host.firstFrameAt - host.turnStartedAt });
      }
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      let charged = false;
      let appended = false;
      try {
        // RAW chunk bytes (headers included) join the backlog charge; consumed
        // bytes leave it at drain. No whole-backlog replacement copy anymore.
        host.reserveTransportBytes(bytes.byteLength);
        charged = true;
        appendBacklog(bytes);
        appended = true;
        drainPendingFrames();
      } catch (err) {
        // Release ONLY when the reservation succeeded but the append never
        // happened. A failed reservation charged nothing — releasing here
        // would debit unrelated existing ownership; an appended chunk is owned
        // by the terminal backlog cleanup.
        if (charged && !appended) host.releaseTransportBytes(bytes.byteLength);
        failAndClear(err instanceof Error ? err : new Error(String(err)));
      }
    };
    const onTrailers = (trailers: http2.IncomingHttpHeaders) => {
      const status = trailers["grpc-status"];
      if (status !== undefined) debugProviderDiagnostic("cursor", "trailers", { grpcStatus: String(status) });
      if (status && status !== "0") {
        // HTTP/2 trailers follow DATA on this stream, including complete frames still decoding.
        const error = formatCursorGrpcTrailerError(status, trailers["grpc-message"]);
        afterReceivedFrames(() => failAndClear(error));
      }
    };
    const onStreamError = (err: unknown) => {
      const realErr = err instanceof Error ? err : new Error(String(err));
      if (host.expectedClose) {
        failAndClear(realErr);
        return;
      }
      const code = (realErr as { code?: unknown }).code;
      const errno = (realErr as { errno?: unknown }).errno;
      debugProviderDiagnostic("cursor", "stream-error", {
        code: typeof code === "string" || typeof code === "number" ? String(code) : undefined,
        errno: typeof errno === "string" || typeof errno === "number" ? String(errno) : undefined,
        name: realErr.name,
        message: redactCursorForLog(realErr.message),
        committed: host.committed,
        framesReceived: host.framesReceived,
        elapsedMs: Date.now() - host.turnStartedAt,
      });
      // A body-read/stream error follows bytes already received, including a compressed
      // END_STREAM whose verdict is still decoding. Release native work before draining;
      // caller aborts and fatal session errors retain their immediate settlement paths.
      void host.startShellCleanup();
      afterReceivedFrames(() => failAndClear(realErr));
    };
    const onStreamEnd = () => {
      // Native frameWork can be awaiting a shell; cancel before waiting for it to drain.
      void host.startShellCleanup();
      host.clearFirstFrameTimer();
      debugProviderDiagnostic("cursor", "stream-end", {
        committed: host.committed,
        framesReceived: host.framesReceived,
        expectedClose: host.expectedClose,
        elapsedMs: Date.now() - host.turnStartedAt,
      });
      // Settle only after queued frame work drains to quiescence (the chain can
      // extend itself while draining), then classify the terminal state:
      // a trailing incomplete frame is a typed failure, and a zero-frame,
      // zero-byte end without an expected close stays the existing unexpected
      // EOF — both beat the old silent success.
      void (async () => {
        let previous: Promise<void>;
        do {
          previous = frameWork.current;
          await previous;
        } while (previous !== frameWork.current);
      })().then(() => {
        if (settler.settled()) return;
        const leftover = backlogEnd - backlogStart;
        if (leftover > 0 && !host.expectedClose) {
          releaseBacklogLease();
          settler.settleFail(new ConnectFrameError(
            "frame_incomplete",
            `Cursor Connect stream ended with ${leftover} unconsumed bytes (incomplete frame)`,
          ));
          return;
        }
        if (host.framesReceived === 0 && !host.expectedClose) {
          releaseBacklogLease();
          settler.settleFail(new Error("Cursor stream ended before any response frame (unexpected EOF)"));
          return;
        }
        // `emittedTerminal` joins dev's two conditions so EOF finalization cannot append a
        // second terminal after a mapper error already failed the turn (integration 010).
        if (state.terminated || host.expectedClose || host.emittedTerminal) {
          releaseBacklogLease();
          settler.settleFinish();
          return;
        }
        // Open tools fail-closed as a truncation *event* (finalizeTurnEvents), not a thrown
        // transport error. settleFail here would hide that typed message as adapter_eof.
        if (state.openToolCalls.size > 0) {
          for (const event of finalizeTurnEvents(state)) push(event);
          releaseBacklogLease();
          settler.settleFinish();
          return;
        }
        if (host.framesReceived > 0 && (host.sawAssistantText || hasBufferedTextToolCalls(state))) {
          for (const event of finalizeTurnEvents(state)) push(event);
          releaseBacklogLease();
          settler.settleFinish();
          return;
        }
        releaseBacklogLease();
        settler.settleFinish();
      }).catch((err) => {
        failAndClear(err instanceof Error ? err : new Error(String(err)));
      });
    };

    if (useHttp1) {
      const providerFetch = host.input.fetch
        ?? (host.input.provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
      host.http1Connection = new CursorHttp1BidiConnection({
        baseUrl,
        token: host.token,
        clientVersion: CURSOR_CLIENT_VERSION,
        sessionId: host.sessionId,
        requestId,
        translatorBudget: host.translatorBudget,
        onRunDispatch: host.input.onRunDispatch,
        callbacks: {
          onCommitted: () => {
            host.committed = true;
            debugProviderDiagnostic("cursor", "connected", {
              transport: "http1.1",
              connectMs: Date.now() - host.turnStartedAt,
            });
          },
          onResponseHeaders: (headers) => {
            contentEncoding = headers.get("connect-content-encoding") ?? undefined;
          },
          onData,
          onEnd: onStreamEnd,
          onError: failAndClear,
          onReceiveError: onStreamError,
        },
        ...(providerFetch ? { fetch: providerFetch } : {}),
      });
      host.http1Connection.start();
    } else {
      on(session!, "error", onSessionError);
      on(session!, "goaway", (errorCode: number, lastStreamID: number) => {
        const streamId = stream?.id;
        if (errorCode === 0 && streamId !== undefined && streamId <= lastStreamID) return;
        failAndClear(new Error(`Cursor HTTP/2 session received GOAWAY (code ${errorCode}, lastStreamID ${lastStreamID})`));
      });
      on(stream!, "response", (headers: http2.IncomingHttpHeaders & http2.IncomingHttpStatusHeader) => {
        const enc = headers["connect-content-encoding"];
        contentEncoding = Array.isArray(enc) ? enc[0] : enc;
      });
      on(stream!, "data", onData);
      on(stream!, "trailers", onTrailers);
      on(stream!, "error", onStreamError);
      on(stream!, "end", onStreamEnd);
      on(stream!, "close", () => { void host.startShellCleanup(); });
    }

    // Remove everything this pipeline attached without settling it: a parked or replaced turn must not
    // finish or fail through listeners, timers or latches that still point at it.
    const detach = (): void => {
      for (const off of listeners.splice(0)) off();
      detachAbortListener?.();
      detachAbortListener = undefined;
      host.clearFirstFrameTimer();
      if (host.streamHealthFail === failAndClear) host.clearStreamHealthTimer();
      frameAbort.abort();
      if (host.frameAbort === frameAbort) {
        host.afterReceivedFrames = undefined;
        host.finishSuspendedRun = undefined;
      }
      releaseBacklogLease();
    };
    const onAbort = () => {
      host.close();
      failAndClear(new Error("Cursor request was aborted"));
    };
    if (signal && !binding.onMessage) {
      signal.addEventListener("abort", onAbort, { once: true });
      detachAbortListener = () => signal.removeEventListener("abort", onAbort);
    }
    // Close the race between the preflight above and listener installation. No request payload is
    // written until after this check.
    if (signal?.aborted) {
      host.close();
      failAndClear(signal.reason instanceof Error ? signal.reason : new Error("Cursor request was aborted"));
      return { aborted: true, detach };
    }
    return { aborted: false, detach };

}
