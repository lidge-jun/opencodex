import type { OcxProviderConfig } from "../../types";
import { declaredModelCapabilities, mergeReasoningModelCapabilities } from "../../providers/reasoning-capabilities";
import { registryEntryForProviderDestination } from "../../providers/registry";
import { isMistralChatTarget } from "./wire";

/**
 * Chat upstreams that cap the images in one request count every turn of the replayed history, so a
 * long session with screenshots fails on every turn while its token context still has room. vLLM
 * refuses past its `limit_mm_per_prompt` ("At most 16 image(s) may be provided in one prompt"), and
 * an operator records that cap with `modelCapabilities.<id>.maxImagesPerRequest` on any Chat
 * destination. Mistral's vision guide (https://docs.mistral.ai/capabilities/vision/) documents 8,
 * and most vision models refuse a ninth with HTTP 400 ("Total number of images exceeds the maximum
 * allowed of 8"), so that destination keeps a cap without any declaration: the older
 * `mistralMaxImages` axis, then the registry row's measured cap, matched by destination so a renamed
 * Mistral row keeps it, then 8.
 */
export const MISTRAL_DEFAULT_MAX_IMAGES = 8;

/** The images one Chat request may carry for this model at this destination; undefined means no cap. */
export function chatMaxImages(provider: OcxProviderConfig, modelId: string): number | undefined {
  const declared = declaredModelCapabilities(provider.modelCapabilities, modelId)?.maxImagesPerRequest;
  if (declared !== undefined) return declared;
  if (!isMistralChatTarget(provider)) return undefined;
  const rows = mergeReasoningModelCapabilities(registryEntryForProviderDestination(provider)?.modelCapabilities, provider.modelCapabilities);
  return declaredModelCapabilities(rows, modelId)?.mistralMaxImages ?? MISTRAL_DEFAULT_MAX_IMAGES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Checks for a nonempty image URL string in either supported shape, not URL syntax or reachability. */
function hasUsableImageUrl(part: Record<string, unknown>): boolean {
  if (part.type !== "image_url") return false;
  const imageUrl = part.image_url;
  return (typeof imageUrl === "string" && imageUrl.length > 0)
    || (isRecord(imageUrl) && typeof imageUrl.url === "string" && imageUrl.url.length > 0);
}

/**
 * The last image step of an outbound Chat copy. With a cap it keeps the newest images within it and
 * replaces older ones with a text note, across every message (promoted tool-result images included).
 * With `omitImageDetail` it drops `image_url.detail` from the images it sends, for destinations whose
 * schema refuses the field. Messages that change are copied, so history and other destinations stay
 * intact; with neither policy the same array comes back.
 */
export function prepareChatImages(messages: unknown, provider: OcxProviderConfig, modelId: string): unknown {
  if (!Array.isArray(messages)) return messages;
  const maxImages = chatMaxImages(provider, modelId);
  const omitDetail = provider.omitImageDetail === true;
  if (maxImages === undefined && !omitDetail) return messages;
  const who = isMistralChatTarget(provider) ? "Mistral" : "the provider";
  const note = { type: "text", text: `[image omitted: ${who} accepts at most ${maxImages} images per request for this model; older images were dropped]` };
  const missingNote = { type: "text", text: "[image omitted: missing or malformed image URL]" };
  let imagesKept = 0;
  let out: unknown[] | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    const content = message.content;
    let nextContent: unknown[] | undefined;
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex--) {
      const part = content[partIndex];
      if (!isRecord(part) || part.type !== "image_url") continue;
      let replacement: unknown;
      if (maxImages !== undefined) {
        if (!hasUsableImageUrl(part)) replacement = missingNote;
        else if (imagesKept++ >= maxImages) replacement = note;
      }
      if (replacement === undefined && omitDetail && isRecord(part.image_url) && Object.hasOwn(part.image_url, "detail")) {
        const imageUrl = { ...part.image_url };
        delete imageUrl.detail;
        replacement = { ...part, image_url: imageUrl };
      }
      if (replacement === undefined) continue;
      nextContent ??= content.slice();
      nextContent[partIndex] = replacement;
    }
    if (!nextContent) continue;
    out ??= messages.slice();
    out[index] = { ...message, content: nextContent };
  }
  return out ?? messages;
}
