/**
 * What one physical upstream send of an attempt did on the wire (#9434): which transport served
 * it, how long it waited for a local pacing slot, how long the upstream took to answer the send,
 * and how many bytes left in which representation. Numbers and closed words only: never a URL,
 * host, header, model text or any part of a body. Every field is optional because each one is
 * measured at a different point and a missing measurement must read as unavailable, not zero.
 */
export const ATTEMPT_WIRE_TRANSPORTS = ["https", "wss"] as const;
export type AttemptWireTransport = typeof ATTEMPT_WIRE_TRANSPORTS[number];

/**
 * Why a send that took the Codex WebSocket path was served over HTTPS/SSE instead. Every reason ends
 * the socket without a turn running on it; only "frame-too-large" after an incremental cache miss
 * follows a delta frame the upstream refused, so a fallback does not mean no frame ever left.
 * "recent-disconnects" is chosen before any socket: earlier turns lost theirs (upstreamWebsocketCooldown).
 */
export const ATTEMPT_WS_FALLBACKS = [
  "upgrade-timeout",
  "upgrade-refused",
  "socket-error",
  "send-failed",
  "frame-too-large",
  "session-unavailable",
  "recent-disconnects",
] as const;
export type AttemptWsFallback = typeof ATTEMPT_WS_FALLBACKS[number];

export const ATTEMPT_WS_FRAMES = ["create", "incremental"] as const;
export type AttemptWsFrame = typeof ATTEMPT_WS_FRAMES[number];

export const ATTEMPT_BODY_ENCODINGS = ["identity", "gzip", "zstd", "deflate", "br"] as const;
export type AttemptBodyEncoding = typeof ATTEMPT_BODY_ENCODINGS[number];

export interface AttemptWire {
  transport?: AttemptWireTransport;
  /** Time this send's provider pacing slot spent queued; absent when the provider is not paced. */
  pacingWaitMs?: number;
  /** HTTPS: from the physical send to the response headers. */
  responseHeadersMs?: number;
  /** WSS: from the frame leaving to the first Responses event. */
  firstEventMs?: number;
  /** WSS: the exchange ran on a pooled, previously used socket. */
  wsReused?: boolean;
  /** WSS: the last frame actually sent was a full create or an incremental delta. */
  wsFrame?: AttemptWsFrame;
  /** HTTPS: the send first took the WebSocket path, which ended without serving the turn. */
  wsFallback?: AttemptWsFallback;
  /** Bytes the send put on the wire: the HTTP body as sent (after any coding) or the WebSocket frame. */
  requestBytes?: number;
  /** HTTPS: the content coding of the body as sent. */
  bodyEncoding?: AttemptBodyEncoding;
}

/** A day: beyond any send this proxy keeps open, so a larger value is corrupt, not slow. */
export const ATTEMPT_WIRE_MAX_MS = 24 * 60 * 60 * 1000;
/** 1 GiB: above every request body and frame limit the proxy enforces. */
export const ATTEMPT_WIRE_MAX_BYTES = 1024 * 1024 * 1024;

function boundedInt(value: unknown, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max;
}

function member<T extends string>(roster: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (roster as readonly string[]).includes(value);
}

/** Keep only the fields that pass their own check; a record with none is absent. */
export function normalizeAttemptWire(value: unknown): AttemptWire | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const wire: AttemptWire = {
    ...(member(ATTEMPT_WIRE_TRANSPORTS, row.transport) ? { transport: row.transport } : {}),
    ...(boundedInt(row.pacingWaitMs, ATTEMPT_WIRE_MAX_MS) ? { pacingWaitMs: row.pacingWaitMs } : {}),
    ...(boundedInt(row.responseHeadersMs, ATTEMPT_WIRE_MAX_MS) ? { responseHeadersMs: row.responseHeadersMs } : {}),
    ...(boundedInt(row.firstEventMs, ATTEMPT_WIRE_MAX_MS) ? { firstEventMs: row.firstEventMs } : {}),
    ...(typeof row.wsReused === "boolean" ? { wsReused: row.wsReused } : {}),
    ...(member(ATTEMPT_WS_FRAMES, row.wsFrame) ? { wsFrame: row.wsFrame } : {}),
    ...(member(ATTEMPT_WS_FALLBACKS, row.wsFallback) ? { wsFallback: row.wsFallback } : {}),
    ...(boundedInt(row.requestBytes, ATTEMPT_WIRE_MAX_BYTES) ? { requestBytes: row.requestBytes } : {}),
    ...(member(ATTEMPT_BODY_ENCODINGS, row.bodyEncoding) ? { bodyEncoding: row.bodyEncoding } : {}),
  };
  return Object.keys(wire).length > 0 ? wire : undefined;
}

/** The persisted attempt field, or nothing. */
export function attemptWireField(value: unknown): { wire?: AttemptWire } {
  const wire = normalizeAttemptWire(value);
  return wire ? { wire } : {};
}

/** Whole milliseconds between two clock readings, clamped into the stored range. */
export function wireElapsedMs(startedAt: number, endedAt: number): number {
  return Math.min(ATTEMPT_WIRE_MAX_MS, Math.max(0, Math.round(endedAt - startedAt)));
}

/** The content coding a send declared, as a closed word; anything unrecognized is left out. */
export function attemptBodyEncoding(header: string | null | undefined): AttemptBodyEncoding | undefined {
  const value = (header ?? "").trim().toLowerCase();
  if (value === "") return "identity";
  if (value === "x-gzip") return "gzip";
  return member(ATTEMPT_BODY_ENCODINGS, value) ? value : undefined;
}

/** Bytes of a body that is already in memory; a stream or form has no size before it is sent. */
export function sentBodyBytes(body: unknown): number | undefined {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return undefined;
}
