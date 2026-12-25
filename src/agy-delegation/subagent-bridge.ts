/**
 * Subagent bridge for explicit whole-task Antigravity (`agy-acp`) delegation.
 *
 * - `invokeAgySubagentTask`: programmatic facade routing subagent tasks straight
 *   to unmodified `agy acp --sandbox` (with built-in tools intact).
 * - `agySubagentDelegationGuidance`: concise developer hint telling Codex it can
 *   invoke `delegate_antigravity_task` / `delegate_task_combo` for subagent tasks.
 * - `transformManagedAgyTaskMcpServer`: marker-owned `[mcp_servers.opencodex_agy_task]`
 *   management for `~/.codex/config.toml`.
 */
import type { OcxConfig, OcxParsedRequest } from "../types";
import { collabSurface } from "../server/responses/collaboration";
import { resolveAgyDelegationConfig, type ResolvedAgyDelegationConfig } from "./config";
import { runAgyDelegatedTask, type AgyDelegationDeps } from "./runner";
import type { AgyDelegationStreamEvent } from "./stream-events";
import type { AgyDelegationTaskRequest, AgyDelegationTaskResult } from "./types";

export const AGY_DELEGATION_GUIDANCE_OPEN_TAG = "<opencodex_agy_delegation_guidance>";
export const AGY_DELEGATION_GUIDANCE_CLOSE_TAG = "</opencodex_agy_delegation_guidance>";

export const AGY_TASK_MCP_MARKER_LINE = "# Managed by opencodex (agy-task MCP)";
export const AGY_TASK_MCP_TABLE_HEADER = "[mcp_servers.opencodex_agy_task]";

export interface InvokeAgySubagentTaskOptions {
  config: ResolvedAgyDelegationConfig | OcxConfig;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
}

function isFullConfig(value: ResolvedAgyDelegationConfig | OcxConfig): value is OcxConfig {
  return "providers" in value;
}

/**
 * Invoke a whole-task Antigravity subagent directly through unmodified `agy acp --sandbox`.
 * Keeps Antigravity's own agent loop and built-in tools intact and returns only the final result.
 */
export function invokeAgySubagentTask(
  request: AgyDelegationTaskRequest,
  options: InvokeAgySubagentTaskOptions,
  deps: AgyDelegationDeps = {},
): Promise<AgyDelegationTaskResult> {
  const resolved = isFullConfig(options.config)
    ? resolveAgyDelegationConfig(options.config.agyDelegation)
    : options.config;
  return runAgyDelegatedTask(
    request,
    {
      config: resolved,
      configDir: options.configDir,
      hostBinaryPath: options.hostBinaryPath,
      extraAllowedWorkspaces: options.extraAllowedWorkspaces,
      signal: options.signal,
      onProgress: options.onProgress,
      onEvent: options.onEvent,
    },
    deps,
  );
}

function declaresDelegationTool(parsed: OcxParsedRequest): boolean {
  const tools = parsed.context.tools ?? [];
  return tools.some(tool =>
    tool.name === "delegate_antigravity_task" || tool.name === "delegate_task_combo");
}

/**
 * Return concise developer guidance advertising whole-task Antigravity delegation
 * when `agyDelegation.enabled` is true on a subagent/collaboration surface or when
 * the delegation MCP tools are declared in the request.
 */
export function agySubagentDelegationGuidance(
  parsed: OcxParsedRequest,
  config: Pick<OcxConfig, "agyDelegation" | "taskDelegationCombos">,
): string | null {
  if (config.agyDelegation?.enabled !== true) return null;
  if (collabSurface(parsed) === null && !declaresDelegationTool(parsed)) return null;

  const hasTaskCombos = Boolean(
    config.taskDelegationCombos && Object.keys(config.taskDelegationCombos).length > 0,
  );
  const toolsText = hasTaskCombos
    ? "`delegate_task_combo` (GPT-first with JEV fallback to `agy-acp`) or `delegate_antigravity_task`"
    : "`delegate_antigravity_task`";
  const text =
    `Antigravity whole-task subagent delegation is enabled. For independent tasks in authorized workspaces, `
    + `you may call ${toolsText}; Antigravity runs its own loop and built-in tools and returns the final result. `
    + `Pass only a self-contained independent task description (do not copy full conversation transcripts or chat history). `
    + `For follow-up instructions in the same Antigravity session, pass the returned \`sessionId\`.`;
  return `${AGY_DELEGATION_GUIDANCE_OPEN_TAG}${text}${AGY_DELEGATION_GUIDANCE_CLOSE_TAG}`;
}

function isTargetTableHeader(line: string): boolean {
  return /^\s*\[mcp_servers\.opencodex_agy_task\]\s*(?:#.*)?$/.test(line);
}

function isAnyTableHeader(line: string): boolean {
  return /^\s*\[/.test(line);
}

function removeManagedBlock(content: string): { content: string; hadUserTable: boolean } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  let hadUserTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === AGY_TASK_MCP_MARKER_LINE && i + 1 < lines.length && isTargetTableHeader(lines[i + 1]!)) {
      i += 1;
      while (i + 1 < lines.length && !isAnyTableHeader(lines[i + 1]!)) {
        i += 1;
      }
      if (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
      continue;
    }
    if (isTargetTableHeader(line)) {
      hadUserTable = true;
    }
    kept.push(line);
  }

  return {
    content: hadUserTable ? kept.join(eol) : (kept.length > 0 ? `${kept.join(eol)}${eol}` : ""),
    hadUserTable,
  };
}

/**
 * Idempotently manage the marker-owned `[mcp_servers.opencodex_agy_task]` section in
 * Codex's `config.toml`.
 * - When `enabled === false`: removes only the marker-owned block (no-op if absent).
 * - When `enabled === true`: appends the marker-owned block unless a user-owned table exists.
 */
export function transformManagedAgyTaskMcpServer(content: string, enabled: boolean): string {
  const hadMarker = content.includes(AGY_TASK_MCP_MARKER_LINE);
  if (!enabled && !hadMarker) return content;

  const cleaned = removeManagedBlock(content);
  if (!enabled) return cleaned.content;
  if (cleaned.hadUserTable) return cleaned.content;

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const base = cleaned.content.replace(/(?:\r?\n)+$/, "");
  const block = [
    AGY_TASK_MCP_MARKER_LINE,
    AGY_TASK_MCP_TABLE_HEADER,
    'command = "ocx"',
    'args = ["agy-task", "mcp"]',
  ].join(eol);
  return base.length > 0 ? `${base}${eol}${eol}${block}${eol}` : `${block}${eol}`;
}
