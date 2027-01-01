/** Shared ACP v1 prompt projection, UTF-8 boundary clipping, and inline image validation. */
import { parseDataUrl } from "../image";
import type { OcxContentPart, OcxParsedRequest } from "../../types";

export const MAX_ACP_PROMPT_BYTES = 256 * 1024;
export const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on base64-encoded bytes for one inline ACP image block. */
export const MAX_ACP_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on aggregate base64-encoded bytes across all inline ACP image blocks. */
export const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES = 6 * 1024 * 1024;
/** Hard ceiling on inline images per ACP prompt. */
export const MAX_ACP_IMAGES = 100;

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; blob: string; mimeType: string } };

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
function utf8PrefixEnd(text: string, maxBytes: number): number {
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
function utf8SuffixStart(text: string, maxBytes: number): number {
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

export interface AcpMediaOptions {
  allowImages?: boolean;
  allowAudio?: boolean;
  allowEmbeddedContext?: boolean;
  budgetBytes?: number;
}

function checkedPayload(data: string): string {
  if (!data || data.length > MAX_ACP_IMAGE_ENCODED_BYTES || data.length % 4 === 1
    || (data.includes("=") && data.length % 4 !== 0) || !VALID_BASE64.test(data)) {
    throw new UnsupportedAcpMediaError("ACP requires bounded inline base64 attachments.");
  }
  return data;
}

export function createAcpMediaCollector(options: AcpMediaOptions) {
  const blocks: AcpPromptBlock[] = [];
  let total = 0;
  function project(part: OcxContentPart): AcpPromptBlock {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "video") {
      throw new UnsupportedAcpMediaError("ACP cannot accept video. Extract key frames as images or choose a video-capable provider.");
    }
    if (part.type === "document") {
      if (!options.allowEmbeddedContext || !part.data) return { type: "text", text: part.text };
      if (!/^[a-z0-9.+-]{1,64}\/[a-z0-9.+-]{1,64}$/i.test(part.mediaType)) throw new UnsupportedAcpMediaError("Invalid ACP document MIME type.");
      return { type: "resource", resource: { uri: "urn:uuid:" + crypto.randomUUID(), mimeType: part.mediaType, blob: checkedPayload(part.data) } };
    }
    if (part.type === "audio") {
      if (!options.allowAudio || (part.format !== "mp3" && part.format !== "wav")) {
        throw new UnsupportedAcpMediaError("This ACP session does not accept the requested audio input.");
      }
      return { type: "audio", data: checkedPayload(part.data), mimeType: part.format === "mp3" ? "audio/mpeg" : "audio/wav" };
    }
    if (options.allowImages === false) throw new UnsupportedAcpMediaError("This ACP session does not accept inline image attachments.");
    const img = parseAcpInlineImage(part.imageUrl);
    if (!img) throw new UnsupportedAcpMediaError("ACP requires inline base64 image attachments in user messages or tool results.");
    if (img.base64.length > MAX_ACP_IMAGE_ENCODED_BYTES) throw new UnsupportedAcpMediaError("An inline image exceeds the ACP per-image encoded byte limit.");
    return { type: "image", data: img.base64, mimeType: img.mediaType };
  }
  function collect(part: OcxContentPart): AcpPromptBlock {
    const block = project(part);
    if (block.type === "text") return block;
    if (blocks.length >= MAX_ACP_IMAGES) throw new UnsupportedAcpMediaError("An ACP prompt supports at most " + MAX_ACP_IMAGES + " inline images.");
    total += block.type === "resource" ? block.resource.blob.length : block.data.length;
    if (total > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) throw new UnsupportedAcpMediaError("Inline images exceed the ACP aggregate encoded byte limit.");
    blocks.push(block);
    return block;
  }
  return { blocks, collect };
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

/** Opens a replay that had to drop or shorten older history, so the model can tell a budget cut from a lost message. */
export const ACP_TRUNCATION_NOTICE =
  "[truncated] Earlier conversation history was omitted or shortened to fit the replay budget. Continue from the latest turn below.\n";

const CODEX_METADATA_TAGS = [
  "environment_context", "collaboration_mode", "skills_instructions", "plugins_instructions",
  "apps_instructions", "app-context", "model_switch", "multi_agent_mode", "permissions instructions",
  "memory_instructions", "codex_internal_context", "recommended_plugins", "system-reminder",
  "turn_aborted", "user_instructions", "INSTRUCTIONS",
] as const;

const AGENTS_MD_HEADER = "# AGENTS.md instructions";

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos]!)) pos++;
  return pos;
}

function consumeTagBlock(text: string, pos: number, tag: string): number {
  const afterTagIdx = pos + 1 + tag.length;
  const afterTag = text[afterTagIdx];
  if (afterTag !== ">" && afterTag !== "/" && (afterTag === undefined || !/\s/.test(afterTag))) return -1;
  const gt = text.indexOf(">", afterTagIdx);
  if (gt < 0) return -1;
  const nestedLt = text.indexOf("<", pos + 1);
  if (nestedLt >= 0 && nestedLt < gt) return -1;
  if (text[gt - 1] === "/") return afterTag === "/" && afterTagIdx !== gt - 1 ? -1 : gt + 1;
  if (afterTag === "/") return -1;
  const closeTag = `</${tag}>`;
  const closeIdx = text.indexOf(closeTag, gt + 1);
  return closeIdx >= 0 ? closeIdx + closeTag.length : -1;
}

function consumeCodexMetadataBlock(text: string, pos: number): number {
  if (text.startsWith(AGENTS_MD_HEADER, pos)) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return -1;
    const suffix = text.slice(pos + AGENTS_MD_HEADER.length, nl).replace(/\r$/, "");
    if (suffix.trim().length > 0 && !suffix.startsWith(" for ")) return -1;
    const bodyPos = skipWhitespace(text, nl + 1);
    if (text[bodyPos] === "<" && text.startsWith("INSTRUCTIONS", bodyPos + 1)) {
      return consumeTagBlock(text, bodyPos, "INSTRUCTIONS");
    }
    return -1;
  }
  if (text[pos] === "<") {
    for (const tag of CODEX_METADATA_TAGS) {
      if (text.startsWith(tag, pos + 1)) return consumeTagBlock(text, pos, tag);
    }
  }
  return -1;
}

/** Return true only when a user message consists solely of Codex metadata envelopes. */
export function isCodexMetadataUserText(text: string): boolean {
  let pos = skipWhitespace(text, 0);
  if (pos >= text.length) return false;
  let consumed = 0;
  while (pos < text.length) {
    const next = consumeCodexMetadataBlock(text, pos);
    if (next <= pos) return false;
    consumed++;
    pos = skipWhitespace(text, next);
  }
  return consumed > 0;
}
