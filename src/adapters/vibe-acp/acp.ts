/**
 * Agent Client Protocol (v1) framing for Mistral Vibe's `vibe-acp`.
 *
 * Delegates JSON-RPC 2.0 frame construction, classification, and bounded NDJSON decoding to
 * `src/adapters/acp-core/framing.ts`, keeping Vibe-specific prompt projection, error classification,
 * safe CLI identity extraction, and strict built-in tool/shell lockdown:
 * - `initialize` advertises `clientCapabilities: {}` (no fs/terminal delegation).
 * - `session/new` passes `mcpServers: []`.
 * - Every `session/request_permission` is answered `cancelled`; unknown agent requests get `-32601`.
 */
import type { AdapterEvent, OcxContentPart, OcxMessage, OcxParsedRequest } from "../../types";
import {
  ACP_AUTH_REQUIRED,
  ACP_METHOD_NOT_FOUND,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  buildInitializeFrame,
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionCancelFrame,
  buildSessionNewFrame,
  buildSessionPromptFrame,
  classifyAcpFrame,
  type ClassifiedAcpFrame,
  type JsonRpcFrame,
  type JsonRpcId,
} from "../acp-core/framing";
import { sanitizeVibeIdentity } from "./profiles";

export {
  ACP_AUTH_REQUIRED,
  ACP_METHOD_NOT_FOUND,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  classifyAcpFrame as classifyFrame,
};
export type { ClassifiedAcpFrame as ClassifiedFrame, JsonRpcId };

export function initializeFrame(id: JsonRpcId, clientVersion: string): JsonRpcFrame {
  return buildInitializeFrame(id, clientVersion, {});
}

export function sessionNewFrame(id: JsonRpcId, cwd: string): JsonRpcFrame {
  return buildSessionNewFrame(id, cwd, { mcpServers: [] });
}

export function sessionPromptFrame(id: JsonRpcId, sessionId: string, text: string): JsonRpcFrame {
  return buildSessionPromptFrame(id, sessionId, text);
}

export function sessionCancelFrame(sessionId: string): JsonRpcFrame {
  return buildSessionCancelFrame(sessionId);
}

export function permissionCancelledFrame(id: JsonRpcId): JsonRpcFrame {
  return buildPermissionCancelledFrame(id);
}

export function methodNotFoundFrame(id: JsonRpcId): JsonRpcFrame {
  return buildMethodNotFoundFrame(id);
}

/** The client event for one session/update of this session, or undefined for updates the turn ignores. */
export function sessionUpdateEvent(params: unknown, sessionId: string): AdapterEvent | undefined {
  if (!params || typeof params !== "object") return undefined;
  const { sessionId: target, update } = params as { sessionId?: unknown; update?: unknown };
  if (target !== sessionId || !update || typeof update !== "object") return undefined;
  const { sessionUpdate, content } = update as { sessionUpdate?: unknown; content?: unknown };
  const text = content && typeof content === "object" && (content as { type?: unknown }).type === "text"
    ? (content as { text?: unknown }).text : undefined;
  if (typeof text !== "string" || text.length === 0) return undefined;
  if (sessionUpdate === "agent_message_chunk") return { type: "text_delta", text };
  if (sessionUpdate === "agent_thought_chunk") return { type: "thinking_delta", thinking: text };
  return undefined;
}

/**
 * True when a `session/update` notification signals agent tool execution (`tool_call` or
 * `tool_call_update`). Once observed, D12 forbids same-turn failover so a turn is never replayed
 * after a tool has run.
 */
export function isVibeToolActivityUpdate(params: unknown, sessionId: string): boolean {
  if (!params || typeof params !== "object") return false;
  const { sessionId: target, update } = params as { sessionId?: unknown; update?: unknown };
  if (target !== sessionId || !update || typeof update !== "object") return false;
  const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
  return kind === "tool_call" || kind === "tool_call_update";
}

export const VIBE_RETRYING_NOTIFICATION_METHOD = "_session/retrying";

export type VibeRetryingCategory =
  | "rate_limited"
  | "server_error"
  | "timed_out"
  | "connection"
  | "unknown";

export interface VibeRetryingNotification {
  sessionId: string;
  category: VibeRetryingCategory;
  detail: string;
}

function normalizeVibeRetryingCategory(value: unknown): VibeRetryingCategory {
  if (
    value === "rate_limited"
    || value === "server_error"
    || value === "timed_out"
    || value === "connection"
    || value === "unknown"
  ) {
    return value;
  }
  return "unknown";
}

/**
 * Parse Mistral Vibe v2.25.5+ `_session/retrying` ACP extension notifications.
 * Returns `undefined` when the notification targets another session or is malformed.
 */
export function parseVibeRetryingNotification(
  params: unknown,
  sessionId: string,
): VibeRetryingNotification | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const rec = params as { sessionId?: unknown; category?: unknown; detail?: unknown };
  if (rec.sessionId !== sessionId) return undefined;
  const category = normalizeVibeRetryingCategory(rec.category);
  const detail = typeof rec.detail === "string" ? rec.detail.slice(0, 512) : "";
  return { sessionId, category, detail };
}

/** Mistral Vibe JSON-RPC error code for usage/budget exhaustion. */
export const VIBE_ACP_ALLOWANCE_ERROR_CODE = -31001;

export type VibeFailureKind = "auth_required" | "allowance_exhausted" | "protocol";

const AUTH_SHAPE = /\b(?:auth(?:entication|orization)?[ _-]?required|not (?:signed|logged) in|sign[ -]?in|log[ -]?in required|unauthori[sz]ed|invalid api key|api key (?:missing|not set)|401)\b/i;
const ALLOWANCE_SHAPE = /\b(?:quota|allowance|usage limit|rate[ -]?limit(?:ed)?|too many requests|insufficient (?:credits?|balance|funds)|out of credits?|budget (?:exceeded|exhausted)|limit (?:reached|exceeded)|429|payment required|402)\b/i;

/** Classify a JSON-RPC error by code first, then by shape. The text itself never reaches the client. */
export function classifyVibeError(error: { code?: unknown; message?: unknown; data?: unknown } | undefined): VibeFailureKind {
  if (error?.code === ACP_AUTH_REQUIRED) return "auth_required";
  if (error?.code === VIBE_ACP_ALLOWANCE_ERROR_CODE) return "allowance_exhausted";
  let detail = typeof error?.message === "string" ? error.message : "";
  try { if (error?.data !== undefined) detail += " " + JSON.stringify(error.data).slice(0, 4096); } catch { /* unserializable data is ignored */ }
  if (ALLOWANCE_SHAPE.test(detail)) return "allowance_exhausted";
  if (AUTH_SHAPE.test(detail)) return "auth_required";
  return "protocol";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Extract a safe, non-secret real account identity (email/handle/org) if reported by `vibe-acp`
 * in `initialize` or `session/new` response metadata.
 */
export function extractVibeIdentity(result: unknown): string | undefined {
  const root = asRecord(result);
  if (!root) return undefined;
  const candidates: unknown[] = [
    root.email,
    root.accountEmail,
    root.account,
    root.user,
    asRecord(root.account)?.email,
    asRecord(root.account)?.name,
    asRecord(root.account)?.handle,
    asRecord(root.user)?.email,
    asRecord(root.user)?.name,
    asRecord(root._meta)?.email,
    asRecord(root._meta)?.account,
    asRecord(asRecord(root._meta)?.account)?.email,
    asRecord(root.agentInfo)?.account,
    asRecord(root.agentInfo)?.email,
  ];
  for (const candidate of candidates) {
    const sanitized = sanitizeVibeIdentity(candidate);
    if (sanitized) return sanitized;
  }
  return undefined;
}

/**
 * Extract an optional future reset timestamp (ms) or retry delay (ms) from structured 429 error data.
 */
export function extractVibe429ResetAtMs(
  error: { data?: unknown; message?: unknown } | undefined,
  now = Date.now(),
): number | undefined {
  const data = asRecord(error?.data);
  if (data) {
    for (const key of ["resetAt", "reset_at", "resetsAt", "resets_at", "retryAt", "retry_at"]) {
      const val = data[key];
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        const ms = val < 1e12 ? Math.round(val * 1000) : Math.round(val);
        if (ms > now) return ms;
      }
      if (typeof val === "string" && val.trim()) {
        const parsed = Date.parse(val.trim());
        if (Number.isFinite(parsed) && parsed > now) return parsed;
      }
    }
    for (const key of ["retryAfter", "retry_after", "retryAfterSeconds", "retry_after_seconds"]) {
      const val = data[key];
      const sec = typeof val === "number" ? val : typeof val === "string" && /^\d+(?:\.\d+)?$/.test(val.trim()) ? Number(val.trim()) : NaN;
      if (Number.isFinite(sec) && sec > 0) return now + Math.round(sec * 1000);
    }
  }
  if (typeof error?.message === "string") {
    const iso = error.message.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/);
    if (iso?.[1]) {
      const parsed = Date.parse(iso[1]);
      if (Number.isFinite(parsed) && parsed > now) return parsed;
    }
  }
  return undefined;
}

function partsText(content: string | OcxContentPart[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => part.type === "text" ? part.text : `[${part.type} omitted]`).join("");
}

function messageText(message: OcxMessage): string {
  if (message.role === "assistant") {
    return message.content.map(part => part.type === "text" ? part.text
      : part.type === "toolCall" ? `[tool call ${part.name} ${JSON.stringify(part.arguments)}]` : "").filter(Boolean).join("\n");
  }
  if (message.role === "toolResult") return `[tool result ${message.toolName}${message.isError ? " (error)" : ""}]\n${partsText(message.content)}`;
  return partsText(message.content);
}

const ROLE_LABEL: Record<OcxMessage["role"], string> = { user: "User", assistant: "Assistant", developer: "Developer", toolResult: "Tool" };

function utf8Bytes(text: string): number { return Buffer.byteLength(text, "utf8"); }

/** Keep the last `maxBytes` of a string on a character boundary. */
function tailBytes(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const buffer = Buffer.from(text, "utf8").subarray(-maxBytes);
  return buffer.toString("utf8").replace(/^\uFFFD+/, "");
}

/**
 * One text prompt for a fresh session: system instructions, then the conversation oldest first.
 * When the whole conversation does not fit, the oldest messages go first; the latest user message
 * is always kept, trimmed from its start only if it alone exceeds the budget.
 */
export function buildVibePrompt(parsed: OcxParsedRequest, maxBytes = MAX_ACP_PROMPT_BYTES): string {
  const system = (parsed.context.systemPrompt ?? []).filter(Boolean).join("\n\n");
  const header = system ? `System instructions:\n${system}\n\n` : "";
  const rendered = parsed.context.messages.map(message => `${ROLE_LABEL[message.role]}:\n${messageText(message)}`);
  const lastUser = parsed.context.messages.map(message => message.role).lastIndexOf("user");
  const anchor = lastUser >= 0 ? lastUser : rendered.length - 1;
  const kept: string[] = [];
  let used = 0;
  const headerBudget = Math.min(utf8Bytes(header), Math.floor(maxBytes / 2));
  const budget = maxBytes - headerBudget;
  for (let index = rendered.length - 1; index >= 0; index--) {
    const block = rendered[index]!;
    const size = utf8Bytes(block) + 2;
    if (used + size > budget) {
      if (index >= anchor) kept.unshift(tailBytes(block, Math.max(0, budget - used - 2)));
      break;
    }
    kept.unshift(block);
    used += size;
  }
  return tailBytes(header, headerBudget) + kept.join("\n\n");
}
