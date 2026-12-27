import { normalizeRequestBodyFacts, type RequestBodyEncoding, type RequestBodyFacts } from "../usage/request-body";

export { requestBodyField } from "../usage/request-body";

/** The row side: `requestBody` on RequestLogEntry. */
export interface RequestBodyEntryField { requestBody?: RequestBodyFacts }

/**
 * Where the shared JSON body reader leaves what it measured for a request, so the request's log row
 * can carry it (#3023). One holder per Request object: the admitted-turn wrapper binds the holder of
 * the request it hands to the handler to that request's log context, and the reader fills the holder
 * of the request it reads. Nothing is retained beyond the Request itself (WeakMap).
 */
export interface RequestBodyFactsHolder {
  facts?: RequestBodyFacts;
  /** Request bytes this turn handled that `facts` does not cover: restored history, or a body its own reader took. */
  extraBytes?: number;
}

/** Everything a turn's request held in memory, for the reclaim after it ends (#10279). Never a log field. */
export function handledRequestBytes(holder: RequestBodyFactsHolder): number {
  return (holder.facts?.decodedBytes ?? 0) + (holder.extraBytes ?? 0);
}

const holders = new WeakMap<Request, RequestBodyFactsHolder>();

export function requestBodyFactsHolder(req: Request): RequestBodyFactsHolder {
  let holder = holders.get(req);
  if (!holder) { holder = {}; holders.set(req, holder); }
  return holder;
}

function encodingOf(header: string | null): RequestBodyEncoding | null {
  const value = (header ?? "").trim().toLowerCase();
  if (value === "" || value === "identity") return "identity";
  if (value === "x-gzip") return "gzip";
  return value === "zstd" || value === "gzip" || value === "deflate" ? value : null;
}

/** Called once a body was read and decoded in full. */
export function recordRequestBodyFacts(req: Request, wireBytes: number, contentEncoding: string | null, decodedBytes: number): void {
  const encoding = encodingOf(contentEncoding);
  if (encoding === null) return;
  const facts = normalizeRequestBodyFacts({ wireBytes, encoding, decodedBytes });
  if (facts) requestBodyFactsHolder(req).facts = facts;
}

/** #9434: once the body is parsed, how long reading, decoding and parsing it took. */
export function recordRequestBodyReceiveMs(req: Request, startedAt: number, endedAt: number): void {
  const facts = requestBodyFactsHolder(req).facts;
  if (facts) facts.receiveMs = Math.max(0, Math.round(endedAt - startedAt));
}

/** The log context side: the facts of the request the turn read, if it read one. */
export interface RequestBodyLogContext {
  /** Internal holder; never serialized. */
  requestBodyHolder?: RequestBodyFactsHolder;
}

export function requestBodyLogField(logCtx: RequestBodyLogContext): { requestBody?: RequestBodyFacts } {
  const facts = logCtx.requestBodyHolder?.facts;
  return facts ? { requestBody: { ...facts } } : {};
}
