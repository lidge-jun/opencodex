import type { ServerWebSocket } from "bun";
import { RESPONSE_CANCELLED } from "./responses/provider-persistent-steer";
import type { WsData } from "./ws-bridge";

/** Explicit cancel only. Closing the socket must leave a delivered tool step resumable over HTTP. */
const pauses = new WeakMap<WsData, { turnId: number; responseId: string; cancel: () => void }>();
const cancelling = new WeakSet<WsData>();

export function persistentPauseRecorder(ws: ServerWebSocket<WsData>, turnId: number, signal: AbortSignal) {
  return (responseId: string, cancel: () => void): void => {
    if (ws.data.turnId !== turnId || signal.aborted || ws.readyState !== WebSocket.OPEN) return;
    pauses.set(ws.data, { turnId, responseId, cancel });
  };
}

export function cancelTurnOnRequest(data: WsData, responseId: unknown): void {
  const paused = pauses.get(data);
  if (paused && paused.turnId === data.turnId) {
    // This transport normally emits an empty response ID. A different ID owns no pause.
    if (responseId !== undefined && responseId !== "" && responseId !== paused.responseId) return;
    pauses.delete(data);
    paused.cancel();
  }
  if (!data.cancel) return;
  data.turnId = (data.turnId ?? 0) + 1;
  cancelling.add(data);
  try { data.cancel(); } finally { cancelling.delete(data); }
  data.cancel = undefined;
  data.nativeControl = undefined;
}

export function abandonTurn(data: WsData): void {
  pauses.delete(data);
  data.cancel?.();
}

export function turnCancelReason(data: WsData): string {
  return cancelling.has(data) ? RESPONSE_CANCELLED : "websocket turn superseded or closed";
}
