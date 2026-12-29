export interface ResponseSendReading {
  inputTokens?: number;
  outputTokens?: number;
}

type ReadingSink = (reading: ResponseSendReading | undefined) => void;
const sinks = new WeakMap<object, ReadingSink>();

/** Receive the readings the parse of `response` reports. Returns the release. */
export function observeResponseSendReadings(response: object, sink: ReadingSink): () => void {
  sinks.set(response, sink);
  return () => {
    if (sinks.get(response) === sink) sinks.delete(response);
  };
}

export function reportResponseSendReading(response: object, reading: ResponseSendReading | undefined): void {
  sinks.get(response)?.(reading);
}
