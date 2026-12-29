/** One Cursor turn's inbound stream pipeline: listeners, Connect backlog, decompression, and terminal settlement. */
import type http2 from "node:http2";
import { fromBinary } from "@bufbuild/protobuf";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { OcxProviderConfig } from "../../types";
import { ConnectFrameBacklog } from "./connect-backlog";
import { classifyCursorError, safeCursorErrorMessage } from "./cursor-errors";
import { formatCursorConnectErrorObject, formatCursorGrpcTrailerError } from "./error-details";
import { CONNECT_FLAG_END_STREAM, ConnectFrameError } from "./framing";
import { AgentServerMessageSchema } from "./gen/agent_pb";
import { CursorHttp1BidiConnection } from "./http1-bidi";
import { finalizeTurnEvents, hasBufferedTextToolCalls, type CursorProtobufEventState } from "./protobuf-events";
import type { CursorStreamBinding, CursorStreamHost, CursorStreamIo, CursorStreamPipeline } from "./transport";
import type { CursorServerMessage } from "./types";

export type { CursorStreamBinding, CursorStreamIo, CursorStreamPipeline };

export const CURSOR_CLIENT_VERSION = "cli-2026.07.08-0c04a8a";
export const CURSOR_FIRST_FRAME_TIMEOUT_MS = 30_000;
export const CURSOR_TIMEOUT_DESTROY_GRACE_MS = 1_000;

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

export function armTimeoutDestroyFallback(
  stream: { destroyed: boolean; destroy: () => void },
  session: { destroyed: boolean; destroy: () => void },
  graceMs: number,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    try { if (!stream.destroyed) stream.destroy(); } catch { /* stream already destroyed */ }
    try { if (!session.destroyed) session.destroy(); } catch { /* session already destroyed */ }
  }, graceMs);
  timer.unref?.();
  return timer;
}

export function parseConnectEndStreamError(payload: Uint8Array): Error | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    return parsed?.error ? formatCursorConnectErrorObject(parsed.error) : null;
  } catch {
    return new Error("Cursor Connect end-stream error");
  }
}

export function finalizeAfterDrain(state: CursorProtobufEventState): CursorServerMessage[] {
  if (state.terminated || state.openToolCalls.size > 0) return [];
  return finalizeTurnEvents(state);
}

export function redactCursorForLog(message: string): string {
  return safeCursorErrorMessage(message).slice(0, 300);
}

export function cursorConnectErrorCode(payload: Uint8Array): string | undefined {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload)) as { error?: { code?: string } };
    return parsed?.error?.code;
  } catch {
    return undefined;
  }
}

function handleConnectEndStream(
  host: CursorStreamHost,
  state: CursorProtobufEventState,
  push: (message: CursorServerMessage) => void,
  framePayload: Uint8Array,
  failAndClear: (error: Error) => void,
  releaseBacklogLease: () => void,
  settleFinish: () => void,
): void {
  const endError = parseConnectEndStreamError(framePayload);
  debugProviderDiagnostic("cursor", "connect-end-stream", endError ? {
    code: cursorConnectErrorCode(framePayload),
    message: redactCursorForLog(endError.message),
    classified: classifyCursorError(endError.message),
    framesReceived: host.framesReceived,
    elapsedMs: Date.now() - host.turnStartedAt,
  } : { framesReceived: host.framesReceived, elapsedMs: Date.now() - host.turnStartedAt });
  if (endError) { failAndClear(endError); return; }
  const hasPendingClientToolFinalization = host.pendingFinalize !== undefined;
  if (
    !host.expectedClose && !state.terminated && !host.emittedTerminal
    && (state.openToolCalls.size > 0 || host.sawAssistantText || hasPendingClientToolFinalization || hasBufferedTextToolCalls(state))
  ) {
    const terminal = hasPendingClientToolFinalization && state.openToolCalls.size === 0
      ? finalizeAfterDrain(state)
      : finalizeTurnEvents(state);
    for (const event of terminal) push(event);
  }
  host.markProtocolComplete();
  releaseBacklogLease();
  settleFinish();
}

function settleStreamEof(
  host: CursorStreamHost,
  state: CursorProtobufEventState,
  push: (message: CursorServerMessage) => void,
  leftover: number,
  releaseBacklogLease: () => void,
  settler: ReturnType<typeof createTerminalSettler>,
): void {
  if (settler.settled()) return;
  if (leftover > 0 && !host.expectedClose) {
    releaseBacklogLease();
    settler.settleFail(new ConnectFrameError("frame_incomplete", `Cursor Connect stream ended with ${leftover} unconsumed bytes (incomplete frame)`));
    return;
  }
  if (host.framesReceived === 0 && !host.expectedClose) {
    releaseBacklogLease();
    settler.settleFail(new Error("Cursor stream ended before any response frame (unexpected EOF)"));
    return;
  }
  if (state.terminated || host.expectedClose || host.emittedTerminal) {
    releaseBacklogLease();
    settler.settleFinish();
    return;
  }
  if (state.openToolCalls.size > 0 || (host.framesReceived > 0 && (host.sawAssistantText || hasBufferedTextToolCalls(state)))) {
    for (const event of finalizeTurnEvents(state)) push(event);
  }
  releaseBacklogLease();
  settler.settleFinish();
}

function armFirstFrameTimeout(
  host: CursorStreamHost,
  io: CursorStreamIo,
  backlog: ConnectFrameBacklog,
  settler: ReturnType<typeof createTerminalSettler>,
): void {
  const timeoutMs = host.input.firstFrameTimeoutMs ?? CURSOR_FIRST_FRAME_TIMEOUT_MS;
  host.firstFrameTimer = setTimeout(() => {
    host.firstFrameTimer = undefined;
    debugProviderDiagnostic("cursor", "first-frame-timeout", { timeoutMs });
    try { io.stream?.close(); } catch { /* stream already closing */ }
    try { io.session?.close(); } catch { /* session already closing */ }
    host.http1Connection?.close();
    if (io.stream && io.session) {
      armTimeoutDestroyFallback(io.stream, io.session, host.input.timeoutDestroyGraceMs ?? CURSOR_TIMEOUT_DESTROY_GRACE_MS);
    }
    backlog.releaseBacklogLease();
    settler.settleFail(new Error("Cursor transport timed out before first response"));
  }, timeoutMs);
}

interface StreamCallbacks {
  setContentEncoding: (encoding: string | undefined) => void;
  onData: (chunk: string | Uint8Array) => void;
  onTrailers: (trailers: http2.IncomingHttpHeaders) => void;
  onStreamError: (err: unknown) => void;
  onStreamEnd: () => void;
  failAndClear: (error: Error) => void;
}

function attachTransportIo(
  host: CursorStreamHost,
  io: CursorStreamIo,
  on: (emitter: NodeJS.EventEmitter, event: string, listener: Parameters<NodeJS.EventEmitter["on"]>[1]) => void,
  callbacks: StreamCallbacks,
): void {
  if (io.useHttp1) {
    const providerFetch = host.input.fetch
      ?? (host.input.provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
    host.http1Connection = new CursorHttp1BidiConnection({
      baseUrl: io.baseUrl, token: host.token, clientVersion: CURSOR_CLIENT_VERSION,
      sessionId: host.sessionId, requestId: io.requestId, translatorBudget: host.translatorBudget,
      onRunDispatch: host.input.onRunDispatch,
      callbacks: {
        onCommitted: () => {
          host.committed = true;
          debugProviderDiagnostic("cursor", "connected", { transport: "http1.1", connectMs: Date.now() - host.turnStartedAt });
        },
        onResponseHeaders: headers => callbacks.setContentEncoding(headers.get("connect-content-encoding") ?? undefined),
        onData: callbacks.onData, onEnd: callbacks.onStreamEnd,
        onError: callbacks.failAndClear, onReceiveError: callbacks.onStreamError,
      },
      ...(providerFetch ? { fetch: providerFetch } : {}),
    });
    host.http1Connection.start();
    return;
  }
  const { session, stream } = io;
  on(session!, "error", (err: unknown) => {
    const realErr = err instanceof Error ? err : new Error(String(err));
    debugProviderDiagnostic("cursor", "session-error", {
      code: String((realErr as { code?: unknown }).code ?? ""),
      message: redactCursorForLog(realErr.message), elapsedMs: Date.now() - host.turnStartedAt,
    });
    callbacks.failAndClear(realErr);
  });
  on(session!, "goaway", (errorCode: number, lastStreamID: number) => {
    if (errorCode === 0 && stream?.id !== undefined && stream.id <= lastStreamID) return;
    callbacks.failAndClear(new Error(`Cursor HTTP/2 session received GOAWAY (code ${errorCode}, lastStreamID ${lastStreamID})`));
  });
  on(stream!, "response", (headers: http2.IncomingHttpHeaders & http2.IncomingHttpStatusHeader) => {
    const enc = headers["connect-content-encoding"];
    callbacks.setContentEncoding(Array.isArray(enc) ? enc[0] : enc);
  });
  on(stream!, "data", callbacks.onData);
  on(stream!, "trailers", callbacks.onTrailers);
  on(stream!, "error", callbacks.onStreamError);
  on(stream!, "end", callbacks.onStreamEnd);
  on(stream!, "close", () => { void host.startShellCleanup(); });
}

function createTransportIoCallbacks(input: {
  host: CursorStreamHost;
  state: CursorStreamBinding["state"];
  push: (message: CursorServerMessage) => void;
  frameAbort: AbortController;
  backlog: ConnectFrameBacklog;
  settler: ReturnType<typeof createTerminalSettler>;
  setContentEncoding: (enc: string | undefined) => void;
  failAndClear: (err: Error) => void;
}): StreamCallbacks {
  const { host, state, push, frameAbort, backlog, settler, setContentEncoding, failAndClear } = input;
  return {
    setContentEncoding,
    failAndClear,
    onData: chunk => {
      host.clearFirstFrameTimer();
      if (settler.settled() || frameAbort.signal.aborted) return;
      if (!host.firstFrameLogged) {
        host.firstFrameLogged = true;
        host.firstFrameAt = Date.now();
        debugProviderDiagnostic("cursor", "first-frame", { latencyMs: host.firstFrameAt - host.turnStartedAt });
      }
      const bytes = typeof chunk === "string"
        ? new TextEncoder().encode(chunk)
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      backlog.appendAndDrain(bytes);
    },
    onTrailers: trailers => {
      const status = trailers["grpc-status"];
      if (status !== undefined) debugProviderDiagnostic("cursor", "trailers", { grpcStatus: String(status) });
      if (status && status !== "0") {
        const error = formatCursorGrpcTrailerError(status, trailers["grpc-message"]);
        backlog.afterReceivedFrames(() => failAndClear(error));
      }
    },
    onStreamError: err => {
      const realErr = err instanceof Error ? err : new Error(String(err));
      if (host.expectedClose) { failAndClear(realErr); return; }
      const code = (realErr as { code?: unknown }).code;
      const errno = (realErr as { errno?: unknown }).errno;
      debugProviderDiagnostic("cursor", "stream-error", {
        code: typeof code === "string" || typeof code === "number" ? String(code) : undefined,
        errno: typeof errno === "string" || typeof errno === "number" ? String(errno) : undefined,
        name: realErr.name, message: redactCursorForLog(realErr.message),
        committed: host.committed, framesReceived: host.framesReceived, elapsedMs: Date.now() - host.turnStartedAt,
      });
      void host.startShellCleanup();
      backlog.afterReceivedFrames(() => failAndClear(realErr));
    },
    onStreamEnd: () => {
      void host.startShellCleanup();
      host.clearFirstFrameTimer();
      debugProviderDiagnostic("cursor", "stream-end", {
        committed: host.committed, framesReceived: host.framesReceived,
        expectedClose: host.expectedClose, elapsedMs: Date.now() - host.turnStartedAt,
      });
      void backlog.drainToQuiescence()
        .then(() => settleStreamEof(host, state, push, backlog.leftoverBytes(), () => backlog.releaseBacklogLease(), settler))
        .catch(err => failAndClear(err instanceof Error ? err : new Error(String(err))));
    },
  };
}

export function attachCursorStreamPipeline(
  host: CursorStreamHost,
  io: CursorStreamIo,
  binding: CursorStreamBinding,
): CursorStreamPipeline {
  const { state, push, fail, finish, signal } = binding;
  const frameAbort = new AbortController();
  host.frameAbort = frameAbort;
  const listeners: Array<() => void> = [];
  const on = (emitter: NodeJS.EventEmitter, event: string, listener: Parameters<NodeJS.EventEmitter["on"]>[1]): void => {
    emitter.on(event, listener);
    listeners.push(() => { emitter.removeListener(event, listener); });
  };

  let contentEncoding: string | undefined;
  let detachAbortListener: (() => void) | undefined;
  const settler = createTerminalSettler({
    fail: error => { fail(error); host.http1Connection?.close(); },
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
    backlog.releaseBacklogLease();
    if (host.expectedClose) {
      debugProviderDiagnostic("cursor", "stream-cancel-expected", {
        code: (error as { code?: unknown }).code, message: redactCursorForLog(error.message),
        framesReceived: host.framesReceived, elapsedMs: Date.now() - host.turnStartedAt,
      });
      settler.settleFinish();
      return;
    }
    settler.settleFail(error);
  };

  const backlog = new ConnectFrameBacklog({
    host, frameAbort, getContentEncoding: () => contentEncoding, onError: failAndClear,
    dispatchFrame: async (flags, framePayload) => {
      host.framesReceived++;
      if ((flags & CONNECT_FLAG_END_STREAM) === CONNECT_FLAG_END_STREAM) {
        handleConnectEndStream(host, state, push, framePayload, failAndClear, () => backlog.releaseBacklogLease(), settler.settleFinish);
        return;
      }
      const decoded = fromBinary(AgentServerMessageSchema, framePayload);
      const decodedUpdate = decoded.message.case === "interactionUpdate" ? decoded.message.value.message?.case : undefined;
      const livenessOnly = decodedUpdate === "heartbeat" || decoded.message.case === "conversationCheckpointUpdate";
      if (!binding.onMessage && !host.streamHealthFail) {
        const now = host.streamHealthClock.now();
        host.lastInboundFrameAt = now;
        host.lastMeaningfulFrameAt = now;
        host.streamHealthFail = failAndClear;
      }
      if (binding.onMessage) { await binding.onMessage(decoded); return; }
      host.noteInboundFrame(livenessOnly);
      await host.handleServerMessage(decoded, state, push);
    },
  });

  host.afterReceivedFrames = run => backlog.afterReceivedFrames(run);
  host.finishSuspendedRun = () => { backlog.releaseBacklogLease(); settler.settleFinish(); };
  if (!binding.onMessage) armFirstFrameTimeout(host, io, backlog, settler);

  attachTransportIo(host, io, on, createTransportIoCallbacks({
    host, state, push, frameAbort, backlog, settler,
    setContentEncoding: enc => { contentEncoding = enc; },
    failAndClear,
  }));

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
    backlog.releaseBacklogLease();
  };

  if (signal && !binding.onMessage) {
    const onAbort = () => { host.close(); failAndClear(new Error("Cursor request was aborted")); };
    signal.addEventListener("abort", onAbort, { once: true });
    detachAbortListener = () => signal.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) {
    host.close();
    failAndClear(signal.reason instanceof Error ? signal.reason : new Error("Cursor request was aborted"));
    return { aborted: true, detach };
  }
  return { aborted: false, detach };
}
