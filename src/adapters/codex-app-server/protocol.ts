/**
 * Pure JSON-RPC JSONL framing and event mapping for `codex app-server` over stdio.
 *
 * Official `codex app-server` JSONL messages omit `"jsonrpc": "2.0"` on the wire (while also
 * tolerating standard JSON-RPC 2.0 envelopes), so framing accepts both omitted `jsonrpc` and
 * `"2.0"`, and matches request IDs strictly by type + value (`2` !== `"2"`).
 */
import type { AdapterEvent, OcxContentPart, OcxMessage, OcxParsedRequest, OcxUsage } from "../../types";

/** Hard ceiling on a single buffered stdout line (8 MiB). */
export const MAX_RPC_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on total stdout bytes consumed for one turn or probe (64 MiB). */
export const MAX_RPC_TOTAL_BYTES = 64 * 1024 * 1024;
/** Hard ceiling on the UTF-8 prompt handed to one turn; latest user message is preserved. */
export const MAX_CODEX_PROMPT_BYTES = 180_000;
/** Standard JSON-RPC "Method not found". */
export const RPC_METHOD_NOT_FOUND = -32601;

export type RpcId = number | string;

export interface RpcErrorObject {
  code?: unknown;
  message?: unknown;
  data?: unknown;
}

export type ClassifiedRpcFrame =
  | { kind: "response"; id: RpcId; result?: unknown; error?: RpcErrorObject }
  | { kind: "request"; id: RpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "invalid" };

/** Typed correlation key so numeric `2` and string `"2"` never collide. */
export function rpcIdKey(id: RpcId): string {
  return `${typeof id}:${String(id)}`;
}

/** Classify a parsed JSON value as response, server request, notification, or invalid. */
export function classifyRpcFrame(value: unknown): ClassifiedRpcFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" };
  const frame = value as Record<string, unknown>;
  if (frame.jsonrpc !== undefined && frame.jsonrpc !== "2.0") return { kind: "invalid" };

  const id = frame.id;
  const hasId = (typeof id === "number" && Number.isFinite(id)) || typeof id === "string";
  if (typeof frame.method === "string" && frame.method.length > 0) {
    return hasId
      ? { kind: "request", id: id as RpcId, method: frame.method, params: frame.params }
      : { kind: "notification", method: frame.method, params: frame.params };
  }
  if (!hasId) return { kind: "invalid" };
  const error = frame.error && typeof frame.error === "object" && !Array.isArray(frame.error)
    ? frame.error as RpcErrorObject
    : undefined;
  return {
    kind: "response",
    id: id as RpcId,
    result: frame.result,
    ...(error ? { error } : {}),
  };
}

export function initializeRequest(id: RpcId, clientVersion: string): Record<string, unknown> {
  return {
    id,
    method: "initialize",
    params: {
      clientInfo: { name: "opencodex", title: "OpenCodex", version: clientVersion },
      capabilities: { experimentalApi: false, requestAttestation: false },
    },
  };
}

export function initializedNotification(): Record<string, unknown> {
  return { method: "initialized" };
}

export function accountReadRequest(id: RpcId, refreshToken = false): Record<string, unknown> {
  return { id, method: "account/read", params: { refreshToken } };
}

export function accountRateLimitsReadRequest(
  id: RpcId,
  params: { excludeResetCreditDetails?: boolean } = {},
): Record<string, unknown> {
  return { id, method: "account/rateLimits/read", params };
}

export function configReadRequest(id: RpcId, cwd: string): Record<string, unknown> {
  return { id, method: "config/read", params: { includeLayers: false, excludeOrigins: true, cwd } };
}

export function skillsListRequest(id: RpcId, cwd: string): Record<string, unknown> {
  return { id, method: "skills/list", params: { cwds: [cwd], forceReload: true } };
}

/**
 * Base lockdown config overrides passed to `thread/start` (and matching launch `-c` flags) so a
 * headless proxy turn exposes zero local shell/exec/image/agent/web/plugin tools.
 *
 * Note: `mcp_servers` is intentionally NOT set to `{}` here because an empty table fails to clear
 * `[mcp_servers.<name>]` entries from `config.toml` and cancels per-server `enabled: false`
 * overrides. Instead, `threadStartRequest` disables each server discovered via `config/read`
 * explicitly (`mcp_servers[name] = { enabled: false }`) and disables every skill discovered via
 * `skills/list` explicitly (`skills.config = [{ path, enabled: false }]`).
 */
export const CODEX_APP_SERVER_LOCKDOWN_CONFIG: Readonly<Record<string, unknown>> = {
  web_search: "disabled",
  "features.shell_tool": false,
  "features.unified_exec": false,
  "features.view_image": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.apps": false,
  "features.plugins": false,
  "features.browser_use": false,
  "features.computer_use": false,
  "features.image_generation": false,
  "features.sleep_tool": false,
};

export function extractConfiguredMcpServerNames(configReadResult: unknown): string[] {
  if (!isRecord(configReadResult)) return [];
  const cfg = isRecord(configReadResult.config) ? configReadResult.config : undefined;
  const mcpServers = isRecord(cfg?.mcp_servers) ? cfg.mcp_servers : undefined;
  if (!mcpServers) return [];
  return Object.keys(mcpServers).filter(name => name.length > 0).sort();
}

export function extractDiscoveredSkillPaths(skillsListResult: unknown): string[] {
  if (!isRecord(skillsListResult) || !Array.isArray(skillsListResult.data)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of skillsListResult.data) {
    if (!isRecord(entry) || !Array.isArray(entry.skills)) continue;
    for (const skill of entry.skills) {
      if (!isRecord(skill) || typeof skill.path !== "string" || !skill.path.trim()) continue;
      if (!seen.has(skill.path)) {
        seen.add(skill.path);
        out.push(skill.path);
      }
    }
  }
  return out;
}

export function threadStartRequest(
  id: RpcId,
  params: {
    model?: string;
    cwd: string;
    developerInstructions?: string;
    disabledMcpServers?: readonly string[];
    disabledSkillPaths?: readonly string[];
  },
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...CODEX_APP_SERVER_LOCKDOWN_CONFIG };
  if (params.disabledMcpServers && params.disabledMcpServers.length > 0) {
    const mcpMap: Record<string, { enabled: false }> = {};
    for (const name of params.disabledMcpServers) mcpMap[name] = { enabled: false };
    config.mcp_servers = mcpMap;
  }
  if (params.disabledSkillPaths && params.disabledSkillPaths.length > 0) {
    config["skills.config"] = params.disabledSkillPaths.map(path => ({ path, enabled: false }));
  }
  return {
    id,
    method: "thread/start",
    params: {
      ...(params.model ? { model: params.model } : {}),
      modelProvider: "openai",
      cwd: params.cwd,
      approvalPolicy: "untrusted",
      sandbox: "read-only",
      ephemeral: true,
      config,
      ...(params.developerInstructions ? { developerInstructions: params.developerInstructions } : {}),
    },
  };
}

export function turnStartRequest(
  id: RpcId,
  params: {
    threadId: string;
    text: string;
    model?: string;
    effort?: string;
  },
): Record<string, unknown> {
  return {
    id,
    method: "turn/start",
    params: {
      threadId: params.threadId,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      input: [{ type: "text", text: params.text, text_elements: [] }],
    },
  };
}

export function turnInterruptRequest(id: RpcId, threadId: string, turnId: string): Record<string, unknown> {
  return { id, method: "turn/interrupt", params: { threadId, turnId } };
}

/**
 * Build an immediate refusal/decline response for any server-initiated approval or interactive
 * tool request so `codex app-server` never stalls waiting on headless client interaction.
 */
export function buildServerRequestDeclineFrame(id: RpcId, method: string): Record<string, unknown> {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { id, result: { decision: "decline" } };
    case "item/permissions/requestApproval":
      return { id, result: { permissions: {}, scope: "turn" } };
    case "execCommandApproval":
    case "applyPatchApproval":
      return { id, result: { decision: "abort" } };
    case "item/tool/call":
      return { id, result: { contentItems: [], success: false } };
    case "item/tool/requestUserInput":
      return { id, result: { answers: {} } };
    default:
      return { id, error: { code: RPC_METHOD_NOT_FOUND, message: "Method not found" } };
  }
}

function partsText(content: string | OcxContentPart[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => (part.type === "text" ? part.text : `[${part.type} omitted]`)).join("");
}

function messageText(message: OcxMessage): string {
  if (message.role === "assistant") {
    return message.content
      .map(part => (part.type === "text"
        ? part.text
        : part.type === "toolCall"
          ? `[tool call ${part.name} ${JSON.stringify(part.arguments)}]`
          : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (message.role === "toolResult") {
    return `[tool result ${message.toolName}${message.isError ? " (error)" : ""}]\n${partsText(message.content)}`;
  }
  return partsText(message.content);
}

const ROLE_LABEL: Record<OcxMessage["role"], string> = {
  user: "User",
  assistant: "Assistant",
  developer: "Developer",
  toolResult: "Tool",
};

/** Flatten parsed messages into a bounded UTF-8 prompt, keeping the newest turns first. */
export function buildCodexAppServerPrompt(parsed: OcxParsedRequest, maxBytes = MAX_CODEX_PROMPT_BYTES): string {
  const messages = parsed.context.messages;
  if (messages.length === 0) return "";
  if (messages.length === 1 && messages[0]?.role === "user") {
    const single = messageText(messages[0]);
    return Buffer.byteLength(single, "utf8") <= maxBytes
      ? single
      : Buffer.from(single, "utf8").subarray(0, maxBytes).toString("utf8");
  }

  const kept: string[] = [];
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    const block = `${ROLE_LABEL[msg.role]}:\n${messageText(msg)}`;
    const blockBytes = Buffer.byteLength(block, "utf8") + (kept.length > 0 ? 2 : 0);
    if (kept.length > 0 && bytes + blockBytes > maxBytes) break;
    kept.push(block);
    bytes += blockBytes;
  }
  kept.reverse();
  const joined = kept.join("\n\n");
  if (Buffer.byteLength(joined, "utf8") <= maxBytes) return joined;
  return Buffer.from(joined, "utf8").subarray(0, maxBytes).toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Extract `OcxUsage` from a `thread/tokenUsage/updated` notification payload. */
export function parseTokenUsageNotification(params: unknown, threadId: string, turnId?: string): OcxUsage | undefined {
  if (!isRecord(params) || params.threadId !== threadId) return undefined;
  if (turnId && typeof params.turnId === "string" && params.turnId !== turnId) return undefined;
  const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : undefined;
  const bucket = isRecord(tokenUsage?.last) ? tokenUsage.last : isRecord(tokenUsage?.total) ? tokenUsage.total : undefined;
  if (!bucket) return undefined;
  const inputTokens = finiteNonNeg(bucket.inputTokens);
  const outputTokens = finiteNonNeg(bucket.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheReadTokens = finiteNonNeg(bucket.cachedInputTokens);
  const cacheWriteTokens = finiteNonNeg(bucket.cacheWriteInputTokens);
  const reasoningTokens = finiteNonNeg(bucket.reasoningOutputTokens);
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

/** Map a streaming `codex app-server` notification to an `AdapterEvent`, if applicable. */
export function mapNotificationToAdapterEvent(
  method: string,
  params: unknown,
  threadId: string,
  turnId?: string,
): AdapterEvent | undefined {
  if (!isRecord(params) || params.threadId !== threadId) return undefined;
  if (turnId && typeof params.turnId === "string" && params.turnId !== turnId) return undefined;
  const delta = typeof params.delta === "string" ? params.delta : "";
  if (!delta) return undefined;

  if (method === "item/agentMessage/delta") {
    return { type: "text_delta", text: delta };
  }
  if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
    return { type: "thinking_delta", thinking: delta };
  }
  return undefined;
}
