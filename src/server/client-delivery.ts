import {
  clientDeliveryField,
  type ClientDeliveryFacts,
  type ClientStreamPreference,
} from "../usage/client-delivery";
import {
  addFinalRequestLog,
  hasFinalRequestLogInterceptor,
  interceptFinalRequestLog,
  releaseFinalRequestLogInterceptor,
  type RequestLogContext,
  type RequestLogEntry,
} from "./request-log";

export { clientDeliveryField } from "../usage/client-delivery";

/** The log context side: what the handler observed so far. */
export interface ClientDeliveryLogContext { clientDelivery?: ClientDeliveryFacts }

export interface ClientDeliveryEntryField { clientDelivery?: ClientDeliveryFacts }

export function clientDeliveryLogField(logCtx: ClientDeliveryLogContext): { clientDelivery?: ClientDeliveryFacts } {
  return clientDeliveryField(logCtx.clientDelivery);
}

export function clientStreamPreference(body: unknown): ClientStreamPreference {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "unknown";
  if (!Object.hasOwn(body, "stream")) return "omitted";
  const stream = (body as { stream?: unknown }).stream;
  return stream === true ? "true" : stream === false ? "false" : "unknown";
}

export function recordClientStreamPreference(logCtx: ClientDeliveryLogContext, body: unknown): void {
  logCtx.clientDelivery = { stream: clientStreamPreference(body) };
}

function preference(logCtx: ClientDeliveryLogContext): ClientStreamPreference {
  return logCtx.clientDelivery?.stream ?? "unknown";
}

export function markClientJsonDelivery(logCtx: ClientDeliveryLogContext): void {
  logCtx.clientDelivery = { stream: preference(logCtx), mode: "json" };
}

/** A collected answer sent to an SSE client in one piece, so buffering is expected and no text is streamed. */
export function markClientBufferedSseDelivery(logCtx: ClientDeliveryLogContext): void {
  logCtx.clientDelivery = { stream: preference(logCtx), mode: "buffered_sse" };
}

export function startClientTextDelivery(
  logCtx: ClientDeliveryLogContext,
  requestStartedAt: number,
  now: () => number = Date.now,
): () => void {
  const delivery: ClientDeliveryFacts = { stream: preference(logCtx), mode: "sse", textDeltas: 0 };
  logCtx.clientDelivery = delivery;
  return () => {
    const offset = Math.max(0, now() - requestStartedAt);
    delivery.textDeltas = (delivery.textDeltas ?? 0) + 1;
    delivery.firstTextMs ??= offset;
    delivery.lastTextMs = Math.max(offset, delivery.firstTextMs);
  };
}

type FinalMeta = Pick<RequestLogEntry, "terminalStatus" | "closeReason">;

export function deferFinalRequestLogUntilTranslated(
  logIds: { requestId: string; start: number },
  logCtx: RequestLogContext,
): (translatorOutcome?: { status: number; meta: FinalMeta }) => void {
  if (hasFinalRequestLogInterceptor(logCtx)) return () => {};
  let pending: { status: number; meta?: FinalMeta } | undefined;
  let outcome: { status: number; meta: FinalMeta } | undefined;
  let settled = false;
  let committed = false;
  const commit = () => {
    if (committed || !pending || !settled) return;
    committed = true;
    releaseFinalRequestLogInterceptor(logCtx, hold);
    const final = outcome ?? pending;
    addFinalRequestLog(logIds.requestId, logIds.start, logCtx, final.status, final.meta);
  };
  const hold = (status: number, meta?: FinalMeta) => {
    if (pending) return;
    pending = { status, ...(meta ? { meta } : {}) };
    commit();
  };
  interceptFinalRequestLog(logCtx, hold);
  return translatorOutcome => {
    settled = true;
    outcome ??= translatorOutcome;
    commit();
  };
}

