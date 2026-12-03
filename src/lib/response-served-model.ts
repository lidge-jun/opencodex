/**
 * The model an upstream reported for one response, handed from an adapter parser to the request
 * log without widening `AdapterEvent`.
 *
 * An adapter that reads a real `model` field from the upstream body (Anthropic's
 * `message_start.message.model` and non-streaming `model`) reports it here, keyed by the
 * response its parse was handed. The transport that owns the request's log context registers a
 * sink for that response and decides what to record: the report is an observation, not a
 * verdict, so `recordObservedServedModel` still applies its known-id and client-selector-echo
 * filters. A parse nobody observes (a lab harness, a unit test) reports into the void.
 */
type ServedModelSink = (model: unknown) => void;
const sinks = new WeakMap<object, ServedModelSink>();

/** Receive the model the parse of `response` reports. Returns the release. */
export function observeResponseServedModel(response: object, sink: ServedModelSink): () => void {
  sinks.set(response, sink);
  return () => {
    if (sinks.get(response) === sink) sinks.delete(response);
  };
}

/** Report the model the upstream named in the body of `response`; the sink validates it. */
export function reportResponseServedModel(response: object, model: unknown): void {
  if (model === undefined || model === null) return;
  try {
    sinks.get(response)?.(model);
  } catch {
    // Request logging is best-effort and must not affect request delivery.
  }
}
