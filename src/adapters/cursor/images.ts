import { create } from "@bufbuild/protobuf";
import type { OcxContentPart, OcxImageContent, OcxMessage } from "../../types";
import {
  SelectedContextSchema, SelectedImageSchema, SelectedImage_BlobIdWithDataSchema, SelectedImage_DimensionSchema,
  type SelectedContext, type SelectedImage,
} from "./gen/agent_pb";
import { storeCursorBlob, type CursorBlobRequestScopeToken } from "./blob-store";
import {
  CursorImageError, MAX_CURSOR_IMAGES, cursorImageAttachmentPath, decodeAndPrepareCursorImageDataUrl,
  sniffCursorImageDimensions, throwIfImagePhaseAborted, type ResolvedCursorImage,
} from "./image-codec";

export {
  CURSOR_VISION_IMAGE_HISTORY_MARKER, CURSOR_VISION_IMAGE_OMITTED, CURSOR_VISION_MAX_EDGE,
  CURSOR_VISION_SOFT_MAX_BYTES, CURSOR_VISION_SOFT_MAX_BYTES_HIGH, CursorImageError, MAX_CURSOR_IMAGES,
  MAX_CURSOR_IMAGE_BYTES, MAX_CURSOR_IMAGE_DECODE_BYTES, MAX_CURSOR_IMAGE_DECODE_EDGE, MAX_CURSOR_IMAGE_PIXELS,
  cursorImageAttachmentPath, decodeCursorImageDataUrl, prepareCursorImageForWire,
  sniffCursorImageDimensions, sniffCursorImageFormat, type PrepareCursorImageOutcome, type ResolvedCursorImage,
} from "./image-codec";

function isImagePart(part: OcxContentPart): part is OcxImageContent {
  return part.type === "image";
}

/** Collect image URLs from one message's content parts, preserving order. */
export function extractCursorImageUrls(content: string | readonly OcxContentPart[]): string[] {
  return extractCursorImageParts(content).map(part => part.imageUrl);
}

export interface CursorImagePartRef {
  imageUrl: string;
  detail?: string;
}

/** Collect image parts (URL + optional detail) from one message's content. */
export function extractCursorImageParts(
  content: string | readonly OcxContentPart[],
): CursorImagePartRef[] {
  if (typeof content === "string" || !Array.isArray(content)) return [];
  const parts: CursorImagePartRef[] = [];
  for (const part of content) {
    if (isImagePart(part) && typeof part.imageUrl === "string" && part.imageUrl.length > 0) {
      parts.push({
        imageUrl: part.imageUrl,
        ...(typeof part.detail === "string" && part.detail.length > 0 ? { detail: part.detail } : {}),
      });
    }
  }
  return parts;
}

/** Resolve OpenCodex image parts (data: URLs only) into bytes for SelectedImage. */
export async function resolveCursorImages(
  imageUrls: readonly string[],
  signal?: AbortSignal,
  options?: { details?: readonly (string | undefined)[] },
): Promise<ResolvedCursorImage[]> {
  if (imageUrls.length > MAX_CURSOR_IMAGES) {
    throw new CursorImageError(`Too many images in one request (max ${MAX_CURSOR_IMAGES}).`);
  }
  const out: ResolvedCursorImage[] = [];
  for (let i = 0; i < imageUrls.length; i++) {
    throwIfImagePhaseAborted(signal);
    const url = imageUrls[i];
    if (typeof url !== "string" || url.length === 0) continue;
    const prepared = await decodeAndPrepareCursorImageDataUrl(url, options?.details?.[i], signal);
    if (prepared.status === "ready") out.push(prepared.image);
  }
  return out;
}

export async function resolveCursorImageParts(
  parts: readonly CursorImagePartRef[],
  signal?: AbortSignal,
): Promise<ResolvedCursorImage[]> {
  return resolveCursorImages(
    parts.map(part => part.imageUrl),
    signal,
    { details: parts.map(part => part.detail) },
  );
}

/**
 * Build SelectedImage messages for the AgentService vision path: store bytes in the local KV map
 * under sha256(blobId), and encode `blobIdWithData` so the server can populate its cache directly.
 */
export function buildSelectedImages(
  images: readonly ResolvedCursorImage[],
  requestScope?: CursorBlobRequestScopeToken,
): SelectedImage[] {
  return images.map(image => {
    const blobId = storeCursorBlob(image.data, requestScope);
    const dims = sniffCursorImageDimensions(image.data);
    return create(SelectedImageSchema, {
      uuid: image.uuid,
      path: cursorImageAttachmentPath(image.uuid, image.mimeType),
      mimeType: image.mimeType,
      ...(dims ? { dimension: create(SelectedImage_DimensionSchema, dims) } : {}),
      dataOrBlobId: {
        case: "blobIdWithData",
        value: create(SelectedImage_BlobIdWithDataSchema, { blobId, data: image.data }),
      },
    });
  });
}

/** Always send `UserMessage.selected_context`, even when empty. */
export function buildSelectedContext(
  images: readonly ResolvedCursorImage[] = [],
  requestScope?: CursorBlobRequestScopeToken,
): SelectedContext {
  return create(SelectedContextSchema, {
    selectedImages: buildSelectedImages(images, requestScope),
  });
}

/** Resolve data: images for the active user/developer turn onto SelectedImage. */
export async function resolveActiveCursorImages(
  messages: readonly OcxMessage[] | undefined,
  signal?: AbortSignal,
  preparedImages?: readonly ResolvedCursorImage[],
): Promise<ResolvedCursorImage[]> {
  if (!messages?.length) return [];
  const message = messages[cursorVisionPrepareStartIndex(messages)];
  if (!message || (message.role !== "user" && message.role !== "developer")) return [];
  if (preparedImages) return [...preparedImages];
  return resolveCursorImageParts(extractCursorImageParts(message.content), signal);
}

function imageDataUrlFromPrepared(image: ResolvedCursorImage): string {
  return `data:${image.mimeType};base64,${Buffer.from(image.data).toString("base64")}`;
}

/** Re-encode a single image URL through {@link prepareCursorImageForWire}. data: URLs only. */
export async function prepareCursorImageDataUrl(
  imageUrl: string,
  detail?: string,
  signal?: AbortSignal,
): Promise<
  | { status: "ready"; imageUrl: string; image: ResolvedCursorImage }
  | { status: "omitted"; reason: string }
> {
  const prepared = await decodeAndPrepareCursorImageDataUrl(imageUrl, detail, signal);
  if (prepared.status === "omitted") return prepared;
  return {
    status: "ready",
    imageUrl: prepared.unchanged ? imageUrl : imageDataUrlFromPrepared(prepared.image),
    image: prepared.image,
  };
}

async function prepareCursorContentParts(
  content: string | readonly OcxContentPart[],
  signal?: AbortSignal,
): Promise<{ content: string | readonly OcxContentPart[]; images: ResolvedCursorImage[] }> {
  if (typeof content === "string" || !Array.isArray(content)) {
    return { content, images: [] };
  }
  let changed = false;
  const next: OcxContentPart[] = [];
  const images: ResolvedCursorImage[] = [];
  for (const part of content) {
    if (part.type === "image" && typeof part.imageUrl === "string" && part.imageUrl.length > 0) {
      throwIfImagePhaseAborted(signal);
      const prepared = await prepareCursorImageDataUrl(part.imageUrl, part.detail, signal);
      if (prepared.status === "omitted") {
        changed = true;
        next.push({ type: "text", text: prepared.reason });
        continue;
      }
      images.push(prepared.image);
      if (prepared.imageUrl !== part.imageUrl) changed = true;
      next.push({ ...part, imageUrl: prepared.imageUrl });
    } else {
      next.push(part);
    }
  }
  return { content: changed ? next : content, images };
}

/** First original-message index that still needs image prep for the active vision window. */
export function cursorVisionPrepareStartIndex(messages: readonly OcxMessage[]): number {
  if (messages.at(-1)?.role === "toolResult") return messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]?.role;
    if (role === "user" || role === "developer") return i;
  }
  return messages.length;
}

export interface PreparedCursorRawMessages {
  messages: readonly OcxMessage[] | undefined;
  images: ResolvedCursorImage[];
}

/** Rewrite image data URLs in the active vision window through the JPEG soft-cap path. */
export async function prepareCursorRawMessages(
  messages: readonly OcxMessage[] | undefined,
  signal?: AbortSignal,
  options?: { trailingToolImages?: boolean },
): Promise<PreparedCursorRawMessages> {
  if (!messages?.length) return { messages, images: [] };
  throwIfImagePhaseAborted(signal);
  const trailingToolImages = options?.trailingToolImages === true && messages.at(-1)?.role === "toolResult";
  let prepareFrom = cursorVisionPrepareStartIndex(messages);
  if (trailingToolImages) {
    let imageCount = 0;
    while (prepareFrom > 0) {
      throwIfImagePhaseAborted(signal);
      const message = messages[prepareFrom - 1]!;
      if (message.role !== "toolResult") break;
      prepareFrom--;
      imageCount += extractCursorImageParts(message.content).length;
      if (imageCount > MAX_CURSOR_IMAGES) {
        throw new CursorImageError(`Too many images in one request (max ${MAX_CURSOR_IMAGES}).`);
      }
    }
  }
  const active = messages[prepareFrom];
  if (
    active
    && (active.role === "user" || active.role === "developer")
    && extractCursorImageParts(active.content).length > MAX_CURSOR_IMAGES
  ) {
    throw new CursorImageError(`Too many images in one request (max ${MAX_CURSOR_IMAGES}).`);
  }
  let changed = false;
  const out: OcxMessage[] = [];
  const images: ResolvedCursorImage[] = [];
  for (let i = 0; i < messages.length; i++) {
    throwIfImagePhaseAborted(signal);
    const message = messages[i]!;
    if (
      i >= prepareFrom
      && (message.role === "user" || message.role === "developer"
        || (trailingToolImages && message.role === "toolResult"))
    ) {
      const prepared = await prepareCursorContentParts(message.content, signal);
      if (trailingToolImages && message.role === "toolResult") {
        images.push(...prepared.images.map((image, index) => ({
          ...image,
          sourceLabel: `tool result ${i - prepareFrom + 1}, image ${index + 1}: ${JSON.stringify({
            tool: message.toolName.slice(0, 128),
            call_id: message.toolCallId.slice(0, 128),
          })}`,
        })));
      } else {
        images.push(...prepared.images);
      }
      if (prepared.content !== message.content) {
        changed = true;
        out.push({ ...message, content: prepared.content } as OcxMessage);
        continue;
      }
    }
    out.push(message);
  }
  return { messages: changed ? out : messages, images };
}
