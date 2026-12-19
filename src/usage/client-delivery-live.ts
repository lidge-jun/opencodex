/**
 * Live progress facts for an in-flight translated Claude Messages request (#9692).
 *
 * This is a read-time projection only: it is never persisted to usage.jsonl or request rows and
 * contains no prompt, output, header or credential. Every field is optional because a counter is
 * observed only once its corresponding stream point is reached; an absent counter is unavailable,
 * never zero. `clientDelivery` carries the same validated counters as the final row while they
 * advance, and `upstreamGeneration` keeps upstream generation separate from downstream enqueue.
 */
import { normalizeClientDelivery, type ClientDeliveryFacts } from "./client-delivery";

/** Upper bound for a live snapshot's request-relative timestamps (seven days). */
export const CLIENT_DELIVERY_LIVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REQUEST_ID_LENGTH = 256;
const MAX_LABEL_LENGTH = 256;

/**
 * Existing bounded attempt delivery counters plus the response generation window, all expressed
 * against the request start. Absent fields were not measured; 0 is an observed zero.
 */
export interface LiveUpstreamGenerationFacts {
  adapterEvents?: number;
  relayedEvents?: number;
  semanticBytes?: number;
  sideEffectEvents?: number;
  terminalEvents?: number;
  genStartMs?: number;
  lastOutputMs?: number;
  firstOutputMs?: number;
}

export interface ClientDeliveryLiveSnapshot {
  requestId: string;
  /** Request start epoch ms. */
  timestamp: number;
  model: string;
  provider: string;
  clientDelivery?: ClientDeliveryFacts;
  upstreamGeneration?: LiveUpstreamGenerationFacts;
  /** Proxy epoch ms when this snapshot was read. */
  sampledAt: number;
  /** Request-relative age at `sampledAt`, ms. */
  elapsedMs: number;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const offset = (value: unknown): value is number =>
  count(value) && value <= CLIENT_DELIVERY_LIVE_MAX_AGE_MS;

function label(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0 || value.length > MAX_LABEL_LENGTH) return undefined;
  return /[\u0000-\u001f\u007f-\u009f]/.test(value) ? undefined : value;
}

/** Validate one upstream generation projection; any missing or malformed field is absent. */
export function normalizeLiveUpstreamGeneration(value: unknown): LiveUpstreamGenerationFacts | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const result: LiveUpstreamGenerationFacts = {};
  for (const key of ["adapterEvents", "relayedEvents", "semanticBytes", "sideEffectEvents", "terminalEvents"] as const) {
    if (count(row[key])) result[key] = row[key];
  }
  for (const key of ["genStartMs", "lastOutputMs", "firstOutputMs"] as const) {
    if (offset(row[key])) result[key] = row[key];
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Validate a live snapshot from an authenticated management response. */
export function normalizeClientDeliveryLiveSnapshot(value: unknown): ClientDeliveryLiveSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.requestId !== "string" || row.requestId.length === 0
    || row.requestId.length > MAX_REQUEST_ID_LENGTH || /[\u0000-\u0020\u007f-\u009f]/.test(row.requestId)) return undefined;
  if (!count(row.timestamp) || !count(row.sampledAt)) return undefined;
  if (!offset(row.elapsedMs)) return undefined;
  const model = label(row.model);
  const provider = label(row.provider);
  if (!model || !provider) return undefined;
  const clientDelivery = normalizeClientDelivery(row.clientDelivery);
  const upstreamGeneration = normalizeLiveUpstreamGeneration(row.upstreamGeneration);
  return {
    requestId: row.requestId,
    timestamp: row.timestamp,
    model,
    provider,
    ...(clientDelivery ? { clientDelivery } : {}),
    ...(upstreamGeneration ? { upstreamGeneration } : {}),
    sampledAt: row.sampledAt,
    elapsedMs: row.elapsedMs,
  };
}
