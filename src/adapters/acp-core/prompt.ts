/** Shared ACP v1 prompt projection, UTF-8 boundary clipping, and inline image validation. */
import { parseDataUrl } from "../image";
import type { OcxMessage, OcxParsedRequest, OcxToolCall } from "../../types";

/** Hard ceiling on UTF-8 bytes handed to one ACP prompt (keeps tail intact). */
export const MAX_ACP_PROMPT_BYTES = 180_000;
/** Hard ceiling on base64-encoded bytes for one inline ACP image block. */
export const MAX_ACP_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on aggregate base64-encoded bytes across all inline ACP image blocks. */
export const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES = 6 * 1024 * 1024;
/** Hard ceiling on inline images per ACP prompt. */
export const MAX_ACP_IMAGES = 100;

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export class UnsupportedAcpMediaError extends Error {}

const SAFE_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;
const VALID_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Extract non-blank system prompt text from a parsed request. */
export function acpSystemPromptText(parsed: OcxParsedRequest): string {
  return parsed.context.systemPrompt?.filter(line => line.trim().length > 0).join("\n") ?? "";
}

/** Validate and parse a base64 inline image data URL acceptable to ACP prompts. */
export function parseAcpInlineImage(imageUrl: string): { base64: string; mediaType: string } | undefined {
  const image = parseDataUrl(imageUrl);
  if (
    !image
    || image.mediaType.length > 64
    || !SAFE_IMAGE_MIME.test(image.mediaType)
    || !image.base64
    || image.base64.length % 4 === 1
    || (image.base64.includes("=") && image.base64.length % 4 !== 0)
    || !VALID_BASE64.test(image.base64)
  ) {
    return undefined;
  }
  return image;
}

/** Escape role-like lines so message content cannot forge a transcript section header. */
export function fenceBody(body: string): string {
  return body.replace(/^\[(System|User|Assistant|Tool)\]/gm, " $&");
}

export function fenceSection(label: string, body: string): string {
  return `[${label}]\n${fenceBody(body)}`;
}

function utf8CodePointBytes(cp: number): number {
  return cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
}

/** Largest UTF-16 index whose UTF-8 prefix fits within `maxBytes`. */
export function utf8PrefixEnd(text: string, maxBytes: number): number {
  if (maxBytes <= 0) return 0;
  let used = 0;
  let index = 0;
  while (index < text.length) {
    const cp = text.codePointAt(index)!;
    const step = cp > 0xffff ? 2 : 1;
    const next = used + utf8CodePointBytes(cp);
    if (next > maxBytes) break;
    used = next;
    index += step;
  }
  return index;
}

/** Smallest UTF-16 index whose UTF-8 suffix fits within `maxBytes`. */
export function utf8SuffixStart(text: string, maxBytes: number): number {
  if (maxBytes <= 0) return text.length;
  let used = 0;
  let index = text.length;
  while (index > 0) {
    const low = text.charCodeAt(index - 1);
    const isPair = low >= 0xdc00 && low <= 0xdfff && index >= 2
      && text.charCodeAt(index - 2) >= 0xd800 && text.charCodeAt(index - 2) <= 0xdbff;
    const step = isPair ? 2 : 1;
    const cp = isPair ? text.codePointAt(index - 2)! : low;
    const next = used + utf8CodePointBytes(cp);
    if (next > maxBytes) break;
    used = next;
    index -= step;
  }
  return index;
}

/** Clip the middle of `text` to fit `budgetBytes` while preserving indivisible image markers. */
export function clipBodyPreservingMarkers(text: string, budgetBytes: number, markerPattern?: RegExp): string {
  if (Buffer.byteLength(text, "utf8") <= budgetBytes) return text;
  const cut = "\n[...truncated...]\n";
  const matches = markerPattern ? Array.from(text.matchAll(markerPattern)) : [];
  const markerBytes = matches.reduce((sum, m) => sum + Buffer.byteLength(m[0], "utf8"), 0);
  const halfBytes = Math.floor((budgetBytes - Buffer.byteLength(cut, "utf8") - markerBytes) / 2);
  if (halfBytes < 1) {
    throw new UnsupportedAcpMediaError("Inline images exceed the ACP prompt replay budget.");
  }
  let left = utf8PrefixEnd(text, halfBytes);
  let right = utf8SuffixStart(text, halfBytes);
  if (left > right) right = left;
  const middle: string[] = [];
  for (const m of matches) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (end <= left || start >= right) continue;
    if (start < left) left = start;
    if (end > right) right = end;
    middle.push(m[0]);
  }
  return text.slice(0, left) + cut + middle.join("") + text.slice(right);
}

export interface AcpImageCollector {
  images: AcpPromptBlock[];
  push(imageUrl: string): string;
}

/** Validate inline base64 images against ACP count and encoded byte limits, returning marker text. */
export function createAcpImageCollector(marker: string, allowImages = true): AcpImageCollector {
  const images: AcpPromptBlock[] = [];
  let totalImageBytes = 0;
  return {
    images,
    push(imageUrl: string): string {
      if (!allowImages) {
        throw new UnsupportedAcpMediaError("This ACP session does not accept inline image attachments.");
      }
      if (images.length >= MAX_ACP_IMAGES) {
        throw new UnsupportedAcpMediaError(`An ACP prompt supports at most ${MAX_ACP_IMAGES} inline images.`);
      }
      const img = parseAcpInlineImage(imageUrl);
      if (!img) throw new UnsupportedAcpMediaError("ACP requires inline base64 image attachments in user messages or tool results.");
      const encoded = Buffer.byteLength(img.base64, "utf8");
      if (encoded > MAX_ACP_IMAGE_ENCODED_BYTES) {
        throw new UnsupportedAcpMediaError("An inline image exceeds the ACP per-image encoded byte limit.");
      }
      totalImageBytes += encoded;
      if (totalImageBytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
        throw new UnsupportedAcpMediaError("Inline images exceed the ACP aggregate encoded byte limit.");
      }
      const idx = images.push({ type: "image", data: img.base64, mimeType: img.mediaType }) - 1;
      return marker + idx + marker;
    },
  };
}

function renderMessageSection(message: OcxMessage, collector: AcpImageCollector): string | undefined {
  if (message.role === "toolResult") {
    let body = "";
    if (typeof message.content === "string") {
      body = message.content;
    } else if (Array.isArray(message.content)) {
      const parts: string[] = [];
      for (const part of message.content) {
        if (part.type === "text" || part.type === "document") parts.push(part.text);
        else if (part.type === "image") parts.push(collector.push(part.imageUrl));
      }
      body = parts.join("\n");
    } else {
      body = JSON.stringify(message.content ?? "");
    }
    const status = message.isError ? " error" : "";
    return fenceSection("Tool", `[result${status} id=${message.toolCallId}]\n${body}`);
  }

  let text = "";
  if (typeof message.content === "string") {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const part of message.content) {
      if (part.type === "text" || part.type === "document") parts.push(part.text);
      else if (part.type === "image") {
        if (message.role === "developer") {
          throw new UnsupportedAcpMediaError("ACP requires inline images in user messages or tool results.");
        }
        parts.push(collector.push(part.imageUrl));
      }
    }
    text = parts.filter(Boolean).join("\n");
  }

  if (message.role === "assistant" && Array.isArray(message.content)) {
    const calls = message.content
      .filter((p): p is OcxToolCall => p.type === "toolCall")
      .map(c => `[call ${c.name} id=${c.id}]\n${JSON.stringify(c.arguments ?? {})}`);
    text = [text, ...calls].filter(Boolean).join("\n\n");
  }

  if (!text.trim()) return undefined;
  const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "System" : "User";
  return fenceSection(label, text);
}

/** Expand image placeholders inside `text` back into ordered text + image prompt blocks. */
export function expandImageMarkerBlocks(
  text: string,
  images: readonly AcpPromptBlock[],
  pattern: RegExp,
  prefixText = "",
): AcpPromptBlock[] {
  const result: AcpPromptBlock[] = [];
  if (prefixText) result.push({ type: "text", text: prefixText });
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > offset) result.push({ type: "text", text: text.slice(offset, idx) });
    const img = images[Number(match[1])];
    if (img) result.push(img);
    offset = idx + match[0].length;
  }
  if (offset < text.length) result.push({ type: "text", text: text.slice(offset) });
  return result;
}

/** Project an `OcxParsedRequest` (or delta continuation) into bounded ACP prompt blocks. */
export function buildAcpPromptBlocks(
  parsed: OcxParsedRequest,
  options: {
    includeSystem: boolean;
    prefix?: string;
    budgetBytes?: number;
    allowImages?: boolean;
  },
): AcpPromptBlock[] {
  const budgetBytes = options.budgetBytes ?? MAX_ACP_PROMPT_BYTES;
  const marker = crypto.randomUUID();
  const collector = createAcpImageCollector(marker, options.allowImages ?? true);
  const sections: string[] = [];

  if (options.includeSystem) {
    const sys = acpSystemPromptText(parsed);
    if (sys) sections.push(fenceSection("System", sys));
  }
  for (const message of parsed.context.messages) {
    const section = renderMessageSection(message, collector);
    if (section !== undefined) sections.push(section);
  }

  const pattern = collector.images.length > 0 ? new RegExp(marker + "(\\d+)" + marker, "g") : undefined;
  let bodyText = sections.length > 0 ? sections.join("\n\n") : "(empty)";
  const prefixText = options.prefix ? `${options.prefix}\n\n` : "";
  const fullBudget = Math.max(256, budgetBytes - Buffer.byteLength(prefixText, "utf8"));
  if (Buffer.byteLength(bodyText, "utf8") > fullBudget) {
    bodyText = clipBodyPreservingMarkers(bodyText, fullBudget, pattern);
  }

  if (!pattern) {
    return prefixText ? [{ type: "text", text: prefixText }, { type: "text", text: bodyText }] : [{ type: "text", text: bodyText }];
  }
  return expandImageMarkerBlocks(bodyText, collector.images, pattern, prefixText);
}
