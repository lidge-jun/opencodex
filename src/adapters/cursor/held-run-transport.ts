/**
 * Park, resume and close a held Cursor run (#8986) on the live transport. Each turn reads the stream
 * through its own pipeline (stream-pipeline.ts), so parking detaches the finished turn's pipeline and
 * resuming attaches a fresh one for the continuing request: no listener, timer or settler of the
 * earlier turn can reach the later one.
 */
import { create, toBinary } from "@bufbuild/protobuf";
import { encodeConnectFrame } from "./framing";
import { attachCursorStreamPipeline, type CursorStreamBinding } from "./stream-pipeline";
import { execBytes } from "./native-exec-common";
import { handleCursorNativeKv } from "./native-exec";
import { createCursorProtobufEventState } from "./protobuf-events";
import { ConversationStateStructureSchema, ExecServerMessageSchema, type McpResult } from "./gen/agent_pb";
import { createTranslatorBudget } from "../../lib/translator-budget";
import {
  forgetHeldCursorRun,
  HeldCursorRunGoneError,
  parkHeldCursorRun,
  type HeldCursorExec,
} from "./held-run";
import type { CursorRunRequest, CursorServerMessage } from "./types";
import type { LiveCursorTransport } from "./live-transport";

export interface HeldCursorResume {
  results: Array<{ exec: HeldCursorExec; result: McpResult }>;
}

function streamGone(host: LiveCursorTransport): boolean {
  const { stream, session } = host;
  return !stream || !session || stream.destroyed || stream.closed || session.destroyed || session.closed;
}

/**
 * Park the drained client-tool turn instead of cancelling it. Returns false (the caller cancels as
 * before) unless this run was armed, every pending exec is a bridged client call, and the HTTP/2 stream
 * is still open. HTTP/1.1 never parks: its connection's callbacks are fixed when it is built.
 */
export function parkCursorRunForReuse(host: LiveCursorTransport): boolean {
  const key = host.heldRunKey;
  const modelId = host.heldModelId;
  const policy = host.heldPolicy;
  const pending = host.heldPending;
  const binding = host.currentBinding;
  if (!key || !modelId || !policy || pending.length === 0 || !binding?.parkComplete || host.http1Connection || streamGone(host)) return false;
  const stream = host.stream!;
  const session = host.session!;
  host.heldPending = [];
  host.pipeline?.detach();
  host.pipeline = undefined;
  if (host.heartbeat) clearInterval(host.heartbeat);
  host.heartbeat = undefined;
  // The request's translator budget is disposed when its response body ends; nothing may charge it now.
  host.releaseMcpObservation?.();
  host.releaseMcpObservation = undefined;
  const parkedBudget = createTranslatorBudget();
  host.parkedBudget = parkedBudget;
  host.translatorBudget = parkedBudget;
  host.parked = true;
  host.currentBinding = undefined;
  const evict = () => {
    if (!host.parked) return;
    void closeHeldCursorRun(host);
  };
  host.pipeline = attachCursorStreamPipeline(host, { useHttp1: false, baseUrl: "", requestId: "", session, stream }, {
    state: createCursorProtobufEventState({ translatorBudget: parkedBudget }),
    push: () => {},
    fail: evict,
    finish: evict,
    onMessage: async message => {
      const kind = message.message.case;
      if (kind === "kvServerMessage") {
        host.writeConnectFrame(encodeConnectFrame(handleCursorNativeKv(message.message.value, host.blobRequestScope)));
        return;
      }
      if (kind === "conversationCheckpointUpdate") {
        try {
          host.capturedCheckpointBytes = toBinary(ConversationStateStructureSchema, message.message.value);
        } catch {
          host.capturedCheckpointBytes = undefined;
        }
        return;
      }
      if (kind === "interactionUpdate" && message.message.value.message?.case === "heartbeat") return;
      // Anything else means the run moved on without us; replay is the fallback.
      evict();
    },
  });
  parkHeldCursorRun(key, { owner: host, pending, modelId, policy });
  binding.parkComplete();
  return true;
}

/** Close a parked run: forget it, detach its reader and tear the stream down as a cancelled run. */
export async function closeHeldCursorRun(host: LiveCursorTransport): Promise<void> {
  if (!host.parked) return;
  host.parked = false;
  forgetHeldCursorRun(host);
  host.pipeline?.detach();
  host.pipeline = undefined;
  host.parkedBudget?.dispose();
  host.parkedBudget = undefined;
  host.cancelCursorRun();
  await host.startShellCleanup().catch(() => undefined);
}

/**
 * Continue a parked run for the request that answers its pending execs: a fresh event state and pipeline
 * for this request, one counted send, then one `mcpResult` per exec on the same stream. A stream that
 * is gone before the first byte throws HeldCursorRunGoneError, which the retry wrapper replays.
 */
export function resumeHeldCursorRun(
  host: LiveCursorTransport,
  request: CursorRunRequest,
  signal: AbortSignal | undefined,
  resume: HeldCursorResume,
  handlers: {
    push: (message: CursorServerMessage) => void;
    fail: (error: Error) => void;
    finish: () => void;
    parkComplete: () => void;
  },
): ReturnType<typeof createCursorProtobufEventState> {
  host.pipeline?.detach();
  host.pipeline = undefined;
  host.parked = false;
  host.expectedClose = false;
  host.emittedTerminal = false;
  host.sawAssistantText = false;
  host.checkpointGraceExtended = false;
  host.framesReceived = 0;
  host.turnStartedAt = Date.now();
  host.firstFrameAt = undefined;
  host.firstFrameLogged = false;
  host.capturedCheckpointBytes = undefined;
  host.translatorBudget = host.input.translatorBudget;
  host.parkedBudget?.dispose();
  host.parkedBudget = undefined;
  const mcpToolDefs = host.execContext.mcpToolDefs;
  if (mcpToolDefs) {
    host.releaseMcpObservation = host.translatorBudget.observeExternallyCapped(
      "mcp_payload",
      new TextEncoder().encode(JSON.stringify(mcpToolDefs)).byteLength,
    );
  }
  const state = host.prepareTurnState(request).buildState();
  host.resumeCommitted = false;
  // A resume is a send (D3), charged even when the stream turns out to be gone and the request replays.
  host.input.onRunDispatch?.();
  // Local send admission passed; failures after this point (gone stream, write, later dial) are upstream.
  host.traceSession?.markUpstreamOpened();
  if (streamGone(host)) throw new HeldCursorRunGoneError();
  const binding: CursorStreamBinding = { state, signal, ...handlers };
  host.currentBinding = binding;
  host.pipeline = attachCursorStreamPipeline(host, { useHttp1: false, baseUrl: "", requestId: "", session: host.session, stream: host.stream }, binding);
  if (host.pipeline.aborted) return state;
  for (const { exec, result } of resume.results) {
    if (streamGone(host)) {
      if (!host.resumeCommitted) throw new HeldCursorRunGoneError();
      throw new Error("The held Cursor stream closed while tool results were being sent");
    }
    let frame: Uint8Array;
    try {
      frame = encodeConnectFrame(execBytes(create(ExecServerMessageSchema, { id: exec.id, execId: exec.execId }), "mcpResult", result));
    } catch (error) {
      if (!host.resumeCommitted) throw new HeldCursorRunGoneError();
      throw error;
    }
    try {
      host.writeConnectFrame(frame);
    } catch (error) {
      // A write that throws synchronously accepted nothing: before the first result the request replays.
      if (!host.resumeCommitted) throw new HeldCursorRunGoneError();
      throw error;
    }
    host.resumeCommitted = true;
  }
  host.startHeartbeat();
  return state;
}
