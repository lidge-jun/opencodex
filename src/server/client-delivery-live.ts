/**
 * Bounded in-memory registry for live translated Claude Messages delivery progress (#9692).
 *
 * Only a reference to the live request context and its request id/start are retained; snapshots
 * read the existing bounded counters and timestamps on demand. The registry never copies message
 * text, headers or credentials and is bounded by entry count and age. A request leaves the
 * registry when its final row is written, on handler failure, or when it exceeds the maximum age.
 */
import { sanitizeLogMetadataString } from "../lib/redact";
import { normalizeClientDelivery } from "../usage/client-delivery";
import {
  CLIENT_DELIVERY_LIVE_MAX_AGE_MS,
  type ClientDeliveryLiveSnapshot,
  type LiveUpstreamGenerationFacts,
} from "../usage/client-delivery-live";
import type { RequestLogContext } from "./request-log";

export const MAX_ACTIVE_CLIENT_DELIVERY_LIVE = 64;

interface ActiveClientDelivery {
  requestId: string;
  startedAt: number;
  logCtx: RequestLogContext;
}

const active = new Map<string, ActiveClientDelivery>();

function prune(now: number): void {
  for (const [requestId, entry] of active) {
    if (now - entry.startedAt > CLIENT_DELIVERY_LIVE_MAX_AGE_MS) active.delete(requestId);
  }
}

/** Track one translated Claude request while it is in flight. */
export function registerClientDeliveryLive(
  requestId: string,
  startedAt: number,
  logCtx: RequestLogContext,
): void {
  if (!requestId || !Number.isFinite(startedAt)) return;
  const now = Date.now();
  if (!active.has(requestId)) {
    prune(now);
    if (active.size >= MAX_ACTIVE_CLIENT_DELIVERY_LIVE) {
      let oldest: ActiveClientDelivery | undefined;
      for (const entry of active.values()) {
        if (!oldest || entry.startedAt < oldest.startedAt) oldest = entry;
      }
      if (oldest) active.delete(oldest.requestId);
    }
  }
  active.set(requestId, { requestId, startedAt, logCtx });
}

/** Stop tracking a request once its final row is committed or its handler failed. */
export function endClientDeliveryLive(requestId: string | undefined): void {
  if (requestId) active.delete(requestId);
}

export function clearClientDeliveryLiveForTests(): void {
  active.clear();
}

function offsetFrom(startedAt: number, epoch: unknown): number | undefined {
  if (typeof epoch !== "number" || !Number.isFinite(epoch)) return undefined;
  return Math.max(0, Math.min(CLIENT_DELIVERY_LIVE_MAX_AGE_MS, Math.floor(epoch - startedAt)));
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function liveUpstreamGeneration(
  entry: ActiveClientDelivery,
): LiveUpstreamGenerationFacts | undefined {
  const summary = entry.logCtx.activeAttempt?.deliverySummary;
  const generation: LiveUpstreamGenerationFacts = {};
  if (summary) {
    for (const key of ["adapterEvents", "relayedEvents", "semanticBytes", "sideEffectEvents", "terminalEvents"] as const) {
      const value = count(summary[key]);
      if (value !== undefined) generation[key] = value;
    }
  }
  const genStartMs = offsetFrom(entry.startedAt, entry.logCtx.generationStartedAt);
  const lastOutputMs = offsetFrom(entry.startedAt, entry.logCtx.lastOutputAt);
  const firstOutputMs = count(entry.logCtx.firstOutputMs);
  if (genStartMs !== undefined) generation.genStartMs = genStartMs;
  if (lastOutputMs !== undefined) generation.lastOutputMs = lastOutputMs;
  if (firstOutputMs !== undefined && firstOutputMs <= CLIENT_DELIVERY_LIVE_MAX_AGE_MS) {
    generation.firstOutputMs = firstOutputMs;
  }
  return Object.keys(generation).length > 0 ? generation : undefined;
}

/**
 * Read bounded snapshots for active requests. `requestId` narrows to one request for detail
 * polling; otherwise snapshots are ordered oldest-first like the completed log window.
 */
export function listClientDeliveryLiveSnapshots(
  options: { requestId?: string; now?: number } = {},
): ClientDeliveryLiveSnapshot[] {
  const now = options.now ?? Date.now();
  prune(now);
  const snapshots: ClientDeliveryLiveSnapshot[] = [];
  for (const entry of active.values()) {
    if (options.requestId !== undefined && entry.requestId !== options.requestId) continue;
    const clientDelivery = normalizeClientDelivery(entry.logCtx.clientDelivery);
    if (!clientDelivery) continue;
    const upstreamGeneration = liveUpstreamGeneration(entry);
    const comboModel = entry.logCtx.comboId !== undefined ? entry.logCtx.requestedModel : undefined;
    const model = sanitizeLogMetadataString(comboModel ?? entry.logCtx.model, 256) ?? "unknown";
    const provider = sanitizeLogMetadataString(
      entry.logCtx.comboId !== undefined ? "combo" : entry.logCtx.provider,
      256,
    ) ?? "unknown";
    const requestId = sanitizeLogMetadataString(entry.requestId, 256) ?? "unknown";
    snapshots.push({
      requestId,
      timestamp: entry.startedAt,
      model,
      provider,
      clientDelivery,
      ...(upstreamGeneration ? { upstreamGeneration } : {}),
      sampledAt: now,
      elapsedMs: Math.max(0, Math.min(
        CLIENT_DELIVERY_LIVE_MAX_AGE_MS,
        Math.floor(now - entry.startedAt),
      )),
    });
  }
  return snapshots.sort((a, b) => a.timestamp - b.timestamp || a.requestId.localeCompare(b.requestId));
}
