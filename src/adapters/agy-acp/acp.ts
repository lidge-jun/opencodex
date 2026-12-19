/**
 * Agent Client Protocol (v1) framing for the official Antigravity CLI (`agy acp`).
 *
 * `agy acp` speaks newline-delimited JSON-RPC 2.0 on stdin/stdout. One ACP session answers one
 * turn: initialize -> session/new -> session/set_config_option (model, then thought level) ->
 * session/prompt, with session/update notifications streaming in between. This module is pure: it
 * never spawns a process, never touches the network and never sees a credential (the CLI owns its
 * own sign-in), so the framing and the terminal table are testable against captured lines.
 *
 * Framing descends from the retired Devin CLI ACP module (f97612c956^:src/adapters/devin-cli/acp.ts)
 * with three deliberate departures: frames are dispatched by shape rather than by numeric id (both
 * directions may reuse an id), stop reasons map through a complete terminal table instead of passing
 * through, and nothing child-authored ever reaches an error message.
 */
import { parseDataUrl } from "../image";
import { parseAgyVersion, versionAtLeast } from "./binary";
import { classifyAgyPromptError, type AgyRecoveryPlan } from "./recovery";
import type { AdapterEvent, OcxParsedRequest, OcxToolCall, OcxToolResultMessage, OcxUsage } from "../../types";

/** Hard ceiling on a single buffered stdout line. */
export const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on total stdout bytes consumed for one turn. */
export const MAX_ACP_TOTAL_BYTES = 64 * 1024 * 1024;
/**
 * Hard ceiling on UTF-8 bytes across all text blocks handed to one ACP prompt.
 * Stays below Antigravity CLI's ~211 KB `<USER_REQUEST>` tail-truncation threshold so multi-byte
 * CJK history and client-tool prefixes never slice off the latest user request or tool output.
 */
export const MAX_ACP_PROMPT_BYTES = 180_000;
/** Character-unit alias matching {@link MAX_ACP_PROMPT_BYTES} for single-byte ASCII callers. */
export const MAX_ACP_PROMPT_CHARS = MAX_ACP_PROMPT_BYTES;
/** Hard ceiling on base64-encoded bytes for one inline ACP image block. */
export const MAX_ACP_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on aggregate base64-encoded bytes across all inline ACP image blocks in one prompt. */
export const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES = 6 * 1024 * 1024;
/** Hard ceiling on inline image parts considered for one ACP prompt. */
export const MAX_ACP_IMAGES = 100;
/** ACP v1 "Authentication required". */
export const ACP_AUTH_REQUIRED = -32000;
/** JSON-RPC "Method not found". */
export const ACP_METHOD_NOT_FOUND = -32601;

export type JsonRpcId = number | string;
type Frame = Record<string, unknown>;

export function initializeFrame(id: JsonRpcId, clientVersion: string): Frame {
  // No client capabilities: the CLI must not delegate file system or terminal work to this proxy.
  return {
    jsonrpc: "2.0", id, method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "opencodex", version: clientVersion } },
  };
}

export type AcpSystemPromptMode = "session" | "antigravity_meta";

/**
 * Built-in `agy` tools disabled whenever client tools are staged via the `opencodex` MCP server, and on every
 * routed-provider session when `OCX_AGY_ACP_DELEGATION=1` admits unattended or remote turns (the adapter passes
 * `restrictLocalBuiltins`). Explicit `agy-task` delegation builds its own frames and keeps the CLI's tools.
 * Prevents the model from invoking `agy`'s local file/command/subagent tools against its empty
 * private workspace (which triggers refused `session/request_permission` asks, #9683), while
 * keeping `search_web` available when the client does not supply its own web search tool.
 */
export const AGY_CLIENT_TOOL_DISABLED_BUILTINS = [
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
  "manage_task",
  "run_workflow",
  "define_subagent",
  "invoke_subagent",
  "manage_subagents",
  "send_message",
  "ask_question",
  "update_steps",
  "swarm",
  "list_resources",
  "read_resource",
] as const;

/** Startup opt-in shared with `./policy` and the adapter: lifts the request refusals, and the adapter then disables
 * the built-ins above on every routed-provider session. */
export const AGY_ACP_DELEGATION = process.env.OCX_AGY_ACP_DELEGATION === "1";

export function agyDisabledTools(version?: string, hasClientTools = false): string[] {
  const parsed = version === undefined ? undefined : parseAgyVersion(version);
  const disabled: string[] = [];
  if (parsed && versionAtLeast(parsed, [1, 4, 2]) && !versionAtLeast(parsed, [1, 4, 6])) {
    disabled.push("run_workflow");
  }
  disabled.push("schedule");
  if (hasClientTools) {
    for (const tool of AGY_CLIENT_TOOL_DISABLED_BUILTINS) {
      if (!disabled.includes(tool)) disabled.push(tool);
    }
  }
  return disabled;
}

/** Detect whether the ACP server accepts session-level system instructions on `session/new`. */
export function detectAcpSystemPromptMode(agentCapabilities: unknown): AcpSystemPromptMode | undefined {
  if (!agentCapabilities || typeof agentCapabilities !== "object") return undefined;
  const caps = agentCapabilities as {
    sessionCapabilities?: { systemPrompt?: unknown };
    _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } };
  };
  if (caps.sessionCapabilities?.systemPrompt && typeof caps.sessionCapabilities.systemPrompt === "object") {
    return "session";
  }
  if (caps._meta?.antigravity?.systemPrompt?.append === true) {
    return "antigravity_meta";
  }
  return undefined;
}

export function sessionNewFrame(
  id: JsonRpcId,
  cwd: string,
  systemPrompt?: string,
  mcpServers: readonly object[] = [],
  systemPromptMode: AcpSystemPromptMode = "session",
  version?: string,
  restrictLocalBuiltins = false,
): Frame {
  const antigravity: Frame = { disabledTools: agyDisabledTools(version, mcpServers.length > 0 || restrictLocalBuiltins) };
  const params: Frame = { cwd, mcpServers, _meta: { antigravity } };
  if (systemPrompt) {
    if (systemPromptMode === "antigravity_meta") {
      antigravity.systemPrompt = { append: systemPrompt };
    } else {
      params.systemPrompt = { mode: "append", content: [{ type: "text", text: systemPrompt }] };
    }
  }
  return { jsonrpc: "2.0", id, method: "session/new", params };
}

export function sessionResumeFrame(
  id: JsonRpcId, sessionId: string, cwd: string, mcpServers: readonly object[] = [], version?: string, restrictLocalBuiltins = false,
): Frame {
  const disabledTools = agyDisabledTools(version, mcpServers.length > 0 || restrictLocalBuiltins);
  return { jsonrpc: "2.0", id, method: "session/resume", params: { sessionId, cwd, mcpServers, _meta: { antigravity: { disabledTools } } } };
}

export function setConfigOptionFrame(id: JsonRpcId, sessionId: string, configId: string, value: string): Frame {
  return { jsonrpc: "2.0", id, method: "session/set_config_option", params: { sessionId, configId, value } };
}

export function sessionPromptFrame(id: JsonRpcId, sessionId: string, prompt: string | AcpPromptBlock[]): Frame {
  return { jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt } };
}

export function sessionCancelFrame(sessionId: string): Frame {
  return { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };
}

/**
 * The only answer to session/request_permission: cancelled. A headless proxy turn has nobody to
 * approve a tool, and the CLI's own permission engine (request-review) is the boundary this provider
 * relies on, so every ask is refused. No option is ever selected, allow-shaped or otherwise.
 */
export function permissionCancelledFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } };
}

/** Fixed answer to any other agent-to-client request (fs/*, terminal/*, ...): never executed here. */
export function methodNotFoundFrame(id: JsonRpcId): Frame {
  return { jsonrpc: "2.0", id, error: { code: ACP_METHOD_NOT_FOUND, message: "Method not found" } };
}

export type ClassifiedFrame =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: { code?: unknown; signInRequired?: boolean; recovery?: AgyRecoveryPlan } }
  | { kind: "invalid" };

const isId = (value: unknown): value is JsonRpcId =>
  (typeof value === "number" && Number.isSafeInteger(value)) || (typeof value === "string" && value.length > 0 && value.length <= 128);

/** Classify by JSON-RPC shape: a method with an id is a request, without one a notification. */
export function classifyFrame(frame: unknown): ClassifiedFrame {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return { kind: "invalid" };
  const f = frame as Frame;
  if (typeof f.method === "string") {
    if (f.id === undefined) return { kind: "notification", method: f.method, params: f.params };
    return isId(f.id) ? { kind: "request", id: f.id, method: f.method, params: f.params } : { kind: "invalid" };
  }
  if (isId(f.id) && ("result" in f || "error" in f)) {
    const rawError = f.error && typeof f.error === "object" ? f.error as { code?: unknown; message?: unknown; data?: unknown } : undefined;
    const signInRequired = rawError?.code === -32603 && typeof rawError.message === "string" && rawError.message.startsWith("No browser is available here");
    const recovery = rawError ? classifyAgyPromptError({ ...rawError, signInRequired }) : undefined;
    const error = rawError
      ? {
          code: rawError.code,
          ...(signInRequired ? { signInRequired: true } : {}),
          ...(recovery ? { recovery } : {}),
        }
      : undefined;
    return { kind: "response", id: f.id, ...(error ? { error } : { result: f.result }) };
  }
  return { kind: "invalid" };
}

/** Fence a block label so a message body cannot forge one. */
function fenceBody(body: string): string {
  return body.replace(/^\[(System|User|Assistant|Tool)\]/gm, " $&");
}

function fence(label: string, body: string): string {
  return `[${label}]\n${fenceBody(body)}`;
}

/** The system text of a parsed request, or "" when there is none. */
export function acpSystemText(parsed: OcxParsedRequest): string {
  return parsed.context.systemPrompt?.filter(line => line.trim().length > 0).join("\n") ?? "";
}

/**
 * A tool result as the model reads it. Content parts arrive when the output carried media: text and the image
 * markers acpPromptBlocks left in place are kept verbatim, every other part becomes its text marker. Encoding
 * the parts as JSON instead escaped line breaks, quotes and Windows path separators, and inlined base64 payloads.
 */
function toolResultText(content: OcxToolResultMessage["content"] | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map(part => {
    switch (part.type) {
      case "text":
      case "document":
      case "audio":
        return part.text;
      case "image":
        return "[image]";
      case "video":
        return "[video]";
      default:
        return "";
    }
  }).join("\n");
}

/**
 * Opens a replay that had to drop or shorten older history, so the model can tell a budget cut from a lost
 * message. Fixed text keeps the budget arithmetic exact and carries nothing from the conversation.
 */
export const ACP_TRUNCATION_NOTICE =
  "[truncated] Earlier conversation history was omitted or shortened to fit the replay budget. Continue from the latest turn below.\n";

const MIN_CLIPPED_BLOCK_BYTES = 256;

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

/** Keep both ends of a block within `limitBytes` UTF-8 bytes and preserve image placeholders as indivisible units. */
function clipPromptBlock(text: string, limitBytes: number, imagePattern?: RegExp): string {
  if (Buffer.byteLength(text, "utf8") <= limitBytes) return text;
  const cut = "\n[...truncated...]\n";
  const images = imagePattern ? Array.from(text.matchAll(imagePattern)) : [];
  const imageBytes = images.reduce((sum, image) => sum + image[0].length, 0);
  const halfBytes = Math.floor((limitBytes - cut.length - imageBytes) / 2);
  if (halfBytes < 1) throw new UnsupportedAcpMedia("The inline images exceed the ACP replay budget.");
  let left = utf8PrefixEnd(text, halfBytes);
  let right = utf8SuffixStart(text, halfBytes);
  if (left > right) right = left;
  const middle: string[] = [];
  for (const image of images) {
    const start = image.index;
    const end = start + image[0].length;
    if (end <= left || start >= right) continue;
    left = Math.min(left, start);
    right = Math.max(right, end);
    middle.push(image[0]);
  }
  return text.slice(0, left) + cut + middle.join("") + text.slice(right);
}

interface AssistantCallSection {
  header: string;
  args: string;
}

interface AssistantCallParts {
  prose: string;
  calls: readonly AssistantCallSection[];
}

/**
 * Clip an assistant block carrying tool calls while keeping every `[call ... id=...]` header
 * intact so paired `[result id=...]` blocks never lose their matching call header in the middle cut.
 */
function clipAssistantCallBlock(
  parts: AssistantCallParts,
  limitBytes: number,
  imagePattern?: RegExp,
): string | undefined {
  const prefixBytes = Buffer.byteLength("[Assistant]\n", "utf8");
  const callCount = parts.calls.length;
  const headerBytes = parts.calls.reduce((sum, call) => sum + Buffer.byteLength(call.header, "utf8") + 1, 0);
  const minArgsBytes = parts.calls.reduce((sum, call) => sum + Math.min(Buffer.byteLength(call.args, "utf8"), 5), 0);
  const minCallsBytes = prefixBytes + 2 * Math.max(0, callCount - 1) + headerBytes + minArgsBytes;
  if (minCallsBytes > limitBytes) return undefined;

  const includeProse = parts.prose.length > 0 && limitBytes >= minCallsBytes + 2 + 25;
  const sectionCount = (includeProse ? 1 : 0) + callCount;
  const fixedBytes = prefixBytes + 2 * Math.max(0, sectionCount - 1) + headerBytes;
  const entries: { key: number; text: string; bytes: number; fallback: string }[] = [];
  if (includeProse) {
    entries.push({ key: -1, text: parts.prose, bytes: Buffer.byteLength(parts.prose, "utf8"), fallback: "[...]" });
  }
  for (const [idx, call] of parts.calls.entries()) {
    entries.push({ key: idx, text: call.args, bytes: Buffer.byteLength(call.args, "utf8"), fallback: "{...}" });
  }
  entries.sort((a, b) => a.bytes - b.bytes);

  let bodyRemaining = limitBytes - fixedBytes;
  let pending = entries.length;
  const chosen = new Map<number, string>();
  for (const entry of entries) {
    const share = Math.floor(bodyRemaining / pending);
    let value: string;
    if (entry.bytes <= share) {
      value = entry.text;
    } else if (share >= 21) {
      value = clipPromptBlock(entry.text, share, imagePattern);
    } else {
      value = entry.fallback;
    }
    chosen.set(entry.key, value);
    bodyRemaining -= Buffer.byteLength(value, "utf8");
    pending--;
  }

  const sections: string[] = [];
  if (includeProse) sections.push(chosen.get(-1)!);
  for (let idx = 0; idx < callCount; idx++) {
    sections.push(`${parts.calls[idx]!.header}\n${chosen.get(idx)!}`);
  }
  return "[Assistant]\n" + sections.join("\n\n");
}

function tryClipBoundaryBlock(
  text: string,
  limitBytes: number,
  imagePattern?: RegExp,
  assistantCalls?: AssistantCallParts,
): string | undefined {
  if (limitBytes < MIN_CLIPPED_BLOCK_BYTES) return undefined;
  try {
    return assistantCalls
      ? clipAssistantCallBlock(assistantCalls, limitBytes, imagePattern)
      : clipPromptBlock(text, limitBytes, imagePattern);
  } catch (error) {
    if (error instanceof UnsupportedAcpMedia) return undefined;
    throw error;
  }
}

/**
 * Flatten the conversation into the single text block one ACP prompt carries. ACP has no
 * multi-message history on session/prompt. System text is included only when the CLI did not
 * advertise session-level system prompt support (then it travels on session/new instead, never both).
 * `onStats` receives bounded facts for every successful translation; `onClipped` receives them only
 * when the budget forced clipping. Neither carries prompt text or content hashes.
 */
export interface AcpPromptStats {
  ingressBytes: number; promptBytes: number; budgetBytes: number; blocksTotal: number; blocksKept: number;
  blocksDropped: number; blocksClipped: number; latestUserPreserved: boolean;
  latestUserClipped: boolean; images: number;
}

const CODEX_METADATA_TAGS = [
  "environment_context",
  "collaboration_mode",
  "skills_instructions",
  "plugins_instructions",
  "apps_instructions",
  "app-context",
  "model_switch",
  "multi_agent_mode",
  "permissions instructions",
  "memory_instructions",
  "codex_internal_context",
  "recommended_plugins",
  "system-reminder",
  "turn_aborted",
  "user_instructions",
  "INSTRUCTIONS",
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
  if (text[gt - 1] === "/") {
    if (afterTag === "/" && afterTagIdx !== gt - 1) return -1;
    return gt + 1;
  }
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

function extractUserText(message: OcxParsedRequest["context"]["messages"][number]): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map(part => part.type === "text" ? part.text : "").filter(Boolean).join("\n");
}

export function buildAcpPrompt(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  imagePattern?: RegExp,
  budgetBytes = MAX_ACP_PROMPT_BYTES,
  onClipped?: (stats: AcpPromptStats) => void,
  onStats?: (stats: AcpPromptStats) => void,
): string {
  const messages = parsed.context.messages;
  const hasUserText = (message: OcxParsedRequest["context"]["messages"][number]) =>
    message.role === "user" && extractUserText(message).trim().length > 0;
  const isSubstantiveUser = (message: OcxParsedRequest["context"]["messages"][number]) => {
    if (message.role !== "user") return false;
    const text = extractUserText(message);
    return text.trim().length > 0 && !isCodexMetadataUserText(text);
  };
  const latestSubstantiveUser = messages.findLastIndex(isSubstantiveUser);
  // Text alone cannot prove that a block is client metadata: a real request may consist solely of a supported tag.
  // Every non-empty user block newer than the latest substantive request therefore stays a priority block; only the
  // substantive request gets the latest-user allowance, so metadata-looking blocks never take it.
  const latestUser = latestSubstantiveUser >= 0 ? latestSubstantiveUser : messages.findLastIndex(hasUserText);
  const trailingUser = (index: number) => index > latestSubstantiveUser && hasUserText(messages[index]!);
  interface PromptBlock {
    text: string;
    bytes: number;
    priority: boolean;
    callIds?: readonly string[];
    assistantCalls?: AssistantCallParts;
    toolCallId?: string;
  }
  const blocks: PromptBlock[] = [];
  const latestCallBlock = new Map<string, number>();
  const pairedCallOfResult = new Map<number, number>();
  const resultBlocksByCallBlock = new Map<number, number[]>();
  const add = (
    text: string,
    priority = false,
    meta: { callIds?: readonly string[]; assistantCalls?: AssistantCallParts; toolCallId?: string } = {},
  ) => {
    const index = blocks.push({ text, bytes: Buffer.byteLength(text, "utf8"), priority, ...meta }) - 1;
    if (meta.callIds?.length) {
      resultBlocksByCallBlock.set(index, []);
      for (const id of meta.callIds) latestCallBlock.set(id, index);
    }
    if (meta.toolCallId !== undefined) {
      const callIndex = latestCallBlock.get(meta.toolCallId);
      if (callIndex !== undefined) {
        pairedCallOfResult.set(index, callIndex);
        resultBlocksByCallBlock.get(callIndex)!.push(index);
      }
    }
  };
  const system = includeSystem ? acpSystemText(parsed) : "";
  if (system) add(fence("System", system), true);

  // A short "go ahead" can refer to both an earlier request and the preceding proposal.
  const before = messages.slice(0, Math.max(latestUser, 0));
  const priorUser = before.findLastIndex(isSubstantiveUser);
  const priorReply = before.findLastIndex(m => m.role === "assistant" && m.content.some(p => p.type === "text"));
  const final = messages.at(-1);
  let latestUserBlock = -1;
  const pairedCall = final?.role === "toolResult" ? messages.findLastIndex(m =>
    m.role === "assistant" && m.content.some(p => p.type === "toolCall" && p.id === final.toolCallId)) : -1;
  for (const [index, message] of messages.entries()) {
    const priority = index === latestUser || trailingUser(index) || index === priorUser || index === priorReply
      || index === pairedCall || index === messages.length - 1;
    if (message.role === "toolResult") {
      const body = toolResultText(message.content);
      const status = message.isError ? " error" : "";
      add(fence("Tool", `[result${status} id=${message.toolCallId}]\n${body}`), priority, { toolCallId: message.toolCallId });
      continue;
    }
    const parts = typeof message.content === "string" ? [] : message.content;
    let text = typeof message.content === "string" ? message.content
      : parts.map(p => p.type === "text" ? p.text : "").filter(Boolean).join("\n");
    let callIds: string[] | undefined;
    let assistantCalls: AssistantCallParts | undefined;
    if (message.role === "assistant") {
      const toolCalls = message.content.filter((p): p is OcxToolCall => p.type === "toolCall");
      if (toolCalls.length) {
        callIds = toolCalls.map(c => c.id);
        assistantCalls = {
          prose: text ? fenceBody(text) : "",
          calls: toolCalls.map(c => ({
            header: `[call ${c.name} id=${c.id}]`,
            args: fenceBody(JSON.stringify(c.arguments ?? {})),
          })),
        };
      }
      const calls = toolCalls.map(c => `[call ${c.name} id=${c.id}]\n${JSON.stringify(c.arguments ?? {})}`);
      text = [text, ...calls].filter(Boolean).join("\n\n");
    }
    if (!text.trim()) continue;
    const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "System" : "User";
    if (index === latestUser) latestUserBlock = blocks.length;
    add(fence(label, text), priority, callIds ? { callIds, assistantCalls } : {});
  }
  if (!blocks.length) {
    const empty = "(empty)";
    onStats?.({
      ingressBytes: 0, promptBytes: Buffer.byteLength(empty, "utf8"), budgetBytes, blocksTotal: 0, blocksKept: 0,
      blocksDropped: 0, blocksClipped: 0, latestUserPreserved: false, latestUserClipped: false, images: 0,
    });
    return empty;
  }
  // Every priority assistant turn carrying tool calls keeps all of its paired results as priority too.
  for (const [i, block] of blocks.entries()) {
    if (!block.priority || !block.callIds?.length) continue;
    for (const resultIndex of resultBlocksByCallBlock.get(i) ?? []) {
      blocks[resultIndex]!.priority = true;
    }
  }
  const totalBytes = blocks.reduce((sum, block, index) => sum + block.bytes + (index > 0 ? 2 : 0), 0);
  if (totalBytes <= budgetBytes) {
    const body = blocks.map(block => block.text).join("\n\n");
    onStats?.({
      ingressBytes: totalBytes, promptBytes: totalBytes, budgetBytes, blocksTotal: blocks.length, blocksKept: blocks.length,
      blocksDropped: 0, blocksClipped: 0, latestUserPreserved: latestUserBlock >= 0, latestUserClipped: false,
      images: imagePattern ? [...body.matchAll(imagePattern)].length : 0,
    });
    return body;
  }

  // Keep the decision, approved scope, paired call and outcome in order under pressure.
  // Reserve space for both ends of each anchor (a command result often ends with its exit status).
  const header = ACP_TRUNCATION_NOTICE;
  let remaining = budgetBytes - Buffer.byteLength(header, "utf8");
  const priority = blocks.flatMap((block, index) => block.priority ? [index] : []);
  const available = remaining - priority.length * 2;
  const fairShare = Math.floor(available / Math.max(1, priority.length));
  if (fairShare < 1) throw new UnsupportedAcpMedia("The inline images exceed the ACP replay budget.");
  const allowances = new Map<number, number>();
  const others = priority.filter(index => index !== latestUserBlock).sort((a, b) => blocks[a]!.bytes - blocks[b]!.bytes);
  let unallocated = available;
  if (latestUserBlock >= 0) {
    const reserved = others.reduce((sum, index) => sum + Math.min(blocks[index]!.bytes, fairShare), 0);
    const claim = Math.min(blocks[latestUserBlock]!.bytes, available - reserved);
    allowances.set(latestUserBlock, claim);
    unallocated -= claim;
  }
  for (const [position, index] of others.entries()) {
    const share = Math.floor(unallocated / (others.length - position));
    const allocation = Math.min(blocks[index]!.bytes, share);
    allowances.set(index, allocation);
    unallocated -= allocation;
  }
  const kept = new Map<number, string>();
  const keep = (index: number, text: string) => {
    kept.set(index, text);
    remaining -= Buffer.byteLength(text, "utf8") + 2;
  };
  for (const [i, block] of blocks.entries()) {
    if (!block.priority) continue;
    const allowance = allowances.get(i)!;
    if (block.bytes <= allowance) {
      keep(i, block.text);
    } else if (block.assistantCalls) {
      const clipped = clipAssistantCallBlock(block.assistantCalls, allowance, imagePattern);
      if (clipped === undefined) throw new UnsupportedAcpMedia("The ACP prompt exceeds the replay budget.");
      keep(i, clipped);
    } else {
      keep(i, clipPromptBlock(block.text, allowance, imagePattern));
    }
  }
  // Fill strictly from newest backwards without skipping recent turns or leaving orphan tool calls.
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (kept.has(i)) continue;
    const block = blocks[i]!;
    if (block.toolCallId !== undefined) {
      const callIndex = pairedCallOfResult.get(i);
      if (callIndex !== undefined) {
        const group = [callIndex, ...(resultBlocksByCallBlock.get(callIndex) ?? [])];
        const unkeptGroup = group.filter(index => !kept.has(index));
        const fullBytes = unkeptGroup.reduce((sum, index) => sum + blocks[index]!.bytes + 2, 0);
        if (fullBytes <= remaining) {
          for (const index of unkeptGroup) keep(index, blocks[index]!.text);
          continue;
        }
        // Budget the whole call + results group atomically: retain every member (clipping only
        // oversized members) or omit the whole group so no call is left without its results.
        const sorted = [...unkeptGroup].sort((a, b) => blocks[a]!.bytes - blocks[b]!.bytes);
        let leftover = remaining;
        let pending = sorted.length;
        const staged = new Map<number, string>();
        let allFit = true;
        for (const index of sorted) {
          const candidate = blocks[index]!;
          const share = Math.floor(leftover / pending) - 2;
          if (candidate.bytes <= share) {
            staged.set(index, candidate.text);
            leftover -= candidate.bytes + 2;
          } else {
            const clipped = tryClipBoundaryBlock(candidate.text, share, imagePattern, candidate.assistantCalls);
            if (clipped === undefined) {
              allFit = false;
              break;
            }
            staged.set(index, clipped);
            leftover -= Buffer.byteLength(clipped, "utf8") + 2;
          }
          pending--;
        }
        if (allFit) {
          for (const [index, text] of staged) keep(index, text);
        }
        break;
      }
      if (block.bytes + 2 <= remaining) {
        keep(i, block.text);
        continue;
      }
      const clippedResult = tryClipBoundaryBlock(block.text, remaining - 2, imagePattern);
      if (clippedResult !== undefined) keep(i, clippedResult);
      break;
    }
    if (block.callIds?.length) {
      const results = resultBlocksByCallBlock.get(i) ?? [];
      if (!results.length || results.some(resultIndex => !kept.has(resultIndex))) break;
    }
    if (block.bytes + 2 <= remaining) {
      keep(i, block.text);
      continue;
    }
    const clipped = tryClipBoundaryBlock(block.text, remaining - 2, imagePattern, block.assistantCalls);
    if (clipped !== undefined) keep(i, clipped);
    break;
  }
  const result = header + blocks.flatMap((_, i) => kept.has(i) ? [kept.get(i)!] : []).join("\n\n");
  if (onClipped || onStats) {
    const stats: AcpPromptStats = {
      ingressBytes: totalBytes, promptBytes: Buffer.byteLength(result, "utf8"), budgetBytes, blocksTotal: blocks.length,
      blocksKept: kept.size, blocksDropped: blocks.length - kept.size,
      blocksClipped: [...kept].filter(([i, text]) => text !== blocks[i]!.text).length,
      latestUserPreserved: latestUserBlock >= 0 && kept.has(latestUserBlock),
      latestUserClipped: latestUserBlock >= 0 && kept.has(latestUserBlock) && kept.get(latestUserBlock) !== blocks[latestUserBlock]!.text,
      images: imagePattern ? [...result.matchAll(imagePattern)].length : 0,
    };
    onClipped?.(stats);
    onStats?.(stats);
  }
  return result;
}

export type AcpPromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export class UnsupportedAcpMedia extends Error {}

const SAFE_ACP_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;
const MAX_ACP_IMAGE_MIME_LENGTH = 64;
const VALID_ACP_IMAGE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The inline image an ACP prompt accepts: a base64 data URL with a safe image MIME type, or undefined. */
export function parseAcpInlineImage(imageUrl: string): { base64: string; mediaType: string } | undefined {
  const image = parseDataUrl(imageUrl);
  if (
    !image
    || image.mediaType.length > MAX_ACP_IMAGE_MIME_LENGTH
    || !SAFE_ACP_IMAGE_MIME.test(image.mediaType)
    || !image.base64
    || image.base64.length % 4 === 1
    || (image.base64.includes("=") && image.base64.length % 4 !== 0)
    || !VALID_ACP_IMAGE_BASE64.test(image.base64)
  ) return undefined;
  return image;
}

/** Preserve the transcript positions of images, including MCP tool results.
 * Compact text with the existing history policy before substituting image bytes.
 */
export function acpPromptBlocks(parsed: OcxParsedRequest, includeSystem: boolean, prefix?: string, onClipped?: (stats: AcpPromptStats) => void, onStats?: (stats: AcpPromptStats) => void): AcpPromptBlock[] {
  const images: AcpPromptBlock[] = [];
  let imageParts = 0;
  let totalImageBytes = 0;
  const marker = crypto.randomUUID();
  const messages = parsed.context.messages.map(message => {
    if (message.role === "assistant" || typeof message.content === "string") return message;
    const content = message.content.map(part => {
      if (part.type === "document") return { type: "text" as const, text: part.text };
      if (part.type !== "image") return part;
      if (++imageParts > MAX_ACP_IMAGES) {
        throw new UnsupportedAcpMedia(`An ACP prompt supports at most ${MAX_ACP_IMAGES} inline images.`);
      }
      const image = parseAcpInlineImage(part.imageUrl);
      if (message.role === "developer" || !image) {
        throw new UnsupportedAcpMedia("Gemini ACP requires inline image attachments in user messages or tool results.");
      }
      const encodedBytes = Buffer.byteLength(image.base64, "utf8");
      if (encodedBytes > MAX_ACP_IMAGE_ENCODED_BYTES) {
        throw new UnsupportedAcpMedia("An inline image exceeds the ACP per-image encoded byte limit.");
      }
      totalImageBytes += encodedBytes;
      if (totalImageBytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
        throw new UnsupportedAcpMedia("Inline images exceed the ACP aggregate encoded byte limit.");
      }
      const index = images.push({ type: "image", data: image.base64, mimeType: image.mediaType }) - 1;
      return { type: "text" as const, text: marker + index + marker };
    });
    return { ...message, content };
  });
  const pattern = new RegExp(marker + "(\\d+)" + marker, "g");
  const prefixText = prefix ? prefix + "\n\n" : "";
  const prefixBytes = Buffer.byteLength(prefixText, "utf8");
  const bodyBudget = MAX_ACP_PROMPT_BYTES - prefixBytes;
  if (bodyBudget < 1) {
    throw new UnsupportedAcpMedia("The ACP prompt exceeds the replay budget.");
  }
  const adjustStats = (stats: AcpPromptStats): AcpPromptStats => ({
    ...stats,
    ingressBytes: stats.ingressBytes + prefixBytes,
    promptBytes: stats.promptBytes + prefixBytes,
    budgetBytes: MAX_ACP_PROMPT_BYTES,
  });
  const text = buildAcpPrompt(
    { ...parsed, context: { ...parsed.context, messages } },
    includeSystem,
    images.length ? pattern : undefined,
    bodyBudget,
    onClipped ? stats => onClipped(adjustStats(stats)) : undefined,
    onStats ? stats => onStats(adjustStats(stats)) : undefined,
  );
  const blocks: AcpPromptBlock[] = [];
  if (prefixText) blocks.push({ type: "text", text: prefixText });
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > offset) blocks.push({ type: "text", text: text.slice(offset, match.index) });
    blocks.push(images[Number(match[1])]!);
    offset = match.index + match[0].length;
  }
  if (offset < text.length) blocks.push({ type: "text", text: text.slice(offset) });
  return blocks;
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * Translate one session/update (other than config_option_update, which the driver owns) into
 * adapter events. The CLI's own tool calls are not client tools: the agent runs them inside its
 * session under its own permission engine, so they become heartbeats (proof of life) and never
 * tool_call_start, which would ask Codex to run something the agent already decided.
 */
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

export function mapAcpUsage(raw: unknown): OcxUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const input = nonNegativeToken(u.inputTokens);
  const output = nonNegativeToken(u.outputTokens);
  const cachedRead = nonNegativeToken(u.cachedReadTokens);
  const cachedWrite = nonNegativeToken(u.cachedWriteTokens);
  const thought = nonNegativeToken(u.thoughtTokens);
  // Antigravity CLI reports ACP inputTokens exclusive of cache reads/writes;
  // normalize to OpenCodex's canonical inclusive OcxUsage.inputTokens contract
  // (matching usageFromAnthropic, normalizeCostTokens, and calculateCacheHitRate).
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

/** Extract mid-turn token or context-size accounting from an ACP `usage_update` notification. */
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

export type AcpFailureCode =
  | "agy_acp_harness_failed"
  | "agy_acp_turn_limit" | "agy_acp_cancelled" | "agy_acp_protocol" | "agy_login_required"
  | "agy_acp_model_unproven" | "agy_acp_model_switched" | "agy_acp_unsupported_selection" | "agy_acp_unavailable";

export type AcpTerminal =
  | { kind: "done"; stopReason?: "max_tokens" }
  | { kind: "refusal" }
  | { kind: "aborted" }
  | { kind: "error"; code: AcpFailureCode };

/**
 * Only end_turn and max_tokens complete an answer. A refusal ends the turn without retry.
 * A turn limit, an unrequested cancellation and anything unrecognised are errors.
 */
export function acpTerminal(stopReason: unknown, callerAborted: boolean): AcpTerminal {
  switch (stopReason) {
    case "end_turn": return { kind: "done" };
    case "max_tokens": return { kind: "done", stopReason: "max_tokens" };
    case "refusal": return { kind: "refusal" };
    case "max_turn_requests": return { kind: "error", code: "agy_acp_turn_limit" };
    case "cancelled": return callerAborted ? { kind: "aborted" } : { kind: "error", code: "agy_acp_cancelled" };
    default: return { kind: "error", code: "agy_acp_protocol" };
  }
}
