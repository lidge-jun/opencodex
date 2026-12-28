import { chargeRequestContainers, countRequestContainersFrom, RequestContainerCapacityError } from "./request-container-budget";
import { Buffer } from "node:buffer";
import { gunzipSync, inflateRawSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { JsonContainerCounter, jsonContainerLimitMessage } from "../lib/json-container-count";
import type { TranslatorBudget } from "../lib/translator-budget";
import { growInboundBodyReservation, inboundBodyReservation, updateInboundBodyReservation } from "./inbound-body-budget";
import { serializedJsonByteLength } from "./json-serialized-bytes";
import { recordRequestBodyFacts, recordRequestBodyReceiveMs } from "./request-body-facts";

/**
 * Request-body decompression for the /v1/responses data plane.
 *
 * Codex CLI compresses Responses HTTP bodies with zstd when its
 * `enable_request_compression` feature fires (default ON): auth is the codex
 * backend AND the provider is the built-in `openai` id (codex-rs client.rs
 * responses_request_compression). Under Design B injection the provider id IS
 * `openai`, so the HTTP fallback path (WebSocket unavailable) delivers
 * `content-encoding: zstd` bodies that `req.json()` cannot parse.
 */

/**
 * Cap decompressed request bodies (a compressed bomb must not inflate unbounded). Codex compresses
 * EVERY responses request with zstd (no size threshold), and image-heavy histories inflate fast:
 * ~12 full-res screenshots as base64 already cross 64MB decompressed. The proxy is fed by the user's
 * own local Codex over loopback, so the bomb threat is weak; this cap is really an OOM guard. Keep it
 * generous enough that ordinary multi-image sessions decode, while still bounding a runaway body.
 */
export const MAX_DECOMPRESSED_BODY_BYTES = 256 * 1024 * 1024;

/**
 * Hard ceiling on the opt-in `maxInboundBodyBytes` (#3573).
 *
 * The opt-in exists because a 922k-token session serializes past the 256 MiB default, and the
 * request that crosses it is the compaction request itself — so the session can no longer
 * shrink and is stuck. An UNBOUNDED inbound cap is not an acceptable answer: this admission
 * limit is the only thing standing between one request and the process heap, and
 * `readBoundedJsonRequestBody` materializes the body several times over (retained wire bytes,
 * decoded bytes, the decoded string, the serialized measurement string, and the parsed object
 * graph), so peak RSS is a MULTIPLE of whatever is admitted here. 512 MiB is the largest value
 * that keeps that multiple survivable on an ordinary machine, and it is what #3573 asked for.
 */
export const MAX_CONFIGURABLE_INBOUND_BODY_BYTES = 512 * 1024 * 1024;

/** Floor for the opt-in. Below this an ordinary multi-image turn cannot be admitted at all. */
export const MIN_CONFIGURABLE_INBOUND_BODY_BYTES = 1024 * 1024;

/**
 * Resolve the configured inbound admission limit, clamped to the supported range.
 *
 * Pure and total on purpose: the schema in `src/config.ts` degrades an invalid hand edit to
 * `undefined` rather than failing the parse, so the schema cannot be the place the ceiling is
 * enforced. Every caller resolves through here, which makes this the single auditable bound
 * regardless of how the config object was produced.
 *
 * Omitted, zero, or non-finite = the 256 MiB default, so an unconfigured proxy admits exactly
 * what it admits today.
 */
export function resolveInboundBodyLimitBytes(configured: number | undefined): number {
  if (configured === undefined || !Number.isFinite(configured) || configured <= 0) {
    return MAX_DECOMPRESSED_BODY_BYTES;
  }
  return Math.min(
    Math.max(Math.floor(configured), MIN_CONFIGURABLE_INBOUND_BODY_BYTES),
    MAX_CONFIGURABLE_INBOUND_BODY_BYTES,
  );
}

/**
 * Render a byte count, or nothing at all. `DecompressedBodyTooLargeError` accepts non-finite
 * and untyped values from legacy callers and deliberately keeps them out of its own message;
 * the client-facing message inherits that rule rather than printing `NaN MB`.
 */
function megabytes(bytes: number): string | null {
  return Number.isFinite(bytes) && bytes >= 0 && bytes <= Number.MAX_SAFE_INTEGER
    ? (bytes / (1024 * 1024)).toFixed(1)
    : null;
}

const INBOUND_CEILING_MB = (MAX_CONFIGURABLE_INBOUND_BODY_BYTES / (1024 * 1024)).toFixed(1);

/**
 * Compression-bomb bound (#3023). A zstd frame of about 8 KiB inflates to 256 MiB, and the
 * concurrent inbound budget reserves only the bytes on the wire, so the absolute limit alone lets
 * a few tiny requests allocate the whole budget many times over. Now that Remote Link Children send
 * zstd bodies by default, every encoded body may decode to at most
 * max(COMPRESSED_BODY_RATIO_FLOOR_BYTES, COMPRESSED_BODY_RATIO_LIMIT x its wire bytes), and never
 * past the absolute limit. zlib stops inflating at that size, so memory and time are bounded by it.
 * 200 follows Apache mod_deflate's DeflateInflateRatioLimit; agent request bodies measured about
 * 2.5x, and a body that decodes to 8 MiB or less is never refused for its ratio.
 */
export const COMPRESSED_BODY_RATIO_LIMIT = 200;
export const COMPRESSED_BODY_RATIO_FLOOR_BYTES = 8 * 1024 * 1024;

/** The most an encoded body of `wireBytes` may decode to under `maxBytes`. */
export function compressedBodyDecodeLimit(wireBytes: number, maxBytes: number): number {
  return Math.min(maxBytes, Math.max(COMPRESSED_BODY_RATIO_FLOOR_BYTES, wireBytes * COMPRESSED_BODY_RATIO_LIMIT));
}

/**
 * What an encoded body is expected to decode to, as a multiple of its wire bytes. The ratio limit above
 * is a guard against bombs, not an estimate: charging 200x made any body over 1.3 MiB hold 256 MiB for
 * its whole upload, so two uploads filled a 512 MiB budget and everything else waited or got a 503. Of
 * 302,522 encoded agent bodies measured, 99.97% decoded to no more than max(8 MiB, 4 x wire bytes).
 */
export const COMPRESSED_BODY_EXPECTED_RATIO = 4;

/** The reservation an encoded body of `wireBytes` starts with. A larger one grows it before it decodes further. */
export function compressedBodyReservation(wireBytes: number, maxBytes: number): number {
  return Math.min(compressedBodyDecodeLimit(wireBytes, maxBytes),
    Math.max(COMPRESSED_BODY_RATIO_FLOOR_BYTES, wireBytes * COMPRESSED_BODY_EXPECTED_RATIO));
}

export class UnsupportedContentEncodingError extends Error {
  constructor(readonly encoding: string) {
    super(`Unsupported content-encoding: ${encoding}`);
  }
}

export type BodySizeMeasurement =
  | "declared_wire"
  | "observed_wire_lower_bound"
  | "decoded_exact"
  | "decoded_lower_bound";

export class DecompressedBodyTooLargeError extends Error {
  readonly measurement: BodySizeMeasurement | null;

  constructor(
    readonly bytes: number,
    readonly limit: number = MAX_DECOMPRESSED_BODY_BYTES,
    measurement: BodySizeMeasurement | null = null,
  ) {
    // Legacy callers supply no provenance. Only fixed categories and finite
    // numbers may reach the public message, including calls from untyped code.
    const category = measurement === "declared_wire" || measurement === "observed_wire_lower_bound"
      || measurement === "decoded_exact" || measurement === "decoded_lower_bound"
      ? measurement : null;
    const suffix = category !== null && Number.isFinite(bytes) && bytes >= 0
      && Number.isFinite(limit) && limit >= 0
      ? ` [measurement=${category}; bytes=${bytes}]` : "";
    super(`Decompressed request body exceeds ${Number.isFinite(limit) ? limit : "unknown"} bytes${suffix}`);
    this.measurement = category;
  }
}

/**
 * Name OpenCodex as the refuser, and name the lever.
 *
 * #4112 gave the UPSTREAM context refusal on `/v1/responses` its own HTTP 413 with
 * `context_length_exceeded`. That makes the two 413s on this surface look alike to a client
 * while having opposite remedies: the upstream one means the provider will not take the turn,
 * this one means the proxy never read it and a config key would have let it through. The
 * wording deliberately avoids "context window"/"context length", which `classifyError` treats
 * as evidence of an upstream context verdict.
 */
export function describeInboundBodyRefusal(error: DecompressedBodyTooLargeError, limitSource?: "xai-edit"): string {
  if (error instanceof CompressionRatioExceededError || error instanceof TooManyJsonContainersError) return error.message;
  // A lower-bound measurement stopped counting at the cap; reporting it as exact would be a lie.
  const approximate = error.measurement === "declared_wire" || error.measurement === "decoded_exact"
    ? "" : "at least ";
  const observed = megabytes(error.bytes);
  const limit = megabytes(error.limit);
  const sizes = limit === null
    ? "the body is above the inbound admission limit"
    : observed === null
      ? `the body is above the ${limit} MB inbound admission limit`
      : `the body is ${approximate}${observed} MB, above the ${limit} MB inbound admission limit`;
  if (limitSource === "xai-edit") {
    return `OpenCodex refused this xAI image edit: ${sizes}. Reduce the edit payload to fit the fixed per-request limit.`;
  }
  return `OpenCodex refused this request before reading it: ${sizes}. `
    + "This is a local proxy limit, not a provider refusal. Raise \"maxInboundBodyBytes\" in "
    + `config.json (ceiling ${INBOUND_CEILING_MB} MB) and restart the proxy, or compact the `
    + "conversation earlier.";
}

/** An encoded body that would decode past its ratio bound; inflation stopped there. */
export class CompressionRatioExceededError extends DecompressedBodyTooLargeError {
  constructor(readonly wireBytes: number, readonly ratioLimitBytes: number, limit: number) {
    super(ratioLimitBytes + 1, limit, "decoded_lower_bound");
    this.name = "CompressionRatioExceededError";
    const decoded = megabytes(ratioLimitBytes) ?? "the";
    this.message = `OpenCodex refused this request before reading it: its compressed body (${Number.isSafeInteger(wireBytes) ? wireBytes : "?"} bytes) `
      + `expands past ${decoded} MB, more than ${COMPRESSED_BODY_RATIO_LIMIT} times its size. This is a local guard against `
      + "compression bombs, not a provider refusal; send the body uncompressed or with less repeated content.";
  }
}

/** Inflation stopped at the caller's reservation, below every limit. The body itself is not refused yet. */
class DecodeReservationExceededError extends Error {}

/**
 * A client body with more objects and arrays than the proxy accepts. It is a body that is too large, so
 * every route answers it in the format it already uses for one.
 */
export class TooManyJsonContainersError extends DecompressedBodyTooLargeError {
  constructor(readonly containerLimit: number, bytes: number, limit: number) {
    super(bytes, limit, "decoded_lower_bound");
    this.name = "TooManyJsonContainersError";
    this.message = jsonContainerLimitMessage(containerLimit);
  }
}

/**
 * Requests the proxy builds for itself from a body it already accepted. Translation can add objects, so
 * counting these again could refuse an accepted request halfway and look like a failed target.
 */
const internalBodies = new WeakSet<Request>();

export function markInternalRequestBody(req: Request): Request {
  internalBodies.add(req);
  return req;
}

function assertBodySizeWithinLimit(
  body: Uint8Array,
  maxBytes: number,
  measurement: BodySizeMeasurement = "decoded_exact",
): Uint8Array {
  if (body.byteLength > maxBytes) throw new DecompressedBodyTooLargeError(body.byteLength, maxBytes, measurement);
  return body;
}

function declaredBodyLength(req: Request): number | null {
  const raw = req.headers.get("content-length");
  if (raw === null || raw.trim() === "") return null;
  const length = Number(raw);
  return Number.isFinite(length) && length >= 0 ? length : null;
}

function cancelStreamWithoutWaiting(stream: ReadableStream<Uint8Array> | null, reason: unknown): void {
  if (!stream || stream.locked) return;
  try {
    void stream.cancel(reason).catch(() => undefined);
  } catch {
    // A non-standard stream may throw synchronously from cancel().
  }
}

function cancelReaderWithoutWaiting(reader: ReadableStreamDefaultReader<Uint8Array>, reason: unknown): void {
  // Request.clone() tees can leave cancel() pending until the other branch
  // drains. Cancellation must never extend this reader's own admission bound.
  try {
    void reader.cancel(reason).catch(() => undefined);
  } catch {
    // A non-standard reader may throw synchronously from cancel().
  }
}

async function readRequestBodyBytesBoxCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal?: AbortSignal,
  largeJsonLength?: number,
  containers?: JsonContainerCounter,
  countFrom = 0,
): Promise<{ bytes: Uint8Array | undefined }> {
  if (signal?.aborted) {
    cancelStreamWithoutWaiting(body, signal.reason);
    throw signal.reason;
  }
  if (!body) return { bytes: new Uint8Array(0) };

  const reader = body.getReader();
  // Keep one geometric buffer instead of one object per transport chunk. A
  // hostile peer can fragment a bounded payload into arbitrarily many chunks.
  let retained = new Uint8Array(Math.min(maxBytes, 64 * 1024));
  // Limit virtual reservations even if the client lies. Larger bodies still
  // use the ordinary geometric reader and the same configured byte limit.
  let reserve = largeJsonLength !== undefined && largeJsonLength <= 16 * 1024 * 1024
    && typeof ArrayBuffer.prototype.resize === "function" ? largeJsonLength : 0;
  let retainedBytes = 0;
  let countedBytes = 0;
  let aborted = false;
  let abortReason: unknown;
  let cancellationStarted = false;
  const cancel = (reason: unknown): void => {
    if (cancellationStarted) return;
    cancellationStarted = true;
    cancelReaderWithoutWaiting(reader, reason);
  };
  const onAbort = (): void => {
    aborted = true;
    abortReason = signal?.reason;
    cancel(abortReason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // Close the narrow race between the preflight check and listener install.
  if (signal?.aborted) onAbort();

  try {
    while (true) {
      if (aborted) throw abortReason;
      const { value, done } = await reader.read();
      // cancel() can resolve a pending read as EOF. Preserve the caller's
      // original abort reason instead of misclassifying that as a clean body.
      if (aborted) throw abortReason;
      if (done) {
        // JSON consumes the view locally. Multipart callers still get an exact backing buffer.
        if (largeJsonLength !== undefined && retainedBytes >= 2 * 1024 * 1024) {
          return { bytes: retained.subarray(0, retainedBytes) };
        }
        return {
          bytes: retainedBytes === retained.byteLength
            ? retained
            : retained.slice(0, retainedBytes),
        };
      }
      if (!value || value.byteLength === 0) continue;

      if (value.byteLength > maxBytes - retainedBytes) {
        const error = new DecompressedBodyTooLargeError(retainedBytes + value.byteLength, maxBytes, "observed_wire_lower_bound");
        cancel(error);
        throw error;
      }

      const required = retainedBytes + value.byteLength;
      if (required > retained.byteLength) {
        // For large JSON streams, commit pages as data arrives. Never trust a
        // declared length as proof of bytes received or as an admission limit.
        const capacity = Math.min(maxBytes, Math.max(retained.byteLength * 2, required));
        if (retained.buffer.resizable && required <= retained.buffer.maxByteLength) {
          retained.buffer.resize(Math.min(capacity, retained.buffer.maxByteLength));
        } else {
          let grown: Uint8Array<ArrayBuffer> | undefined;
          if (reserve > capacity) {
            try {
              grown = new Uint8Array(new ArrayBuffer(capacity, { maxByteLength: reserve }));
            } catch (error) {
              if (!(error instanceof RangeError)) throw error;
            }
          }
          reserve = 0;
          grown ??= new Uint8Array(capacity);
          grown.set(retained.subarray(0, retainedBytes));
          retained = grown;
        }
      }
      retained.set(value, retainedBytes);
      retainedBytes = required;
      // A body has fewer containers than bytes, so a short one needs no count.
      if (containers && retainedBytes > countFrom) {
        if (containers.add(retained.subarray(countedBytes, retainedBytes))) {
          throw new TooManyJsonContainersError(containers.limit, retainedBytes, maxBytes);
        }
        countedBytes = retainedBytes;
      }
    }
  } catch (error) {
    const failure = aborted ? abortReason : error;
    cancel(failure);
    throw failure;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // A pending cancellation can retain the lock briefly; never await it.
    }
  }
}

function inflateDeflateBody(compressed: Uint8Array<ArrayBuffer>, opts: { maxOutputLength: number }): Uint8Array {
  // HTTP "deflate" appears both zlib-wrapped and raw in the wild (Bun.deflateSync emits raw,
  // which the previous Bun.inflateSync accepted). Try zlib-wrapped first, fall back to raw —
  // but never swallow the size-cap abort.
  try {
    return inflateSync(compressed, opts);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ERR_BUFFER_TOO_LARGE") throw err;
    return inflateRawSync(compressed, opts);
  }
}

export function decodeRequestBody(
  raw: Uint8Array,
  contentEncoding: string | null,
  maxBytes: number = MAX_DECOMPRESSED_BODY_BYTES,
  reservedBytes: number = Infinity,
): Uint8Array {
  const encoding = (contentEncoding ?? "").trim().toLowerCase();
  if (encoding === "" || encoding === "identity") return assertBodySizeWithinLimit(raw, maxBytes);
  const compressed = raw as Uint8Array<ArrayBuffer>;
  // `maxOutputLength` makes zlib abort DURING inflation (ERR_BUFFER_TOO_LARGE), so a
  // decompression bomb never allocates beyond the cap — checking after the fact would
  // already have paid the full allocation (review finding, PR #96). The cap is the ratio bound, or the
  // caller's reservation when that is smaller.
  const decodeLimit = compressedBodyDecodeLimit(raw.byteLength, maxBytes);
  const opts = { maxOutputLength: Math.min(decodeLimit, reservedBytes) };
  let decoded: Uint8Array;
  try {
    if (encoding === "zstd") decoded = zstdDecompressSync(compressed, opts);
    else if (encoding === "gzip" || encoding === "x-gzip") decoded = gunzipSync(compressed, opts);
    else if (encoding === "deflate") decoded = inflateDeflateBody(compressed, opts);
    // Multi-codings ("zstd, gzip") and unknown tokens are rejected rather than guessed.
    else throw new UnsupportedContentEncodingError(encoding);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ERR_BUFFER_TOO_LARGE") {
      if (reservedBytes < decodeLimit) throw new DecodeReservationExceededError();
      if (decodeLimit < maxBytes) throw new CompressionRatioExceededError(raw.byteLength, decodeLimit, maxBytes);
      // Inflation stopped at the cap; the full decoded size was never measured.
      throw new DecompressedBodyTooLargeError(maxBytes + 1, maxBytes, "decoded_lower_bound");
    }
    throw err;
  }
  return assertBodySizeWithinLimit(decoded, maxBytes);
}

/** When this reader started, moved past every wait for the shared budget: that is not reading or decoding time. */
interface ReadClock { startedAt: number }

async function growReservation(req: Request, bytes: number, clock?: ReadClock): Promise<void> {
  const waitingSince = performance.now();
  if (!await growInboundBodyReservation(req, bytes, req.signal)) throw new RequestContainerCapacityError();
  if (clock) clock.startedAt += performance.now() - waitingSince;
}

/**
 * Decode inside the request's reservation, so the decoded bodies held at once stay within the shared
 * budget and one more body. A body that needs more first charges everything it may decode to, then decodes again.
 * Only the client leaving ends that wait early: the upload is complete, so a deadline for receiving it is met.
 */
async function decodeReservedBody(req: Request, bytes: Uint8Array, encoding: string | null, maxBytes: number, clock?: ReadClock): Promise<Uint8Array> {
  try {
    return decodeRequestBody(bytes, encoding, maxBytes, inboundBodyReservation(req));
  } catch (error) {
    if (!(error instanceof DecodeReservationExceededError)) throw error;
  }
  await growReservation(req, compressedBodyDecodeLimit(bytes.byteLength, maxBytes), clock);
  return decodeRequestBody(bytes, encoding, maxBytes);
}

/**
 * Charge a parsed body at its largest measured size, up to what it was allowed to decode to. Number
 * literals such as 1e20 are longer once normalized, so that size can be above the reservation.
 */
async function settleParsedReservation(req: Request, wireBytes: number, measuredBytes: number, maxBytes: number, clock: ReadClock): Promise<void> {
  const reserved = inboundBodyReservation(req);
  const target = Math.min(measuredBytes, compressedBodyDecodeLimit(wireBytes, maxBytes));
  if (reserved !== undefined && target > reserved) await growReservation(req, target, clock);
  updateInboundBodyReservation(req, measuredBytes);
}

/**
 * Parse a bounded JSON request body, transparently decoding compressed payloads.
 *
 * `options.signal`, when provided, replaces `req.signal` rather than composing with
 * it. Callers that need both (for example request disconnect plus a deadline) must
 * merge them into one AbortSignal before calling.
 */
export async function readBoundedJsonRequestBody(
  req: Request,
  maxBytes: number,
  budget?: TranslatorBudget,
  options?: { emptyBodyFallback?: unknown; signal?: AbortSignal },
): Promise<unknown> {
  const clock: ReadClock = { startedAt: performance.now() };
  const encoding = req.headers.get("content-encoding");
  const declaredLength = declaredBodyLength(req);
  // Reject an honest oversized declaration before reading. Missing, malformed,
  // and dishonest declarations remain bounded by the streaming reader below.
  if (declaredLength !== null && declaredLength > maxBytes) {
    const error = new DecompressedBodyTooLargeError(declaredLength, maxBytes, "declared_wire");
    cancelStreamWithoutWaiting(req.body, error);
    throw error;
  }
  const releaseReservation = budget && declaredLength !== null && declaredLength > 0
    ? budget.observeAcceptedRequestCopy(declaredLength)
    : undefined;
  let rawBox: { bytes: Uint8Array | undefined };
  const containers = internalBodies.has(req) ? undefined : new JsonContainerCounter();
  const countFrom = containers ? countRequestContainersFrom(req, containers.limit) : 0;
  const identity = ["", "identity"].includes((encoding ?? "").trim().toLowerCase());
  try {
    const largeJsonLength = declaredLength !== null && Number.isSafeInteger(declaredLength)
      && declaredLength >= 2 * 1024 * 1024 ? declaredLength : undefined;
    rawBox = await readRequestBodyBytesBoxCapped(req.body, maxBytes, options?.signal ?? req.signal, largeJsonLength,
      identity ? containers : undefined, countFrom);
  } finally {
    releaseReservation?.();
  }
  assertBodySizeWithinLimit(rawBox.bytes!, maxBytes, "observed_wire_lower_bound");
  const rawBytes = rawBox.bytes!.byteLength;
  const releaseRaw = budget?.observeAcceptedRequestCopy(rawBytes);
  let releaseDecoded: (() => void) | undefined;
  let releaseText: (() => void) | undefined;
  try {
    let decoded: Uint8Array | undefined = await decodeReservedBody(req, rawBox.bytes!, encoding, maxBytes, clock);
    const decodedBytes = decoded.byteLength;
    if (!identity && containers && decodedBytes > countFrom && containers.add(decoded)) {
      throw new TooManyJsonContainersError(containers.limit, decodedBytes, maxBytes);
    }
    if (containers) chargeRequestContainers(req, containers.count);
    const rawDistinctFromDecoded = decoded !== rawBox.bytes;
    // Release the wire copy once decoding produced its own buffer; clearing the box drops it
    // from the async-resume frame too so it is collectable before TextDecoder.decode and JSON.parse.
    if (rawDistinctFromDecoded) rawBox.bytes = undefined;
    recordRequestBodyFacts(req, rawBytes, encoding, decodedBytes);
    releaseDecoded = !rawDistinctFromDecoded ? undefined : budget?.observeAcceptedRequestCopy(decodedBytes);
    const text = new TextDecoder().decode(decoded);
    decoded = undefined;
    rawBox.bytes = undefined;
    // Count UTF-8 without allocating another request-sized byte array for diagnostics.
    releaseText = budget?.observeAcceptedRequestCopy(Buffer.byteLength(text, "utf8"));
    if (options && "emptyBodyFallback" in options && text.trim() === "") {
      updateInboundBodyReservation(req, Math.max(rawBytes, decodedBytes));
      return options.emptyBodyFallback;
    }
    const parsed = JSON.parse(text);
    // Keep the serialized-size contract: normalization can expand numeric literals. The
    // measurement walks iteratively, so a deeply nested valid body cannot overflow the stack.
    const parsedBytes = serializedJsonByteLength(parsed);
    budget?.observeAcceptedRequestCopy(parsedBytes);
    await settleParsedReservation(req, rawBytes, Math.max(rawBytes, decodedBytes, parsedBytes), maxBytes, clock);
    recordRequestBodyReceiveMs(req, clock.startedAt, performance.now());
    return parsed;
  } finally {
    rawBox.bytes = undefined;
    releaseText?.();
    releaseDecoded?.();
    releaseRaw?.();
  }
}

/**
 * Parse a JSON data-plane body using the shared admission cap.
 *
 * `maxBytes` is the resolved per-deployment limit from `resolveInboundBodyLimitBytes()`;
 * omitting it keeps the 256 MiB default for callers with no config in scope.
 */
export function readJsonRequestBody(
  req: Request,
  budget?: TranslatorBudget,
  maxBytes: number = MAX_DECOMPRESSED_BODY_BYTES,
): Promise<unknown> {
  return readBoundedJsonRequestBody(req, maxBytes, budget);
}

/**
 * Read a non-JSON data-plane body (multipart) as decoded bytes under the same cap, declared-length
 * refusal and content-encoding handling as {@link readBoundedJsonRequestBody}.
 */
export async function readBoundedRequestBodyBytes(req: Request, maxBytes: number, signal: AbortSignal = req.signal): Promise<Uint8Array> {
  const declaredLength = declaredBodyLength(req);
  if (declaredLength !== null && declaredLength > maxBytes) {
    const error = new DecompressedBodyTooLargeError(declaredLength, maxBytes, "declared_wire");
    cancelStreamWithoutWaiting(req.body, error);
    throw error;
  }
  const rawBox = await readRequestBodyBytesBoxCapped(req.body, maxBytes, signal);
  const raw = rawBox.bytes!;
  rawBox.bytes = undefined;
  assertBodySizeWithinLimit(raw, maxBytes, "observed_wire_lower_bound");
  const decoded = await decodeReservedBody(req, raw, req.headers.get("content-encoding"), maxBytes);
  recordRequestBodyFacts(req, raw.byteLength, req.headers.get("content-encoding"), decoded.byteLength);
  updateInboundBodyReservation(req, Math.max(raw.byteLength, decoded.byteLength));
  return decoded;
}

/**
 * Admit a body the caller already parsed (a Remote Link WebSocket create, #8600) as if it had been read: its serialized
 * size is held to the same limit and observed by the same budget as the parse at the end of the bounded reader.
 */
export function admitParsedJsonRequestBody(body: unknown, maxBytes: number, budget?: TranslatorBudget): unknown {
  const parsedBytes = serializedJsonByteLength(body);
  if (parsedBytes > maxBytes) throw new DecompressedBodyTooLargeError(parsedBytes, maxBytes, "decoded_exact");
  budget?.observeAcceptedRequestCopy(parsedBytes);
  return body;
}

/**
 * A parsed body bound to the one Request it stands for (#8600). It goes with that request alone: a request the pipeline
 * builds for a combo child, a recovery or a retry is another Request and reads its own body. Taken once, like a body.
 */
const parsedBodies = new WeakMap<Request, unknown>();

export function attachParsedRequestBody(req: Request, body: unknown): void {
  parsedBodies.set(req, body);
}

export function takeParsedRequestBody(req: Request): { body: unknown } | undefined {
  if (!parsedBodies.has(req)) return undefined;
  const body = parsedBodies.get(req);
  parsedBodies.delete(req);
  return { body };
}
