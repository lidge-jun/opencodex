/**
 * Agent Client Protocol (v1) framing for Mistral Vibe's `vibe-acp`.
 *
 * One ACP session answers one turn: initialize -> session/new -> session/prompt, with
 * session/update notifications streaming in between. The proxy advertises no client capabilities,
 * so Vibe cannot delegate file or terminal work to it, passes no MCP servers, and answers every
 * permission request with "cancelled", so a Vibe tool that asks first does not run. That is not a
 * sandbox: a tool Vibe's own approval policy runs without asking (file edits under its default
 * policy, everything under auto-approve), and MCP servers configured in Vibe itself, still act as
 * the user, confined only by the empty private workspace that is the session cwd. This module is
 * pure: it never spawns a process, never sees a credential (Vibe owns its sign-in), and never puts
 * child-authored text into an error.
 */
import type { AdapterEvent, OcxContentPart, OcxMessage, OcxParsedRequest } from "../../types";

/** Hard ceiling on a single buffered stdout line. */
export const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on total stdout bytes consumed for one turn. */
export const MAX_ACP_TOTAL_BYTES = 64 * 1024 * 1024;
/** Hard ceiling on the UTF-8 text handed to one prompt; the latest user turn is always kept. */
export const MAX_ACP_PROMPT_BYTES = 180_000;
/** ACP v1 "Authentication required". */
export const ACP_AUTH_REQUIRED = -32000;
/** JSON-RPC "Method not found". */
export const ACP_METHOD_NOT_FOUND = -32601;

export type JsonRpcId = number | string;
type Frame = Record<string, unknown>;

export function initializeFrame(id: JsonRpcId, clientVersion: string): Frame {
  return { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "opencodex", version: clientVersion } } };
}

export function sessionNewFrame(id: JsonRpcId, cwd: string): Frame {
  return { jsonrpc: "2.0", id, method: "session/new", params: { cwd, mcpServers: [] } };
}

export function sessionPromptFrame(id: JsonRpcId, sessionId: string, text: string): Frame {
  return { jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } };
}

export function sessionCancelFrame(sessionId: string): Frame {
  return { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };
}

export function permissionCancelledFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } };
}

export function methodNotFoundFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, error: { code: ACP_METHOD_NOT_FOUND, message: "Method not found" } };
}

export type ClassifiedFrame =
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } }
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "invalid" };

/** Dispatch by shape: an id with a method is a request from the agent, an id without one a response. */
export function classifyFrame(value: unknown): ClassifiedFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" };
  const frame = value as Frame;
  if (frame.jsonrpc !== "2.0") return { kind: "invalid" };
  const id = frame.id;
  const hasId = typeof id === "number" || typeof id === "string";
  if (typeof frame.method === "string") {
    return hasId ? { kind: "request", id: id as JsonRpcId, method: frame.method, params: frame.params }
      : { kind: "notification", method: frame.method, params: frame.params };
  }
  if (!hasId) return { kind: "invalid" };
  const error = frame.error && typeof frame.error === "object" ? frame.error as { code?: unknown; message?: unknown; data?: unknown } : undefined;
  return { kind: "response", id: id as JsonRpcId, result: frame.result, ...(error ? { error } : {}) };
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

export type VibeFailureKind = "auth_required" | "allowance_exhausted" | "protocol";

const AUTH_SHAPE = /\b(?:auth(?:entication|orization)?[ _-]?required|not (?:signed|logged) in|sign[ -]?in|log[ -]?in required|unauthori[sz]ed|invalid api key|api key (?:missing|not set)|401)\b/i;
const ALLOWANCE_SHAPE = /\b(?:quota|allowance|usage limit|rate[ -]?limit(?:ed)?|too many requests|insufficient (?:credits?|balance|funds)|out of credits?|budget (?:exceeded|exhausted)|limit (?:reached|exceeded)|429|payment required|402)\b/i;

/** Classify a JSON-RPC error by code first, then by shape. The text itself never reaches the client. */
export function classifyVibeError(error: { code?: unknown; message?: unknown; data?: unknown } | undefined): VibeFailureKind {
  if (error?.code === ACP_AUTH_REQUIRED) return "auth_required";
  let detail = typeof error?.message === "string" ? error.message : "";
  try { if (error?.data !== undefined) detail += " " + JSON.stringify(error.data).slice(0, 4096); } catch { /* unserializable data is ignored */ }
  if (ALLOWANCE_SHAPE.test(detail)) return "allowance_exhausted";
  if (AUTH_SHAPE.test(detail)) return "auth_required";
  return "protocol";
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
