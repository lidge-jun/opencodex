import { registerProviderResponseProvenance } from "../../providers/request-pacing";
import type { AttemptWire } from "../../usage/attempt-wire";

/**
 * The wire record of a physical send rides on the Response it produced (#9434), like the Codex
 * WebSocket stage record, so the attempt that adopts the response is the one that sent it. Owned
 * body rewraps carry it through the provider response provenance set.
 */
const wireByResponse = new WeakMap<Response, AttemptWire>();
registerProviderResponseProvenance(wireByResponse);

/** Merge what one layer measured into the record of the response it produced or passed on. */
export function markAttemptWire(response: Response, fields: AttemptWire): void {
  const current = wireByResponse.get(response);
  if (current) Object.assign(current, fields);
  else wireByResponse.set(response, { ...fields });
}

export function readAttemptWire(response: Response): AttemptWire | undefined {
  return wireByResponse.get(response);
}

/**
 * Bind the wire record of the response that served the active attempt to that attempt. Held by
 * reference like the WebSocket stage record, so a socket that committed before its first event still
 * reports that event; the attempt snapshot taken when the next send starts copies it.
 */
export function adoptAttemptWire(response: Response, logCtx: { activeAttempt?: { wire?: AttemptWire } }): void {
  const wire = readAttemptWire(response);
  if (wire && logCtx.activeAttempt) logCtx.activeAttempt.wire = wire;
}
