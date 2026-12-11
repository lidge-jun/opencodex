import zlib from "node:zlib";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { ConnectFrameError } from "./framing";

/** Match the established inbound compression-bomb policy while preserving small valid frames. */
export const CURSOR_CONNECT_COMPRESSION_RATIO_LIMIT = 200;
export const CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES = 8 * 1024 * 1024;
export const CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES = 32 * 1024 * 1024;

/** Bound one decode by its ratio, the Connect frame cap, and the turn's remaining allowance. */
export function connectFrameDecompressionLimit(
  compressedBytes: number,
  maxFrameBytes: number,
  remainingTurnBytes: number,
): number {
  if (remainingTurnBytes <= 0) {
    throw new ConnectFrameError(
      "payload_too_large",
      `Decompressed Connect frames exceed ${CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES} bytes per turn`,
    );
  }
  return Math.min(
    maxFrameBytes,
    remainingTurnBytes,
    Math.max(
      CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES,
      compressedBytes * CURSOR_CONNECT_COMPRESSION_RATIO_LIMIT,
    ),
  );
}

export function connectFrameEncoding(payload: Uint8Array, encoding: string | undefined): string {
  return encoding?.trim().toLowerCase()
    || (payload.byteLength >= 2 && payload[0] === 0x1f && payload[1] === 0x8b ? "gzip" : "identity");
}

/**
 * Bounded decompression for Connect frames carrying `CONNECT_FLAG_COMPRESSED` (`0x01`).
 * Uses asynchronous zlib work and `maxOutputLength`; the caller derives that limit from the
 * frame, ratio, and cumulative turn budgets. Unknown encodings fail closed.
 */
export async function decompressConnectFramePayload(
  payload: Uint8Array,
  encoding: string | undefined,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const normalized = connectFrameEncoding(payload, encoding);
  if (normalized === "identity") {
    if (payload.byteLength > maxOutputBytes) throw outputLimit(maxOutputBytes);
    await yieldTurn(undefined, { signal });
    return payload;
  }

  try {
    const options = { maxOutputLength: Math.max(1, maxOutputBytes), signal };
    let out: Buffer;
    switch (normalized) {
      case "gzip":
      case "x-gzip":
        out = await new Promise<Buffer>((resolve, reject) => {
          zlib.gunzip(payload, options, (error, result) => {
            if (error) reject(error); else resolve(result);
          });
        });
        break;
      case "deflate":
        out = await new Promise<Buffer>((resolve, reject) => {
          zlib.inflate(payload, options, (error, result) => {
            if (error) reject(error); else resolve(result);
          });
        });
        break;
      case "br":
        out = await new Promise<Buffer>((resolve, reject) => {
          zlib.brotliDecompress(payload, options, (error, result) => {
            if (error) reject(error); else resolve(result);
          });
        });
        break;
      case "zstd":
        out = await new Promise<Buffer>((resolve, reject) => {
          zlib.zstdDecompress(payload, options, (error, result) => {
            if (error) reject(error); else resolve(result);
          });
        });
        break;
      default:
        throw new ConnectFrameError(
          "invalid_flags",
          `Unsupported Connect frame compression encoding: ${normalized}`,
        );
    }
    if (out.byteLength > maxOutputBytes) {
      throw new ConnectFrameError(
        "payload_too_large",
        `Decompressed Connect frame exceeds ${maxOutputBytes} bytes`,
      );
    }
    signal?.throwIfAborted();
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ConnectFrameError) throw error;
    const code = (error as { code?: unknown })?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new ConnectFrameError(
        "payload_too_large",
        `Decompressed Connect frame exceeds ${maxOutputBytes} bytes`,
      );
    }
    throw new ConnectFrameError(
      "invalid_flags",
      `Failed to decompress ${normalized} Connect frame: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function outputLimit(bytes: number): ConnectFrameError {
  return new ConnectFrameError("payload_too_large", `Decompressed Connect frame exceeds ${bytes} bytes`);
}
