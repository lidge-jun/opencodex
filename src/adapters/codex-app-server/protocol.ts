/**
 * Pure JSON-RPC JSONL framing and event mapping for `codex app-server` over stdio.
 *
 * Official `codex app-server` JSONL messages omit `"jsonrpc": "2.0"` on the wire (while also
 * tolerating standard JSON-RPC 2.0 envelopes), so framing accepts both omitted `jsonrpc` and
 * `"2.0"`, and matches request IDs strictly by type + value (`2` !== `"2"`).
 */
import type { AdapterEvent, OcxUsage } from "../../types";

/** Hard ceiling on a single buffered stdout line (8 MiB). */
export const MAX_RPC_LINE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on total stdout bytes consumed for one turn or probe (64 MiB). */
export const MAX_RPC_TOTAL_BYTES = 64 * 1024 * 1024;
/** Hard ceiling on one JSONL frame written to the child, newline included (8 MiB). */
export const MAX_APP_SERVER_FRAME_BYTES = 8 * 1024 * 1024;
/** Standard JSON-RPC "Invalid Request" and "Invalid params". */
export const RPC_INVALID_REQUEST = -32600;
export const RPC_INVALID_PARAMS = -32602;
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

export function initializeRequest(id: RpcId, clientVersion: string, experimentalApi = false): Record<string, unknown> {
  return {
    id,
    method: "initialize",
    params: {
      clientInfo: { name: "opencodex", title: "OpenCodex", version: clientVersion },
      capabilities: { experimentalApi, requestAttestation: false },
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

export function modelListRequest(id: RpcId, cursor?: string): Record<string, unknown> {
  return { id, method: "model/list", params: { includeHidden: true, ...(cursor ? { cursor } : {}) } };
}

/**
 * One `model/list` page whose every row names a model and whose cursor is usable, or `undefined`. A
 * page that fails this cannot show that a model is absent.
 */
export function parseModelListPage(result: unknown): { nextCursor?: string } | undefined {
  if (!isRecord(result) || !Array.isArray(result.data)) return undefined;
  const named = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  if (!result.data.every(row => isRecord(row) && named(row.id) && named(row.model))) return undefined;
  if (result.nextCursor === undefined || result.nextCursor === null) return {};
  return named(result.nextCursor) ? { nextCursor: result.nextCursor as string } : undefined;
}

/**
 * Input modalities one `model/list` page declares for a model, or `undefined` when the page has no
 * such entry. An entry that declares none is listed and accepts no media.
 */
export function extractModelInputModalities(modelListResult: unknown, modelId: string): string[] | undefined {
  if (!isRecord(modelListResult) || !Array.isArray(modelListResult.data)) return undefined;
  const entry = modelListResult.data.find(row => isRecord(row)
    && (modelId ? row.model === modelId || row.id === modelId : row.isDefault === true));
  if (!isRecord(entry)) return undefined;
  return Array.isArray(entry.inputModalities)
    ? entry.inputModalities.filter((value): value is string => typeof value === "string")
    : [];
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

export interface DynamicToolSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function threadStartRequest(
  id: RpcId,
  params: {
    model?: string;
    cwd: string;
    developerInstructions?: string;
    disabledMcpServers?: readonly string[];
    disabledSkillPaths?: readonly string[];
    dynamicTools?: readonly DynamicToolSpec[];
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
      // Isolation requires both instruction fields and an explicit opt-out of default environments.
      ...(params.dynamicTools ? {
        isolatedDynamicTools: true,
        dynamicTools: params.dynamicTools,
        environments: [],
        baseInstructions: "",
        developerInstructions: params.developerInstructions ?? "",
      } : params.developerInstructions ? { developerInstructions: params.developerInstructions } : {}),
    },
  };
}

/** The subset of the protocol's native turn input this adapter sends. Path-based variants are never built. */
export type CodexUserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "image"; url: string; detail?: string }
  | { type: "audio"; url: string };

/** Per-turn options forwarded only when the caller asked for them. */
export interface CodexTurnOptions {
  outputSchema?: Record<string, unknown>;
  /** Applies to this turn alone and leaves the thread's tier unchanged. */
  serviceTierForTurn?: string;
  summary?: "none";
}

export interface CodexTurnStartParams extends CodexTurnOptions {
  threadId: string;
  input: readonly CodexUserInput[];
  model?: string;
  effort?: string;
}

export function turnStartRequest(id: RpcId, params: CodexTurnStartParams): Record<string, unknown> {
  return {
    id,
    method: "turn/start",
    params: {
      threadId: params.threadId,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.summary ? { summary: params.summary } : {}),
      ...(params.serviceTierForTurn ? { serviceTierForTurn: params.serviceTierForTurn } : {}),
      ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
      input: params.input,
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
    case "mcpServer/elicitation/request":
      return { id, result: { action: "cancel" } };
    default:
      return { id, error: { code: RPC_METHOD_NOT_FOUND, message: "Method not found" } };
  }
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

/**
 * The full text of a completed assistant message, for a server that sent no deltas for it.
 * Commentary is progress text and never stands in for the answer.
 */
export function parseCompletedAgentMessage(
  params: unknown,
  threadId: string,
  turnId?: string,
): { itemId?: string; text: string } | undefined {
  if (!isRecord(params) || params.threadId !== threadId) return undefined;
  if (turnId && typeof params.turnId === "string" && params.turnId !== turnId) return undefined;
  const item = params.item;
  if (!isRecord(item) || item.type !== "agentMessage" || item.phase === "commentary") return undefined;
  if (typeof item.text !== "string" || !item.text) return undefined;
  return { text: item.text, ...(typeof item.id === "string" && item.id ? { itemId: item.id } : {}) };
}
