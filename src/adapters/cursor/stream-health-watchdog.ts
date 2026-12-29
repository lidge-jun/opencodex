/** T04 inbound stream-health watchdog, T03 turnEnded close grace, and transport flow-control hysteresis. */
import { debugProviderDiagnostic } from "../../lib/debug";
import {
  CURSOR_MAX_PENDING_FRAMES,
  CURSOR_PENDING_FRAMES_RESUME,
  CURSOR_TRANSPORT_MAX_BUFFERED_BYTES,
  CURSOR_TRANSPORT_RESUME_BYTES,
  TranslatorBudgetExceededError,
} from "../../lib/translator-budget";
import type { CursorStreamHealthClock, CursorStreamHost } from "./transport";

/** T04: fail after first frame if no decoded inbound frame arrives for this long. */
export const CURSOR_STREAM_SILENCE_FAIL_MS = 30_000;
/** T04: fail if only liveness frames (heartbeat/checkpoint) arrive for this long. */
export const CURSOR_STREAM_HEARTBEAT_ONLY_FAIL_MS = 90_000;
/** T03: close our side after turnEnded so a held-open socket cannot hit the bridge stall watchdog. */
export const TURN_ENDED_CLOSE_GRACE_MS = 500;

/** The production T04 clock. */
export const REAL_STREAM_HEALTH_CLOCK: CursorStreamHealthClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: timer => clearTimeout(timer),
};

export function armCursorStreamHealthTimer(
  host: CursorStreamHost,
  fail: (error: Error) => void,
  currentTimer: ReturnType<typeof setTimeout> | undefined,
  setTimer: (timer: ReturnType<typeof setTimeout> | undefined) => void,
): void {
  if (currentTimer) host.streamHealthClock.clearTimeout(currentTimer);
  setTimer(undefined);
  if (host.expectedClose) return;
  host.streamHealthFail = fail;
  const silenceMs = host.input.streamSilenceFailMs ?? CURSOR_STREAM_SILENCE_FAIL_MS;
  const heartbeatOnlyMs = host.input.streamHeartbeatOnlyFailMs ?? CURSOR_STREAM_HEARTBEAT_ONLY_FAIL_MS;
  const now = host.streamHealthClock.now();
  const deadline = Math.min(
    host.lastInboundFrameAt + silenceMs,
    host.lastMeaningfulFrameAt + heartbeatOnlyMs,
  );
  const timer = host.streamHealthClock.setTimeout(() => {
    setTimer(undefined);
    const failFn = host.streamHealthFail;
    if (!failFn || host.expectedClose) return;
    const stalledFor = host.streamHealthClock.now() - host.lastInboundFrameAt;
    const meaningfulStalledFor = host.streamHealthClock.now() - host.lastMeaningfulFrameAt;
    if (stalledFor < silenceMs && meaningfulStalledFor < heartbeatOnlyMs) {
      armCursorStreamHealthTimer(host, failFn, undefined, setTimer);
      return;
    }
    const heartbeatOnly = stalledFor < silenceMs;
    debugProviderDiagnostic("cursor", "stream-health-timeout", {
      stalledMs: stalledFor,
      meaningfulStalledMs: meaningfulStalledFor,
      heartbeatOnly,
      framesReceived: host.framesReceived,
      elapsedMs: Date.now() - host.turnStartedAt,
    });
    const reason = heartbeatOnly
      ? `Cursor stream stalled: heartbeat-only traffic for ${Math.round(meaningfulStalledFor / 1000)}s without turn progress`
      : `Cursor stream stalled: no inbound frames for ${Math.round(stalledFor / 1000)}s before turnEnded`;
    failFn(new Error(reason));
    try { host.stream?.close(); } catch { host.stream?.destroy(); }
    host.session?.close();
    host.http1Connection?.close();
  }, Math.max(0, deadline - now));
  setTimer(timer);
}

/** T03: close our side of the transport shortly after `turnEnded`, disarming T04 immediately. */
export function scheduleCursorTurnEndedClose(
  host: CursorStreamHost,
  clearTimerRef: () => void,
): ReturnType<typeof setTimeout> {
  host.clearStreamHealthTimer();
  return setTimeout(() => {
    clearTimerRef();
    if (host.expectedClose) return;
    debugProviderDiagnostic("cursor", "turn-ended-close", {
      committed: host.committed,
      framesReceived: host.framesReceived,
    });
    host.expectedClose = true;
    host.clearFirstFrameTimer();
    host.clearStreamHealthTimer();
    if (host.heartbeat) clearInterval(host.heartbeat);
    if (host.http1Connection) {
      host.http1Connection.close();
    } else {
      try { host.stream?.close(); } catch { host.stream?.destroy(); }
    }
  }, TURN_ENDED_CLOSE_GRACE_MS);
}

export function reserveCursorTransportBytes(host: CursorStreamHost, bytes: number): void {
  if (host.transportBufferedBytes + bytes > CURSOR_TRANSPORT_MAX_BUFFERED_BYTES) {
    throw new TranslatorBudgetExceededError("cursor_transport", CURSOR_TRANSPORT_MAX_BUFFERED_BYTES);
  }
  host.translatorBudget.chargeRetained(bytes, { kind: "cursor_transport" });
  host.transportBufferedBytes += bytes;
  host.updateTransportFlowControl();
}

export function releaseCursorTransportBytes(host: CursorStreamHost, bytes: number): void {
  host.transportBufferedBytes = Math.max(0, host.transportBufferedBytes - bytes);
  host.translatorBudget.releaseRetained(bytes, { kind: "cursor_transport" });
  host.updateTransportFlowControl();
  host.http1Connection?.flushPendingHeartbeat();
}

/** Compute next high-water pause latch and apply pause/resume to HTTP/2 or HTTP/1 streams. */
export function applyCursorTransportFlowControl(
  host: CursorStreamHost,
  highWaterPaused: boolean,
): boolean {
  const decoding = host.pendingCompressedDecodes > 0;
  const awaitingTail = !decoding && host.pendingTransportFrames === 0 && host.transportBacklogPartialOnly;
  let nextPaused = highWaterPaused;
  if (
    (!decoding && !awaitingTail && host.transportBufferedBytes >= CURSOR_TRANSPORT_MAX_BUFFERED_BYTES)
    || host.pendingTransportFrames >= CURSOR_MAX_PENDING_FRAMES
  ) {
    nextPaused = true;
  } else if (
    awaitingTail
    || (host.transportBufferedBytes <= CURSOR_TRANSPORT_RESUME_BYTES
      && host.pendingTransportFrames <= CURSOR_PENDING_FRAMES_RESUME)
  ) {
    nextPaused = false;
  }
  if (nextPaused || decoding) {
    host.stream?.pause();
    host.http1Connection?.pause();
  } else {
    host.stream?.resume();
    host.http1Connection?.resume();
  }
  return nextPaused;
}
