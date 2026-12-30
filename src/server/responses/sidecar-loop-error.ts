import { isReplayRefusalCode, markResponseNonReplayable } from "../../lib/upstream-retry";
import type { AdapterEvent } from "../../types";
import type { FailureDetail } from "../request-log-failure-detail";
import type { SidecarLoopFailure } from "./context-overflow";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

/** Hard provider/parse failure inside a hosted loop's iteration. The eager first iteration converts it to a
 *  non-2xx jsonError; later (already-streaming) iterations surface it as an in-stream error event. */
export class LoopError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly event?: ErrorEvent,
    readonly detail?: Pick<SidecarLoopFailure, "upstreamCode" | "nonReplayable" | "verifiedPlanRefusal"> & { retryAfter?: string },
    /** A deadline this proxy enforced; logged as local failure detail, never as upstream evidence. */
    readonly localFailure?: FailureDetail,
  ) {
    super(message);
    this.name = "LoopError";
  }
}

export function loopFailure(e: LoopError): SidecarLoopFailure {
  return { status: e.status, message: e.message, ...(e.event ? { event: e.event } : {}), ...e.detail };
}

export function jsonError(status: number, message: string, event?: ErrorEvent): Response {
  const retryable = event?.retryable === false || isReplayRefusalCode(event?.code) ? event?.retryable : undefined;
  const response = new Response(JSON.stringify({ error: { message, type: event?.errorType ?? "upstream_error", code: event?.code ?? null,
    ...(retryable !== undefined ? { retryable } : {}) } }), {
    status,
    headers: { "Content-Type": "application/json", ...(retryable !== undefined ? { "x-should-retry": String(retryable) } : {}) },
  });
  if (isReplayRefusalCode(event?.code)) markResponseNonReplayable(response);
  return response;
}
