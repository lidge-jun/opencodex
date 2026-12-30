/**
 * Shared capture-only MCP client-tool helpers for ACP adapters: code-mode catalog reduction,
 * private catalog staging for `codebuddy/mcp-server.ts`, and bounded tool-call event emission.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODE_MODE_EXEC_TOOL_NAME,
  declaresCodeModeExec,
  namespacedToolName,
  type AdapterEvent,
  type OcxParsedRequest,
  type OcxTool,
} from "../../types";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../lib/translator-budget";
import { parseToolCatalog } from "../codebuddy/mcp-server";
import {
  CODEBUDDY_MCP_SERVER_NAME,
  CODEBUDDY_TOOL_LIMITS,
} from "../codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../coding-agent/turn";
import { mintAcpToolCallId } from "./framing";

export const ACP_TOOL_ARGUMENT_SHAPE = { maxDepth: 64, maxNodes: 10_000 } as const;
const CODE_MODE_WAIT_TOOL_NAME = "wait";
const MAX_REDUCED_EXEC_DESCRIPTION_BYTES = 16 * 1024;
const REDUCED_EXEC_DESCRIPTION_MARKER =
  "\n[...description truncated; discover the remaining nested helpers from ALL_TOOLS inside exec]";

export interface AcpMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export function boundedCodeModeDescription(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_REDUCED_EXEC_DESCRIPTION_BYTES) return text;
  const budget = MAX_REDUCED_EXEC_DESCRIPTION_BYTES - Buffer.byteLength(REDUCED_EXEC_DESCRIPTION_MARKER, "utf8");
  let used = 0;
  let end = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (used + bytes > budget) break;
    used += bytes;
    end += char.length;
  }
  return text.slice(0, end) + REDUCED_EXEC_DESCRIPTION_MARKER;
}

export interface ReduceCodeModeCatalogOptions {
  providerLabel: string;
  createError: (message: string) => Error;
  /** Optional provider-specific check run before tool-count inspection (e.g. forced choice refusal). */
  validateChoice?: (choice: OcxParsedRequest["options"]["toolChoice"]) => void;
}

/**
 * Reduce an oversized client tool catalog to code-mode `exec` (+ optional `wait`) when eligible,
 * throwing a fixed provider-specific error otherwise.
 */
export function reduceCodeModeCatalog(
  parsed: OcxParsedRequest,
  options: ReduceCodeModeCatalogOptions,
): { request: OcxParsedRequest; declared?: number } {
  const { providerLabel, createError } = options;
  const tools = parsed.context.tools;
  const choice = parsed.options.toolChoice;
  options.validateChoice?.(choice);

  const tooMany = (count: number) => createError(
    `The client tool catalog has ${count} tools; the ${providerLabel} provider can expose at most ${CODEBUDDY_TOOL_LIMITS.maxTools}. Disable unused MCP servers or tools, or use Codex code mode.`,
  );

  if (!Array.isArray(tools) || tools.length <= CODEBUDDY_TOOL_LIMITS.maxTools) return { request: parsed };
  if (choice === "none" || (typeof choice === "object" && choice !== null)) return { request: parsed };
  if (choice === "required") throw tooMany(tools.length);
  if (tools.some(tool => !tool || typeof tool !== "object" || typeof tool.name !== "string")) {
    throw createError("The client tool catalog contains an invalid tool definition.");
  }
  const identities = tools.map(tool => namespacedToolName(tool.namespace, tool.name));
  const declared = new Set(identities);
  if (declared.size !== identities.length) {
    throw createError("The client tool catalog declares the same tool name more than once.");
  }
  const exec = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_EXEC_TOOL_NAME);
  if (
    !exec
    || exec.freeform !== true
    || !declaresCodeModeExec(declared)
    || typeof exec.description !== "string"
    || !exec.description.includes("ALL_TOOLS")
  ) {
    throw tooMany(tools.length);
  }
  const wait = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_WAIT_TOOL_NAME);
  const kept: OcxTool[] = [{ ...exec, description: boundedCodeModeDescription(exec.description) }, ...(wait ? [wait] : [])];
  return { request: { ...parsed, context: { ...parsed.context, tools: kept } }, declared: tools.length };
}

/** Write a validated `client-tools.json` file (0o600, exclusive) and build the MCP server launch spec. */
export async function stageCodeBuddyMcpServer(
  tools: readonly object[],
  tmpDir: string,
): Promise<AcpMcpServerSpec> {
  const catalog = join(tmpDir, "client-tools.json");
  const text = JSON.stringify(tools);
  parseToolCatalog(text);
  await writeFile(catalog, text, { mode: 0o600, flag: "wx" });
  const helper = fileURLToPath(new URL("../codebuddy/mcp-server.ts", import.meta.url));
  return {
    name: CODEBUDDY_MCP_SERVER_NAME,
    command: process.execPath,
    args: codeBuddyMcpInvocation(helper, catalog),
    env: [],
  };
}

/** Validate argument bounds and construct the 3-event capture tuple with a 37-char `call_<32hex>` ID. */
export function buildCapturedToolEvents(
  wireName: string,
  args: Record<string, unknown>,
  callId = mintAcpToolCallId(),
): { callId: string; events: AdapterEvent[] } {
  jsonUtf8Bytes(args, TRANSLATOR_MAX_CALL_ARGUMENT_BYTES, ACP_TOOL_ARGUMENT_SHAPE);
  return {
    callId,
    events: [
      { type: "tool_call_start", id: callId, name: wireName },
      { type: "tool_call_delta", arguments: JSON.stringify(args) },
      { type: "tool_call_end" },
    ],
  };
}
