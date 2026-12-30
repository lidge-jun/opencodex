import type { OcxTool } from "../../types";
import type { McpToolDefinition } from "./gen/agent_pb";
import { CODE_MODE_RESULT_ECHO_SENTENCE } from "../exec-tool-result-normalize";
import {
  CODEX_UNIFIED_EXEC_TOOL,
  OCX_RESPONSES_TOOL_PROVIDER,
  cursorRequestHasExecutionPath,
  cursorRequestHasShellAlias,
  cursorRequestUsesCodeMode,
  cursorToolWireName,
} from "./tool-naming";

/** Cursor may expose Claude with version-first, family-first, or effort-suffixed ids. */
export function cursorUsesPlainToolWording(modelId?: string): boolean {
  return /^(?:cursor\/)?claude-/i.test(modelId?.trim() ?? "");
}

export const CURSOR_TOOL_CALL_CONTINUATION = "Continue the task with that tool call.";

/**
 * Cursor can defer the Codex client tools behind its own GetDynamicTools/CallDynamicTool pair, so a
 * code-mode turn may list `exec` without the model seeing it at the top level.
 */
export const CURSOR_DEFERRED_TOOL_FALLBACK = "If a tool this turn lists, including `exec`, is missing from your top-level tool list, Cursor has deferred it: "
  + `call \`CallDynamicTool\` with namespace \`${OCX_RESPONSES_TOOL_PROVIDER}\`, \`toolName\` set to that tool's name, and the tool's own arguments under \`arguments\`.`;

const CURSOR_NO_CLIENT_TOOLS = "Cursor-native filesystem, shell, and fetch tools are not available through this execution channel. No client tools are available in this request. Answer without tools using the information already provided, or report that the requested operation cannot be completed without tools.";
const REDIRECT_HINT_MAX_TOOLS = 16;

function formatVisibleCatalogNames(
  clientTools: readonly Pick<OcxTool, "namespace" | "name" | "freeform">[],
  mcpToolDefs: readonly Pick<McpToolDefinition, "name" | "providerIdentifier">[],
): { shown: string; more: string } | undefined {
  const names = [...new Set([
    ...clientTools.map(tool => cursorToolWireName(tool, clientTools)),
    ...mcpToolDefs.map(def => `mcp_${def.providerIdentifier}_${def.name}`),
  ])];
  if (names.length === 0) return undefined;
  const shown = names.slice(0, REDIRECT_HINT_MAX_TOOLS).map(name => `\`${name}\``).join(", ");
  const more = names.length > REDIRECT_HINT_MAX_TOOLS ? ` (+${names.length - REDIRECT_HINT_MAX_TOOLS} more)` : "";
  return { shown, more };
}

/** Factual catalog wording for Claude-family Cursor targets. */
export function cursorPlainNativeExecRedirectHint(
  tools: readonly Pick<OcxTool, "namespace" | "name" | "freeform">[] | undefined,
  mcpToolDefs: readonly Pick<McpToolDefinition, "name" | "providerIdentifier">[],
): string | undefined {
  const clientTools = tools ?? [];
  const listed = formatVisibleCatalogNames(clientTools, mcpToolDefs);
  if (!listed) return CURSOR_NO_CLIENT_TOOLS;
  const catalog = `Available tools in this request's catalog: ${listed.shown}${listed.more}. `
    + `The harness displays a \`${OCX_RESPONSES_TOOL_PROVIDER}\` entry as \`mcp_${OCX_RESPONSES_TOOL_PROVIDER}_<name>\`; that is the same tool. `
    + "Cursor-native Read/Glob/Grep/LS/Shell/Write/Fetch are not available in this request. ";
  if (!cursorRequestHasShellAlias(clientTools) && cursorRequestUsesCodeMode(clientTools)) {
    return catalog + "`exec` takes a JavaScript body evaluated in a V8 isolate, not a shell command. Shell, file, search, and fetch are nested helpers called inside it as `await tools.<name>(...)`, for example `text(await tools.exec_command({cmd: \"ls\"}))`. "
      + "`shell_command` and `exec_command` are nested helpers, not top-level tools here. Every other listed tool is called directly, outside `exec`. "
      + CURSOR_DEFERRED_TOOL_FALLBACK + " "
      + CODE_MODE_RESULT_ECHO_SENTENCE + " " + CURSOR_TOOL_CALL_CONTINUATION;
  }
  const operation = cursorRequestHasExecutionPath(clientTools)
    ? "Use the listed execution tool with its advertised argument schema and the Codex client host's shell syntax; use a listed edit tool for file edits. "
    : "Use the listed tool that fits the operation: a file, search, or fetch tool when provided, or a listed worker-agent delegation tool. ";
  return catalog + operation + CURSOR_TOOL_CALL_CONTINUATION;
}

/** Fallback uses advertised dispatcher definitions, never assumed shell/edit tools. */
export function cursorPlainNativeExecFallback(
  toolDefs: readonly Pick<McpToolDefinition, "name" | "providerIdentifier">[] = [],
): string {
  return cursorPlainNativeExecRedirectHint([], toolDefs)!;
}

function cursorCodeModeExecRedirectHint(): string {
  return (
    `Re-issue this operation NOW through the \`${CODEX_UNIFIED_EXEC_TOOL}\` tool: this turn uses Codex code mode, so \`${CODEX_UNIFIED_EXEC_TOOL}\` takes a JavaScript body and shell, file, search, and fetch are nested helpers called INSIDE that body as \`await tools.<name>(...)\`, for example \`text(await tools.exec_command({cmd: "ls"}))\`. `
    + "Cursor-native Read/Glob/Grep/LS/Shell/Write/Fetch are not part of this request's catalog; do not retry them, and do not call `shell_command` or `exec_command` at the top level here — code mode exposes no bare shell bridge, only the nested helpers. Every other tool this turn lists is called directly, outside `exec`, as usual. "
    + CURSOR_DEFERRED_TOOL_FALLBACK + " "
    + CODE_MODE_RESULT_ECHO_SENTENCE + " "
    + `Do NOT narrate this redirect, do NOT comment on tool availability, and do NOT re-announce the task — just make the \`${CODEX_UNIFIED_EXEC_TOOL}\` call.`
  );
}

/** Catalog-aware redirect for denied Cursor-native fs/shell/fetch attempts. */
export function cursorNativeExecRedirectHint(
  tools: readonly Pick<OcxTool, "namespace" | "name" | "freeform">[] | undefined,
  mcpToolDefs: readonly Pick<McpToolDefinition, "name" | "providerIdentifier">[] = [],
  modelId?: string,
): string | undefined {
  if (cursorUsesPlainToolWording(modelId)) return cursorPlainNativeExecRedirectHint(tools, mcpToolDefs);
  const clientTools = tools ?? [];
  if (cursorRequestHasShellAlias(clientTools)) return undefined;
  if (cursorRequestUsesCodeMode(clientTools)) return cursorCodeModeExecRedirectHint();
  if (cursorRequestHasExecutionPath(clientTools)) return undefined;
  const listed = formatVisibleCatalogNames(clientTools, mcpToolDefs);
  if (!listed) return undefined;
  return (
    `Re-issue this operation NOW through one of the tools listed in this request's catalog: ${listed.shown}${listed.more} `
    + `(the harness displays a \`${OCX_RESPONSES_TOOL_PROVIDER}\` entry as \`mcp_${OCX_RESPONSES_TOOL_PROVIDER}_<name>\`; that is the same tool). `
    + "Cursor-native Read/Glob/Grep/LS/Shell/Write/Fetch are not part of this request's catalog; do not retry them. "
    + "Pick the listed tool that fits the operation — a listed file, search, or fetch tool if there is one, otherwise the listed tool that delegates work to a worker agent. "
    + "Do NOT narrate this redirect, do NOT comment on tool availability, and do NOT re-announce the task — just make the catalog tool call."
  );
}
