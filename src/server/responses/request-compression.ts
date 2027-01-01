import { Buffer } from "node:buffer";
import { promisify } from "node:util";
import { constants, gzip, zstdCompressSync } from "node:zlib";
import type { OcxConfig } from "../../types";
import { isCanonicalCodexResponsesUrl } from "../../lib/canonical-codex-url";

export { isCanonicalCodexResponsesUrl };

/**
 * Opt-in compression of outbound native ChatGPT Responses HTTP request bodies (#7247), plus
 * automatic gzip for large NanoGPT Chat/Responses bodies that would otherwise trip Vercel's
 * ~4.5 MB request-body cap.
 *
 * Codex re-sends the whole conversation on every turn. When that turn travels over HTTP the body
 * reaches `chatgpt.com` identity-encoded, which on a metered egress is the dominant cost of
 * running Codex through the proxy. The backend already accepts coded request bodies: Codex CLI
 * itself sends `content-encoding: zstd` there (see `src/server/request-decompress.ts`).
 *
 * Applied only at the final HTTP send (`sendWithConnectionPolicy`), after the WebSocket decision
 * and plugin rewrites, so WebSocket frames and destinations other than canonical Codex and NanoGPT are untouched.
 *
 * This step is synchronous on purpose for normal bodies. An await at the physical-send boundary
 * would open a gap between dispatch admission (credential selection, attempt receipts, live reserve
 * policy) and the send itself. The synchronous cost is bounded by {@link MAX_COMPRESSIBLE_BODY_BYTES}.
 * Large NanoGPT bodies and canonical ChatGPT bodies above {@link MAX_COMPRESSIBLE_BODY_BYTES}
 * (up to {@link MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES}) are compressed off the event loop by
 * {@link prepareUpstreamRequestBody} before the attempt's checks, and this step only picks up the
 * result (#10183).
 */
export type UpstreamRequestCompression = "off" | "gzip" | "zstd";

/** Below this the header overhead outweighs any saving. */
export const MIN_COMPRESSIBLE_BODY_BYTES = 1024;
/** Above this the synchronous compression block is no longer negligible; larger canonical bodies use background compression. */
export const MAX_COMPRESSIBLE_BODY_BYTES = 16 * 1024 * 1024;
/** Upper bound on off-event-loop canonical ChatGPT body compression to keep transient memory bounded (#10183). */
export const MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES = 128 * 1024 * 1024;

/**
 * NanoGPT runs behind Vercel, whose request-body ceiling rejects image-heavy histories with HTTP
 * 413 `FUNCTION_PAYLOAD_TOO_LARGE` well before the model's token window is full. Gzip can reduce the
 * lossless JSON below that wire ceiling; NanoGPT accepts gzip but not zstd.
 */
const NANOGPT_CHAT_RESPONSES = /^https:\/\/(?:api\.)?nano-gpt\.com\/api\/v1\/(?:chat\/completions|responses)$/;
export const NANOGPT_AUTO_COMPRESSION_MIN_BYTES = 4 * 1024 * 1024;
const MAX_BACKGROUND_GZIPS = 2;
/** Far above a normal run (well under a second). After it the request no longer waits for the job. */
const BACKGROUND_GZIP_TIMEOUT_MS = 10_000;

/** True for NanoGPT's Chat and Responses endpoints; their host limits large request bodies. */
export function isNanoGptChatResponsesUrl(url: string): boolean {
  return NANOGPT_CHAT_RESPONSES.test(url);
}

/** Anything other than an explicit codec, including a malformed hand edit, means off. */
export function resolveUpstreamRequestCompression(value: unknown): UpstreamRequestCompression {
  return value === "gzip" || value === "zstd" ? value : "off";
}

// The live server config object, installed once at startup by `setLiveStateStoreConfig`. Live
// reconciliation mutates that object in place, so the field is read per send rather than copied.
let boundConfig: Pick<OcxConfig, "upstreamRequestCompression"> | null = null;

export function bindUpstreamRequestCompressionConfig(config: Pick<OcxConfig, "upstreamRequestCompression"> | null): void {
  boundConfig = config;
}

export function currentUpstreamRequestCompression(): UpstreamRequestCompression {
  return resolveUpstreamRequestCompression(boundConfig?.upstreamRequestCompression);
}

/**
 * Codec for canonical ChatGPT bodies above {@link MAX_COMPRESSIBLE_BODY_BYTES} (#10183).
 * Explicit `"gzip"` / `"zstd"` selects that codec; unset defaults to `"zstd"` (matching Codex CLI's
 * wire encoding to chatgpt.com); explicit `"off"` or an invalid value disables compression.
 */
function resolveLargeCanonicalCompressionMode(
  configured: unknown = boundConfig?.upstreamRequestCompression,
): Exclude<UpstreamRequestCompression, "off"> | null {
  if (configured === "gzip" || configured === "zstd") return configured;
  if (configured === undefined) return "zstd";
  return null;
}

// ArrayBuffer-backed bytes, accepted by fetch without another input conversion.
type CodedBytes = Buffer<ArrayBuffer>;
type Compressor = (mode: Exclude<UpstreamRequestCompression, "off">, body: string) => CodedBytes;

const defaultCompressor: Compressor = (mode, body) => {
  if (mode === "gzip") {
    // Native string input avoids a full-body UTF-8 Buffer; only view the coded output as a Buffer.
    const bytes = Bun.gzipSync(body, { level: 1 });
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return zstdCompressSync(Buffer.from(body, "utf8"), { params: { [constants.ZSTD_c_compressionLevel]: 3 } }) as CodedBytes;
};

type BackgroundCompressor = (body: string) => Promise<Uint8Array>;
const gzipOnWorkerThread = promisify<Buffer, { level: number; chunkSize: number }, Buffer>(gzip);
const defaultBackgroundGzip: BackgroundCompressor = body =>
  gzipOnWorkerThread(Buffer.from(body, "utf8"), { level: 1, chunkSize: 1024 * 1024 });
const defaultBackgroundZstd: BackgroundCompressor = body =>
  Bun.zstdCompress(body, { level: 3 });

let compressor: Compressor = defaultCompressor;
let backgroundGzip: BackgroundCompressor = defaultBackgroundGzip;
let backgroundZstd: BackgroundCompressor = defaultBackgroundZstd;
let maxBodyBytes = MAX_COMPRESSIBLE_BODY_BYTES;
let maxBackgroundBodyBytes = MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES;
let gzipTimeoutMs = BACKGROUND_GZIP_TIMEOUT_MS;

/** Test seam: replace the codecs (failure injection), time limit and size ceilings; null restores defaults. */
export function setUpstreamRequestCompressionForTests(next: {
  compressor?: Compressor | null;
  backgroundGzip?: BackgroundCompressor | null;
  backgroundZstd?: BackgroundCompressor | null;
  maxBodyBytes?: number | null;
  maxBackgroundBodyBytes?: number | null;
  gzipTimeoutMs?: number | null;
}): void {
  if (next.backgroundGzip !== undefined) backgroundGzip = next.backgroundGzip ?? defaultBackgroundGzip;
  if (next.backgroundZstd !== undefined) backgroundZstd = next.backgroundZstd ?? defaultBackgroundZstd;
  if (next.compressor !== undefined) compressor = next.compressor ?? defaultCompressor;
  if (next.gzipTimeoutMs !== undefined) gzipTimeoutMs = next.gzipTimeoutMs ?? BACKGROUND_GZIP_TIMEOUT_MS;
  if (next.maxBodyBytes !== undefined) maxBodyBytes = next.maxBodyBytes ?? MAX_COMPRESSIBLE_BODY_BYTES;
  if (next.maxBackgroundBodyBytes !== undefined) maxBackgroundBodyBytes = next.maxBackgroundBodyBytes ?? MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES;
}

export interface CompressedUpstreamBody {
  body: CodedBytes;
  encoding: Exclude<UpstreamRequestCompression, "off">;
}

/**
 * Compress one final HTTP send body when the operator opted in and the send is eligible.
 *
 * Returns null — send unchanged — for any other destination, a non-string body (an already coded
 * buffer or a stream, which also makes nested passes idempotent), a request that already declares
 * a `content-encoding`, a body outside the size window, or a codec failure. A failure never fails
 * the request: identity is what the proxy sent before this option existed.
 */
export function compressUpstreamRequestBody(
  target: string,
  body: unknown,
  headers: Headers,
  mode?: UpstreamRequestCompression,
  prepared?: PreparedUpstreamBody,
): CompressedUpstreamBody | null {
  if (isLargeNanoGptBody(target, body, headers)) {
    const ready = prepared?.take(body);
    return ready === undefined ? encode("gzip", body) : ready;
  }
  if (typeof body !== "string" || !isCanonicalCodexResponsesUrl(target) || headers.has("content-encoding")) {
    prepared?.discardIfSingleUse();
    return null;
  }
  const size = Buffer.byteLength(body, "utf8");
  if (size > maxBodyBytes) {
    if (size > maxBackgroundBodyBytes) {
      prepared?.discardIfSingleUse();
      return null;
    }
    const expected = mode === undefined
      ? resolveLargeCanonicalCompressionMode()
      : (mode === "off" ? null : mode);
    if (!expected) {
      prepared?.discardIfSingleUse();
      return null;
    }
    const ready = prepared?.take(body);
    return ready && ready.encoding === expected ? ready : null;
  }
  prepared?.discardIfSingleUse();
  const syncMode = mode ?? currentUpstreamRequestCompression();
  if (syncMode === "off" || size < MIN_COMPRESSIBLE_BODY_BYTES) return null;
  return encode(syncMode, body);
}

function encode(mode: Exclude<UpstreamRequestCompression, "off">, body: string): CompressedUpstreamBody | null {
  try {
    return { body: compressor(mode, body), encoding: mode };
  } catch {
    // Deliberately silent: the error could only describe the body, and identity is still correct.
    return null;
  }
}

/** Chat and Responses bodies that NanoGPT's host may reject for their size. */
function isLargeNanoGptBody(target: string, body: unknown, headers: Headers): body is string {
  if (typeof body !== "string" || !isNanoGptChatResponsesUrl(target) || headers.has("content-encoding")) return false;
  const size = Buffer.byteLength(body, "utf8");
  return size >= NANOGPT_AUTO_COMPRESSION_MIN_BYTES && size <= maxBodyBytes;
}

export class PreparedUpstreamBody {
  constructor(
    private source: string | undefined,
    private coded: CompressedUpstreamBody | null,
    private readonly releaseOnMismatch = false,
  ) {}

  /** The coded bytes, null when the codec failed, or undefined when they do not belong to this body. */
  take(body: string): CompressedUpstreamBody | null | undefined {
    if (this.source === undefined || this.source !== body) {
      if (this.releaseOnMismatch) {
        this.source = undefined;
        this.coded = null;
      }
      return undefined;
    }
    const coded = this.coded;
    // A send can pass this step twice. Without bytes there is nothing to use up, so the answer stays "uncompressed".
    if (!coded) return null;
    this.source = undefined;
    this.coded = null;
    return coded;
  }

  discardIfSingleUse(): void {
    if (!this.releaseOnMismatch) return;
    this.source = undefined;
    this.coded = null;
  }
}

interface WaitingGzip { start(): void; giveUp(reason: unknown): void }
/** Jobs that have not ended, including overdue ones: a codec that was started cannot be stopped. */
let runningGzips = 0;
let overdueGzips = 0;
const waitingGzips: WaitingGzip[] = [];

function releaseGzipPlace(): void {
  const next = waitingGzips.shift();
  if (next) next.start(); // The place passes on, so the count stays the same.
  else runningGzips -= 1;
}

async function takeGzipPlace(signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (runningGzips < MAX_BACKGROUND_GZIPS) { runningGzips += 1; return; }
  if (overdueGzips >= MAX_BACKGROUND_GZIPS) throw new Error("every gzip place is overdue");
  const turn = Promise.withResolvers<void>();
  const leave = (): void => { waitingGzips.splice(waitingGzips.indexOf(waiting), 1); turn.reject(signal!.reason); };
  const waiting: WaitingGzip = {
    start: () => { signal?.removeEventListener("abort", leave); turn.resolve(); },
    giveUp: reason => { signal?.removeEventListener("abort", leave); turn.reject(reason); },
  };
  signal?.addEventListener("abort", leave, { once: true });
  waitingGzips.push(waiting);
  await turn.promise;
}

/** Canonical ChatGPT Responses/compact bodies above the sync ceiling that compress off the event loop (#10183). */
function largeCanonicalCompression(
  target: string,
  body: unknown,
  headers: Headers,
): { encoding: Exclude<UpstreamRequestCompression, "off">; size: number } | null {
  if (typeof body !== "string" || !isCanonicalCodexResponsesUrl(target) || headers.has("content-encoding")) return null;
  const encoding = resolveLargeCanonicalCompressionMode();
  if (!encoding) return null;
  const size = Buffer.byteLength(body, "utf8");
  return size > maxBodyBytes && size <= maxBackgroundBodyBytes ? { encoding, size } : null;
}

/**
 * Rejects as soon as the caller cancels or the job is overdue. The job keeps its place until it really
 * ends, so there are never more jobs than places. Once every place is overdue nobody waits for one.
 */
async function compressInTurn(
  body: string,
  encoding: Exclude<UpstreamRequestCompression, "off">,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  await takeGzipPlace(signal);
  const limit = Promise.withResolvers<never>();
  let overdue = false;
  const timer = setTimeout(() => {
    overdue = true;
    overdueGzips += 1;
    const reason = new Error(`${encoding} timed out`);
    limit.reject(reason);
    if (overdueGzips >= MAX_BACKGROUND_GZIPS) for (const waiting of waitingGzips.splice(0)) waiting.giveUp(reason);
  }, gzipTimeoutMs);
  const runCodec = encoding === "zstd" ? backgroundZstd : backgroundGzip;
  const codec = (async () => { signal?.throwIfAborted(); return runCodec(body); })().finally(() => {
    clearTimeout(timer);
    if (overdue) overdueGzips -= 1;
    releaseGzipPlace();
  });
  const job = Promise.race([codec, limit.promise]);
  if (!signal) return job;
  const cancelled = Promise.withResolvers<never>();
  const cancel = (): void => cancelled.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try { return await Promise.race([job, cancelled.promise]); }
  finally { signal.removeEventListener("abort", cancel); }
}

/**
 * Compress a large NanoGPT body (4–16 MiB, gzip) or a large canonical ChatGPT Responses/compact body
 * (>16 MiB up to {@link MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES}, configured codec or default zstd)
 * off the event loop. Returns undefined at once for every other send, which then has nothing to wait for.
 *
 * Call it before the admission and credential checks of the attempt: it waits, first for one of
 * {@link MAX_BACKGROUND_GZIPS} places and then for the codec. A cancelled caller gives up at once with
 * the signal's reason. A codec that fails, expands a canonical body, or exceeds its time limit leaves
 * the body uncompressed, and so does a queue in which every place is overdue.
 * If a later step replaces a NanoGPT body, the final send compresses the new one synchronously; a
 * replaced canonical body above {@link MAX_COMPRESSIBLE_BODY_BYTES} is sent uncompressed so the event
 * loop is never blocked.
 */
export function prepareUpstreamRequestBody(
  target: string,
  body: unknown,
  headers: Headers,
  signal?: AbortSignal,
): Promise<PreparedUpstreamBody> | undefined {
  if (isLargeNanoGptBody(target, body, headers)) return prepareBody(body, "gzip", undefined, signal);
  const canonical = largeCanonicalCompression(target, body, headers);
  return canonical ? prepareBody(body as string, canonical.encoding, canonical.size, signal) : undefined;
}

/** Compatibility alias retained for existing callers (`http-send.ts`, NanoGPT admission tests). */
export const prepareNanoGptRequestBody = prepareUpstreamRequestBody;

async function prepareBody(
  body: string,
  encoding: Exclude<UpstreamRequestCompression, "off">,
  shrinkBelowBytes: number | undefined,
  signal: AbortSignal | undefined,
): Promise<PreparedUpstreamBody> {
  let coded: CompressedUpstreamBody | null = null;
  try {
    const bytes = await compressInTurn(body, encoding, signal);
    if (bytes.byteLength > 0 && (shrinkBelowBytes === undefined || bytes.byteLength < shrinkBelowBytes)) {
      coded = { body: Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength), encoding };
    }
  } catch { /* Silent for the same reason as above: identity is still correct. */ }
  signal?.throwIfAborted();
  const singleUse = shrinkBelowBytes !== undefined;
  return new PreparedUpstreamBody(singleUse && !coded ? undefined : body, coded, singleUse);
}
