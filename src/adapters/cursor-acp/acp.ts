/**
 * Agent Client Protocol (v1) framing, option/mode selection, prompt projection, and usage mapping
 * for the official Cursor CLI (`cursor-agent --disable-auto-update acp`).
 */
import { parseDataUrl } from "../image";
import type { AdapterEvent, OcxParsedRequest, OcxToolCall, OcxUsage } from "../../types";

export const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_ACP_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_ACP_PROMPT_BYTES = 180_000;
export const MAX_ACP_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
export const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES = 6 * 1024 * 1024;
export const MAX_ACP_IMAGES = 100;
export const ACP_AUTH_REQUIRED = -32000;
export const ACP_METHOD_NOT_FOUND = -32601;

export type JsonRpcId = number | string;
type Frame = Record<string, unknown>;

/**
 * ACP `initialize` request for Cursor: requests parameterized model picker and subagent child
 * session stream in `_meta`, with NO unserved `fs` or `terminal` client capabilities.
 */
export function initializeFrame(id: JsonRpcId, clientVersion: string): Frame {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        _meta: {
          parameterizedModelPicker: true,
          subagents: {},
        },
      },
      clientInfo: { name: "opencodex", version: clientVersion },
    },
  };
}

export function detectAcpSystemPromptSupport(agentCapabilities: unknown): boolean {
  if (!agentCapabilities || typeof agentCapabilities !== "object" || Array.isArray(agentCapabilities)) return false;
  const caps = agentCapabilities as { sessionCapabilities?: { systemPrompt?: unknown } };
  return Boolean(caps.sessionCapabilities?.systemPrompt && typeof caps.sessionCapabilities.systemPrompt === "object");
}

export function sessionNewFrame(
  id: JsonRpcId,
  cwd: string,
  systemPrompt?: string,
  mcpServers: readonly object[] = [],
): Frame {
  const params: Frame = { cwd, mcpServers };
  if (systemPrompt) {
    params.systemPrompt = { mode: "append", content: [{ type: "text", text: systemPrompt }] };
  }
  return { jsonrpc: "2.0", id, method: "session/new", params };
}

export function sessionResumeFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  mcpServers: readonly object[] = [],
): Frame {
  return { jsonrpc: "2.0", id, method: "session/resume", params: { sessionId, cwd, mcpServers } };
}

export function sessionLoadFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  mcpServers: readonly object[] = [],
): Frame {
  return { jsonrpc: "2.0", id, method: "session/load", params: { sessionId, cwd, mcpServers } };
}

export function sessionSetModeFrame(id: JsonRpcId, sessionId: string, modeId: string): Frame {
  return { jsonrpc: "2.0", id, method: "session/set_mode", params: { sessionId, modeId } };
}

export function setConfigOptionFrame(id: JsonRpcId, sessionId: string, configId: string, value: string): Frame {
  return { jsonrpc: "2.0", id, method: "session/set_config_option", params: { sessionId, configId, value } };
}

export function sessionPromptFrame(id: JsonRpcId, sessionId: string, prompt: string | AcpPromptBlock[]): Frame {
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

export function sessionCancelFrame(sessionId: string): Frame {
  return { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };
}

export function permissionCancelledFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } };
}

export function extResultFrame(id: JsonRpcId, result: Record<string, unknown>): Frame {
  return { jsonrpc: "2.0", id, result };
}

export function methodNotFoundFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, error: { code: ACP_METHOD_NOT_FOUND, message: "Method not found" } };
}

export type ClassifiedFrame =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: { code?: unknown; message?: string } }
  | { kind: "invalid" };

const isId = (value: unknown): value is JsonRpcId =>
  (typeof value === "number" && Number.isSafeInteger(value))
  || (typeof value === "string" && value.length > 0 && value.length <= 128);

export function classifyFrame(frame: unknown): ClassifiedFrame {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return { kind: "invalid" };
  const f = frame as Frame;
  if (typeof f.method === "string") {
    if (f.id === undefined) return { kind: "notification", method: f.method, params: f.params };
    return isId(f.id) ? { kind: "request", id: f.id, method: f.method, params: f.params } : { kind: "invalid" };
  }
  const hasResult = Object.hasOwn(f, "result");
  const hasError = Object.hasOwn(f, "error");
  if (isId(f.id) && hasResult !== hasError) {
    if (hasError) {
      if (!f.error || typeof f.error !== "object" || Array.isArray(f.error)) return { kind: "invalid" };
      const rawError = f.error as { code?: unknown; message?: unknown };
      const error = {
        code: rawError.code,
        ...(typeof rawError.message === "string" ? { message: rawError.message } : {}),
      };
      return { kind: "response", id: f.id, error };
    }
    return { kind: "response", id: f.id, result: f.result };
  }
  return { kind: "invalid" };
}

export type CursorSessionMode = "agent" | "plan" | "ask";

export interface CursorModesState {
  currentModeId?: string;
  availableModes: Array<{ id: string; name: string }>;
}

export function parseCursorModes(raw: unknown): CursorModesState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.availableModes)) return undefined;
  const availableModes: Array<{ id: string; name: string }> = [];
  for (const entry of r.availableModes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id) continue;
    availableModes.push({ id: item.id, name: typeof item.name === "string" ? item.name : item.id });
  }
  return {
    ...(typeof r.currentModeId === "string" ? { currentModeId: r.currentModeId } : {}),
    availableModes,
  };
}

/**
 * Select a Cursor ACP session mode from the advertised list (mirrors `goat2-engine-cursor/src/flavor.rs`):
 * - `agent` selects `"agent"` if offered.
 * - `plan` selects `"plan"` if offered, else falls back to `"ask"`.
 * - `ask` selects `"ask"` if offered.
 */
export function selectCursorSessionMode(
  desired: CursorSessionMode,
  modes: CursorModesState | undefined,
): string | undefined {
  if (!modes) return undefined;
  const has = (id: string) => modes.availableModes.some(m => m.id === id);
  if (desired === "agent") return has("agent") ? "agent" : undefined;
  if (desired === "plan") {
    if (has("plan")) return "plan";
    if (has("ask")) return "ask";
    return undefined;
  }
  return has("ask") ? "ask" : undefined;
}

export interface AcpSelectValue { value: string; name: string }
export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: unknown;
  values: AcpSelectValue[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const MAX_OPTIONS = 64;
const MAX_VALUES = 256;

function flatSelectValues(raw: unknown[]): AcpSelectValue[] | undefined {
  if (raw.length > MAX_VALUES) return undefined;
  const out: AcpSelectValue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || Array.isArray(entry.options) || typeof entry.value !== "string" || !entry.value) {
      return undefined;
    }
    out.push({ value: entry.value, name: typeof entry.name === "string" ? entry.name : entry.value });
  }
  return out;
}

function selectValues(raw: unknown): AcpSelectValue[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_VALUES) return undefined;
  if (!isRecord(raw[0]) || !Array.isArray(raw[0].options)) return flatSelectValues(raw);
  const out: AcpSelectValue[] = [];
  for (const group of raw) {
    if (!isRecord(group) || !Array.isArray(group.options)) return undefined;
    const values = flatSelectValues(group.options);
    if (!values || out.length + values.length > MAX_VALUES) return undefined;
    out.push(...values);
  }
  return out;
}

export function parseConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_OPTIONS) return undefined;
  const out: AcpConfigOption[] = [];
  const ids = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || typeof entry.type !== "string") {
      return undefined;
    }
    ids.add(entry.id);
    const values = entry.type === "select" ? selectValues(entry.options) : [];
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

export function findSelector(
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

export const normalizeLabel = (value: string): string => value.trim().toLowerCase().replace(/[\s.]+/g, "-");

export function matchValue(
  values: readonly AcpSelectValue[],
  wanted: readonly string[],
): { ok: true; value: AcpSelectValue } | { ok: false; reason: "none" | "ambiguous" } {
  const exact = values.filter(v => wanted.includes(v.value));
  if (exact.length === 1) return { ok: true, value: exact[0]! };
  if (exact.length > 1) return { ok: false, reason: "ambiguous" };
  const normalized = wanted.map(normalizeLabel);
  const loose = values.filter(v =>
    normalized.includes(normalizeLabel(v.value)) || normalized.includes(normalizeLabel(v.name)),
  );
  if (loose.length === 1) return { ok: true, value: loose[0]! };
  return { ok: false, reason: loose.length > 1 ? "ambiguous" : "none" };
}

export function currentSelection(selector: AcpConfigOption): AcpSelectValue | undefined {
  if (typeof selector.currentValue !== "string") return undefined;
  const matches = selector.values.filter(v => v.value === selector.currentValue);
  return matches.length === 1 ? matches[0] : undefined;
}

export type CursorModelProof =
  | { ok: true; selector: AcpConfigOption; target: AcpSelectValue }
  | { ok: false; reason: "no_selector" | "ambiguous_selector" | "unknown_current" | "requested_not_offered" | "requested_ambiguous" | "not_requested" };

export function proveCursorModel(
  state: readonly AcpConfigOption[],
  phase: "initial" | "selected",
  requested: string,
): CursorModelProof {
  const found = findSelector(state, "model");
  if (!found.ok) return { ok: false, reason: found.reason === "missing" ? "no_selector" : "ambiguous_selector" };
  const selector = found.selector;
  const current = currentSelection(selector);
  if (!current) return { ok: false, reason: "unknown_current" };
  const match = matchValue(selector.values, [requested]);
  if (!match.ok) return { ok: false, reason: match.reason === "none" ? "requested_not_offered" : "requested_ambiguous" };
  if (phase === "selected" && current.value !== match.value.value) {
    return { ok: false, reason: "not_requested" };
  }
  return { ok: true, selector, target: match.value };
}

export function acpSystemText(parsed: OcxParsedRequest): string {
  return parsed.context.systemPrompt?.filter(line => line.trim().length > 0).join("\n") ?? "";
}

function fenceBody(body: string): string {
  return body.replace(/^\[(System|User|Assistant|Tool)\]/gm, " $&");
}

function fence(label: string, body: string): string {
  return `[${label}]\n${fenceBody(body)}`;
}

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export class UnsupportedCursorAcpMedia extends Error {}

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
    throw new UnsupportedCursorAcpMedia("The inline images exceed the Cursor ACP replay budget.");
  }
  let left = utf8PrefixEnd(text, halfBytes);
  let right = utf8SuffixStart(text, halfBytes);
  if (left > right) right = left;
  // Never slice inside an image marker: pull split markers whole into the middle bridge.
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

/** Build the ACP prompt blocks (text + inline images) for one turn or delta continuation. */
export function buildCursorAcpPromptBlocks(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  prefix?: string,
  budgetBytes = MAX_ACP_PROMPT_BYTES,
): AcpPromptBlock[] {
  const images: AcpPromptBlock[] = [];
  let totalImageBytes = 0;
  const marker = crypto.randomUUID();
  const blocks: string[] = [];

  if (includeSystem) {
    const sys = acpSystemText(parsed);
    if (sys) blocks.push(fence("System", sys));
  }

  for (const message of parsed.context.messages) {
    if (message.role === "toolResult") {
      let body = "";
      if (typeof message.content === "string") {
        body = message.content;
      } else if (Array.isArray(message.content)) {
        const parts: string[] = [];
        for (const part of message.content) {
          if (part.type === "text") {
            parts.push(part.text);
          } else if (part.type === "document") {
            parts.push(part.text);
          } else if (part.type === "image") {
            if (images.length >= MAX_ACP_IMAGES) {
              throw new UnsupportedCursorAcpMedia(`Cursor ACP supports at most ${MAX_ACP_IMAGES} inline images.`);
            }
            const img = parseAcpInlineImage(part.imageUrl);
            if (!img) throw new UnsupportedCursorAcpMedia("Cursor ACP requires inline base64 image attachments.");
            const encoded = Buffer.byteLength(img.base64, "utf8");
            if (encoded > MAX_ACP_IMAGE_ENCODED_BYTES) {
              throw new UnsupportedCursorAcpMedia("An inline image exceeds the Cursor ACP per-image byte limit.");
            }
            totalImageBytes += encoded;
            if (totalImageBytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
              throw new UnsupportedCursorAcpMedia("Inline images exceed the Cursor ACP total byte limit.");
            }
            const idx = images.push({ type: "image", data: img.base64, mimeType: img.mediaType }) - 1;
            parts.push(marker + idx + marker);
          }
        }
        body = parts.join("\n");
      } else {
        body = JSON.stringify(message.content ?? "");
      }
      const status = message.isError ? " error" : "";
      blocks.push(fence("Tool", `[result${status} id=${message.toolCallId}]\n${body}`));
      continue;
    }

    let text = "";
    if (typeof message.content === "string") {
      text = message.content;
    } else if (Array.isArray(message.content)) {
      const parts: string[] = [];
      for (const part of message.content) {
        if (part.type === "text") {
          parts.push(part.text);
        } else if (part.type === "document") {
          parts.push(part.text);
        } else if (part.type === "image") {
          if (message.role === "developer") {
            throw new UnsupportedCursorAcpMedia("Cursor ACP requires inline images in user messages or tool results.");
          }
          if (images.length >= MAX_ACP_IMAGES) {
            throw new UnsupportedCursorAcpMedia(`Cursor ACP supports at most ${MAX_ACP_IMAGES} inline images.`);
          }
          const img = parseAcpInlineImage(part.imageUrl);
          if (!img) throw new UnsupportedCursorAcpMedia("Cursor ACP requires inline base64 image attachments.");
          const encoded = Buffer.byteLength(img.base64, "utf8");
          if (encoded > MAX_ACP_IMAGE_ENCODED_BYTES) {
            throw new UnsupportedCursorAcpMedia("An inline image exceeds the Cursor ACP per-image byte limit.");
          }
          totalImageBytes += encoded;
          if (totalImageBytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
            throw new UnsupportedCursorAcpMedia("Inline images exceed the Cursor ACP total byte limit.");
          }
          const idx = images.push({ type: "image", data: img.base64, mimeType: img.mediaType }) - 1;
          parts.push(marker + idx + marker);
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
    blocks.push(fence(label, text));
  }

  const pattern = images.length > 0 ? new RegExp(marker + "(\\d+)" + marker, "g") : undefined;
  let bodyText = blocks.length > 0 ? blocks.join("\n\n") : "(empty)";
  const prefixText = prefix ? `${prefix}\n\n` : "";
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
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

export function acpUpdateToEvents(update: Record<string, unknown>): AdapterEvent[] {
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

/**
 * Normalize Cursor ACP usage into OpenCodex's canonical inclusive `OcxUsage` contract, folding
 * `cachedRead` and `cachedWrite` cleanly into `inputTokens` alongside `cachedInputTokens`,
 * `cacheReadInputTokens`, and `cacheCreationInputTokens`.
 */
export function mapCursorAcpUsage(raw: unknown): OcxUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const input = firstToken(u, ["inputTokens", "input_tokens"]);
  const output = firstToken(u, ["outputTokens", "output_tokens"]);
  const cachedRead = firstToken(u, ["cachedReadTokens", "cachedRead", "cached_read_tokens", "cache_read_input_tokens"]);
  const cachedWrite = firstToken(u, ["cachedWriteTokens", "cachedWrite", "cached_write_tokens", "cache_creation_input_tokens"]);
  const thought = firstToken(u, ["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"]);
  const inputTokens = (input ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0);
  const outputTokens = output ?? 0;
  const hasPositive = inputTokens > 0 || outputTokens > 0 || (thought ?? 0) > 0;
  if (
    !hasPositive
    || !Number.isSafeInteger(inputTokens)
    || !Number.isSafeInteger(inputTokens + outputTokens)
  ) {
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

/** Extract mid-turn usage / context window occupancy from an ACP `usage_update` notification. */
export function mapCursorAcpUsageUpdate(update: Record<string, unknown>, current?: OcxUsage): OcxUsage | undefined {
  if (update.sessionUpdate !== "usage_update") return undefined;
  const mapped = mapCursorAcpUsage(update.usage);
  const used = nonNegativeToken(update.used);
  if (mapped) {
    return used !== undefined && used > 0 ? { ...mapped, contextTotalTokens: used } : mapped;
  }
  if (used !== undefined && used > 0) {
    return current ? { ...current, contextTotalTokens: used } : { inputTokens: used, outputTokens: 0, contextTotalTokens: used };
  }
  return undefined;
}

export type CursorAcpFailureCode =
  | "cursor_acp_auth_required"
  | "cursor_acp_grok_binary"
  | "cursor_acp_unavailable"
  | "cursor_acp_protocol"
  | "cursor_acp_cancelled"
  | "cursor_acp_turn_limit"
  | "cursor_acp_model_unproven"
  | "cursor_acp_model_switched";

export type CursorAcpTerminal =
  | { kind: "done"; stopReason?: "max_tokens" }
  | { kind: "refusal" }
  | { kind: "aborted" }
  | { kind: "error"; code: CursorAcpFailureCode };

export function acpTerminal(stopReason: unknown, aborted: boolean): CursorAcpTerminal {
  if (aborted && (stopReason === "cancelled" || stopReason === undefined)) return { kind: "aborted" };
  if (stopReason === "end_turn") return { kind: "done" };
  if (stopReason === "max_tokens") return { kind: "done", stopReason: "max_tokens" };
  if (stopReason === "refusal") return { kind: "refusal" };
  if (stopReason === "max_turn_requests") return { kind: "error", code: "cursor_acp_turn_limit" };
  if (stopReason === "cancelled") return { kind: "error", code: "cursor_acp_cancelled" };
  return { kind: "error", code: "cursor_acp_protocol" };
}
