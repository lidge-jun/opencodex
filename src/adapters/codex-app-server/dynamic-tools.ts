/** Validation at the two boundaries of a client-executed function call. */
import { createHash, randomBytes } from "node:crypto";
import { DECLARABLE_HOSTED_TOOL_TYPES } from "../../responses/hosted-tool-policy";
import type { OcxMessage, OcxParsedRequest, OcxToolResultMessage } from "../../types";
import { toolRestrictsCallers } from "../../types/tools";
import { canonicalHistoryPrefixHash, canonicalToolsDigest } from "../acp-core/session-keys";
import { MAX_APP_SERVER_FRAME_BYTES, type DynamicToolSpec, type RpcId } from "./protocol";
import { codexTurnDeclaresTools, CODEX_TOOLS_REFUSAL } from "./raw-media";
import { CodexAppServerInputError, CodexMediaBudget } from "./media";

const RESERVED = new Set([
  ...DECLARABLE_HOSTED_TOOL_TYPES,
  "shell", "shell_command", "exec", "exec_command", "write_stdin", "apply_patch",
  "view_image", "computer",
  "browser", "browser_use", "parallel", "multi_tool_use",
  "request_user_input", "request_permissions", "update_plan", "spawn_agent", "send_input", "resume_agent",
  "wait", "wait_agent", "close_agent", "list_agents", "send_message", "interrupt_agent", "sleep",
  "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "get_goal", "create_goal", "update_goal",
]);

function validName(name: unknown): name is string {
  return typeof name === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(name)
    && !/^mcp/i.test(name) && !RESERVED.has(name.toLowerCase());
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

type ContentItem = { type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string };
interface DynamicToolCallResult {
  contentItems: ContentItem[];
  success: boolean;
}

export interface DynamicTools {
  owner: NonNullable<OcxParsedRequest["_acpResumeOwner"]>;
  specs: DynamicToolSpec[];
  model: string;
  systemHash: string;
  toolsHash: string;
  conversationHash?: string;
  results: Map<string, DynamicToolCallResult>;
  resultMedia?: CodexMediaBudget;
  currentNotes: ReadonlySet<OcxMessage>;
}

function unsupported(): never {
  throw new CodexAppServerInputError("unsupported_capability", CODEX_TOOLS_REFUSAL);
}

/** Identifies the wire format only. Custody and authority are checked by the parked turn. */
export function isCodexCallId(id: unknown): id is string {
  return typeof id === "string" && /^ocx_cas_[a-f0-9]{32}$/.test(id);
}

function resultsFor(messages: OcxToolResultMessage[], media: CodexMediaBudget, notes: string[]): DynamicTools["results"] {
  const results: DynamicTools["results"] = new Map();
  for (const message of messages) {
    const id = message.toolCallId;
    if (!isCodexCallId(id) || results.has(id) || message.containsEncryptedContent) unsupported();
    const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    const contentItems = parts.map((part): ContentItem => {
      if (part.type === "text") return { type: "inputText", text: part.text };
      if (part.type !== "image") return unsupported();
      const item: ContentItem = { type: "inputImage", imageUrl: part.imageUrl };
      media.image(part.imageUrl, undefined, url => { item.imageUrl = url; });
      return item;
    });
    if (message === messages.at(-1) && notes.length) {
      contentItems.push({ type: "inputText", text: "[context note] " + notes.join("\n") });
    }
    const result = { contentItems, success: !message.isError };
    if (!media.needsFit && Buffer.byteLength(JSON.stringify(result)) >= MAX_APP_SERVER_FRAME_BYTES) unsupported();
    results.set(id, result);
  }
  return results;
}

function contextNote(message: OcxMessage): string | undefined {
  if (message.role !== "developer") return;
  if (typeof message.content === "string") return message.content;
  if (message.content.every(part => part.type === "text")) return message.content.map(part => part.text).join("\n");
  return;
}

function followsCodexCall(messages: OcxMessage[], index: number): boolean {
  const before = messages[index - 1];
  return before?.role === "toolResult" ? isCodexCallId(before.toolCallId)
    : before?.role === "assistant" && before.content.some(part => part.type === "toolCall" && isCodexCallId(part.id));
}

// An absent park alone cannot distinguish a completed batch from an expired or failed one.
const completed = new WeakMap<AbortSignal, Map<string, string>>();
const noteDigest = (notes: Iterable<OcxMessage>) =>
  createHash("sha256").update(JSON.stringify([...notes].map(contextNote))).digest("hex");
const batchKey = (owner: DynamicTools["owner"], ids: Iterable<string>) =>
  createHash("sha256").update(JSON.stringify([owner.key, [...ids].sort()])).digest("hex");

export function completedBatchReceipt(tools: DynamicTools): () => void {
  const { owner } = tools;
  const key = batchKey(owner, tools.results.keys());
  const notes = noteDigest(tools.currentNotes);
  return () => {
    const batches = completed.get(owner.signal) ?? new Map<string, string>();
    batches.set(key, notes);
    if (batches.size > 1024) batches.delete(batches.keys().next().value!);
    completed.set(owner.signal, batches);
  };
}

/** A result-only continuation may include history and the calls the client is answering. */
function currentResults(parsed: OcxParsedRequest, notes: Map<OcxMessage, string>): OcxToolResultMessage[] {
  const { messages } = parsed.context;
  const start = parsed._currentInputMessageStart ?? 0;
  let first = messages.length;
  while (first > start) {
    const message = messages[first - 1]!;
    if (message.role !== "toolResult" && contextNote(message) === undefined) break;
    first--;
  }
  while (first < messages.length && messages[first]!.role === "developer" && !followsCodexCall(messages, first)) first++;
  const tail: OcxToolResultMessage[] = [];
  for (const message of messages.slice(first)) {
    if (message.role === "toolResult") tail.push(message);
    else notes.set(message, contextNote(message)!);
  }
  const ids = new Set(tail.map(result => result.toolCallId));
  // The store distinguishes consumed history from live calls, even without an assistant reply.
  // Newly supplied text on either side of the result cannot be sent over the original RPC.
  const unmatched = new Set(ids);
  let laterConversation = false;
  for (let i = first - 1; i >= start; i--) {
    const message = messages[i]!;
    if (message.role === "assistant") {
      let answers = false;
      for (const part of message.content) {
        if (part.type !== "toolCall" || !ids.has(part.id)) continue;
        if (!unmatched.delete(part.id)) mixedInput();
        answers = true;
      }
      if (answers && laterConversation) mixedInput();
      if (!answers) laterConversation = true;
    } else if (message.role === "toolResult") {
      if (typeof message.toolCallId === "string" && message.toolCallId.startsWith("ocx_cas_")
        && ids.has(message.toolCallId)) mixedInput();
    } else {
      laterConversation = true;
    }
  }
  const owner = parsed._acpResumeOwner;
  const last = messages.at(-1);
  if (owner && parsed._currentInputMessageStart === undefined && tail.length && ids.size === tail.length
    && !unmatched.size && last && notes.get(last)?.trim()) {
    const previous = completed.get(owner.signal)?.get(batchKey(owner, ids));
    if (previous && previous !== noteDigest(notes.keys())) {
      notes.clear();
      return [];
    }
  }
  return tail;
}

export const MIXED_INPUT_REFUSAL = "Return pending Codex tool results separately from new messages.";

function mixedInput(): never {
  throw new CodexAppServerInputError("unsupported_capability", MIXED_INPUT_REFUSAL);
}

function checkRawCatalog(body: unknown, names: ReadonlySet<string>): void {
  if (isRecord(body)) {
    const lists = [body.tools];
    if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (isRecord(item) && item.type === "additional_tools") lists.push(item.tools);
      }
    }
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        if (!isRecord(raw) || raw.type !== "function") unsupported();
        const name = isRecord(raw.function) ? raw.function.name : raw.name;
        if (typeof name !== "string" || !names.has(name)) unsupported();
      }
    }
  }
}

/** Validate original declarations too. The normalized catalog may have dropped hosted tools. */
export function dynamicToolsFor(parsed: OcxParsedRequest, media = new CodexMediaBudget()): DynamicTools | undefined {
  if (parsed._compactionRequest) return;
  const { messages, tools = [] } = parsed.context;
  const notes = new Map<OcxMessage, string>();
  const tail = currentResults(parsed, notes);
  const hasIssuedId = tail.some(message => typeof message.toolCallId === "string" && message.toolCallId.startsWith("ocx_cas_"));
  const body = parsed._rawBody;
  if (!hasIssuedId && (parsed.options.toolChoice === "none" || (!tools.length && !codexTurnDeclaresTools(body)))) return;
  const owner = parsed._acpResumeOwner;
  if (!owner?.key || !owner.signal || owner.signal.aborted || !tools.length) unsupported();
  if (parsed.options.toolChoice !== undefined && parsed.options.toolChoice !== "auto") unsupported();
  const names = new Set<string>();
  const specs = tools.map((tool): DynamicToolSpec => {
    if (!validName(tool.name) || names.has(tool.name) || tool.namespace || tool.freeform || tool.toolSearch
      || tool.webSearch || tool.imageGeneration || tool.videoGeneration || tool.advisor || toolRestrictsCallers(tool)
      || !isRecord(tool.parameters)) unsupported();
    names.add(tool.name);
    return { type: "function", name: tool.name, description: tool.description ?? "", inputSchema: tool.parameters };
  });
  checkRawCatalog(body, names);
  const results = resultsFor(hasIssuedId ? tail : [], media, [...notes.values()]);
  if (!hasIssuedId && tail.length) {
    const historical = new Set(messages.flatMap(message => message.role === "assistant"
      ? message.content.flatMap(part => part.type === "toolCall" ? [part.id] : []) : []));
    if (tail.some(message => !historical.delete(message.toolCallId))) unsupported();
  }
  // Result-only requests can omit the prefix. If supplied, user and developer input must
  // match what the live turn already received, even when the client omits the call echo.
  let inNotes = false;
  const conversation = messages.filter((message, index) => {
    inNotes = contextNote(message) !== undefined && (inNotes || followsCodexCall(messages, index));
    return message.role === "user" || message.role === "developer" && !inNotes;
  });
  try {
    return {
      owner, model: parsed.modelId, specs, results,
      currentNotes: new Set(notes.keys()),
      resultMedia: results.size && media.needsFit ? media : undefined,
      conversationHash: conversation.length ? canonicalHistoryPrefixHash(conversation) : undefined,
      systemHash: createHash("sha256").update(JSON.stringify(parsed.context.systemPrompt ?? [])).digest("hex"),
      toolsHash: canonicalToolsDigest(parsed),
    };
  } catch {
    return unsupported();
  }
}

export interface PendingRpcCall {
  rpcId: RpcId;
  callId: string;
  name: string;
  args: string;
}

export function admitToolCall(
  rpcId: RpcId, params: unknown, threadId: string, turnId: string, declaredToolNames: ReadonlySet<string>,
): PendingRpcCall | undefined {
  if (!isRecord(params) || params.threadId !== threadId || params.turnId !== turnId || params.namespace != null
    || typeof params.callId !== "string" || !params.callId.trim() || !validName(params.tool)
    || !declaredToolNames.has(params.tool) || !Object.hasOwn(params, "arguments")) return;
  try {
    const args = JSON.stringify(params.arguments);
    if (args === undefined || Buffer.byteLength(args) > 256 * 1024) return;
    return { rpcId, callId: params.callId, name: params.tool, args };
  } catch {
    return;
  }
}

export function externalCallId(): string {
  return "ocx_cas_" + randomBytes(16).toString("hex");
}
