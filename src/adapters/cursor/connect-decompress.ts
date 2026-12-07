import zlib from "node:zlib";
import { ConnectFrameError } from "./framing";

/**
 * Bounded decompression for Connect frames carrying `CONNECT_FLAG_COMPRESSED` (`0x01`).
 * Uses `maxOutputLength` so a small compressed payload cannot expand past the Connect
 * frame budget (gzip-bomb defense). Unknown encodings fail closed.
 */
export function decompressConnectFramePayload(
  payload: Uint8Array,
  encoding: string | undefined,
  maxOutputBytes: number,
): Uint8Array {
  const normalized = encoding?.trim().toLowerCase()
    || (payload.byteLength >= 2 && payload[0] === 0x1f && payload[1] === 0x8b ? "gzip" : "identity");
  if (normalized === "identity") return payload;

  try {
    let out: Buffer;
    switch (normalized) {
      case "gzip":
      case "x-gzip":
        out = zlib.gunzipSync(payload, { maxOutputLength: maxOutputBytes });
        break;
      case "deflate":
        out = zlib.inflateSync(payload, { maxOutputLength: maxOutputBytes });
        break;
      case "br":
        out = zlib.brotliDecompressSync(payload, { maxOutputLength: maxOutputBytes });
        break;
      case "zstd":
        out = zlib.zstdDecompressSync(payload, { maxOutputLength: maxOutputBytes });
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
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch (error) {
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
