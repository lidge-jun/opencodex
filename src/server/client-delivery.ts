/**
 * Records how a translated Claude Messages response reaches the client (#9692); see
 * src/usage/client-delivery.ts for the row contract. Only counters and request-relative offsets
 * are kept, never content.
 *
 * On SSE the visible text deltas are counted where the translator enqueues them. The shared
 * Responses core writes the final row when it sees the upstream terminal, which can be before the
 * translator has processed the chunk that carried it. `deferFinalRequestLogUntilTranslated` holds
 * that write until the translator has settled (finished, failed or been cancelled) and then performs
 * the ordinary write, so the row carries the complete count without waiting on the client to read.
 * On the collected-JSON branch the same hold keeps a synchronously finalized or failed buffered
 * body from recording a mode before the handler knows whether it produced an answer.
 */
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

/** The row side: `clientDelivery` on RequestLogEntry. */
export interface ClientDeliveryEntryField { clientDelivery?: ClientDeliveryFacts }

export function clientDeliveryLogField(logCtx: ClientDeliveryLogContext): { clientDelivery?: ClientDeliveryFacts } {
  return clientDeliveryField(logCtx.clientDelivery);
}

/** The client's own `stream` field, classified without keeping its value. */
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

/** The response is collected and sent as one JSON body; buffering is expected. */
export function markClientJsonDelivery(logCtx: ClientDeliveryLogContext): void {
  logCtx.clientDelivery = { stream: preference(logCtx), mode: "json" };
}

/** A collected answer sent to an SSE client in one piece, so buffering is expected and no text is streamed. */
export function markClientBufferedSseDelivery(logCtx: ClientDeliveryLogContext): void {
  logCtx.clientDelivery = { stream: preference(logCtx), mode: "buffered_sse" };
}

/** Start counting SSE text deltas; the returned callback runs once per enqueued text delta. */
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

/**
 * Hold the core's final-log request until the translated response has settled, then write it the
 * ordinary way. Returns the callback that releases the hold. An outer owner that already
 * intercepts this context keeps its ownership, and the callback does nothing.
 *
 * The callback takes the outcome when the translator itself ended the turn. The core then only saw
 * its body cancelled, or finished reading ahead, and would record a client cancel or a success.
 */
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

