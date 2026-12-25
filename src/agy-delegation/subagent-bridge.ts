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
import { rootAssignmentKey, sourceText, splitSourceLines, type SourceLine } from "../codex/toml-source-lines";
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

function parseStructuralTableHeader(line: SourceLine): Record<string, unknown> | null {
  if (!line.structural || !/^\s*\[/.test(line.text)) return null;
  try {
    const parsed = Bun.TOML.parse(`${line.text}\n`);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExactManagedTargetHeader(line: SourceLine): boolean {
  const parsed = parseStructuralTableHeader(line);
  if (!parsed || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "mcp_servers")) return false;
  const mcpServers = parsed.mcp_servers;
  if (!isPlainRecord(mcpServers) || Object.keys(mcpServers).length !== 1 || !Object.hasOwn(mcpServers, "opencodex_agy_task")) {
    return false;
  }
  const target = mcpServers.opencodex_agy_task;
  return isPlainRecord(target) && Object.keys(target).length === 0;
}

function isAnyTargetHeader(line: SourceLine): boolean {
  const parsed = parseStructuralTableHeader(line);
  if (!parsed || !Object.hasOwn(parsed, "mcp_servers")) return false;
  const mcpServers = parsed.mcp_servers;
  return isPlainRecord(mcpServers) && Object.hasOwn(mcpServers, "opencodex_agy_task");
}

function isMcpServersRootHeader(line: SourceLine): boolean {
  const parsed = parseStructuralTableHeader(line);
  if (!parsed || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "mcp_servers")) return false;
  const mcpServers = parsed.mcp_servers;
  return isPlainRecord(mcpServers) && Object.keys(mcpServers).length === 0;
}

function isStructuralTableHeader(line: SourceLine): boolean {
  return line.structural && /^\s*\[/.test(line.text);
}

function dominantEol(content: string): "\r\n" | "\n" {
  const crlf = (content.match(/\r\n/g) ?? []).length;
  if (crlf === 0) return "\n";
  const bareLf = (content.match(/\n/g) ?? []).length - crlf;
  return crlf >= bareLf ? "\r\n" : "\n";
}

function removeManagedBlock(content: string): { content: string; hadUserTable: boolean; removedManaged: boolean } {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = splitSourceLines(content.slice(bom.length));
  const kept: SourceLine[] = [];
  let hadUserTable = false;
  let removedManaged = false;
  let inMcpServersTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      line.structural
      && line.text.trim() === AGY_TASK_MCP_MARKER_LINE
      && i + 1 < lines.length
      && isExactManagedTargetHeader(lines[i + 1]!)
    ) {
      removedManaged = true;
      inMcpServersTable = false;
      i += 1;
      while (i + 1 < lines.length && !isStructuralTableHeader(lines[i + 1]!)) {
        i += 1;
      }
      if (kept.length > 0 && kept[kept.length - 1]!.structural && kept[kept.length - 1]!.text.trim() === "") {
        kept.pop();
      }
      continue;
    }
    if (isStructuralTableHeader(line)) {
      if (isAnyTargetHeader(line)) {
        hadUserTable = true;
        inMcpServersTable = false;
      } else {
        inMcpServersTable = isMcpServersRootHeader(line);
      }
    } else if (inMcpServersTable && line.structural && rootAssignmentKey(line.text) === "opencodex_agy_task") {
      hadUserTable = true;
    }
    kept.push(line);
  }

  return {
    content: bom + sourceText(kept),
    hadUserTable,
    removedManaged,
  };
}

/**
 * Idempotently manage the marker-owned `[mcp_servers.opencodex_agy_task]` section in
 * Codex's `config.toml`.
 * - When `enabled === false`: removes only the marker-owned block (no-op if absent).
 * - When `enabled === true`: appends the marker-owned block unless a user-owned table exists.
 */
export function transformManagedAgyTaskMcpServer(content: string, enabled: boolean): string {
  const cleaned = removeManagedBlock(content);
  if (!enabled) return cleaned.removedManaged ? cleaned.content : content;
  if (cleaned.hadUserTable) return cleaned.content;

  const eol = dominantEol(content);
  const base = cleaned.content.replace(/(?:\r?\n)+$/, "");
  const block = [
    AGY_TASK_MCP_MARKER_LINE,
    AGY_TASK_MCP_TABLE_HEADER,
    'command = "ocx"',
    'args = ["agy-task", "mcp"]',
  ].join(eol);
  return base.length > 0 ? `${base}${eol}${eol}${block}${eol}` : `${block}${eol}`;
}
