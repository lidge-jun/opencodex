import type { OcxContentPart } from "../types";

/** Parse a `data:<media-type>;base64,<data>` URL into its parts. */
export function parseDataUrl(url: string): { mediaType: string; base64: string } | null {
  const m = url.match(/^data:([^;,]+);base64,(.*)$/s);
  if (!m) return null;
  return { mediaType: m[1], base64: m[2] };
}

/** Flatten tool-result content to a string for chat/Gemini tool messages (which are text-only). */
export function contentPartsToText(content: string | OcxContentPart[]): string {
  if (typeof content === "string") return content;
  // Documents and audio carry their own markers, so this wire states the attachment instead
  // of mislabelling it as a video.
  const text = content.map(p =>
    p.type === "text" || p.type === "document" || p.type === "audio"
      ? p.text
      : p.type === "image" ? "[image]" : "[video]").join("");
  return text || "[image]";
}
