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
import { rootSourceLines, sourceText, type SourceLine } from "../codex/toml-source-lines";
import { resolveAgyDelegationConfig, type ResolvedAgyDelegationConfig } from "./config";
import { runAgyDelegatedTask, type AgyDelegationDeps } from "./runner";
import type { AgyDelegationStreamEvent } from "./stream-events";
import type { AgyDelegationTaskRequest, AgyDelegationTaskResult } from "./types";

export const AGY_DELEGATION_GUIDANCE_OPEN_TAG = "<opencodex_agy_delegation_guidance>";
export const AGY_DELEGATION_GUIDANCE_CLOSE_TAG = "</opencodex_agy_delegation_guidance>";

export const AGY_TASK_MCP_MARKER_LINE = "# Managed by opencodex (agy-task MCP)";
export const AGY_TASK_MCP_TABLE_HEADER = "[mcp_servers.opencodex_agy_task]";
const AGY_TASK_MCP_BODY = ['command = "ocx"', 'args = ["agy-task", "mcp"]'] as const;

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
export async function agySubagentDelegationGuidance(
  parsed: OcxParsedRequest,
  config: Pick<OcxConfig, "agyDelegation" | "taskDelegationCombos">,
): Promise<string | null> {
  if (config.agyDelegation?.enabled !== true) return null;
  const { collabSurface } = await import("../server/responses/collaboration");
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

function parseMcpServersHeader(text: string): Record<string, unknown> | null {
  try {
    const servers = (Bun.TOML.parse(text) as Record<string, unknown>).mcp_servers;
    return isPlainRecord(servers) ? servers : null;
  } catch { return null; }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const ASSIGNMENT = new RegExp(`^\\s*(${KEY}(?:\\s*\\.\\s*${KEY})*)\\s*=`);

/** Decode only the key path. A root inline mcp_servers table cannot be extended. */
function hasUserAssignment(text: string, root: boolean): boolean {
  const key = ASSIGNMENT.exec(text)?.[1];
  if (!key) return false;
  try {
    const path = Bun.TOML.parse(`${key} = {}`) as Record<string, unknown>;
    const servers = root ? path.mcp_servers : path;
    return isPlainRecord(servers) && (Object.keys(servers).length === 0 || Object.hasOwn(servers, "opencodex_agy_task"));
  } catch { return false; }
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

/** A marker proves where the table came from. Only the unchanged generated body is disposable. */
function managedBlockEnd(lines: SourceLine[], header: number): number | null {
  const marker = lines[header - 1];
  if (!marker?.structural || marker.text.trim() !== AGY_TASK_MCP_MARKER_LINE
    || lines[header]!.hasComment) return null;
  let end = header + 1;
  for (const text of AGY_TASK_MCP_BODY) {
    if (lines[end]?.text !== text) return null;
    end++;
  }
  // Preserve trailing comments (including the next table's marker) and blank lines.
  for (let i = end; i < lines.length && !isStructuralTableHeader(lines[i]!); i++) {
    if (!/^\s*(?:#|$)/.test(lines[i]!.text)) return null;
  }
  return end;
}

/** Manage only the generated server. Never replace or duplicate an operator's definition. */
export function transformManagedAgyTaskMcpServer(content: string, enabled: boolean): string {
  if (!enabled && !content.includes(AGY_TASK_MCP_MARKER_LINE)) return content;
  const { bom, lines, rootEnd } = rootSourceLines(content);
  let managed: { start: number; end: number } | null = null;
  let inMcpServersTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.structural) continue;
    if (!isStructuralTableHeader(line)) {
      if ((i < rootEnd || inMcpServersTable) && hasUserAssignment(line.text, i < rootEnd)) return content;
      continue;
    }
    const servers = parseMcpServersHeader(line.text);
    inMcpServersTable = servers !== null && Object.keys(servers).length === 0;
    if (!servers || !Object.hasOwn(servers, "opencodex_agy_task")) continue;
    // A child table anywhere in the file also customizes the server.
    const target = servers.opencodex_agy_task;
    if (enabled || managed || !isPlainRecord(target) || Object.keys(target).length) return content;
    const end = managedBlockEnd(lines, i);
    if (end === null) return content;
    const separator = lines[i - 2];
    const start = separator?.structural && separator.text === "" ? i - 2 : i - 1;
    managed = { start, end };
  }

  if (!enabled) {
    if (!managed) return content;
    lines.splice(managed.start, managed.end - managed.start);
    return bom + sourceText(lines);
  }

  const eol = dominantEol(content);
  const separator = lines.length === 0 ? "" : content.endsWith("\n") ? eol : eol + eol;
  const block = [
    AGY_TASK_MCP_MARKER_LINE,
    AGY_TASK_MCP_TABLE_HEADER,
    ...AGY_TASK_MCP_BODY,
  ].join(eol);
  return `${content}${separator}${block}${eol}`;
}
