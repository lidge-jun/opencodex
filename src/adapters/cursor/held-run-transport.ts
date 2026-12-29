/** Park, resume and close a held Cursor run on the live transport. */
import { create } from "@bufbuild/protobuf";
import { createTranslatorBudget } from "../../lib/translator-budget";
import { encodeConnectFrame } from "./framing";
import { ExecServerMessageSchema } from "./gen/agent_pb";
import { forgetHeldCursorRun, HeldCursorRunGoneError, parkHeldCursorRun } from "./held-run";
import {
  captureCursorCheckpointFromMessage,
  observeCursorMcpPayload,
  resetCursorTurnHostCounters,
  respondCursorNativeKv,
} from "./live-transport-dispatch";
import { execBytes } from "./native-exec-common";
import { createCursorProtobufEventState } from "./protobuf-events";
import { attachCursorStreamPipeline } from "./stream-pipeline";
import type { CursorStreamBinding, CursorStreamHost, CursorTurnHandlers, HeldCursorResume } from "./transport";
import type { CursorRunRequest } from "./types";

export type { HeldCursorResume };

function streamGone(host: CursorStreamHost): boolean {
  const { stream, session } = host;
  return !stream || !session || stream.destroyed || stream.closed || session.destroyed || session.closed;
}

/** Park the drained client-tool turn instead of cancelling it. */
export function parkCursorRunForReuse(host: CursorStreamHost): boolean {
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
        respondCursorNativeKv(host, message.message.value);
        return;
      }
      if (kind === "conversationCheckpointUpdate") {
        captureCursorCheckpointFromMessage(host, message.message.value);
        return;
      }
      if (kind === "interactionUpdate" && message.message.value.message?.case === "heartbeat") return;
      // Anything else while parked means the run moved on without us; evict and fall back to replay.
      evict();
    },
  });
  parkHeldCursorRun(key, { owner: host, pending, modelId, policy });
  binding.parkComplete();
  return true;
}

/** Close a parked run: forget it, detach its reader and tear the stream down as a cancelled run. */
export async function closeHeldCursorRun(host: CursorStreamHost): Promise<void> {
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

/** Continue a parked run for the request that answers its pending execs. */
export function resumeHeldCursorRun(
  host: CursorStreamHost,
  request: CursorRunRequest,
  signal: AbortSignal | undefined,
  resume: HeldCursorResume,
  handlers: CursorTurnHandlers,
): ReturnType<typeof createCursorProtobufEventState> {
  host.pipeline?.detach();
  host.pipeline = undefined;
  host.parked = false;
  host.expectedClose = false;
  resetCursorTurnHostCounters(host);
  host.translatorBudget = host.input.translatorBudget;
  host.parkedBudget?.dispose();
  host.parkedBudget = undefined;
  observeCursorMcpPayload(host, host.execContext.mcpToolDefs);

  const state = host.prepareTurnState(request).buildState();
  host.resumeCommitted = false;
  host.input.onRunDispatch?.();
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
      if (!host.resumeCommitted) throw new HeldCursorRunGoneError();
      throw error;
    }
    host.resumeCommitted = true;
  }
  host.startHeartbeat();
  return state;
}
