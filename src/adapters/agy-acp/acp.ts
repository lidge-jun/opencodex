/**
 * Agent Client Protocol (v1) framing for the official Antigravity CLI (`agy acp`). Delegates
 * generic JSON-RPC builders, usage mapping, and event conversion to `acp-core/framing.ts`, while
 * keeping Antigravity-specific built-in tool disabling, redacting frame classification, and
 * priority-weighted prompt budgeting (`./prompt-budget.ts`).
 */
import {
  ACP_AUTH_REQUIRED,
  ACP_METHOD_NOT_FOUND,
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_IMAGES,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_BYTES,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  acpSessionUpdateToEvents,
  acpSystemPromptText,
  buildInitializeFrame,
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionCancelFrame,
  buildSessionPromptFrame,
  buildSetConfigOptionFrame,
  isValidJsonRpcId,
  mapAcpUsage,
  mapAcpUsageUpdate,
  type JsonRpcFrame,
  type JsonRpcId,
} from "../acp-core/framing";
import { parseAgyVersion, versionAtLeast } from "./binary";
import { classifyAgyPromptError, type AgyRecoveryPlan } from "./recovery";

export {
  ACP_AUTH_REQUIRED,
  ACP_METHOD_NOT_FOUND,
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_IMAGES,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_BYTES,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  acpSessionUpdateToEvents as acpUpdateToEvents,
  acpSystemPromptText as acpSystemText,
  buildMethodNotFoundFrame as methodNotFoundFrame,
  buildPermissionCancelledFrame as permissionCancelledFrame,
  buildSessionCancelFrame as sessionCancelFrame,
  buildSessionPromptFrame as sessionPromptFrame,
  buildSetConfigOptionFrame as setConfigOptionFrame,
  mapAcpUsage,
  mapAcpUsageUpdate,
};
export type { JsonRpcId };

/** Character-unit alias matching {@link MAX_ACP_PROMPT_BYTES} for single-byte ASCII callers. */
export const MAX_ACP_PROMPT_CHARS = MAX_ACP_PROMPT_BYTES;

/** Startup override of the saved restriction, shared with `./policy`. It never changes the built-ins below. */
export { AGY_ACP_DELEGATION } from "./delegation";
export {
  ACP_TRUNCATION_NOTICE,
  UnsupportedAcpMedia,
  acpPromptBlocks,
  buildAcpPrompt,
  isCodexMetadataUserText,
  parseAcpInlineImage,
  type AcpPromptBlock,
  type AcpPromptStats,
} from "./prompt-budget";

export function initializeFrame(id: JsonRpcId, clientVersion: string): JsonRpcFrame {
  // No client capabilities: the CLI must not delegate file system or terminal work to this proxy.
  return buildInitializeFrame(id, clientVersion, {});
}

export type AcpSystemPromptMode = "session" | "antigravity_meta";

/**
 * Built-in `agy` tools disabled whenever client tools are staged via the `opencodex` MCP server, and
 * on every routed-provider session with or without client tools (the adapter always passes
 * `restrictLocalBuiltins`).
 */
export const AGY_CLIENT_TOOL_DISABLED_BUILTINS = [
  "read_file", "write_file", "edit_file", "run_command", "manage_task", "run_workflow",
  "define_subagent", "invoke_subagent", "manage_subagents", "send_message", "ask_question",
  "update_steps", "swarm", "list_resources", "read_resource",
] as const;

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
  if (caps._meta?.antigravity?.systemPrompt?.append === true) return "antigravity_meta";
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
): JsonRpcFrame {
  const antigravity: JsonRpcFrame = { disabledTools: agyDisabledTools(version, mcpServers.length > 0 || restrictLocalBuiltins) };
  const params: JsonRpcFrame = { cwd, mcpServers, _meta: { antigravity } };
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
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  mcpServers: readonly object[] = [],
  version?: string,
  restrictLocalBuiltins = false,
): JsonRpcFrame {
  const disabledTools = agyDisabledTools(version, mcpServers.length > 0 || restrictLocalBuiltins);
  return { jsonrpc: "2.0", id, method: "session/resume", params: { sessionId, cwd, mcpServers, _meta: { antigravity: { disabledTools } } } };
}

export type ClassifiedFrame =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: { code?: unknown; signInRequired?: boolean; recovery?: AgyRecoveryPlan } }
  | { kind: "invalid" };

/** Classify by JSON-RPC shape, stripping raw error text and attaching structured recovery hints. */
export function classifyFrame(frame: unknown): ClassifiedFrame {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return { kind: "invalid" };
  const f = frame as JsonRpcFrame;
  if (typeof f.method === "string") {
    if (f.id === undefined) return { kind: "notification", method: f.method, params: f.params };
    return isValidJsonRpcId(f.id) ? { kind: "request", id: f.id, method: f.method, params: f.params } : { kind: "invalid" };
  }
  if (isValidJsonRpcId(f.id) && ("result" in f || "error" in f)) {
    const rawError = f.error && typeof f.error === "object" ? f.error as { code?: unknown; message?: unknown; data?: unknown } : undefined;
    const signInRequired = rawError?.code === -32603 && typeof rawError.message === "string" && rawError.message.startsWith("No browser is available here");
    const recovery = rawError ? classifyAgyPromptError({ ...rawError, signInRequired }) : undefined;
    const error = rawError
      ? { code: rawError.code, ...(signInRequired ? { signInRequired: true } : {}), ...(recovery ? { recovery } : {}) }
      : undefined;
    return { kind: "response", id: f.id, ...(error ? { error } : { result: f.result }) };
  }
  return { kind: "invalid" };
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

/** Only end_turn and max_tokens complete an answer. */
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
