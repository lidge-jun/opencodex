/**
 * Capture-only MCP client-tool bridge for Cursor ACP.
 *
 * Reuses OpenCodex's capture-only MCP server (`../codebuddy/mcp-server.ts`) and tool-bridge schema
 * validator (`../codebuddy/tool-bridge.ts`), with two Cursor-specific contracts:
 * 1. Incoming `tool_call`, `tool_call_update`, and `session/request_permission` frames are first
 *    normalized through `normalizeCursorToolCall` (`mcp-identity.ts`), handling Cursor's
 *    `rawInput: { providerIdentifier, toolName, args }` and fenced-JSON permission shapes.
 * 2. Emitted Responses tool call IDs are always 37 characters (`call_<32hex>`) so clients with a
 *    40-character ID limit never rewrite IDs and break multi-turn session cache matching.
 */
import { createHash, randomBytes } from "node:crypto";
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
  buildCodeBuddyToolBridge,
  CODEBUDDY_MCP_SERVER_NAME,
  CODEBUDDY_MCP_TOOL_PREFIX,
  CODEBUDDY_TOOL_LIMITS,
} from "../codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../coding-agent/turn";
import { normalizeCursorToolCall } from "./mcp-identity";

const TOOL_ARGUMENT_SHAPE = { maxDepth: 64, maxNodes: 10_000 };
const CODE_MODE_WAIT_TOOL_NAME = "wait";
const MAX_REDUCED_EXEC_DESCRIPTION_BYTES = 16 * 1024;
const REDUCED_EXEC_DESCRIPTION_MARKER =
  "\n[...description truncated; discover the remaining nested helpers from ALL_TOOLS inside exec]";

export class CursorToolCatalogError extends Error {}

/**
 * Mint a 37-character `call_<32hex>` tool call ID so downstream clients with 40-char tool ID caps
 * never rewrite the ID and break Cursor ACP session prefix matching.
 */
export function mintCursorToolCallId(): string {
  return `call_${randomBytes(16).toString("hex")}`;
}

const TOOL_CATALOG_KEY_MAX_DEPTH = 64;
const TOOL_CATALOG_KEY_MAX_NODES = 100_000;

function canonicalJsonBounded(value: unknown, depth: number, budget: { nodes: number }): string {
  if (depth > TOOL_CATALOG_KEY_MAX_DEPTH) {
    throw new CursorToolCatalogError("The client tool catalog schema exceeds maximum nesting depth.");
  }
  if (++budget.nodes > TOOL_CATALOG_KEY_MAX_NODES) {
    throw new CursorToolCatalogError("The client tool catalog schema exceeds maximum node count.");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => canonicalJsonBounded(v, depth + 1, budget)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonBounded(v, depth + 1, budget)}`).join(",")}}`;
}

/**
 * Deterministic SHA-256 digest of the canonical tool catalog + toolChoice for session cache validation.
 * Short-circuits when `toolChoice === "none"` (no tools exposed) and bounds recursion depth/nodes.
 */
export function canonicalToolsKey(parsed: OcxParsedRequest): string {
  const choice = parsed.options.toolChoice ?? null;
  if (choice === "none") {
    return createHash("sha256").update('{"toolChoice":"none","tools":[]}').digest("hex");
  }
  const tools = (parsed.context.tools ?? []).map(tool => ({
    name: tool.name,
    namespace: tool.namespace ?? null,
    description: tool.description ?? "",
    freeform: tool.freeform === true,
    parameters: tool.parameters ?? {},
  }));
  return createHash("sha256")
    .update(canonicalJsonBounded({ tools, toolChoice: choice }, 0, { nodes: 0 }))
    .digest("hex");
}

function tooManyTools(count: number): CursorToolCatalogError {
  return new CursorToolCatalogError(
    `The client tool catalog has ${count} tools; the Cursor CLI (ACP) provider can expose at most ${CODEBUDDY_TOOL_LIMITS.maxTools}. Disable unused MCP servers or tools, or use Codex code mode.`,
  );
}

function boundedDescription(text: string): string {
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

function boundedCatalog(parsed: OcxParsedRequest): { request: OcxParsedRequest; declared?: number } {
  const tools = parsed.context.tools;
  const choice = parsed.options.toolChoice;
  if (!Array.isArray(tools) || tools.length <= CODEBUDDY_TOOL_LIMITS.maxTools) return { request: parsed };
  if (choice === "none" || (typeof choice === "object" && choice !== null)) return { request: parsed };
  if (choice === "required") throw tooManyTools(tools.length);
  if (tools.some(tool => !tool || typeof tool !== "object" || typeof tool.name !== "string")) {
    throw new CursorToolCatalogError("The client tool catalog contains an invalid tool definition.");
  }
  const identities = tools.map(tool => namespacedToolName(tool.namespace, tool.name));
  const declared = new Set(identities);
  if (declared.size !== identities.length) {
    throw new CursorToolCatalogError("The client tool catalog declares the same tool name more than once.");
  }
  const exec = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_EXEC_TOOL_NAME);
  if (
    !exec
    || exec.freeform !== true
    || !declaresCodeModeExec(declared)
    || typeof exec.description !== "string"
    || !exec.description.includes("ALL_TOOLS")
  ) {
    throw tooManyTools(tools.length);
  }
  const wait = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_WAIT_TOOL_NAME);
  const kept: OcxTool[] = [{ ...exec, description: boundedDescription(exec.description) }, ...(wait ? [wait] : [])];
  return { request: { ...parsed, context: { ...parsed.context, tools: kept } }, declared: tools.length };
}

export interface StagedCursorTools {
  servers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
  instruction: string;
  required: boolean;
  capture(raw: unknown, sibling?: boolean): { id: string; callId: string; wireName: string; args: Record<string, unknown>; events: AdapterEvent[] } | undefined;
}

export async function stageCursorClientTools(
  parsed: OcxParsedRequest,
  tmpDir: string,
  options: { writeCatalog?: boolean } = {},
): Promise<StagedCursorTools> {
  const { request, declared } = boundedCatalog(parsed);
  const bridge = buildCodeBuddyToolBridge(request);

  const byAlias = new Map(bridge.tools.map(tool => [
    tool.name,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const byMcpName = new Map<string, { wire: string; schema: Record<string, unknown> }>();
  for (const [alias, entry] of byAlias) {
    byMcpName.set(`mcp_${CODEBUDDY_MCP_SERVER_NAME}_${alias}`, entry);
    byMcpName.set(`${CODEBUDDY_MCP_TOOL_PREFIX}${alias}`, entry);
    byMcpName.set(`${CODEBUDDY_MCP_SERVER_NAME}: ${alias}`, entry);
  }

  const servers: StagedCursorTools["servers"] = [];
  if (byAlias.size > 0 && options.writeCatalog !== false) {
    const catalog = join(tmpDir, "client-tools.json");
    const text = JSON.stringify(bridge.tools);
    parseToolCatalog(text);
    await writeFile(catalog, text, { mode: 0o600, flag: "wx" });
    const helper = fileURLToPath(new URL("../codebuddy/mcp-server.ts", import.meta.url));
    servers.push({
      name: CODEBUDDY_MCP_SERVER_NAME,
      command: process.execPath,
      args: codeBuddyMcpInvocation(helper, catalog),
      env: [],
    });
  }

  function capture(raw: unknown, sibling = false) {
    const normalized = normalizeCursorToolCall(raw);
    if (!normalized) return undefined;
    const toolCallId = typeof normalized.toolCallId === "string" ? normalized.toolCallId : undefined;
    if (!toolCallId) return undefined;
    if (!sibling && (normalized.status === "failed" || normalized.status === "cancelled")) return undefined;

    const rawInput = normalized.rawInput ?? normalized.args;
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
    const meta = normalized._meta && typeof normalized._meta === "object" && !Array.isArray(normalized._meta)
      ? normalized._meta as Record<string, unknown>
      : undefined;

    let entry: { wire: string; schema: Record<string, unknown> } | undefined;
    let callArgs: unknown;

    // 1. Cursor's native normalized MCP call shape: `_meta.is_mcp_tool_call` + `{ server, tool, arguments }`
    if (meta?.is_mcp_tool_call === true) {
      const env = rawInput as Record<string, unknown>;
      if (env.server !== CODEBUDDY_MCP_SERVER_NAME || typeof env.tool !== "string") return undefined;
      entry = byAlias.get(env.tool) ?? byMcpName.get(env.tool);
      callArgs = env.arguments ?? {};
    } else if (typeof normalized.name === "string") {
      // 2. Direct MCP tool name (`mcp_opencodex_<alias>` / `mcp__opencodex__<alias>`)
      entry = byMcpName.get(normalized.name);
      callArgs = rawInput;
    } else if (typeof normalized.title === "string") {
      // 3. Permission request shape (`title: "opencodex: <tool>"` with extracted JSON rawInput)
      entry = byMcpName.get(normalized.title);
      callArgs = rawInput;
    }

    if (!entry || !callArgs || typeof callArgs !== "object" || Array.isArray(callArgs)) return undefined;
    const args = { ...(callArgs as Record<string, unknown>) };
    const props = entry.schema.properties;
    const restrictsExtraProps = entry.schema.additionalProperties === false
      && !(entry.schema.patternProperties && typeof entry.schema.patternProperties === "object");
    if (restrictsExtraProps && !(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) {
      delete args.toolSummary;
    }
    jsonUtf8Bytes(args, TRANSLATOR_MAX_CALL_ARGUMENT_BYTES, TOOL_ARGUMENT_SHAPE);
    const callId = mintCursorToolCallId();
    return {
      id: toolCallId,
      callId,
      wireName: entry.wire,
      args,
      events: [
        { type: "tool_call_start" as const, id: callId, name: entry.wire },
        { type: "tool_call_delta" as const, arguments: JSON.stringify(args) },
        { type: "tool_call_end" as const },
      ],
    };
  }

  const instruction = byAlias.size > 0
    ? [
      `Use the tools of the "${CODEBUDDY_MCP_SERVER_NAME}" MCP server for project operations. Your own temporary directory is separate.`,
      "Call independent client tools together when appropriate; their results will appear in the conversation history.",
      ...(declared !== undefined
        ? [`The client declared ${declared} tools. Only its code-mode exec tool${bridge.tools.length > 1 ? " and wait" : ""} is listed here: invoke helpers via tools.<name>(...) inside exec.`]
        : []),
      "Client tool name mapping:",
      JSON.stringify(Array.from(byAlias, ([alias, entry]) => [entry.wire, `${CODEBUDDY_MCP_SERVER_NAME}: ${alias}`])),
    ].join("\n")
    : "";

  return { servers, instruction, required: bridge.requireToolCall, capture };
}
