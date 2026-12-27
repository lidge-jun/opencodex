/**
 * Shared Agent Client Protocol (ACP v1) JSON-RPC 2.0 framing, incremental NDJSON decoding,
 * config-option selection, prompt projection, usage normalization, and stop-reason mapping.
 *
 * Pure module: never spawns a process, touches the network, or reads credentials. Designed as the
 * common wire foundation for `grok-acp`, `vibe-acp`, and future `agy-acp` unification.
 */
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { parseDataUrl } from "../image";
import type { AdapterEvent, OcxParsedRequest, OcxToolCall, OcxUsage } from "../../types";

/** Hard ceiling on a single buffered stdout line (8 MiB). */
export const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on total stdout bytes consumed for one turn (64 MiB). */
export const MAX_ACP_TOTAL_BYTES = 64 * 1024 * 1024;
/** Hard ceiling on UTF-8 bytes handed to one ACP prompt (keeps tail intact). */
export const MAX_ACP_PROMPT_BYTES = 180_000;
/** Hard ceiling on base64-encoded bytes for one inline ACP image block. */
export const MAX_ACP_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on aggregate base64-encoded bytes across all inline ACP image blocks. */
export const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES = 6 * 1024 * 1024;
/** Hard ceiling on inline images per ACP prompt. */
export const MAX_ACP_IMAGES = 100;
/** ACP v1 "Authentication required" JSON-RPC error code. */
export const ACP_AUTH_REQUIRED = -32000;
/** JSON-RPC 2.0 "Method not found" error code. */
export const ACP_METHOD_NOT_FOUND = -32601;

export type JsonRpcId = number | string;
export type JsonRpcFrame = Record<string, unknown>;

export interface AcpJsonRpcError {
  code?: unknown;
  message?: string;
  data?: unknown;
}

export type ClassifiedAcpFrame =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: AcpJsonRpcError }
  | { kind: "invalid" };

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface AcpSelectValue {
  value: string;
  name: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: unknown;
  values: AcpSelectValue[];
}

export function buildInitializeFrame(
  id: JsonRpcId,
  clientVersion: string,
  clientCapabilities: Record<string, unknown> = {},
): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities,
      clientInfo: { name: "opencodex", version: clientVersion },
    },
  };
}

export function detectAcpSystemPromptSupport(agentCapabilities: unknown): boolean {
  if (!agentCapabilities || typeof agentCapabilities !== "object" || Array.isArray(agentCapabilities)) {
    return false;
  }
  const caps = agentCapabilities as { sessionCapabilities?: { systemPrompt?: unknown } };
  return Boolean(caps.sessionCapabilities?.systemPrompt && typeof caps.sessionCapabilities.systemPrompt === "object");
}

export function buildSessionNewFrame(
  id: JsonRpcId,
  cwd: string,
  options: {
    systemPrompt?: string;
    mcpServers?: readonly object[];
    meta?: Record<string, unknown>;
  } = {},
): JsonRpcFrame {
  const params: JsonRpcFrame = {
    cwd,
    mcpServers: options.mcpServers ?? [],
  };
  if (options.systemPrompt) {
    params.systemPrompt = { mode: "append", content: [{ type: "text", text: options.systemPrompt }] };
  }
  if (options.meta && Object.keys(options.meta).length > 0) {
    params._meta = options.meta;
  }
  return { jsonrpc: "2.0", id, method: "session/new", params };
}

export function buildSessionResumeFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  options: { mcpServers?: readonly object[]; meta?: Record<string, unknown> } = {},
): JsonRpcFrame {
  const params: JsonRpcFrame = {
    sessionId,
    cwd,
    mcpServers: options.mcpServers ?? [],
  };
  if (options.meta && Object.keys(options.meta).length > 0) {
    params._meta = options.meta;
  }
  return { jsonrpc: "2.0", id, method: "session/resume", params };
}

export function buildSessionLoadFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  mcpServers: readonly object[] = [],
): JsonRpcFrame {
  return { jsonrpc: "2.0", id, method: "session/load", params: { sessionId, cwd, mcpServers } };
}

export function buildSessionSetModeFrame(id: JsonRpcId, sessionId: string, modeId: string): JsonRpcFrame {
  return { jsonrpc: "2.0", id, method: "session/set_mode", params: { sessionId, modeId } };
}

export function buildSetConfigOptionFrame(
  id: JsonRpcId,
  sessionId: string,
  configId: string,
  value: string,
): JsonRpcFrame {
  return { jsonrpc: "2.0", id, method: "session/set_config_option", params: { sessionId, configId, value } };
}

export function buildSessionPromptFrame(
  id: JsonRpcId,
  sessionId: string,
  prompt: string | AcpPromptBlock[],
): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt,
    },
  };
}

export function buildSessionCancelFrame(sessionId: string): JsonRpcFrame {
  return { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };
}

export function buildPermissionCancelledFrame(id: JsonRpcId): JsonRpcFrame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } };
}

export function buildPermissionSelectedFrame(id: JsonRpcId, optionId: string): JsonRpcFrame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } };
}

export function buildJsonRpcResultFrame(id: JsonRpcId, result: Record<string, unknown>): JsonRpcFrame {
  return { jsonrpc: "2.0", id, result };
}

export function buildMethodNotFoundFrame(id: JsonRpcId): JsonRpcFrame {
  return { jsonrpc: "2.0", id, error: { code: ACP_METHOD_NOT_FOUND, message: "Method not found" } };
}

const isValidJsonRpcId = (value: unknown): value is JsonRpcId =>
  (typeof value === "number" && Number.isSafeInteger(value))
  || (typeof value === "string" && value.length > 0 && value.length <= 128);

/** Mint a 37-character `call_<32hex>` ID compatible with clients enforcing a 40-char ID cap. */
export function mintAcpToolCallId(): string {
  return `call_${randomBytes(16).toString("hex")}`;
}

/**
 * Classify a parsed JSON-RPC 2.0 frame by shape:
 * - `method` + no `id` -> notification
 * - `method` + valid `id` -> agent-initiated request
 * - valid `id` + (`result` XOR `error`) -> response
 */
export function classifyAcpFrame(value: unknown): ClassifiedAcpFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" };
  const frame = value as JsonRpcFrame;
  if (frame.jsonrpc !== undefined && frame.jsonrpc !== "2.0") return { kind: "invalid" };
  if (typeof frame.method === "string") {
    if (frame.id === undefined) return { kind: "notification", method: frame.method, params: frame.params };
    return isValidJsonRpcId(frame.id)
      ? { kind: "request", id: frame.id, method: frame.method, params: frame.params }
      : { kind: "invalid" };
  }
  const hasResult = Object.hasOwn(frame, "result");
  const hasError = Object.hasOwn(frame, "error");
  if (isValidJsonRpcId(frame.id) && hasResult !== hasError) {
    if (hasError) {
      if (!frame.error || typeof frame.error !== "object" || Array.isArray(frame.error)) {
        return { kind: "invalid" };
      }
      const rawError = frame.error as { code?: unknown; message?: unknown; data?: unknown };
      const error: AcpJsonRpcError = {
        code: rawError.code,
        ...(typeof rawError.message === "string" ? { message: rawError.message } : {}),
        ...(rawError.data !== undefined ? { data: rawError.data } : {}),
      };
      return { kind: "response", id: frame.id, error };
    }
    return { kind: "response", id: frame.id, result: frame.result };
  }
  return { kind: "invalid" };
}

export interface NdjsonDecodeBatch {
  frames: ClassifiedAcpFrame[];
  invalidLines: number;
  /** Number of valid frames before the first malformed line, in wire order. */
  firstInvalidAt?: number;
  overflow?: "line" | "total";
}

export interface NdjsonLineDecoderOptions {
  maxLineBytes?: number;
  maxTotalBytes?: number;
  /** Tolerate non-JSON startup banner lines before the first valid JSON-RPC frame. */
  allowLeadingBanners?: boolean;
  /** Carry an unparsed tail from a parked live child handoff. */
  initialTail?: string;
  /** Carry an existing streaming UTF-8 decoder across parked live child handoffs. */
  utf8Decoder?: StringDecoder;
}

/**
 * Bounded incremental newline-delimited JSON-RPC decoder for ACP stdout streams.
 *
 * Enforces per-line and per-turn UTF-8 byte caps, decodes multi-byte UTF-8 safely across chunk
 * boundaries via a persistent `StringDecoder`, strips a leading UTF-8 BOM on the first line,
 * optionally tolerates non-JSON startup banners before the first valid frame, and exposes
 * `tail()` + `utf8Decoder()` for zero-drop parked/live session handoffs.
 */
export class NdjsonLineDecoder {
  private buffer: string;
  private totalBytes = 0;
  private sawFrame = false;
  private sawAnyLine = false;
  private readonly maxLineBytes: number;
  private readonly maxTotalBytes: number;
  private readonly allowLeadingBanners: boolean;
  private readonly decoder: StringDecoder;

  constructor(options: NdjsonLineDecoderOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? MAX_ACP_LINE_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_ACP_TOTAL_BYTES;
    this.allowLeadingBanners = options.allowLeadingBanners ?? true;
    this.buffer = options.initialTail ?? "";
    this.decoder = options.utf8Decoder ?? new StringDecoder("utf8");
  }

  hasSeenFrame(): boolean {
    return this.sawFrame;
  }

  consumedBytes(): number {
    return this.totalBytes;
  }

  tail(): string {
    return this.buffer;
  }

  utf8Decoder(): StringDecoder {
    return this.decoder;
  }

  resetTurnBudget(initialTail = this.buffer): void {
    this.buffer = initialTail;
    this.totalBytes = 0;
  }

  push(chunk: string | Buffer): NdjsonDecodeBatch {
    const frames: ClassifiedAcpFrame[] = [];
    let invalidLines = 0;
    let firstInvalidAt: number | undefined;
    const byteLen = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
    this.totalBytes += byteLen;
    if (this.totalBytes > this.maxTotalBytes) {
      return { frames, invalidLines, overflow: "total" };
    }
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.buffer += text;

    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!this.sawAnyLine && line.startsWith("\uFEFF")) line = line.slice(1);
      this.sawAnyLine = true;

      if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
        return { frames, invalidLines, overflow: "line" };
      }

      const trimmed = line.trim();
      if (trimmed.length > 0) {
        const parsed = this.parseLine(trimmed);
        if (parsed) {
          this.sawFrame = true;
          frames.push(parsed);
        } else if (!this.allowLeadingBanners || this.sawFrame) {
          firstInvalidAt ??= frames.length;
          invalidLines++;
        }
      }
      newlineIndex = this.buffer.indexOf("\n");
    }

    if (Buffer.byteLength(this.buffer, "utf8") > this.maxLineBytes) {
      return { frames, invalidLines, overflow: "line" };
    }
    return firstInvalidAt === undefined ? { frames, invalidLines } : { frames, invalidLines, firstInvalidAt };
  }

  flush(): NdjsonDecodeBatch {
    this.buffer += this.decoder.end();
    const trimmed = this.buffer.trim();
    this.buffer = "";
    if (!trimmed) return { frames: [], invalidLines: 0 };
    if (Buffer.byteLength(trimmed, "utf8") > this.maxLineBytes) {
      return { frames: [], invalidLines: 0, overflow: "line" };
    }
    const parsed = this.parseLine(trimmed);
    if (parsed) {
      this.sawFrame = true;
      return { frames: [parsed], invalidLines: 0 };
    }
    return { frames: [], invalidLines: !this.allowLeadingBanners || this.sawFrame ? 1 : 0 };
  }

  private parseLine(line: string): ClassifiedAcpFrame | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return undefined;
    }
    const classified = classifyAcpFrame(raw);
    return classified.kind === "invalid" ? undefined : classified;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const MAX_CONFIG_OPTIONS = 64;
const MAX_SELECT_VALUES = 256;

function parseFlatSelectValues(raw: unknown[]): AcpSelectValue[] | undefined {
  if (raw.length > MAX_SELECT_VALUES) return undefined;
  const out: AcpSelectValue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || Array.isArray(entry.options) || typeof entry.value !== "string" || !entry.value) {
      return undefined;
    }
    out.push({ value: entry.value, name: typeof entry.name === "string" ? entry.name : entry.value });
  }
  return out;
}

function parseSelectValues(raw: unknown): AcpSelectValue[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_SELECT_VALUES) return undefined;
  if (!isRecord(raw[0]) || !Array.isArray(raw[0].options)) return parseFlatSelectValues(raw);
  const out: AcpSelectValue[] = [];
  for (const group of raw) {
    if (!isRecord(group) || !Array.isArray(group.options)) return undefined;
    const values = parseFlatSelectValues(group.options);
    if (!values || out.length + values.length > MAX_SELECT_VALUES) return undefined;
    out.push(...values);
  }
  return out;
}

export function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_CONFIG_OPTIONS) return undefined;
  const out: AcpConfigOption[] = [];
  const ids = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || typeof entry.type !== "string") {
      return undefined;
    }
    ids.add(entry.id);
    const values = entry.type === "select" ? parseSelectValues(entry.options) : [];
    if (!values) return undefined;
    out.push({
      id: entry.id,
      name: typeof entry.name === "string" ? entry.name : entry.id,
      ...(typeof entry.category === "string" ? { category: entry.category } : {}),
      type: entry.type,
      currentValue: entry.currentValue,
      values,
    });
  }
  return out;
}

export function findAcpConfigSelector(
  state: readonly AcpConfigOption[],
  category: "model" | "thought_level" | "reasoning_effort",
): { ok: true; selector: AcpConfigOption } | { ok: false; reason: "missing" | "ambiguous" } {
  const select = state.filter(option => option.type === "select");
  const byCategory = select.filter(option => option.category === category);
  if (byCategory.length > 1) return { ok: false, reason: "ambiguous" };
  if (byCategory.length === 1) return { ok: true, selector: byCategory[0]! };
  const byId = select.filter(option => option.id === category);
  if (byId.length > 1) return { ok: false, reason: "ambiguous" };
  return byId.length === 1 ? { ok: true, selector: byId[0]! } : { ok: false, reason: "missing" };
}

export const normalizeAcpLabel = (value: string): string =>
  value.trim().toLowerCase().replace(/[\s.]+/g, "-");

export function matchAcpSelectValue(
  values: readonly AcpSelectValue[],
  wanted: readonly string[],
): { ok: true; value: AcpSelectValue } | { ok: false; reason: "none" | "ambiguous" } {
  const exact = values.filter(v => wanted.includes(v.value));
  if (exact.length === 1) return { ok: true, value: exact[0]! };
  if (exact.length > 1) return { ok: false, reason: "ambiguous" };
  const normalized = wanted.map(normalizeAcpLabel);
  const loose = values.filter(v =>
    normalized.includes(normalizeAcpLabel(v.value)) || normalized.includes(normalizeAcpLabel(v.name)),
  );
  if (loose.length === 1) return { ok: true, value: loose[0]! };
  return { ok: false, reason: loose.length > 1 ? "ambiguous" : "none" };
}

export function currentAcpSelection(selector: AcpConfigOption): AcpSelectValue | undefined {
  if (typeof selector.currentValue !== "string") return undefined;
  const matches = selector.values.filter(v => v.value === selector.currentValue);
  return matches.length === 1 ? matches[0] : undefined;
}

export function acpSystemPromptText(parsed: OcxParsedRequest): string {
  return parsed.context.systemPrompt?.filter(line => line.trim().length > 0).join("\n") ?? "";
}

export class UnsupportedAcpMediaError extends Error {}

const SAFE_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;
const VALID_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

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

function fenceBody(body: string): string {
  return body.replace(/^\[(System|User|Assistant|Tool)\]/gm, " $&");
}

function fenceSection(label: string, body: string): string {
  return `[${label}]\n${fenceBody(body)}`;
}

function utf8CodePointBytes(cp: number): number {
  return cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
}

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

function clipBodyPreservingMarkers(text: string, budgetBytes: number, markerPattern?: RegExp): string {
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
  const allowImages = options.allowImages ?? true;
  const images: AcpPromptBlock[] = [];
  let totalImageBytes = 0;
  const marker = crypto.randomUUID();
  const sections: string[] = [];

  if (options.includeSystem) {
    const sys = acpSystemPromptText(parsed);
    if (sys) sections.push(fenceSection("System", sys));
  }

  const pushImage = (imageUrl: string): string => {
    if (!allowImages) {
      throw new UnsupportedAcpMediaError("This ACP session does not accept inline image attachments.");
    }
    if (images.length >= MAX_ACP_IMAGES) {
      throw new UnsupportedAcpMediaError(`ACP supports at most ${MAX_ACP_IMAGES} inline images per prompt.`);
    }
    const img = parseAcpInlineImage(imageUrl);
    if (!img) throw new UnsupportedAcpMediaError("ACP requires inline base64 image attachments.");
    const encoded = Buffer.byteLength(img.base64, "utf8");
    if (encoded > MAX_ACP_IMAGE_ENCODED_BYTES) {
      throw new UnsupportedAcpMediaError("An inline image exceeds the ACP per-image byte limit.");
    }
    totalImageBytes += encoded;
    if (totalImageBytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
      throw new UnsupportedAcpMediaError("Inline images exceed the ACP total byte limit.");
    }
    const idx = images.push({ type: "image", data: img.base64, mimeType: img.mediaType }) - 1;
    return marker + idx + marker;
  };

  for (const message of parsed.context.messages) {
    if (message.role === "toolResult") {
      let body = "";
      if (typeof message.content === "string") {
        body = message.content;
      } else if (Array.isArray(message.content)) {
        const parts: string[] = [];
        for (const part of message.content) {
          if (part.type === "text" || part.type === "document") parts.push(part.text);
          else if (part.type === "image") parts.push(pushImage(part.imageUrl));
        }
        body = parts.join("\n");
      } else {
        body = JSON.stringify(message.content ?? "");
      }
      const status = message.isError ? " error" : "";
      sections.push(fenceSection("Tool", `[result${status} id=${message.toolCallId}]\n${body}`));
      continue;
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
          parts.push(pushImage(part.imageUrl));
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

    if (!text.trim()) continue;
    const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "System" : "User";
    sections.push(fenceSection(label, text));
  }

  const pattern = images.length > 0 ? new RegExp(marker + "(\\d+)" + marker, "g") : undefined;
  let bodyText = sections.length > 0 ? sections.join("\n\n") : "(empty)";
  const prefixText = options.prefix ? `${options.prefix}\n\n` : "";
  const fullBudget = Math.max(256, budgetBytes - Buffer.byteLength(prefixText, "utf8"));
  if (Buffer.byteLength(bodyText, "utf8") > fullBudget) {
    bodyText = clipBodyPreservingMarkers(bodyText, fullBudget, pattern);
  }

  const result: AcpPromptBlock[] = [];
  if (prefixText) result.push({ type: "text", text: prefixText });
  if (!pattern) {
    result.push({ type: "text", text: bodyText });
    return result;
  }
  let offset = 0;
  for (const match of bodyText.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > offset) result.push({ type: "text", text: bodyText.slice(offset, idx) });
    const img = images[Number(match[1])];
    if (img) result.push(img);
    offset = idx + match[0].length;
  }
  if (offset < bodyText.length) result.push({ type: "text", text: bodyText.slice(offset) });
  return result;
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  return "";
}

/** Convert an ACP `session/update` payload to OpenCodex `AdapterEvent`s. */
export function acpSessionUpdateToEvents(update: Record<string, unknown>): AdapterEvent[] {
  const kind = update.sessionUpdate;
  if (kind === "agent_message_chunk") {
    const text = chunkText(update.content);
    return text ? [{ type: "text_delta", text }] : [];
  }
  if (kind === "agent_thought_chunk") {
    const text = chunkText(update.content);
    return text ? [{ type: "thinking_delta", thinking: text }] : [];
  }
  if (typeof kind === "string") return [{ type: "heartbeat" }];
  return [];
}

function nonNegativeToken(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function firstToken(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = nonNegativeToken(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Normalize ACP token usage into OpenCodex's inclusive `OcxUsage` shape. */
export function mapAcpUsage(raw: unknown): OcxUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = firstToken(raw, ["inputTokens", "input_tokens"]);
  const output = firstToken(raw, ["outputTokens", "output_tokens"]);
  const cachedRead = firstToken(raw, ["cachedReadTokens", "cachedRead", "cached_read_tokens", "cache_read_input_tokens"]);
  const cachedWrite = firstToken(raw, ["cachedWriteTokens", "cachedWrite", "cached_write_tokens", "cache_creation_input_tokens"]);
  const thought = firstToken(raw, ["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"]);
  const inputTokens = (input ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0);
  const outputTokens = output ?? 0;
  const hasPositive = inputTokens > 0 || outputTokens > 0 || (thought ?? 0) > 0;
  if (!hasPositive || !Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(inputTokens + outputTokens)) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedRead !== undefined ? { cachedInputTokens: cachedRead, cacheReadInputTokens: cachedRead } : {}),
    ...(cachedWrite !== undefined ? { cacheCreationInputTokens: cachedWrite } : {}),
    ...(thought !== undefined ? { reasoningOutputTokens: thought } : {}),
  };
}

export function mapAcpUsageUpdate(update: Record<string, unknown>, current?: OcxUsage): OcxUsage | undefined {
  if (update.sessionUpdate !== "usage_update") return undefined;
  const mapped = mapAcpUsage(update.usage);
  const used = nonNegativeToken(update.used);
  if (mapped) {
    return used !== undefined && used > 0 ? { ...mapped, contextTotalTokens: used } : mapped;
  }
  if (used !== undefined && used > 0) {
    return current ? { ...current, contextTotalTokens: used } : { inputTokens: used, outputTokens: 0, contextTotalTokens: used };
  }
  return undefined;
}

export type AcpTerminalOutcome =
  | { kind: "done"; stopReason?: "max_tokens" }
  | { kind: "refusal" }
  | { kind: "aborted" }
  | { kind: "turn_limit" }
  | { kind: "cancelled" }
  | { kind: "protocol" };

export function classifyAcpStopReason(stopReason: unknown, aborted: boolean): AcpTerminalOutcome {
  if (aborted && (stopReason === "cancelled" || stopReason === undefined)) return { kind: "aborted" };
  if (stopReason === "end_turn") return { kind: "done" };
  if (stopReason === "max_tokens") return { kind: "done", stopReason: "max_tokens" };
  if (stopReason === "refusal") return { kind: "refusal" };
  if (stopReason === "max_turn_requests") return { kind: "turn_limit" };
  if (stopReason === "cancelled") return { kind: "cancelled" };
  return { kind: "protocol" };
}
