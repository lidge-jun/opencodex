import { createHash } from "node:crypto";
import { redactSecretString } from "../lib/redact";
import { estimateTokens } from "../lib/token-estimate";
import { parseAnthropicBody } from "./prompt-anthropic";
import { parseOpenAiChatBody } from "./prompt-chat";
import { isRec, stripLargeBase64, type Rec } from "./prompt-content";
import { otherDraft, promptHash, readCacheControl, type BlockDraft } from "./prompt-drafts";
import { parseGoogleBody } from "./prompt-google";
import { parseResponsesBody } from "./prompt-responses";
import type { CacheBreakpointInfo, PromptBlock, PromptSectionHeading, WireFormat } from "./types";

export { ANTHROPIC_BILLING_HEADER_HASH, isAnthropicBillingHeaderText } from "./prompt-anthropic";
export { canonicalJson } from "./prompt-drafts";

const MAX_HEADINGS_PER_BLOCK = 96;
const IGNORED_HTML_TAGS = new Set([
  "p", "br", "hr", "div", "span", "code", "pre", "ul", "ol", "li", "b", "i", "em", "strong", "a", "img",
]);

function peekXmlBlockHint(lines: readonly string[], startIdx: number): string | undefined {
  for (let j = startIdx; j < Math.min(lines.length, startIdx + 3); j++) {
    const trimmed = lines[j]!.trim();
    if (!trimmed) continue;
    const named = /^<(?:name|id|title)>([^<\n]{1,64})<\/(?:name|id|title)>\s*$/i.exec(trimmed);
    if (named) return named[1]!.trim();
    break;
  }
  return undefined;
}

export function extractHeadings(blockId: string, text: string, modelId?: string): PromptSectionHeading[] {
  if (!text || text.length < 180) return [];
  const headings: PromptSectionHeading[] = [];
  const rawLines: Array<{ text: string; offset: number; endOffset: number }> = [];
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) {
      rawLines.push({ text: text.slice(pos), offset: pos, endOffset: text.length });
      break;
    }
    const raw = text.slice(pos, nl);
    rawLines.push({ text: raw.endsWith("\r") ? raw.slice(0, -1) : raw, offset: pos, endOffset: nl + 1 });
    pos = nl + 1;
    if (pos === text.length) break;
  }
  const plainLines = rawLines.map(r => r.text);

  let inFence = false;
  const xmlStack: Array<{ tag: string; headingIdx: number | null }> = [];
  const spanEndByHeadingIdx = new Map<number, number>();

  for (let i = 0; i < rawLines.length; i++) {
    const entry = rawLines[i]!;
    const trimmed = entry.text.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;

    const closeOnly = /^<\/([a-zA-Z][\w:.-]{1,40})\s*>$/.exec(trimmed);
    if (closeOnly) {
      const closeName = closeOnly[1]!;
      for (let s = xmlStack.length - 1; s >= 0; s--) {
        if (xmlStack[s]!.tag === closeName) {
          const popped = xmlStack.splice(s);
          for (const frame of popped) {
            if (frame.headingIdx !== null) spanEndByHeadingIdx.set(frame.headingIdx, entry.endOffset);
          }
          break;
        }
      }
      continue;
    }

    const mdMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (mdMatch) {
      const level = mdMatch[1]!.length as 1 | 2 | 3;
      const title = mdMatch[2]!.trim().slice(0, 96);
      if (title && headings.length < MAX_HEADINGS_PER_BLOCK) {
        const baseDepth = xmlStack.length;
        headings.push({
          id: `${blockId}-h-${headings.length}`,
          level,
          title,
          charOffset: entry.offset,
          estimatedTokens: 0,
          ...(baseDepth > 0 ? { depth: baseDepth + level - 1 } : {}),
        });
      }
      continue;
    }

    const openMatch = /^<([a-zA-Z][\w:.-]{1,40})(?:\s[^<>]*?)?>$/.exec(trimmed);
    if (openMatch && !trimmed.endsWith("/>")) {
      const tagName = openMatch[1]!;
      if (!IGNORED_HTML_TAGS.has(tagName.toLowerCase())) {
        const depth = xmlStack.length;
        let headingIdx: number | null = null;
        if (headings.length < MAX_HEADINGS_PER_BLOCK) {
          const hint = peekXmlBlockHint(plainLines, i + 1);
          const title = hint ? `<${tagName}> · ${hint}` : `<${tagName}>`;
          headingIdx = headings.length;
          headings.push({
            id: `${blockId}-h-${headingIdx}`,
            level: Math.min(3, depth + 1) as 1 | 2 | 3,
            title: title.slice(0, 96),
            charOffset: entry.offset,
            estimatedTokens: 0,
            xmlTagName: tagName,
            depth,
          });
        }
        xmlStack.push({ tag: tagName, headingIdx });
      }
    }
  }

  for (let i = 0; i < headings.length; i++) {
    const start = headings[i]!.charOffset;
    const end = spanEndByHeadingIdx.get(i) ?? headings[i + 1]?.charOffset ?? text.length;
    headings[i]!.estimatedTokens = estimateTokens(text.slice(start, Math.max(start, end)), modelId);
  }
  return headings;
}

export function detectWireFormat(body: Rec, hint?: string): WireFormat {
  const lower = (hint ?? "").toLowerCase();
  if (lower.includes("anthropic") || lower === "messages") return "anthropic";
  if (lower.includes("responses") || lower === "codex" || lower === "openai-responses") return "openai-responses";
  if (lower.includes("chat") || lower === "openai-chat") return "openai-chat";
  if (lower.includes("google") || lower.includes("gemini")) return "google";

  if ("input" in body || "instructions" in body) return "openai-responses";
  if ("contents" in body || "systemInstruction" in body || "system_instruction" in body) return "google";
  if (("system" in body || isRec(body.thread)) && Array.isArray(body.messages)) return "anthropic";
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (isRec(msg) && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (isRec(part) && (part.type === "tool_use" || part.type === "tool_result" || part.type === "thinking")) {
            return "anthropic";
          }
        }
      }
    }
    return "openai-chat";
  }
  return "generic";
}

export interface TurnContinuationHint {
  mode: "anthropic-thread" | "openai-previous-response";
  previousResponseId?: string;
  threadCreate?: boolean;
}

export function extractTurnContinuationHint(body: Rec, wireFormat: WireFormat): TurnContinuationHint | undefined {
  if (wireFormat === "anthropic" && isRec(body.thread)) {
    const threadType = typeof body.thread.type === "string" ? body.thread.type.trim().toLowerCase() : "";
    if (threadType === "continue") {
      const diag = isRec(body.diagnostics) ? body.diagnostics : null;
      const prevId = typeof body.thread.previous_message_id === "string" && body.thread.previous_message_id.trim()
        ? body.thread.previous_message_id.trim()
        : typeof diag?.previous_message_id === "string" && diag.previous_message_id.trim()
          ? diag.previous_message_id.trim()
          : undefined;
      return {
        mode: "anthropic-thread",
        ...(prevId ? { previousResponseId: prevId } : {}),
      };
    }
    if (threadType === "create") {
      return {
        mode: "anthropic-thread",
        threadCreate: true,
      };
    }
  }
  if (wireFormat === "openai-responses" && typeof body.previous_response_id === "string" && body.previous_response_id.trim()) {
    return {
      mode: "openai-previous-response",
      previousResponseId: body.previous_response_id.trim(),
    };
  }
  return undefined;
}

const REQUEST_METADATA_KEYS = [
  "model",
  "stream",
  "max_tokens",
  "max_output_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "thinking",
  "reasoning",
  "output_config",
  "tool_choice",
  "parallel_tool_calls",
  "service_tier",
  "speed",
  "prompt_cache_key",
  "prompt_cache_retention",
  "cache_control",
  "store",
  "truncation",
  "previous_response_id",
  "thread",
  "text",
  "response_format",
] as const;

const CACHE_SETTINGS_KEYS = [
  "model",
  "thinking",
  "reasoning",
  "output_config",
  "tool_choice",
  "parallel_tool_calls",
  "speed",
  "cache_control",
  "temperature",
  "top_p",
] as const;

const SAFE_HEADER_METADATA_NAMES = [
  "anthropic-beta",
  "anthropic-version",
  "openai-beta",
  "x-stainless-lang",
  "user-agent",
  "session_id",
  "session-id",
  "thread-id",
] as const;

export interface ParsedPromptPayload {
  wireFormat: WireFormat;
  wireModel?: string;
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  automaticCacheControl?: CacheBreakpointInfo;
  breakpointBlockIndices: number[];
  requestMetadata: Record<string, unknown>;
  settingsSnapshot: Record<string, unknown>;
  settingsFingerprint: string;
  continuationHint?: TurnContinuationHint;
}

export function parsePromptPayload(
  rawBody: unknown,
  options: {
    wireFormatHint?: string;
    modelId?: string;
    headers?: HeadersInit;
    redactSecrets?: boolean;
  } = {},
): ParsedPromptPayload {
  const redact = options.redactSecrets ?? true;
  const body: Rec = isRec(rawBody) ? rawBody : {};
  const wireFormat = detectWireFormat(body, options.wireFormatHint);
  const wireModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  const modelForEstimate = wireModel ?? options.modelId;

  const draftOptions = { modelId: modelForEstimate, redact };
  let drafts: BlockDraft[];
  if (wireFormat === "anthropic") {
    drafts = parseAnthropicBody(body, draftOptions);
  } else if (wireFormat === "openai-responses") {
    drafts = parseResponsesBody(body, draftOptions);
  } else if (wireFormat === "openai-chat") {
    drafts = parseOpenAiChatBody(body, draftOptions);
  } else if (wireFormat === "google") {
    drafts = parseGoogleBody(body, draftOptions);
  } else {
    drafts = [otherDraft({ sectionIndex: 0, label: "Payload" }, body, draftOptions, { wireHash: promptHash(body) })];
  }

  let cumulative = 0;
  const breakpointBlockIndices: number[] = [];
  const blocks: PromptBlock[] = drafts.map((draft, index) => {
    cumulative += draft.estimatedTokens;
    const id = `blk-${index}`;
    const headings = (draft.kind === "system" || draft.kind === "developer" || draft.kind === "user" || draft.kind === "assistant")
      && draft.text
      ? extractHeadings(id, draft.text, modelForEstimate)
      : [];
    if (draft.cacheControl) breakpointBlockIndices.push(index);
    return {
      id,
      index,
      ...draft,
      ...(headings.length > 0 ? { headings } : {}),
      cumulativeEstimatedTokens: cumulative,
    };
  });

  const requestMetadata: Record<string, unknown> = {};
  if (wireFormat === "openai-responses") {
    const conversation = isRec(body.conversation) ? body.conversation.id : body.conversation;
    if (typeof conversation === "string" && conversation.trim()) {
      requestMetadata.conversationDigest = createHash("sha256").update(conversation.trim()).digest("hex").slice(0, 32);
    }
  }
  for (const key of REQUEST_METADATA_KEYS) {
    if (body[key] !== undefined) {
      requestMetadata[key] = stripLargeBase64(body[key], redact);
    }
  }
  if (options.headers) {
    const normalized = options.headers instanceof Headers ? options.headers : new Headers(options.headers);
    const headerMeta: Record<string, string> = {};
    for (const name of SAFE_HEADER_METADATA_NAMES) {
      const value = normalized.get(name);
      if (value) headerMeta[name] = redact ? redactSecretString(value) : value;
    }
    if (Object.keys(headerMeta).length > 0) requestMetadata._headers = headerMeta;
  }

  const settingsSnapshot: Record<string, unknown> = {};
  for (const key of CACHE_SETTINGS_KEYS) {
    if (body[key] !== undefined) {
      settingsSnapshot[key] = stripLargeBase64(body[key], redact);
    }
  }

  const automaticCacheControl = wireFormat === "anthropic" ? readCacheControl(body) : undefined;
  const continuationHint = extractTurnContinuationHint(body, wireFormat);
  if (continuationHint?.previousResponseId && wireFormat === "anthropic") {
    // Some clients put only the link in diagnostics. Retain the link, never that whole object.
    requestMetadata.thread = { ...requestMetadata.thread as Rec, previous_message_id: continuationHint.previousResponseId };
  }

  return {
    wireFormat,
    ...(wireModel ? { wireModel } : {}),
    blocks,
    totalEstimatedTokens: cumulative,
    ...(automaticCacheControl ? { automaticCacheControl } : {}),
    breakpointBlockIndices,
    requestMetadata,
    settingsSnapshot,
    settingsFingerprint: promptHash(settingsSnapshot),
    ...(continuationHint ? { continuationHint } : {}),
  };
}
