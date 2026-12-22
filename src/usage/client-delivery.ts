/**
 * How a Claude Messages response reached the client (#9692), carried on request rows and in
 * usage.jsonl as `clientDelivery`. It answers "is the proxy streaming text to the client, or
 * collecting JSON by design?" with counters and request-relative offsets only: no prompt, output,
 * header or credential ever enters it.
 *
 * - `stream` is the client's own `stream` field: true, false, omitted, or unknown (any other value).
 * - `mode` is what the proxy sent: `sse` (translated stream), collected `json`, or `buffered_sse` (a
 *   collected answer sent to an SSE client in one piece). Absent when the request ended before a
 *   response was produced or on a path that does not measure delivery.
 * - `textDeltas` counts visible text deltas the proxy enqueued for the client on SSE. Heartbeats,
 *   thinking, tool input and control frames never count. 0 is an observed zero; absent is not measured.
 * - `firstTextMs` / `lastTextMs` are offsets from the request start, present only once a text delta
 *   was enqueued. Enqueued is not received or rendered by the client.
 *
 * Rows written before this field existed have none; a malformed value is dropped on read.
 */
export type ClientStreamPreference = "true" | "false" | "omitted" | "unknown";
export type ClientDeliveryMode = "sse" | "json" | "buffered_sse";

export interface ClientDeliveryFacts {
  stream: ClientStreamPreference;
  mode?: ClientDeliveryMode;
  textDeltas?: number;
  firstTextMs?: number;
  lastTextMs?: number;
}

const PREFERENCES: ReadonlySet<string> = new Set(["true", "false", "omitted", "unknown"]);
const MODES: ReadonlySet<string> = new Set(["sse", "json", "buffered_sse"]);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Validate a stored or recorded value; anything inconsistent is absent. */
export function normalizeClientDelivery(value: unknown): ClientDeliveryFacts | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.stream !== "string" || !PREFERENCES.has(row.stream)) return undefined;
  const facts: ClientDeliveryFacts = { stream: row.stream as ClientStreamPreference };
  if (typeof row.mode === "string" && MODES.has(row.mode)) facts.mode = row.mode as ClientDeliveryMode;
  if (facts.mode !== "sse" || !count(row.textDeltas)) return facts;
  facts.textDeltas = row.textDeltas;
  if (row.textDeltas > 0 && count(row.firstTextMs) && count(row.lastTextMs) && row.firstTextMs <= row.lastTextMs) {
    facts.firstTextMs = row.firstTextMs;
    facts.lastTextMs = row.lastTextMs;
  }
  return facts;
}

/** The persisted/row field, or nothing. */
export function clientDeliveryField(value: unknown): { clientDelivery?: ClientDeliveryFacts } {
  const clientDelivery = normalizeClientDelivery(value);
  return clientDelivery ? { clientDelivery } : {};
}

