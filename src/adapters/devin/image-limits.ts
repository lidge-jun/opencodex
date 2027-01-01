import type { OcxContentPart, OcxMessage, OcxParsedRequest } from "../../types";
import { TOTAL_IMAGE_BASE64_BUDGET } from "../anthropic-image-guard";
import { normalizeImageTargets, STABLE_IMAGE_DEMOTION_RATIO, type NormalizeTarget } from "../anthropic-image-normalize";
import { parseDataUrl } from "../image";

/**
 * Shrink inline images before they become ImageData on proto #10. Returns a copy when any image is
 * present, because replay and recovery still read the caller's original messages.
 */
export async function fitDevinImages(parsed: OcxParsedRequest, abortSignal?: AbortSignal): Promise<OcxParsedRequest> {
  const targets: NormalizeTarget[] = [];
  const messages = parsed.context.messages.map((message): OcxMessage => {
    if (message.role === "assistant" || typeof message.content === "string") return message;
    if (!message.content.some(part => part.type === "image" && parseDataUrl(part.imageUrl))) return message;
    const content: OcxContentPart[] = [...message.content];
    content.forEach((part, index) => {
      const inline = part.type === "image" ? parseDataUrl(part.imageUrl) : null;
      if (part.type !== "image" || !inline) return;
      targets.push({
        base64: inline.base64,
        mediaType: inline.mediaType,
        replace: (data, mediaType) => { content[index] = { ...part, imageUrl: `data:${mediaType};base64,${data}` }; },
        drop: note => { content[index] = { type: "text", text: note }; },
      });
    });
    return { ...message, content } as OcxMessage;
  });
  if (targets.length === 0) return parsed;
  await normalizeImageTargets(targets, {
    abortSignal,
    overflowAction: "drop",
    startAtFullSize: true,
    demotionTarget: Math.floor(TOTAL_IMAGE_BASE64_BUDGET * STABLE_IMAGE_DEMOTION_RATIO),
  });
  return { ...parsed, context: { ...parsed.context, messages } };
}
