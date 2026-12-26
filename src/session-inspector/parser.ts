/**
 * Wire-order prompt parser for the Session Inspector.
 *
 * Decomposes raw upstream JSON payloads (Anthropic Messages, OpenAI Responses,
 * OpenAI Chat Completions, Google Gemini, or generic) into structured blocks
 * in exact model-evaluation order, preserving Anthropic `cache_control` markers,
 * resolving tool call -> tool result names, extracting markdown headings for
 * the right-hand outline, and avoiding base64 binary bloat.
 */
import { createHash } from "node:crypto";
import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN, redactSecretString } from "../lib/redact";
import { estimateTokens } from "../lib/token-estimate";
import type {
  CacheBreakpointInfo,
  PromptBlock,
  PromptBlockKind,
  PromptBlockSection,
  PromptSectionHeading,
  PromptToolDefinition,
  WireFormat,
} from "./types";

const MAX_BLOCK_TEXT_CHARS = 256_000;
const MAX_RAW_DATA_CHARS = 64_000;
const MAX_HEADINGS_PER_BLOCK = 96;
const PREVIEW_MAX_CHARS = 120;

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha12(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 12);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Rec;
  return `{${Object.keys(rec).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function stripCacheControl(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripCacheControl);
  const rec = value as Rec;
  const out: Rec = {};
  for (const key of Object.keys(rec)) {
    if (key === "cache_control") continue;
    out[key] = stripCacheControl(rec[key]);
  }
  return out;
}

function readCacheControl(value: unknown): CacheBreakpointInfo | undefined {
  if (!isRec(value)) return undefined;
  const raw = value.cache_control;
  if (!isRec(raw)) return undefined;
  const type = typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : "ephemeral";
  const ttl = typeof raw.ttl === "string" && raw.ttl.trim() ? raw.ttl.trim() : undefined;
  return ttl ? { type, ttl } : { type };
}

function sanitizeText(text: string, redact: boolean): { text: string; truncated: boolean } {
  const safe = redact ? redactSecretString(text) : text;
  if (safe.length <= MAX_BLOCK_TEXT_CHARS) return { text: safe, truncated: false };
  return {
    text: `${safe.slice(0, MAX_BLOCK_TEXT_CHARS)}\n… [truncated ${safe.length - MAX_BLOCK_TEXT_CHARS} chars]`,
    truncated: true,
  };
}

function makePreview(text: string | undefined, fallback: string): string {
  if (!text) return fallback;
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith("```"));
  // Prefer the first substantive line over XML metadata wrappers (e.g. `<acp ...>m00001</acp>`).
  const line = lines.find(l => !/^<[\w:-]+(?:\s[^>]*)?>.*<\/[\w:-]+>$/.test(l) && !/^<\/?[\w:-]+(?:\s[^>]*)?>$/.test(l))
    ?? lines[0]
    ?? "";
  if (!line) return fallback;
  const clean = line.replace(/^#+\s*/, "").replace(/\s+/g, " ");
  return clean.length > PREVIEW_MAX_CHARS ? `${clean.slice(0, PREVIEW_MAX_CHARS - 1)}…` : clean;
}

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

/**
 * Extract markdown headings (#, ##, ###) and nested XML-like tag blocks
 * (e.g., `<available_skills>` -> `<skill>`, `<system-reminder>`, `# AGENTS.md`) from
 * long prompt blocks so the right-hand outline shows true nesting hierarchy and matching tag colors.
 */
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
  const xmlStack: Array<{ tag: string; headingIdx: number | null; startOffset: number }> = [];
  const spanEndByHeadingIdx = new Map<number, number>();

  for (let i = 0; i < rawLines.length; i++) {
    const entry = rawLines[i]!;
    const trimmed = entry.text.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;

    // Closing XML tag line: pop stack and record span end for accurate token estimate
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

    // Opening multi-line XML tag (not self-closing and not closed on the same line)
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
        xmlStack.push({ tag: tagName, headingIdx, startOffset: entry.offset });
      }
    }
  }

  // Fill section token estimates: use exact paired XML span when known, else distance to next sibling/heading
  for (let i = 0; i < headings.length; i++) {
    const start = headings[i]!.charOffset;
    const explicitEnd = spanEndByHeadingIdx.get(i);
    const end = explicitEnd !== undefined
      ? explicitEnd
      : (i + 1 < headings.length ? headings[i + 1]!.charOffset : text.length);
    headings[i]!.estimatedTokens = estimateTokens(text.slice(start, Math.max(start, end)), modelId);
  }
  return headings;
}

function summarizeMediaBlock(block: Rec): string {
  if (isRec(block.source)) {
    const mediaType = typeof block.source.media_type === "string" ? block.source.media_type : "binary";
    const data = typeof block.source.data === "string" ? block.source.data : undefined;
    const kb = data ? Math.max(1, Math.round((data.length * 0.75) / 1024)) : undefined;
    const url = typeof block.source.url === "string" ? block.source.url : undefined;
    if (url) return `[${String(block.type ?? "image")}: ${mediaType} (${url.slice(0, 80)})]`;
    return `[${String(block.type ?? "image")}: ${mediaType}${kb ? `, ~${kb} KB` : ""}]`;
  }
  if (isRec(block.image_url) && typeof block.image_url.url === "string") {
    const url = block.image_url.url;
    if (url.startsWith("data:")) {
      const mime = url.slice(5, url.indexOf(";")) || "image";
      const kb = Math.max(1, Math.round((url.length * 0.75) / 1024));
      return `[Image: ${mime}, ~${kb} KB]`;
    }
    return `[Image: ${url.slice(0, 96)}]`;
  }
  if (typeof block.image_url === "string") {
    const url = block.image_url;
    if (url.startsWith("data:")) {
      const mime = url.slice(5, url.indexOf(";")) || "image";
      const kb = Math.max(1, Math.round((url.length * 0.75) / 1024));
      return `[Image: ${mime}, ~${kb} KB]`;
    }
    return `[Image: ${url.slice(0, 96)}]`;
  }
  if (isRec(block.inlineData)) {
    const mime = typeof block.inlineData.mimeType === "string" ? block.inlineData.mimeType : "binary";
    const data = typeof block.inlineData.data === "string" ? block.inlineData.data : "";
    const kb = data ? Math.max(1, Math.round((data.length * 0.75) / 1024)) : undefined;
    return `[Media: ${mime}${kb ? `, ~${kb} KB` : ""}]`;
  }
  return `[${String(block.type ?? "media")}]`;
}

function stripLargeBase64(value: unknown, redact: boolean, depth = 0): unknown {
  if (depth > 8) return "[…]";
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.length > 512) {
      const mime = value.slice(5, value.indexOf(";")) || "binary";
      return `[data-uri: ${mime}, ~${Math.max(1, Math.round((value.length * 0.75) / 1024))} KB]`;
    }
    // Redact the whole value first: a credential cut by the limit no longer matches its pattern.
    const safe = redact ? redactSecretString(value) : value;
    if (safe.length <= MAX_RAW_DATA_CHARS) return safe;
    return `${safe.slice(0, MAX_RAW_DATA_CHARS)}… [truncated ${safe.length - MAX_RAW_DATA_CHARS} chars]`;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => stripLargeBase64(item, redact, depth + 1));
  const rec = value as Rec;
  const out: Rec = {};
  for (const [k, v] of Object.entries(rec)) {
    if (redact && SENSITIVE_KEY_PATTERN.test(k) && typeof v === "string") {
      out[k] = REDACTED_SECRET;
    } else if ((k === "data" || k === "encrypted_content" || k === "signature") && typeof v === "string" && v.length > 256) {
      out[k] = `[${k}: ${v.length} chars]`;
    } else {
      out[k] = stripLargeBase64(v, redact, depth + 1);
    }
  }
  return out;
}

function safeJsonPretty(value: unknown, redact: boolean): string {
  try {
    const cleaned = stripLargeBase64(value, redact);
    const json = typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned, null, 2);
    return sanitizeText(json ?? "", redact).text;
  } catch {
    return String(value);
  }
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
    // Check if messages use Anthropic content block types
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

function parseToolDefinitions(rawTools: unknown[], wireFormat: WireFormat, modelId: string | undefined, redact: boolean): PromptToolDefinition[] {
  const result: PromptToolDefinition[] = [];
  for (let i = 0; i < rawTools.length; i++) {
    const raw = rawTools[i];
    if (!isRec(raw)) continue;
    const cacheControl = readCacheControl(raw);
    let name = `tool_${i}`;
    let description: string | undefined;
    let schema: unknown;

    if (wireFormat === "openai-chat" && raw.type === "function" && isRec(raw.function)) {
      name = typeof raw.function.name === "string" ? raw.function.name : name;
      description = typeof raw.function.description === "string" ? raw.function.description : undefined;
      schema = raw.function.parameters;
    } else if (wireFormat === "google" && Array.isArray(raw.functionDeclarations)) {
      for (const decl of raw.functionDeclarations) {
        if (!isRec(decl)) continue;
        const dName = typeof decl.name === "string" ? decl.name : `tool_${result.length}`;
        const dDesc = typeof decl.description === "string" ? (redact ? redactSecretString(decl.description) : decl.description) : undefined;
        const dSchema = decl.parameters ? stripLargeBase64(decl.parameters, redact) : undefined;
        const rawText = canonicalJson(decl);
        result.push({
          name: dName,
          ...(dDesc ? { description: dDesc } : {}),
          ...(dSchema !== undefined ? { schema: dSchema } : {}),
          estimatedTokens: estimateTokens(rawText, modelId),
          contentHash: sha12(rawText),
        });
      }
      continue;
    } else {
      name = typeof raw.name === "string"
        ? raw.name
        : typeof raw.type === "string"
          ? raw.type
          : name;
      description = typeof raw.description === "string" ? raw.description : undefined;
      schema = raw.input_schema ?? raw.parameters ?? raw.format;
    }

    const cleanDesc = description ? (redact ? redactSecretString(description) : description) : undefined;
    const cleanSchema = schema !== undefined ? stripLargeBase64(schema, redact) : undefined;
    const strippedJson = canonicalJson(stripCacheControl(raw));
    result.push({
      name,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      ...(cleanSchema !== undefined ? { schema: cleanSchema } : {}),
      ...(cacheControl ? { cacheControl } : {}),
      estimatedTokens: estimateTokens(strippedJson, modelId),
      contentHash: sha12(strippedJson),
    });
  }
  return result;
}

export const ANTHROPIC_BILLING_HEADER_HASH = "anthropic-billing-header";

/** Detects Claude Code's per-turn `x-anthropic-billing-header:` system block (stripped before caching). */
export function isAnthropicBillingHeaderText(text: string | undefined): boolean {
  return typeof text === "string" && /^\s*x-anthropic-billing-header\s*:/i.test(text);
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

interface BlockDraft {
  section: PromptBlockSection;
  sectionIndex: number;
  kind: PromptBlockKind;
  role?: string;
  label: string;
  toolName?: string;
  toolCallId?: string;
  toolCount?: number;
  tools?: PromptToolDefinition[];
  text?: string;
  preview: string;
  rawData?: unknown;
  cacheControl?: CacheBreakpointInfo;
  estimatedTokens: number;
  contentHash: string;
  wireHash: string;
  truncated?: boolean;
  volatileHeader?: boolean;
}

function buildToolsBlock(rawTools: unknown[], wireFormat: WireFormat, modelId: string | undefined, redact: boolean): BlockDraft | null {
  if (rawTools.length === 0) return null;
  const tools = parseToolDefinitions(rawTools, wireFormat, modelId, redact);
  if (tools.length === 0) return null;
  const lastCache = [...tools].reverse().find(t => t.cacheControl)?.cacheControl;
  const totalTok = tools.reduce((sum, t) => sum + t.estimatedTokens, 0);
  const previewNames = tools.slice(0, 5).map(t => t.name).join(", ");
  const more = tools.length > 5 ? ` +${tools.length - 5}` : "";
  const stripped = canonicalJson(rawTools.map(stripCacheControl));
  const full = canonicalJson(rawTools);
  return {
    section: "tools",
    sectionIndex: 0,
    kind: "tool-definitions",
    label: `Tools (${tools.length})`,
    toolCount: tools.length,
    tools,
    preview: `${previewNames}${more}`,
    ...(lastCache ? { cacheControl: lastCache } : {}),
    estimatedTokens: totalTok,
    contentHash: sha12(stripped),
    wireHash: sha12(full),
  };
}

function parseAnthropicBody(body: Rec, modelId: string | undefined, redact: boolean): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  const toolCallNames = new Map<string, string>();

  // Anthropic cache prefix order: 1. tools -> 2. system -> 3. messages
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const toolsBlock = buildToolsBlock(body.tools, "anthropic", modelId, redact);
    if (toolsBlock) drafts.push(toolsBlock);
  }

  // 2. System
  if (typeof body.system === "string" && body.system.length > 0) {
    const { text, truncated } = sanitizeText(body.system, redact);
    const isBilling = isAnthropicBillingHeaderText(body.system);
    const canon = canonicalJson({ section: "system", text: body.system });
    drafts.push({
      section: "system",
      sectionIndex: 0,
      kind: "system",
      role: "system",
      label: isBilling ? "Billing Header" : "System",
      text,
      preview: makePreview(text, isBilling ? "Anthropic billing header" : "System prompt"),
      estimatedTokens: estimateTokens(body.system, modelId),
      contentHash: isBilling ? ANTHROPIC_BILLING_HEADER_HASH : sha12(canon),
      wireHash: sha12(canon),
      ...(truncated ? { truncated: true } : {}),
      ...(isBilling ? { volatileHeader: true } : {}),
    });
  } else if (Array.isArray(body.system)) {
    const systemEntries = body.system.map((raw) => {
      const rawText = typeof raw === "string"
        ? raw
        : isRec(raw) && typeof raw.text === "string"
          ? raw.text
          : safeJsonPretty(raw, redact);
      return { raw, rawText, isBilling: isAnthropicBillingHeaderText(rawText) };
    });
    const realSystemCount = systemEntries.filter(e => !e.isBilling).length;
    let realSystemNum = 0;
    systemEntries.forEach(({ raw, rawText, isBilling }, idx) => {
      const cacheControl = readCacheControl(raw);
      const { text, truncated } = sanitizeText(rawText, redact);
      const stripped = canonicalJson(stripCacheControl(raw));
      const full = canonicalJson(raw);
      const label = isBilling
        ? "Billing Header"
        : (realSystemCount > 1 ? `System #${++realSystemNum}` : "System");
      drafts.push({
        section: "system",
        sectionIndex: idx,
        kind: "system",
        role: "system",
        label,
        text,
        preview: makePreview(text, isBilling ? "Anthropic billing header" : `System block ${idx + 1}`),
        ...(cacheControl ? { cacheControl } : {}),
        estimatedTokens: estimateTokens(rawText, modelId),
        contentHash: isBilling ? ANTHROPIC_BILLING_HEADER_HASH : sha12(stripped),
        wireHash: sha12(full),
        ...(truncated ? { truncated: true } : {}),
        ...(isBilling ? { volatileHeader: true } : {}),
      });
    });
  }

  // 3. Messages
  let msgBlockIndex = 0;
  if (Array.isArray(body.messages)) {
    for (const rawMsg of body.messages) {
      if (!isRec(rawMsg)) continue;
      const role = typeof rawMsg.role === "string" ? rawMsg.role : "user";
      const content = rawMsg.content;

      if (typeof content === "string") {
        const { text, truncated } = sanitizeText(content, redact);
        const canon = canonicalJson({ role, content });
        drafts.push({
          section: "messages",
          sectionIndex: msgBlockIndex++,
          kind: role === "assistant" ? "assistant" : "user",
          role,
          label: role === "assistant" ? "Assistant" : "User",
          text,
          preview: makePreview(text, role),
          estimatedTokens: estimateTokens(content, modelId),
          contentHash: sha12(canon),
          wireHash: sha12(canon),
          ...(truncated ? { truncated: true } : {}),
        });
        continue;
      }

      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!isRec(part)) continue;
        const type = typeof part.type === "string" ? part.type : "other";
        const cacheControl = readCacheControl(part);
        const stripped = canonicalJson({ role, part: stripCacheControl(part) });
        const full = canonicalJson({ role, part });

        if (type === "thinking" || type === "redacted_thinking") {
          const rawThinking = typeof part.thinking === "string"
            ? part.thinking
            : type === "redacted_thinking"
              ? `[Redacted thinking block${typeof part.data === "string" ? ` (${part.data.length} chars)` : ""}]`
              : "";
          const { text, truncated } = sanitizeText(rawThinking, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgBlockIndex++,
            kind: "thinking",
            role,
            label: type === "redacted_thinking" ? "Thinking (redacted)" : "Thinking",
            text,
            preview: makePreview(text, "Thinking"),
            ...(cacheControl ? { cacheControl } : {}),
            estimatedTokens: estimateTokens(rawThinking, modelId),
            contentHash: sha12(stripped),
            wireHash: sha12(full),
            ...(truncated ? { truncated: true } : {}),
          });
        } else if (type === "text") {
          const rawText = typeof part.text === "string" ? part.text : "";
          const { text, truncated } = sanitizeText(rawText, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgBlockIndex++,
            kind: role === "assistant" ? "assistant" : "user",
            role,
            label: role === "assistant" ? "Assistant" : "User",
            text,
            preview: makePreview(text, role),
            ...(cacheControl ? { cacheControl } : {}),
            estimatedTokens: estimateTokens(rawText, modelId),
            contentHash: sha12(stripped),
            wireHash: sha12(full),
            ...(truncated ? { truncated: true } : {}),
          });
        } else if (type === "tool_use" || type === "server_tool_use") {
          const toolName = typeof part.name === "string" ? part.name : "tool";
          const toolCallId = typeof part.id === "string" ? part.id : undefined;
          if (toolCallId) toolCallNames.set(toolCallId, toolName);
          const inputText = safeJsonPretty(part.input ?? {}, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgBlockIndex++,
            kind: "tool-call",
            role,
            label: `Tool Call: ${toolName}`,
            toolName,
            ...(toolCallId ? { toolCallId } : {}),
            text: inputText,
            rawData: stripLargeBase64(part.input, redact),
            preview: makePreview(inputText, toolName),
            ...(cacheControl ? { cacheControl } : {}),
            estimatedTokens: estimateTokens(`${toolName} ${canonicalJson(part.input ?? {})}`, modelId),
            contentHash: sha12(stripped),
            wireHash: sha12(full),
          });
        } else if (type === "tool_result") {
          const toolCallId = typeof part.tool_use_id === "string" ? part.tool_use_id : undefined;
          const toolName = (toolCallId ? toolCallNames.get(toolCallId) : undefined) ?? "tool";
          const rawResult = typeof part.content === "string"
            ? part.content
            : Array.isArray(part.content)
              ? part.content.map(c => (isRec(c) && c.type === "text" && typeof c.text === "string")
                ? c.text
                : isRec(c) && (c.type === "image" || c.type === "document")
                  ? summarizeMediaBlock(c)
                  : safeJsonPretty(c, redact)).join("\n\n")
              : safeJsonPretty(part.content ?? "", redact);
          const { text, truncated } = sanitizeText(rawResult, redact);
          const isError = part.is_error === true;
          drafts.push({
            section: "messages",
            sectionIndex: msgBlockIndex++,
            kind: "tool-result",
            role,
            label: `Tool Result: ${toolName}${isError ? " (error)" : ""}`,
            toolName,
            ...(toolCallId ? { toolCallId } : {}),
            text,
            preview: makePreview(text, toolName),
            ...(cacheControl ? { cacheControl } : {}),
            estimatedTokens: estimateTokens(rawResult, modelId),
            contentHash: sha12(stripped),
            wireHash: sha12(full),
            ...(truncated ? { truncated: true } : {}),
          });
        } else if (type === "image" || type === "document") {
          const summary = summarizeMediaBlock(part);
          drafts.push({
            section: "messages",
            sectionIndex: msgBlockIndex++,
            kind: "image",
            role,
            label: type === "document" ? "Document" : "Image",
            text: summary,
            preview: summary,
            ...(cacheControl ? { cacheControl } : {}),
            estimatedTokens: 1000, // rough image token budget
            contentHash: sha12(stripped),
            wireHash: sha12(full),
          });
        } else {
          const pretty = safeJsonPretty(part, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgBlockIndex++,
            kind: "other",
            role,
            label: type,
            text: pretty,
            preview: makePreview(pretty, type),
            ...(cacheControl ? { cacheControl } : {}),
            estimatedTokens: estimateTokens(pretty, modelId),
            contentHash: sha12(stripped),
            wireHash: sha12(full),
          });
        }
      }
    }
  }

  return drafts;
}

function parseResponsesBody(body: Rec, modelId: string | undefined, redact: boolean): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  const callNames = new Map<string, string>();

  // 1. Instructions
  if (typeof body.instructions === "string" && body.instructions.length > 0) {
    const { text, truncated } = sanitizeText(body.instructions, redact);
    const canon = canonicalJson({ section: "instructions", text: body.instructions });
    drafts.push({
      section: "instructions",
      sectionIndex: 0,
      kind: "system",
      role: "system",
      label: "Instructions",
      text,
      preview: makePreview(text, "System instructions"),
      estimatedTokens: estimateTokens(body.instructions, modelId),
      contentHash: sha12(canon),
      wireHash: sha12(canon),
      ...(truncated ? { truncated: true } : {}),
    });
  }

  // 2. Tools
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const toolsBlock = buildToolsBlock(body.tools, "openai-responses", modelId, redact);
    if (toolsBlock) drafts.push(toolsBlock);
  }

  // 3. Input items
  let msgIdx = 0;
  if (typeof body.input === "string" && body.input.length > 0) {
    const { text, truncated } = sanitizeText(body.input, redact);
    const canon = canonicalJson({ input: body.input });
    drafts.push({
      section: "messages",
      sectionIndex: msgIdx++,
      kind: "user",
      role: "user",
      label: "User",
      text,
      preview: makePreview(text, "User input"),
      estimatedTokens: estimateTokens(body.input, modelId),
      contentHash: sha12(canon),
      wireHash: sha12(canon),
      ...(truncated ? { truncated: true } : {}),
    });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === "string") {
        const { text, truncated } = sanitizeText(item, redact);
        const canon = canonicalJson(item);
        drafts.push({
          section: "messages",
          sectionIndex: msgIdx++,
          kind: "user",
          role: "user",
          label: "User",
          text,
          preview: makePreview(text, "User"),
          estimatedTokens: estimateTokens(item, modelId),
          contentHash: sha12(canon),
          wireHash: sha12(canon),
          ...(truncated ? { truncated: true } : {}),
        });
        continue;
      }
      if (!isRec(item)) continue;
      const type = typeof item.type === "string" ? item.type : "message";
      const canon = canonicalJson(item);

      if (type === "additional_tools" && Array.isArray(item.tools)) {
        const flattened: unknown[] = [];
        for (const entry of item.tools) {
          if (isRec(entry) && entry.type === "namespace" && Array.isArray(entry.tools)) {
            const ns = typeof entry.name === "string" ? entry.name : "";
            for (const nested of entry.tools) {
              if (isRec(nested)) {
                const rawName = typeof nested.name === "string" ? nested.name : "tool";
                flattened.push({
                  ...nested,
                  name: ns && ns !== "functions" ? `${ns}.${rawName}` : rawName,
                });
              }
            }
          } else {
            flattened.push(entry);
          }
        }
        const extraToolsBlock = buildToolsBlock(flattened, "openai-responses", modelId, redact);
        if (extraToolsBlock) {
          drafts.push({
            ...extraToolsBlock,
            section: "messages",
            sectionIndex: msgIdx++,
            label: `Additional Tools (${extraToolsBlock.toolCount ?? flattened.length})`,
          });
        }
        continue;
      }

      if (type === "reasoning") {
        const summaryParts = Array.isArray(item.summary)
          ? item.summary.filter(isRec).map(s => typeof s.text === "string" ? s.text : "").filter(Boolean)
          : [];
        const hasEncrypted = typeof item.encrypted_content === "string" && item.encrypted_content.length > 0;
        const rawText = summaryParts.length > 0
          ? summaryParts.join("\n\n") + (hasEncrypted ? `\n\n[Encrypted reasoning payload: ${(item.encrypted_content as string).length} chars]` : "")
          : hasEncrypted
            ? `[Encrypted reasoning payload: ${(item.encrypted_content as string).length} chars]`
            : "[Reasoning item]";
        const { text, truncated } = sanitizeText(rawText, redact);
        drafts.push({
          section: "messages",
          sectionIndex: msgIdx++,
          kind: "thinking",
          role: "assistant",
          label: "Reasoning",
          text,
          preview: makePreview(text, "Reasoning"),
          estimatedTokens: estimateTokens(rawText, modelId),
          contentHash: sha12(canon),
          wireHash: sha12(canon),
          ...(truncated ? { truncated: true } : {}),
        });
      } else if (type === "function_call" || type === "custom_tool_call") {
        const toolName = typeof item.name === "string" ? item.name : "tool";
        const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : undefined;
        if (callId) callNames.set(callId, toolName);
        const rawArgs = typeof item.arguments === "string"
          ? item.arguments
          : typeof item.input === "string"
            ? item.input
            : safeJsonPretty(item.arguments ?? item.input ?? {}, redact);
        let formattedArgs = rawArgs;
        try {
          if (typeof item.arguments === "string") formattedArgs = safeJsonPretty(JSON.parse(item.arguments), redact);
        } catch { /* keep raw */ }
        const { text, truncated } = sanitizeText(formattedArgs, redact);
        drafts.push({
          section: "messages",
          sectionIndex: msgIdx++,
          kind: "tool-call",
          role: "assistant",
          label: `Tool Call: ${toolName}`,
          toolName,
          ...(callId ? { toolCallId: callId } : {}),
          text,
          preview: makePreview(text, toolName),
          estimatedTokens: estimateTokens(`${toolName} ${rawArgs}`, modelId),
          contentHash: sha12(canon),
          wireHash: sha12(canon),
          ...(truncated ? { truncated: true } : {}),
        });
      } else if (type === "function_call_output" || type === "custom_tool_call_output") {
        const callId = typeof item.call_id === "string" ? item.call_id : undefined;
        const toolName = (callId ? callNames.get(callId) : undefined) ?? "tool";
        const rawOut = typeof item.output === "string"
          ? item.output
          : safeJsonPretty(item.output ?? "", redact);
        const { text, truncated } = sanitizeText(rawOut, redact);
        drafts.push({
          section: "messages",
          sectionIndex: msgIdx++,
          kind: "tool-result",
          role: "tool",
          label: `Tool Result: ${toolName}`,
          toolName,
          ...(callId ? { toolCallId: callId } : {}),
          text,
          preview: makePreview(text, toolName),
          estimatedTokens: estimateTokens(rawOut, modelId),
          contentHash: sha12(canon),
          wireHash: sha12(canon),
          ...(truncated ? { truncated: true } : {}),
        });
      } else if (type === "message" || typeof item.role === "string") {
        const role = typeof item.role === "string" ? item.role : "user";
        const kind: PromptBlockKind = role === "system" ? "system"
          : role === "developer" ? "developer"
            : role === "assistant" ? "assistant"
              : "user";
        const roleLabel = role === "system" ? "System"
          : role === "developer" ? "Developer"
            : role === "assistant" ? "Assistant"
              : "User";
        const content = item.content;
        const rawText = typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.map(part => {
              if (typeof part === "string") return part;
              if (!isRec(part)) return "";
              if (typeof part.text === "string") return part.text;
              if (part.type === "input_image" || part.type === "image") return summarizeMediaBlock(part);
              return safeJsonPretty(part, redact);
            }).filter(Boolean).join("\n\n")
            : safeJsonPretty(content ?? "", redact);
        const { text, truncated } = sanitizeText(rawText, redact);
        // Strip volatile per-turn wire IDs/status from contentHash so identical message content
        // never triggers a false prefix break when only an item ID or status field changed.
        const contentCanon = canonicalJson({ type: "message", role, content: item.content ?? "" });
        drafts.push({
          section: "messages",
          sectionIndex: msgIdx++,
          kind,
          role,
          label: roleLabel,
          text,
          preview: makePreview(text, roleLabel),
          estimatedTokens: estimateTokens(rawText, modelId),
          contentHash: sha12(contentCanon),
          wireHash: sha12(canon),
          ...(truncated ? { truncated: true } : {}),
        });
      } else {
        const pretty = safeJsonPretty(item, redact);
        drafts.push({
          section: "messages",
          sectionIndex: msgIdx++,
          kind: "other",
          label: type,
          text: pretty,
          preview: makePreview(pretty, type),
          estimatedTokens: estimateTokens(pretty, modelId),
          contentHash: sha12(canon),
          wireHash: sha12(canon),
        });
      }
    }
  }

  return drafts;
}

function parseOpenAiChatBody(body: Rec, modelId: string | undefined, redact: boolean): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  const callNames = new Map<string, string>();
  const rawMessages = Array.isArray(body.messages) ? body.messages.filter(isRec) : [];

  // Leading system/developer messages first, then tools, then rest of messages in wire order.
  let splitIdx = 0;
  while (splitIdx < rawMessages.length && (rawMessages[splitIdx]!.role === "system" || rawMessages[splitIdx]!.role === "developer")) {
    splitIdx++;
  }

  const pushChatMessage = (msg: Rec, section: PromptBlockSection, secIdx: number) => {
    const role = typeof msg.role === "string" ? msg.role : "user";
    const canon = canonicalJson(msg);
    const kind: PromptBlockKind = role === "system" ? "system"
      : role === "developer" ? "developer"
        : role === "assistant" ? "assistant"
          : role === "tool" ? "tool-result"
            : "user";
    const roleLabel = role === "system" ? "System"
      : role === "developer" ? "Developer"
        : role === "assistant" ? "Assistant"
          : role === "tool" ? "Tool Result"
            : "User";

    // Optional reasoning_content on assistant messages
    if (role === "assistant" && typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
      const { text, truncated } = sanitizeText(msg.reasoning_content, redact);
      const rCanon = canonicalJson({ role, reasoning_content: msg.reasoning_content });
      drafts.push({
        section,
        sectionIndex: secIdx,
        kind: "thinking",
        role,
        label: "Thinking",
        text,
        preview: makePreview(text, "Thinking"),
        estimatedTokens: estimateTokens(msg.reasoning_content, modelId),
        contentHash: sha12(rCanon),
        wireHash: sha12(rCanon),
        ...(truncated ? { truncated: true } : {}),
      });
    }

    const rawText = typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map(part => {
          if (typeof part === "string") return part;
          if (!isRec(part)) return "";
          if (typeof part.text === "string") return part.text;
          if (part.type === "image_url" || part.type === "image") return summarizeMediaBlock(part);
          return safeJsonPretty(part, redact);
        }).filter(Boolean).join("\n\n")
        : "";

    if (role === "tool") {
      const callId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : undefined;
      const toolName = (typeof msg.name === "string" && msg.name) || (callId ? callNames.get(callId) : undefined) || "tool";
      const { text, truncated } = sanitizeText(rawText, redact);
      drafts.push({
        section,
        sectionIndex: secIdx,
        kind: "tool-result",
        role,
        label: `Tool Result: ${toolName}`,
        toolName,
        ...(callId ? { toolCallId: callId } : {}),
        text,
        preview: makePreview(text, toolName),
        estimatedTokens: estimateTokens(rawText, modelId),
        contentHash: sha12(canon),
        wireHash: sha12(canon),
        ...(truncated ? { truncated: true } : {}),
      });
      return;
    }

    if (rawText.length > 0 || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      const { text, truncated } = sanitizeText(rawText, redact);
      drafts.push({
        section,
        sectionIndex: secIdx,
        kind,
        role,
        label: roleLabel,
        text,
        preview: makePreview(text, roleLabel),
        estimatedTokens: estimateTokens(rawText, modelId),
        contentHash: sha12(canon),
        wireHash: sha12(canon),
        ...(truncated ? { truncated: true } : {}),
      });
    }

    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!isRec(tc)) continue;
        const fn = isRec(tc.function) ? tc.function : undefined;
        const toolName = (typeof fn?.name === "string" ? fn.name : undefined) ?? (typeof tc.name === "string" ? tc.name : "tool");
        const callId = typeof tc.id === "string" ? tc.id : undefined;
        if (callId) callNames.set(callId, toolName);
        const rawArgs = typeof fn?.arguments === "string" ? fn.arguments : safeJsonPretty(fn?.arguments ?? tc, redact);
        let prettyArgs = rawArgs;
        try {
          if (typeof fn?.arguments === "string") prettyArgs = safeJsonPretty(JSON.parse(fn.arguments), redact);
        } catch { /* keep raw */ }
        const { text, truncated } = sanitizeText(prettyArgs, redact);
        const tcCanon = canonicalJson(tc);
        drafts.push({
          section,
          sectionIndex: secIdx,
          kind: "tool-call",
          role: "assistant",
          label: `Tool Call: ${toolName}`,
          toolName,
          ...(callId ? { toolCallId: callId } : {}),
          text,
          preview: makePreview(text, toolName),
          estimatedTokens: estimateTokens(`${toolName} ${rawArgs}`, modelId),
          contentHash: sha12(tcCanon),
          wireHash: sha12(tcCanon),
          ...(truncated ? { truncated: true } : {}),
        });
      }
    }
  };

  for (let i = 0; i < splitIdx; i++) {
    pushChatMessage(rawMessages[i]!, "system", i);
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const toolsBlock = buildToolsBlock(body.tools, "openai-chat", modelId, redact);
    if (toolsBlock) drafts.push(toolsBlock);
  }
  for (let i = splitIdx; i < rawMessages.length; i++) {
    pushChatMessage(rawMessages[i]!, "messages", i - splitIdx);
  }
  return drafts;
}

function parseGoogleBody(body: Rec, modelId: string | undefined, redact: boolean): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  const sysInstr = body.systemInstruction ?? body.system_instruction;
  if (isRec(sysInstr) && Array.isArray(sysInstr.parts)) {
    const rawText = sysInstr.parts.filter(isRec).map(p => typeof p.text === "string" ? p.text : "").filter(Boolean).join("\n\n");
    if (rawText) {
      const { text, truncated } = sanitizeText(rawText, redact);
      const canon = canonicalJson(sysInstr);
      drafts.push({
        section: "system",
        sectionIndex: 0,
        kind: "system",
        role: "system",
        label: "System Instruction",
        text,
        preview: makePreview(text, "System Instruction"),
        estimatedTokens: estimateTokens(rawText, modelId),
        contentHash: sha12(canon),
        wireHash: sha12(canon),
        ...(truncated ? { truncated: true } : {}),
      });
    }
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const toolsBlock = buildToolsBlock(body.tools, "google", modelId, redact);
    if (toolsBlock) drafts.push(toolsBlock);
  }
  let msgIdx = 0;
  if (Array.isArray(body.contents)) {
    for (const content of body.contents) {
      if (!isRec(content) || !Array.isArray(content.parts)) continue;
      const role = content.role === "model" ? "assistant" : "user";
      for (const part of content.parts) {
        if (!isRec(part)) continue;
        const canon = canonicalJson({ role, part });
        if (part.thought === true && typeof part.text === "string") {
          const { text, truncated } = sanitizeText(part.text, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgIdx++,
            kind: "thinking",
            role,
            label: "Thinking",
            text,
            preview: makePreview(text, "Thinking"),
            estimatedTokens: estimateTokens(part.text, modelId),
            contentHash: sha12(canon),
            wireHash: sha12(canon),
            ...(truncated ? { truncated: true } : {}),
          });
        } else if (typeof part.text === "string") {
          const { text, truncated } = sanitizeText(part.text, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgIdx++,
            kind: role === "assistant" ? "assistant" : "user",
            role,
            label: role === "assistant" ? "Assistant" : "User",
            text,
            preview: makePreview(text, role),
            estimatedTokens: estimateTokens(part.text, modelId),
            contentHash: sha12(canon),
            wireHash: sha12(canon),
            ...(truncated ? { truncated: true } : {}),
          });
        } else if (isRec(part.functionCall)) {
          const toolName = typeof part.functionCall.name === "string" ? part.functionCall.name : "tool";
          const argsText = safeJsonPretty(part.functionCall.args ?? {}, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgIdx++,
            kind: "tool-call",
            role: "assistant",
            label: `Tool Call: ${toolName}`,
            toolName,
            text: argsText,
            preview: makePreview(argsText, toolName),
            estimatedTokens: estimateTokens(`${toolName} ${argsText}`, modelId),
            contentHash: sha12(canon),
            wireHash: sha12(canon),
          });
        } else if (isRec(part.functionResponse)) {
          const toolName = typeof part.functionResponse.name === "string" ? part.functionResponse.name : "tool";
          const respText = safeJsonPretty(part.functionResponse.response ?? {}, redact);
          drafts.push({
            section: "messages",
            sectionIndex: msgIdx++,
            kind: "tool-result",
            role: "tool",
            label: `Tool Result: ${toolName}`,
            toolName,
            text: respText,
            preview: makePreview(respText, toolName),
            estimatedTokens: estimateTokens(respText, modelId),
            contentHash: sha12(canon),
            wireHash: sha12(canon),
          });
        } else if (isRec(part.inlineData)) {
          const summary = summarizeMediaBlock(part);
          drafts.push({
            section: "messages",
            sectionIndex: msgIdx++,
            kind: "image",
            role,
            label: "Media",
            text: summary,
            preview: summary,
            estimatedTokens: 1000,
            contentHash: sha12(canon),
            wireHash: sha12(canon),
          });
        }
      }
    }
  }
  return drafts;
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

  let drafts: BlockDraft[];
  if (wireFormat === "anthropic") {
    drafts = parseAnthropicBody(body, modelForEstimate, redact);
  } else if (wireFormat === "openai-responses") {
    drafts = parseResponsesBody(body, modelForEstimate, redact);
  } else if (wireFormat === "openai-chat") {
    drafts = parseOpenAiChatBody(body, modelForEstimate, redact);
  } else if (wireFormat === "google") {
    drafts = parseGoogleBody(body, modelForEstimate, redact);
  } else {
    const pretty = safeJsonPretty(body, redact);
    const canon = canonicalJson(body);
    drafts = [{
      section: "messages",
      sectionIndex: 0,
      kind: "other",
      label: "Payload",
      text: pretty,
      preview: makePreview(pretty, "Payload"),
      estimatedTokens: estimateTokens(pretty, modelForEstimate),
      contentHash: sha12(canon),
      wireHash: sha12(canon),
    }];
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
    settingsFingerprint: sha12(canonicalJson(settingsSnapshot)),
    ...(continuationHint ? { continuationHint } : {}),
  };
}
