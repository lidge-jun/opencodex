/** The request body as the proxy received it: its bytes on the wire, its Content-Encoding and the bytes it decoded to. */
export type RequestBodyEncoding = "identity" | "zstd" | "gzip" | "deflate";

export interface RequestBodyFacts {
  /** Bytes as received, before any decoding. */
  wireBytes: number;
  encoding: RequestBodyEncoding;
  /** Bytes after decoding; equal to wireBytes for identity. */
  decodedBytes: number;
  /** #9434: ms from the reader starting on the body to the parsed JSON (receive, decode, parse). */
  receiveMs?: number;
}

/** A day; a larger read time is corrupt, not slow. */
const MAX_RECEIVE_MS = 24 * 60 * 60 * 1000;

const ENCODINGS: ReadonlySet<string> = new Set(["identity", "zstd", "gzip", "deflate"]);

function byteCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Validate a stored or recorded value; anything else is absent. */
export function normalizeRequestBodyFacts(value: unknown): RequestBodyFacts | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (!byteCount(row.wireBytes) || !byteCount(row.decodedBytes) || typeof row.encoding !== "string" || !ENCODINGS.has(row.encoding)) return undefined;
  const receiveMs = Number.isSafeInteger(row.receiveMs) && (row.receiveMs as number) >= 0 && (row.receiveMs as number) <= MAX_RECEIVE_MS
    ? { receiveMs: row.receiveMs as number } : {};
  return { wireBytes: row.wireBytes, encoding: row.encoding as RequestBodyEncoding, decodedBytes: row.decodedBytes, ...receiveMs };
}

/** The persisted/row field, or nothing. */
export function requestBodyField(value: unknown): { requestBody?: RequestBodyFacts } {
  const requestBody = normalizeRequestBodyFacts(value);
  return requestBody ? { requestBody } : {};
}
