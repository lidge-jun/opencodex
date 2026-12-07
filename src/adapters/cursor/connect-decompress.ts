import zlib from "node:zlib";
import { promisify } from "node:util";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { ConnectFrameError } from "./framing";

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const brotliDecompress = promisify(zlib.brotliDecompress);
const zstdDecompress = promisify(zlib.zstdDecompress);

export function connectFrameEncoding(payload: Uint8Array, encoding: string | undefined): string {
  return encoding?.trim().toLowerCase()
    || (payload.byteLength >= 2 && payload[0] === 0x1f && payload[1] === 0x8b ? "gzip" : "identity");
}

/**
 * Bounded decompression for Connect frames carrying `CONNECT_FLAG_COMPRESSED` (`0x01`).
 * Uses `maxOutputLength` so a small compressed payload cannot expand past the Connect
 * frame budget (gzip-bomb defense). Unknown encodings fail closed.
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
    // The other codecs yield through their native callbacks. An identity run also lets
    // timers, transport cancellation and unrelated requests run between framed messages.
    await yieldTurn(undefined, { signal });
    return payload;
  }

  try {
    // zlib requires a positive native ceiling even when only an empty output is allowed.
    const options = { maxOutputLength: Math.max(1, maxOutputBytes), signal };
    let out: Buffer;
    switch (normalized) {
      case "gzip":
      case "x-gzip":
        out = await gunzip(payload, options);
        break;
      case "deflate":
        out = await inflate(payload, options);
        break;
      case "br":
        out = await brotliDecompress(payload, options);
        break;
      case "zstd":
        out = await zstdDecompress(payload, options);
        break;
      default:
        throw new ConnectFrameError(
          "invalid_flags",
          `Unsupported Connect frame compression encoding: ${normalized}`,
        );
    }
    if (out.byteLength > maxOutputBytes) throw outputLimit(maxOutputBytes);
    signal?.throwIfAborted();
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ConnectFrameError) throw error;
    const code = (error as { code?: unknown })?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") throw outputLimit(maxOutputBytes);
    throw new ConnectFrameError(
      "invalid_flags",
      `Failed to decompress ${normalized} Connect frame: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function outputLimit(bytes: number): ConnectFrameError {
  return new ConnectFrameError("payload_too_large", `Decompressed Connect frame exceeds ${bytes} bytes`);
}
