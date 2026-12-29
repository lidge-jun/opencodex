/** Byte-level image validation, magic/dimension sniffing, and JPEG prep for Cursor vision. */
import { randomUUID } from "node:crypto";

/** Final per-image byte cap after prep. */
export const MAX_CURSOR_IMAGE_BYTES = 1024 * 1024;
/** Inbound decode/fetch bomb ceiling before JPEG prep. */
export const MAX_CURSOR_IMAGE_DECODE_BYTES = 16 * 1024 * 1024;
/** Soft target for Cursor vision hydration. */
export const CURSOR_VISION_SOFT_MAX_BYTES = 100 * 1024;
/** Soft target when the client requests `detail: original` or `high`. */
export const CURSOR_VISION_SOFT_MAX_BYTES_HIGH = 256 * 1024;
/** Longest edge after Cursor vision prep. */
export const CURSOR_VISION_MAX_EDGE = 2000;
/** Decode bomb: reject images whose sniffed longest edge exceeds this before Bun.Image. */
export const MAX_CURSOR_IMAGE_DECODE_EDGE = 8192;
/** Decode bomb: reject images whose sniffed pixel count exceeds this before Bun.Image. */
export const MAX_CURSOR_IMAGE_PIXELS = 25_000_000;
/** Upper bound on images attached to one Cursor turn. */
export const MAX_CURSOR_IMAGES = 12;
/** Marker when an image cannot be prepared for the Cursor vision wire. */
export const CURSOR_VISION_IMAGE_OMITTED = "[image omitted: undecodable or unsupported type]";
/** Short text-only stand-in for an image part on replayed (historical) turns. Never includes bytes. */
export const CURSOR_VISION_IMAGE_HISTORY_MARKER = "[image attached]";

const CURSOR_VISION_JPEG_QUALITIES_DEFAULT = [85, 70, 55, 40] as const;
const CURSOR_VISION_JPEG_QUALITIES_HIGH = [90, 80, 65, 50] as const;
const CURSOR_VISION_SOFT_MIN_EDGE = 256;
const CURSOR_VISION_SOFT_SHRINK = 0.85;
const CURSOR_VISION_PASSTHROUGH_MIME = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export class CursorImageError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "CursorImageError";
    this.status = status;
  }
}

export interface ResolvedCursorImage {
  data: Uint8Array;
  mimeType: string;
  uuid: string;
  /** Codex/OpenAI image detail hint; affects JPEG soft-cap tier. */
  detail?: string;
  /** Bounded client-supplied provenance for opted-in trailing tool-result images only. */
  sourceLabel?: string;
}

export type PrepareCursorImageOutcome =
  | { status: "ready"; image: ResolvedCursorImage }
  | { status: "omitted"; reason: string };

function isHighDetail(detail: string | undefined): boolean {
  const normalized = (detail ?? "").trim().toLowerCase();
  return normalized === "original" || normalized === "high";
}

function softMaxBytesForDetail(detail: string | undefined): number {
  return isHighDetail(detail) ? CURSOR_VISION_SOFT_MAX_BYTES_HIGH : CURSOR_VISION_SOFT_MAX_BYTES;
}

function jpegQualitiesForDetail(detail: string | undefined): readonly number[] {
  return isHighDetail(detail) ? CURSOR_VISION_JPEG_QUALITIES_HIGH : CURSOR_VISION_JPEG_QUALITIES_DEFAULT;
}

export function throwIfImagePhaseAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const err = new Error("Cursor image phase aborted");
  err.name = "AbortError";
  throw err;
}

export function decodeCursorImageDataUrl(url: string): { data: Uint8Array; mimeType: string } {
  const comma = url.indexOf(",");
  if (comma < 0) throw new CursorImageError("Image data URL is malformed.");
  const header = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  const isBase64 = /;base64/i.test(header);
  const mimeType = (header.split(";")[0] || "").trim().toLowerCase() || "application/octet-stream";

  if (!mimeType.startsWith("image/")) {
    throw new CursorImageError("Image data URL must have an image/* media type.");
  }
  if (!isBase64) {
    throw new CursorImageError("Image data URL must be base64-encoded.");
  }
  if (payload.length > MAX_CURSOR_IMAGE_DECODE_BYTES * 2) {
    throw new CursorImageError("Image input is too large to process safely.");
  }

  const normalized = payload.replace(/\s/g, "");
  if (normalized.length === 0 || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new CursorImageError("Image data URL contains invalid base64 data.");
  }
  if (Math.floor((normalized.length * 3) / 4) > MAX_CURSOR_IMAGE_DECODE_BYTES) {
    throw new CursorImageError("Image input is too large to process safely.");
  }

  let data: Uint8Array;
  try {
    data = Buffer.from(normalized, "base64");
  } catch {
    throw new CursorImageError("Image data URL contains invalid base64 data.");
  }
  if (
    data.byteLength === 0
    || Buffer.from(data).toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")
  ) {
    throw new CursorImageError("Image data URL contains invalid base64 data.");
  }
  if (data.byteLength > MAX_CURSOR_IMAGE_DECODE_BYTES) {
    throw new CursorImageError("Image input is too large to process safely.");
  }
  return { data, mimeType };
}

/** Magic-byte format sniff (independent of declared MIME). */
export function sniffCursorImageFormat(
  data: Uint8Array,
): "png" | "jpeg" | "gif" | "webp" | undefined {
  if (
    data.byteLength >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) {
    return "png";
  }
  if (
    data.byteLength >= 6
    && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
  ) {
    return "gif";
  }
  if (data.byteLength >= 4 && data[0] === 0xff && data[1] === 0xd8) return "jpeg";
  if (
    data.byteLength >= 12
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) {
    return "webp";
  }
  return undefined;
}

function sniffWebpDimensions(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.byteLength < 30) return undefined;
  const fourcc = String.fromCharCode(data[12]!, data[13]!, data[14]!, data[15]!);
  if (fourcc === "VP8X") {
    const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
    const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (fourcc === "VP8 " && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
    const width = (data[26]! | (data[27]! << 8)) & 0x3fff;
    const height = (data[28]! | (data[29]! << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (fourcc === "VP8L" && data[20] === 0x2f) {
    const raw = data[21]! | (data[22]! << 8) | (data[23]! << 16) | (data[24]! << 24);
    const width = (raw & 0x3fff) + 1;
    const height = ((raw >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return undefined;
}

function sniffJpegDimensions(data: Uint8Array): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 8 < data.byteLength) {
    if (data[offset] !== 0xff) break;
    const marker = data[offset + 1]!;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    const length = (data[offset + 2]! << 8) | data[offset + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (data[offset + 5]! << 8) | data[offset + 6]!;
      const width = (data[offset + 7]! << 8) | data[offset + 8]!;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (length < 2) break;
    offset += 2 + length;
  }
  return undefined;
}

/** Sniff PNG/JPEG/GIF/WebP dimensions from raw bytes when the header is present. */
export function sniffCursorImageDimensions(
  data: Uint8Array,
): { width: number; height: number } | undefined {
  const format = sniffCursorImageFormat(data);
  if (format === "png" && data.byteLength >= 24) {
    const width = ((data[16]! << 24) | (data[17]! << 16) | (data[18]! << 8) | data[19]!) >>> 0;
    const height = ((data[20]! << 24) | (data[21]! << 16) | (data[22]! << 8) | data[23]!) >>> 0;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (format === "gif" && data.byteLength >= 10) {
    const width = data[6]! | (data[7]! << 8);
    const height = data[8]! | (data[9]! << 8);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (format === "webp") return sniffWebpDimensions(data);
  if (format === "jpeg") return sniffJpegDimensions(data);
  return undefined;
}

/** Filename Cursor clients typically put on SelectedImage.path. */
export function cursorImageAttachmentPath(uuid: string, mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  const ext = normalized === "image/jpeg" || normalized === "image/jpg" ? "jpg"
    : normalized === "image/gif" ? "gif"
    : normalized === "image/webp" ? "webp"
    : "png";
  return `attachment-${uuid}.${ext}`;
}

function dimensionsWithinDecodeLimits(width: number, height: number): boolean {
  return Math.max(width, height) <= MAX_CURSOR_IMAGE_DECODE_EDGE
    && width * height <= MAX_CURSOR_IMAGE_PIXELS;
}

async function encodeJpegWithinSoftCap(
  data: Uint8Array,
  width: number,
  height: number,
  qualities: readonly number[],
  softMax: number,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const lowestQuality = qualities[qualities.length - 1]!;
  let targetW = width;
  let targetH = height;
  if (width > 0 && height > 0 && Math.max(width, height) > CURSOR_VISION_MAX_EDGE) {
    const scale = CURSOR_VISION_MAX_EDGE / Math.max(width, height);
    targetW = Math.max(1, Math.round(width * scale));
    targetH = Math.max(1, Math.round(height * scale));
  }

  const encodeAt = async (w: number, h: number, quality: number): Promise<Uint8Array> => {
    throwIfImagePhaseAborted(signal);
    let pipeline = new Bun.Image(data);
    if (w > 0 && h > 0 && (w !== width || h !== height)) pipeline = pipeline.resize(w, h);
    return new Uint8Array(await pipeline.jpeg({ quality }).bytes());
  };

  let best: Uint8Array | undefined;
  for (const quality of qualities) {
    const encoded = await encodeAt(targetW, targetH, quality);
    if (!best || encoded.byteLength < best.byteLength) best = encoded;
    if (encoded.byteLength <= softMax) return encoded;
  }

  while (
    best
    && best.byteLength > softMax
    && targetW > 0
    && targetH > 0
    && Math.max(targetW, targetH) > CURSOR_VISION_SOFT_MIN_EDGE
  ) {
    throwIfImagePhaseAborted(signal);
    const nextW = Math.max(1, Math.round(targetW * CURSOR_VISION_SOFT_SHRINK));
    const nextH = Math.max(1, Math.round(targetH * CURSOR_VISION_SOFT_SHRINK));
    if (Math.max(nextW, nextH) < CURSOR_VISION_SOFT_MIN_EDGE) {
      const scale = CURSOR_VISION_SOFT_MIN_EDGE / Math.max(targetW, targetH);
      targetW = Math.max(1, Math.round(targetW * scale));
      targetH = Math.max(1, Math.round(targetH * scale));
    } else {
      targetW = nextW;
      targetH = nextH;
    }
    const encoded = await encodeAt(targetW, targetH, lowestQuality);
    if (!best || encoded.byteLength < best.byteLength) best = encoded;
    if (encoded.byteLength <= softMax) return encoded;
    if (Math.max(targetW, targetH) <= CURSOR_VISION_SOFT_MIN_EDGE) break;
  }
  return best;
}

/**
 * Re-encode toward a JPEG under the soft vision cap when Bun can decode the payload. Unsupported
 * MIME, oversize dimensions/pixels, or undecodable bytes are omitted (fail-closed).
 */
export async function prepareCursorImageForWire(
  image: ResolvedCursorImage,
  signal?: AbortSignal,
  testHooks?: { softMaxBytes?: number },
): Promise<PrepareCursorImageOutcome> {
  throwIfImagePhaseAborted(signal);
  const mime = image.mimeType.toLowerCase();
  const softMax = testHooks?.softMaxBytes ?? softMaxBytesForDetail(image.detail);
  const qualities = jpegQualitiesForDetail(image.detail);
  if (!CURSOR_VISION_PASSTHROUGH_MIME.has(mime)) {
    return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
  }

  const format = sniffCursorImageFormat(image.data);
  const sniffed = sniffCursorImageDimensions(image.data);
  if (!sniffed || !dimensionsWithinDecodeLimits(sniffed.width, sniffed.height)) {
    return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
  }
  const declaredJpeg = mime === "image/jpeg" || mime === "image/jpg";

  try {
    throwIfImagePhaseAborted(signal);
    const meta = await new Bun.Image(image.data).metadata();
    if (declaredJpeg && format === "jpeg" && image.data.byteLength <= softMax) {
      return { status: "ready", image };
    }
    throwIfImagePhaseAborted(signal);
    const width = typeof meta.width === "number" ? meta.width : 0;
    const height = typeof meta.height === "number" ? meta.height : 0;
    if (width > 0 && height > 0 && !dimensionsWithinDecodeLimits(width, height)) {
      return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
    }
    const best = await encodeJpegWithinSoftCap(image.data, width, height, qualities, softMax, signal);
    if (best && best.byteLength <= softMax) {
      return { status: "ready", image: { ...image, data: best, mimeType: "image/jpeg" } };
    }
    if (best || (declaredJpeg && format !== "jpeg")) {
      return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
    }
    return { status: "ready", image };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
  }
}

/** Shared strict data-URL decode + wire-prep pipeline for request and active-window images. */
export async function decodeAndPrepareCursorImageDataUrl(
  imageUrl: string,
  detail?: string,
  signal?: AbortSignal,
): Promise<
  | { status: "ready"; image: ResolvedCursorImage; unchanged: boolean }
  | { status: "omitted"; reason: string }
> {
  if (!imageUrl.toLowerCase().startsWith("data:")) {
    return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
  }
  try {
    const resolved = decodeCursorImageDataUrl(imageUrl);
    if (resolved.data.byteLength === 0) {
      return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
    }
    const outcome = await prepareCursorImageForWire({
      data: resolved.data,
      mimeType: resolved.mimeType,
      uuid: randomUUID(),
      ...(detail ? { detail } : {}),
    }, signal);
    if (outcome.status === "omitted") return outcome;
    if (outcome.image.data.byteLength > MAX_CURSOR_IMAGE_BYTES) {
      return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
    }
    const unchanged = outcome.image.data === resolved.data && outcome.image.mimeType === resolved.mimeType;
    return { status: "ready", image: outcome.image, unchanged };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    return { status: "omitted", reason: CURSOR_VISION_IMAGE_OMITTED };
  }
}
