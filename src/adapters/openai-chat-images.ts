import { parseDataUrl } from "./image";
import { sniffImageDimensions } from "./anthropic-image-guard";
import { MAX_INPUT_PIXELS, recordedEmittedPosition } from "./anthropic-image-codec";
import { enterImageDecode } from "./anthropic-image-normalize";
import {
  normalizeImageTargets,
  type NormalizeOptions,
  type NormalizeTarget,
} from "./anthropic-image-normalize";

/**
 * Best-effort base64 image budget for translated Chat requests. This leaves room for
 * other request fields but is not a guarantee that the complete body fits an upstream
 * limit. Remote URLs are never fetched by request construction.
 */
export const OPENAI_CHAT_IMAGE_BASE64_BUDGET = 3_670_016; // 3.5MiB

/** Longest edge an undersized image may be stretched to while reaching the minimum edge. */
export const OPENAI_CHAT_UPSCALE_MAX_EDGE = 4096;

/** Wire image formats OpenAI Chat destinations accept verbatim without transcoding. */
const WIRE_PASSTHROUGH_IMAGE_MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** Bounded LRU of Chat image occurrences that have already been normalized (paired with `emittedPositions`). */
const NORMALIZED_OCCURRENCE_MAX_ENTRIES = 4_096;
const normalizedOccurrences = new Set<string>();

function imageIdentityDigest(base64: string, mediaType: string): string {
  return new Bun.CryptoHasher("sha256").update(base64).update("\0").update(mediaType.trim().toLowerCase()).digest("hex");
}

function hasNormalizedOccurrence(key: string): boolean {
  if (!normalizedOccurrences.has(key)) return false;
  normalizedOccurrences.delete(key);
  normalizedOccurrences.add(key);
  return true;
}

function markNormalizedOccurrence(key: string): void {
  if (normalizedOccurrences.has(key)) normalizedOccurrences.delete(key);
  while (normalizedOccurrences.size >= NORMALIZED_OCCURRENCE_MAX_ENTRIES) {
    const oldest = normalizedOccurrences.values().next().value;
    if (oldest === undefined) break;
    normalizedOccurrences.delete(oldest);
  }
  normalizedOccurrences.add(key);
}

/** Test hook: clear per-occurrence Chat normalization state between test cases. */
export function resetOpenAIChatImageStateForTests(): void {
  normalizedOccurrences.clear();
}

/** Resizes decoded image bytes to exactly `width` x `height` and returns base64 plus media type. */
export type UpscaleFn = (input: Buffer, width: number, height: number) => Promise<{ data: string; mediaType: string }>;

/** Default upscaler: Bun.Image resize, re-encoded as PNG so small text strips stay sharp. */
export const bunImageUpscale: UpscaleFn = async (input, width, height) => {
  const image = new Bun.Image(input);
  const { width: sourceWidth, height: sourceHeight } = await image.metadata();
  if (!Number.isSafeInteger(sourceWidth) || !Number.isSafeInteger(sourceHeight) ||
      sourceWidth <= 0 || sourceHeight <= 0 || sourceWidth * sourceHeight > MAX_INPUT_PIXELS) {
    throw new Error("image dimensions exceed the safe decode limit");
  }
  const out = await image.resize(width, height).png().toBuffer();
  return { data: Buffer.from(out).toString("base64"), mediaType: "image/png" };
};

export interface NormalizeOpenAIChatImagesOptions
  extends Pick<NormalizeOptions, "encode" | "tierBias" | "validate"> {
  abortSignal?: AbortSignal;
}

/** Whether `value` is a plain object, so message and part shapes can be walked safely. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Walk every well-formed `image_url` part in a Chat Completions message array, ignoring
 * malformed shapes rather than throwing on them. Returning false from `visit` stops the walk.
 */
function forEachImagePart(
  messages: unknown,
  visit: (imageUrl: Record<string, unknown>, url: string) => boolean | void,
): void {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "image_url" || !isRecord(part.image_url)) continue;
      const imageUrl = part.image_url;
      if (typeof imageUrl.url !== "string") continue;
      if (visit(imageUrl, imageUrl.url) === false) return;
    }
  }
}

/**
 * Whether this turn carries inline image bytes worth normalizing. The adapter uses this
 * to stay synchronous for text-only turns, which is every turn on most providers.
 */
export function hasShrinkableOpenAIChatImages(messages: unknown): boolean {
  let total = 0;
  let found = false;
  forEachImagePart(messages, (_imageUrl, url) => {
    const source = parseDataUrl(url);
    if (!source) return;
    total += source.base64.length;
    if (total > OPENAI_CHAT_IMAGE_BASE64_BUDGET) {
      found = true;
      return false;
    }
  });
  return found;
}

/**
 * Target size for an image whose short edge is below `minEdge`, or null when it already
 * fits or cannot be handled safely. Aspect ratio is kept; the long edge is clamped to
 * OPENAI_CHAT_UPSCALE_MAX_EDGE, which only distorts extreme strips.
 */
export function upscaledImageSize(width: number, height: number, minEdge: number): { width: number; height: number } | null {
  if (!(width > 0 && height > 0) || Math.min(width, height) >= minEdge) return null;
  if (width * height > MAX_INPUT_PIXELS) return null;
  const scale = minEdge / Math.min(width, height);
  const clamp = (edge: number): number => Math.min(OPENAI_CHAT_UPSCALE_MAX_EDGE, Math.max(minEdge, Math.ceil(edge * scale)));
  return { width: clamp(width), height: clamp(height) };
}

/** Whether any inline image has a sniffable short edge below `minEdge`. */
export function hasUndersizedOpenAIChatImages(messages: unknown, minEdge: number): boolean {
  let found = false;
  forEachImagePart(messages, (_imageUrl, url) => {
    const source = parseDataUrl(url);
    const dims = source ? sniffImageDimensions(source.base64) : null;
    if (dims && upscaledImageSize(dims.width, dims.height, minEdge)) {
      found = true;
      return false;
    }
  });
  return found;
}

/**
 * Upscale inline images below `minEdge` in already-built Chat Completions messages, in place.
 * Runs after budget normalization, because that step can itself floor a wide screenshot
 * under the minimum. An image that cannot be decoded keeps its original URL.
 */
export async function upscaleUndersizedOpenAIChatImages(
  messages: unknown,
  minEdge: number,
  options: { upscale?: UpscaleFn; abortSignal?: AbortSignal } = {},
): Promise<void> {
  const upscale = options.upscale ?? bunImageUpscale;
  const jobs: Array<{ imageUrl: Record<string, unknown>; base64: string; width: number; height: number }> = [];
  forEachImagePart(messages, (imageUrl, url) => {
    const source = parseDataUrl(url);
    const dims = source ? sniffImageDimensions(source.base64) : null;
    const target = dims ? upscaledImageSize(dims.width, dims.height, minEdge) : null;
    if (source && target) jobs.push({ imageUrl, base64: source.base64, ...target });
  });
  const throwIfAborted = (): void => {
    if (options.abortSignal?.aborted) throw options.abortSignal.reason ?? new DOMException("Aborted", "AbortError");
  };
  for (const job of jobs) {
    throwIfAborted();
    // Decoded bitmaps share the process-wide decode bound with the other image normalizers.
    const release = await enterImageDecode(options.abortSignal);
    try {
      const out = await upscale(Buffer.from(job.base64, "base64"), job.width, job.height);
      job.imageUrl.url = `data:${out.mediaType};base64,${out.data}`;
    } catch {
      // Keep the original image; the upstream reports its own validation error.
    } finally {
      release();
    }
  }
  // A cancellation during the last resize must not let a request for a cancelled turn through.
  throwIfAborted();
}

/**
 * Image work the openai-chat adapter must finish before it builds the request, or null when
 * there is none. Budget normalization runs first because it can floor a wide screenshot below
 * the upstream minimum. A failure keeps the original images unless the request was cancelled.
 */
export function prepareOpenAIChatImages(
  messages: unknown,
  minImageEdge: number | undefined,
  options: NormalizeOpenAIChatImagesOptions = {},
): Promise<void> | null {
  const shrink = hasShrinkableOpenAIChatImages(messages);
  if (!shrink && (minImageEdge === undefined || !hasUndersizedOpenAIChatImages(messages, minImageEdge))) return null;
  return (async () => {
    if (shrink) await normalizeOpenAIChatImages(messages, options);
    if (minImageEdge !== undefined) await upscaleUndersizedOpenAIChatImages(messages, minImageEdge, { abortSignal: options.abortSignal });
  })().catch(error => {
    if (options.abortSignal?.aborted) throw error;
  });
}

/**
 * Normalize image_url parts in already-built Chat Completions messages, in place.
 *
 * The drop callback deliberately keeps the original URL. The shared normalizer calls
 * drop for corrupt or decode-bomb inputs, and this wire has no downstream guard that
 * would re-attach a dropped image, so dropping here would silently lose a user's
 * screenshot. Terminal-size overflow uses overflowAction "none" for the same reason:
 * an image floored at 320px stays attached rather than being removed.
 */
export async function normalizeOpenAIChatImages(
  messages: unknown,
  options: NormalizeOpenAIChatImagesOptions = {},
): Promise<void> {
  interface TrackedTarget {
    target: NormalizeTarget;
    base64: string;
    mediaType: string;
    occurrenceKey: string;
    size: number;
  }
  const tracked: TrackedTarget[] = [];
  const seenCounts = new Map<string, number>();
  forEachImagePart(messages, (imageUrl, url) => {
    const source = parseDataUrl(url);
    if (!source) return;
    const digest = imageIdentityDigest(source.base64, source.mediaType);
    const occurrence = seenCounts.get(digest) ?? 0;
    seenCounts.set(digest, occurrence + 1);
    const item: TrackedTarget = {
      base64: source.base64,
      mediaType: source.mediaType,
      occurrenceKey: `${digest}#${occurrence}`,
      size: source.base64.length,
      target: {
        base64: source.base64,
        mediaType: source.mediaType,
        replace: (data: string, mediaType: string) => {
          imageUrl.url = `data:${mediaType};base64,${data}`;
          item.size = data.length;
        },
        drop: () => {
          // Preserve the original image URL when it cannot be normalized.
        },
        // The drop above is a no-op, so these bytes are still on the wire and must keep
        // counting against the budget. Without this the core would stop counting them and
        // the demotion loop could stop early, shipping a body that is still oversized.
        retainsBytesOnDrop: true,
      },
    };
    tracked.push(item);
  });
  if (tracked.length === 0) return;

  const totalRaw = tracked.reduce((sum, item) => sum + item.size, 0);
  const explicitTierBias = options.tierBias !== undefined && options.tierBias !== 0;
  if (explicitTierBias || totalRaw <= OPENAI_CHAT_IMAGE_BASE64_BUDGET) {
    await normalizeImageTargets(tracked.map(item => item.target), {
      budget: OPENAI_CHAT_IMAGE_BASE64_BUDGET,
      overflowAction: "none",
      ...options,
    });
    for (const item of tracked) markNormalizedOccurrence(item.occurrenceKey);
    return;
  }

  const isRecorded = (item: TrackedTarget): boolean =>
    recordedEmittedPosition(item.base64, item.mediaType) !== undefined
    && hasNormalizedOccurrence(item.occurrenceKey);

  // Preserve the leading prefix of never-normalized occurrences that already fit under the
  // budget (#9670). Earlier turns under 3.5 MiB shipped those images raw; re-encoding image 0
  // when a later screenshot crosses the budget busts upstream prompt prefix caches. Keying by
  // occurrence stops a later duplicate image from retroactively evicting an earlier raw copy.
  let prefixCount = 0;
  let prefixBytes = 0;
  while (prefixCount < tracked.length) {
    const item = tracked[prefixCount]!;
    if (isRecorded(item)) break;
    if (!WIRE_PASSTHROUGH_IMAGE_MEDIA_TYPES.has(item.mediaType.trim().toLowerCase())) break;
    if (prefixBytes + item.size > OPENAI_CHAT_IMAGE_BASE64_BUDGET) break;
    prefixBytes += item.size;
    prefixCount++;
  }

  const prefix = tracked.slice(0, prefixCount);
  const suffix = tracked.slice(prefixCount);
  const recordedSuffix: TrackedTarget[] = [];
  const newSuffix: TrackedTarget[] = [];
  for (const item of suffix) {
    if (isRecorded(item)) recordedSuffix.push(item);
    else newSuffix.push(item);
  }

  // 1. Replay already-normalized suffix occurrences at their recorded positions without
  //    extra demotion so earlier emitted bytes stay identical across appends.
  if (recordedSuffix.length > 0) {
    await normalizeImageTargets(recordedSuffix.map(item => item.target), {
      budget: Number.POSITIVE_INFINITY,
      overflowAction: "none",
      ...options,
    });
  }

  // 2. Normalize newly appended suffix images in chronological order against the remaining
  //    budget so the age-tier pyramid stays oriented (newest keeps highest fidelity) while
  //    new images absorb budget pressure before earlier history is touched.
  const recordedSuffixBytes = recordedSuffix.reduce((sum, item) => sum + item.size, 0);
  if (newSuffix.length > 0) {
    await normalizeImageTargets(newSuffix.map(item => item.target), {
      budget: Math.max(0, OPENAI_CHAT_IMAGE_BASE64_BUDGET - prefixBytes - recordedSuffixBytes),
      overflowAction: "none",
      ...options,
    });
    for (const item of newSuffix) markNormalizedOccurrence(item.occurrenceKey);
  }

  // 3. If newly appended images hit terminal floor and the aggregate total still exceeds the
  //    budget, shrink earlier images one at a time from newest to oldest (recorded suffix
  //    first, then prefix) so the earliest prompt prefix stays intact as long as possible.
  let actualTotal = tracked.reduce((sum, item) => sum + item.size, 0);
  const fallbackCandidates = [...prefix, ...recordedSuffix];
  for (let index = fallbackCandidates.length - 1; index >= 0 && actualTotal > OPENAI_CHAT_IMAGE_BASE64_BUDGET; index--) {
    const candidate = fallbackCandidates[index]!;
    const before = candidate.size;
    const otherBytes = actualTotal - before;
    await normalizeImageTargets([candidate.target], {
      budget: Math.max(0, OPENAI_CHAT_IMAGE_BASE64_BUDGET - otherBytes),
      overflowAction: "none",
      ...options,
    });
    markNormalizedOccurrence(candidate.occurrenceKey);
    actualTotal += candidate.size - before;
  }
}
