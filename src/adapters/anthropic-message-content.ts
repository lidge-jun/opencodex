import type { OcxContentPart } from "../types";
import { parseDataUrl } from "./image";

/** Map a user content part to an Anthropic content block (text or image source). */
function toAnthropicContentPart(p: OcxContentPart): unknown {
  if (p.type === "image") {
    const data = parseDataUrl(p.imageUrl);
    return data
      ? { type: "image", source: { type: "base64", media_type: data.mediaType, data: data.base64 } }
      : { type: "image", source: { type: "url", url: p.imageUrl } };
  }
  if (p.type === "video") return { type: "text", text: "[video]" };
  if (p.type === "document") {
    return {
      type: "document",
      source: { type: "base64", media_type: p.mediaType, data: p.data },
      ...(p.filename !== undefined ? { title: p.filename } : {}),
    };
  }
  // Only tool-result audio reaches this wire: the input media guard refuses it in user content.
  // Messages has no audio block, so say that the clip was not delivered.
  if (p.type === "audio") {
    return { type: "text", text: `${p.text} (not delivered: this model cannot receive audio)` };
  }
  return { type: "text", text: p.text };
}

export function toAnthropicContentBlocks(content: OcxContentPart[]): unknown[] {
  return content
    .map(toAnthropicContentPart)
    .filter(p => !((p as { type?: string }).type === "text" && !(p as { text?: string }).text));
}

export function hasUnsupportedMedia(content: OcxContentPart[]): boolean {
  return content.some(p => p.type === "video" || p.type === "audio");
}

export function conversationalContent(content: string | OcxContentPart[], strict: boolean): string | unknown[] {
  // Anthropic rejects empty string text content blocks.
  if (typeof content === "string") return content || (strict ? "" : "(empty)");
  if (strict && hasUnsupportedMedia(content)) {
    throw new Error("Persistent message contains unsupported media");
  }
  const parts = toAnthropicContentBlocks(content);
  return parts.length > 0 || strict ? parts : "(empty)";
}
