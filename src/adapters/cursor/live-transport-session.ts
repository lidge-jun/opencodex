/** Stream dialing, heartbeat pumping, and async generator loop for LiveCursorTransport. */
import http2 from "node:http2";
import { create } from "@bufbuild/protobuf";
import { debugProviderDiagnostic } from "../../lib/debug";
import { isPinnedHttp1 } from "../../lib/upstream-http-version";
import { encodeCursorCallId } from "./call-id";
import { claimCursorClientToolTraceTurn } from "./client-tool-trace";
import {
  classifyCursorError, CursorUnexpectedCancelError, isCursorAbortError, isCursorBenignCancelError,
} from "./cursor-errors";
import { encodeConnectFrame } from "./framing";
import { ClientHeartbeatSchema } from "./gen/agent_pb";
import { resumeHeldCursorRun } from "./held-run-transport";
import { resetCursorTurnHostCounters } from "./live-transport-dispatch";
import { attachPartialUsage, cursorHostLabel, encodeClientMessage } from "./live-transport-protocol";
import { createCursorProtobufEventState, type CursorProtobufEventState } from "./protobuf-events";
import { CURSOR_CLIENT_VERSION, attachCursorStreamPipeline, redactCursorForLog } from "./stream-pipeline";
import type { CursorStreamBinding, CursorStreamHost, CursorTurnHandlers } from "./transport";
import type { CursorRunRequest, CursorServerMessage } from "./types";

const CURSOR_RUN_PATH = "/agent.v1.AgentService/Run";
const HEARTBEAT_MS = 5_000;

export function startCursorTransportHeartbeat(host: CursorStreamHost): void {
  const heartbeatFrame = () => encodeClientMessage({
    message: { case: "clientHeartbeat", value: create(ClientHeartbeatSchema, {}) },
  });
  host.heartbeat = setInterval(() => {
    if (host.http1Connection) host.http1Connection.writeHeartbeat(heartbeatFrame);
    else host.writeConnectFrame(heartbeatFrame());
  }, HEARTBEAT_MS);
}

export function openCursorTransportStream(
  host: CursorStreamHost,
  encodedRequest: Uint8Array,
  signal: AbortSignal | undefined,
  state: CursorProtobufEventState,
  handlers: CursorTurnHandlers,
): void {
  if (signal?.aborted) {
    handlers.fail(signal.reason instanceof Error ? signal.reason : new Error("Cursor request was aborted"));
    return;
  }
  resetCursorTurnHostCounters(host);
  const baseUrl = host.input.provider.baseUrl || "https://api2.cursor.sh";
  const useHttp1 = isPinnedHttp1(host.input.provider.upstreamHttpVersion);
  const requestId = crypto.randomUUID();
  debugProviderDiagnostic("cursor", "dial", { host: cursorHostLabel(baseUrl), transport: useHttp1 ? "http1.1" : "http2" });

  let session: http2.ClientHttp2Session | undefined;
  let stream: http2.ClientHttp2Stream | undefined;
  if (!useHttp1) {
    host.input.onRunDispatch?.();
    host.traceSession?.markUpstreamOpened();
    session = http2.connect(baseUrl);
    host.session = session;
    session.on("connect", () => {
      host.committed = true;
      debugProviderDiagnostic("cursor", "connected", { transport: "http2", connectMs: Date.now() - host.turnStartedAt });
    });
    stream = session.request({
      ":method": "POST", ":path": CURSOR_RUN_PATH,
      "content-type": "application/connect+proto", "connect-protocol-version": "1", te: "trailers",
      authorization: `Bearer ${host.token}`, "x-ghost-mode": "true",
      "x-cursor-client-version": CURSOR_CLIENT_VERSION, "x-cursor-client-type": "cli",
      "x-request-id": requestId, "x-session-id": host.sessionId,
    });
    host.stream = stream;
  } else {
    const dispatch = host.input.onRunDispatch;
    if (!dispatch) {
      host.traceSession?.markUpstreamOpened();
    } else if (host.traceSession) {
      host.input = {
        ...host.input,
        onRunDispatch: () => { dispatch(); host.traceSession?.markUpstreamOpened(); },
      };
    }
  }

  const binding: CursorStreamBinding = { state, signal, ...handlers };
  host.currentBinding = binding;
  const pipeline = attachCursorStreamPipeline(host, { useHttp1, baseUrl, requestId, session, stream }, binding);
  host.pipeline = pipeline;
  if (pipeline.aborted) return;
  host.writeConnectFrame(encodeConnectFrame(encodedRequest));
  host.startHeartbeat();
}

function noteTransportTraceMessage(host: CursorStreamHost, message: CursorServerMessage): void {
  if (!host.traceSession) return;
  if (message.type === "tool_call_start") {
    host.traceSession.noteRelayedTool(message.name, encodeCursorCallId(message.id), true);
  } else if (message.type === "text") {
    host.traceSession.noteTransportText();
  } else if (message.type === "error") {
    host.traceSession.noteAdapterError(
      message.message.includes("unknown Responses tool") || message.message.includes("without a tool name")
        ? "unadvertised_tool_rejected"
        : "adapter_tool_error",
    );
  }
}

function finalizeTransportFailure(
  host: CursorStreamHost,
  err: Error,
  state: CursorProtobufEventState,
  logged: { value: boolean },
): Error {
  const resolved = !host.expectedClose && !host.emittedTerminal && isCursorBenignCancelError(err)
    ? new CursorUnexpectedCancelError(err)
    : err;
  if (!logged.value && !(host.expectedClose && isCursorBenignCancelError(resolved))) {
    logged.value = true;
    debugProviderDiagnostic("cursor", "turn-failed", {
      committed: host.committed, framesReceived: host.framesReceived,
      outputTokens: state.usage.outputTokens, contextTokens: state.contextTokens,
      firstFrameMs: host.firstFrameAt ? host.firstFrameAt - host.turnStartedAt : undefined,
      elapsedMs: host.turnStartedAt ? Date.now() - host.turnStartedAt : undefined,
      classified: classifyCursorError(resolved.message),
      errorCode: (resolved as { code?: unknown }).code ?? undefined,
      message: redactCursorForLog(resolved.message),
    });
  }
  return attachPartialUsage(resolved, state);
}

export async function* runCursorTransportLoop(
  host: CursorStreamHost,
  request: CursorRunRequest,
  signal: AbortSignal | undefined,
  releaseBlobScope: () => void,
  startFreshTurn: (
    request: CursorRunRequest,
    signal: AbortSignal | undefined,
    handlers: CursorTurnHandlers,
  ) => Promise<CursorProtobufEventState>,
): AsyncIterable<CursorServerMessage> {
  const resume = host.heldResume;
  host.heldResume = undefined;
  host.requestSignal = signal;
  const queue: Array<{ message: CursorServerMessage; bytes: number }> = [];
  let notify: (() => void) | undefined;
  let done = false;
  let failure: Error | undefined;
  let state = createCursorProtobufEventState({ translatorBudget: host.translatorBudget });
  const failureLogged = { value: false };
  const wake = () => { const fn = notify; notify = undefined; fn?.(); };

  const handlers = {
    push: (message: CursorServerMessage) => {
      noteTransportTraceMessage(host, message);
      const bytes = Buffer.byteLength(JSON.stringify(message));
      host.reserveTransportBytes(bytes);
      if (message.type === "done" || message.type === "error") host.emittedTerminal = true;
      queue.push({ message, bytes });
      wake();
    },
    fail: (err: Error) => { releaseBlobScope(); failure = err; wake(); },
    finish: () => { releaseBlobScope(); done = true; wake(); },
    parkComplete: () => { done = true; wake(); },
  };

  host.traceSession = request._clientToolTraceDecided
    ? request._clientToolTraceTurn
    : claimCursorClientToolTraceTurn(request);
  host.traceSession?.beginAttempt();
  try {
    state = resume
      ? resumeHeldCursorRun(host, request, signal, resume, handlers)
      : await startFreshTurn(request, signal, handlers);

    while (!done || queue.length > 0) {
      while (queue.length > 0) {
        const queued = queue.shift()!;
        host.releaseTransportBytes(queued.bytes);
        yield queued.message;
      }
      if (failure) {
        if (host.expectedClose && isCursorBenignCancelError(failure)) return;
        if (host.emittedTerminal && isCursorAbortError(failure)) return;
        throw finalizeTransportFailure(host, failure, state, failureLogged);
      }
      if (done) break;
      await new Promise<void>(resolve => { notify = resolve; });
    }
    if (failure) {
      if (host.expectedClose && isCursorBenignCancelError(failure)) return;
      if (host.emittedTerminal && isCursorAbortError(failure)) return;
      throw finalizeTransportFailure(host, failure, state, failureLogged);
    }
  } catch (err) {
    host.traceSession?.noteThrownError();
    throw err;
  } finally {
    if (host.traceSession && !host.traceSession.isAdapterOwned()) host.traceSession.finalize();
    host.traceSession = undefined;
  }
}
