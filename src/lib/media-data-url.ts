type MediaDataUrlRefusal =
  | "not_data_url"
  | "malformed_header"
  | "not_base64"
  | "too_large"
  | "malformed_payload";

export type ParsedMediaDataUrl =
  | {
    ok: true;
    /** `type/subtype`, lower-cased, without parameters. */
    mime: string;
    base64: string;
    decodedBytes: number;
  }
  | {
    ok: false;
    reason: MediaDataUrlRefusal;
    decodedBytes?: number;
  };

const IS_BASE64 = Uint8Array.from({ length: 128 }, (_, code) => Number(sextet(code) >= 0));
const TOKEN = "[A-Za-z0-9!#$&^_.+-]+";
const HEADER = new RegExp(`^(${TOKEN}/${TOKEN})((?:;${TOKEN}=${TOKEN})*);base64$`, "i");
export function parseMediaDataUrl(url: string, options: { maxBytes?: number } = {}): ParsedMediaDataUrl {
  // The scheme is case-insensitive (RFC 2397); a "DATA:" URL must not pass as a remote reference.
  if (url.slice(0, 5).toLowerCase() !== "data:") return { ok: false, reason: "not_data_url" };
  const comma = url.indexOf(",");
  if (comma < 0) return { ok: false, reason: "malformed_header" };
  const header = url.slice(5, comma);
  const match = HEADER.exec(header);
  if (!match) {
    // A header that names base64 somewhere but not in the one accepted place is malformed; one
    // that never names it is a plain (percent-encoded or raw) payload.
    const parameters = header.split(";").slice(1).map(parameter => parameter.trim().toLowerCase());
    // Its UTF-8 length bounds both readings: no decoding yields more bytes than that.
    return { ok: false, reason: parameters.includes("base64") ? "malformed_header" : "not_base64", decodedBytes: payloadUtf8Bytes(url, comma) };
  }
  const start = comma + 1;
  const length = url.length - start;
  // A base64 decoder turns n characters into at most floor(3n/4) bytes, so that bounds an
  // unpadded or otherwise malformed payload without scanning it.
  if (length === 0 || length % 4 !== 0) return { ok: false, reason: "malformed_payload", decodedBytes: Math.floor((length * 3) / 4) };
  const padding = url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0;
  const decodedBytes = (length / 4) * 3 - padding;
  if (options.maxBytes !== undefined && decodedBytes > options.maxBytes) return { ok: false, reason: "too_large", decodedBytes };
  const end = url.length - padding;
  let i = start;

  // Check one base64 quantum per branch. An out-of-range lookup becomes zero under bitwise AND.
  for (; i + 4 <= end; i += 4) {
    const valid = IS_BASE64[url.charCodeAt(i)] & IS_BASE64[url.charCodeAt(i + 1)]
      & IS_BASE64[url.charCodeAt(i + 2)] & IS_BASE64[url.charCodeAt(i + 3)];

    if (!valid) return { ok: false, reason: "malformed_payload", decodedBytes };
  }

  for (; i < end; i++) {
    if (!IS_BASE64[url.charCodeAt(i)]) return { ok: false, reason: "malformed_payload", decodedBytes };
  }
  // Canonical: the bits a padded final quantum leaves unused must be zero, or the payload decodes
  // to the same bytes as a different string and would not survive a re-encode.
  if (padding === 2 && (sextet(url.charCodeAt(end - 1)) & 0x0f) !== 0) return { ok: false, reason: "malformed_payload", decodedBytes };
  if (padding === 1 && (sextet(url.charCodeAt(end - 1)) & 0x03) !== 0) return { ok: false, reason: "malformed_payload", decodedBytes };
  return { ok: true, mime: match[1]!.toLowerCase(), base64: url.slice(start), decodedBytes };
}

/**
 * The bytes of an accepted URL, decoded strictly: the decode is re-encoded and compared, and a
 * mismatch throws. Not used on the request path, where every wire takes the base64 itself.
 */
export function decodeMediaDataUrl(parsed: Extract<ParsedMediaDataUrl, { ok: true }>): Uint8Array {
  const bytes = Buffer.from(parsed.base64, "base64");
  if (bytes.toString("base64") !== parsed.base64) throw new Error("media data URL payload is not canonical base64");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** UTF-8 byte length of the payload after `comma`, without slicing the payload into a copy. */
function payloadUtf8Bytes(url: string, comma: number): number {
  return Buffer.byteLength(url, "utf8") - Buffer.byteLength(url.slice(0, comma + 1), "utf8");
}

function sextet(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
}
