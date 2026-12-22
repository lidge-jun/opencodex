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
 * The opt-in compression is synchronous on purpose. An await at the physical-send boundary would open a gap
 * between dispatch admission (credential selection, attempt receipts, live reserve policy) and the
 * send itself. The cost is bounded instead: bodies above {@link MAX_COMPRESSIBLE_BODY_BYTES} are sent
 * as they are, which keeps the event-loop block to tens of milliseconds on ordinary hardware.
 */
export type UpstreamRequestCompression = "off" | "gzip" | "zstd";

/** Below this the header overhead outweighs any saving. */
export const MIN_COMPRESSIBLE_BODY_BYTES = 1024;
/** Above this the synchronous compression block is no longer negligible; send identity. */
export const MAX_COMPRESSIBLE_BODY_BYTES = 16 * 1024 * 1024;

/**
 * NanoGPT runs behind Vercel, whose request-body ceiling rejects image-heavy histories with HTTP
 * 413 `FUNCTION_PAYLOAD_TOO_LARGE` well before the model's token window is full. Gzip can reduce the
 * lossless JSON below that wire ceiling; NanoGPT accepts gzip but not zstd.
 */
const NANOGPT_CHAT_RESPONSES = /^https:\/\/(?:api\.)?nano-gpt\.com\/api\/v1\/(?:chat\/completions|responses)$/;
export const NANOGPT_AUTO_COMPRESSION_MIN_BYTES = 4 * 1024 * 1024;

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

type BackgroundGzip = (body: string) => Promise<Uint8Array>;
const gzipOnWorkerThread = promisify<Buffer, { level: number; chunkSize: number }, Buffer>(gzip);
const defaultBackgroundGzip: BackgroundGzip = body =>
  gzipOnWorkerThread(Buffer.from(body, "utf8"), { level: 1, chunkSize: 1024 * 1024 });

let compressor: Compressor = defaultCompressor;
let backgroundGzip: BackgroundGzip = defaultBackgroundGzip;
let maxBodyBytes = MAX_COMPRESSIBLE_BODY_BYTES;

/** Test seam: replace the codec (failure injection) and the size ceiling; null restores defaults. */
export function setUpstreamRequestCompressionForTests(next: {
  compressor?: Compressor | null; backgroundGzip?: BackgroundGzip | null; maxBodyBytes?: number | null;
}): void {
  if (next.backgroundGzip !== undefined) backgroundGzip = next.backgroundGzip ?? defaultBackgroundGzip;
  if (next.compressor !== undefined) compressor = next.compressor ?? defaultCompressor;
  if (next.maxBodyBytes !== undefined) maxBodyBytes = next.maxBodyBytes ?? MAX_COMPRESSIBLE_BODY_BYTES;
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
  mode: UpstreamRequestCompression = currentUpstreamRequestCompression(),
): CompressedUpstreamBody | null {
  if (mode === "off" || typeof body !== "string" || !isCanonicalCodexResponsesUrl(target)) return null;
  if (headers.has("content-encoding")) return null;
  const size = Buffer.byteLength(body, "utf8");
  if (size < MIN_COMPRESSIBLE_BODY_BYTES || size > maxBodyBytes) return null;
  try {
    return { body: compressor(mode, body), encoding: mode };
  } catch {
    // Deliberately silent: the error could only describe the body, and identity is still correct.
    return null;
  }
}

/**
 * Gzip a large NanoGPT Chat/Responses body so it stays under the host's payload cap. Returns null
 * at once for every other send, which then stays synchronous.
 *
 * These bodies are several MiB and need no opt-in, so the work runs off the event loop. The caller
 * must run its admission, credential and abort checks after this settles, next to the send.
 */
export function gzipNanoGptRequestBody(
  target: string,
  body: unknown,
  headers: Headers,
): Promise<CompressedUpstreamBody | null> | null {
  if (typeof body !== "string" || !isNanoGptChatResponsesUrl(target) || headers.has("content-encoding")) return null;
  const size = Buffer.byteLength(body, "utf8");
  if (size < NANOGPT_AUTO_COMPRESSION_MIN_BYTES || size > maxBodyBytes) return null;
  return backgroundGzip(body).then(
    bytes => ({ body: Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength), encoding: "gzip" as const }),
    // Silent for the same reason as above: identity is still correct.
    () => null,
  );
}
