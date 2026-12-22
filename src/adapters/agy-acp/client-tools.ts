import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { CODE_MODE_EXEC_TOOL_NAME, declaresCodeModeExec, namespacedToolName, requiresToolCall, type AdapterEvent, type OcxParsedRequest, type OcxTool } from "../../types";
import { debugProviderDiagnostic } from "../../lib/debug";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../lib/translator-budget";
import { parseToolCatalog } from "../codebuddy/mcp-server";
import { buildCodeBuddyToolBridge, CODEBUDDY_MCP_TOOL_PREFIX, CODEBUDDY_MCP_SERVER_NAME, CODEBUDDY_TOOL_LIMITS } from "../codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../coding-agent/turn";

const TOOL_ARGUMENT_SHAPE = { maxDepth: 64, maxNodes: 10_000 };
const LAZY_MCP_TOOL_NAME = "call_mcp_tool";
const CODE_MODE_WAIT_TOOL_NAME = "wait";
const MAX_REDUCED_EXEC_DESCRIPTION_BYTES = 16 * 1024;
const REDUCED_EXEC_DESCRIPTION_MARKER = "\n[...description truncated; discover the remaining nested helpers from ALL_TOOLS inside exec]";

/** A client tool catalog that cannot be staged. The message is fixed text, safe to return to the client. */
export class AgyToolCatalogError extends Error {}

function tooManyTools(count: number): AgyToolCatalogError {
  return new AgyToolCatalogError(`The client tool catalog has ${count} tools; the Antigravity CLI (ACP) provider can expose at most ${CODEBUDDY_TOOL_LIMITS.maxTools}. Disable unused MCP servers or tools, or use Codex code mode.`);
}

/**
 * ACP's prompt turn has no field that forces a tool call, so a forced `tool_choice` (a named tool,
 * "required", or allowed tools in required mode) could only be checked after the model had already
 * streamed its answer, and then failed as a generic 502 the client cannot recover from (#10009).
 * Refusing it before the turn gives clients the 400 they already handle by retrying with "auto".
 */
export const AGY_FORCED_TOOL_CHOICE_MESSAGE = "The Antigravity CLI (ACP) provider cannot force a tool call. Send tool_choice \"auto\" (or omit it) and the model decides whether to call a tool.";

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

/**
 * Automatic tool choice over the bridge's tool cap. A Codex code-mode catalog (one bare freeform `exec` whose
 * description advertises the nested `ALL_TOOLS` discovery API, and no bare shell bridge) reaches its helpers as
 * `tools.<name>(...)` inside exec, so only exec and its `wait` companion are staged. Such a catalog used to
 * fail the whole turn; any other oversized automatic catalog still fails, with an actionable message.
 * Explicit selections (a named tool, allowed tools, "none") keep the bridge's own semantics and cap.
 */
function boundedCatalog(parsed: OcxParsedRequest): { request: OcxParsedRequest; declared?: number } {
  const tools = parsed.context.tools;
  const choice = parsed.options.toolChoice;
  if (requiresToolCall(choice)) throw new AgyToolCatalogError(AGY_FORCED_TOOL_CHOICE_MESSAGE);
  if (!Array.isArray(tools) || tools.length <= CODEBUDDY_TOOL_LIMITS.maxTools) return { request: parsed };
  if (choice === "none" || (typeof choice === "object" && choice !== null)) return { request: parsed };
  if (tools.some(tool => !tool || typeof tool !== "object" || typeof tool.name !== "string")) {
    throw new AgyToolCatalogError("The client tool catalog contains an invalid tool definition.");
  }
  const identities = tools.map(tool => namespacedToolName(tool.namespace, tool.name));
  const declared = new Set(identities);
  if (declared.size !== identities.length) throw new AgyToolCatalogError("The client tool catalog declares the same tool name more than once.");
  const exec = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_EXEC_TOOL_NAME);
  if (!exec || exec.freeform !== true || !declaresCodeModeExec(declared)
    || typeof exec.description !== "string" || !exec.description.includes("ALL_TOOLS")) {
    throw tooManyTools(tools.length);
  }
  const wait = tools.find(tool => !tool.namespace && tool.name === CODE_MODE_WAIT_TOOL_NAME);
  const kept: OcxTool[] = [{ ...exec, description: boundedDescription(exec.description) }, ...(wait ? [wait] : [])];
  return { request: { ...parsed, context: { ...parsed.context, tools: kept } }, declared: tools.length };
}

// Gemini requires `items` on array parameters; `{}` keeps the client's element contract open instead of guessing a type.
function fillMissingArrayItems(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const key of ["properties", "patternProperties", "$defs", "definitions"]) {
    const entries = copy[key];
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      copy[key] = Object.fromEntries(Object.entries(entries).map(([name, schema]) => [name, fillMissingArrayItems(schema)]));
    }
  }
  for (const key of ["items", "prefixItems", "anyOf", "oneOf", "allOf"]) {
    const entry = copy[key];
    if (Array.isArray(entry)) copy[key] = entry.map(fillMissingArrayItems);
    else if (key === "items") copy[key] = fillMissingArrayItems(entry);
  }
  for (const key of ["additionalProperties", "unevaluatedProperties", "additionalItems", "not", "if", "then", "else", "contains", "propertyNames"]) {
    if (key in copy) copy[key] = fillMissingArrayItems(copy[key]);
  }
  const type = copy.type;
  if ((type === "array" || (Array.isArray(type) && type.includes("array"))) && copy.items === undefined) copy.items = {};
  return copy;
}

// Adapt the capture-only MCP transport from OpenCodex PR 8776. The client
// executes the resulting structured call with its regular sandbox and approvals.
export async function stageClientTools(parsed: OcxParsedRequest, tmp: string) {
  const { request, declared } = boundedCatalog(parsed);
  const bridge = buildCodeBuddyToolBridge(request);
  if (declared !== undefined) debugProviderDiagnostic("agy-acp", "tool-catalog", { declared, exposed: bridge.tools.length });
  // Canonical ordering keeps the staged MCP catalog and system prompt byte-identical across turns even
  // if the caller iterates tools in a different order, preventing spurious prompt-cache invalidation.
  const orderedTools = [...bridge.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const names = new Map(orderedTools.map(tool => [
    `mcp_${CODEBUDDY_MCP_SERVER_NAME}_${tool.name}`,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const lazyNames = new Map(orderedTools.map(tool => [
    tool.name,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const servers = [];
  if (names.size) {
    const catalog = join(tmp, "client-tools.json");
    const tools = orderedTools.map(tool => ({ ...tool, inputSchema: fillMissingArrayItems(tool.inputSchema) }));
    const text = JSON.stringify(tools);
    // Filling missing `items` can grow a schema past the capture helper's limits.
    parseToolCatalog(text);
    await writeFile(catalog, text, { mode: 0o600, flag: "wx" });
    const helper = fileURLToPath(new URL("../codebuddy/mcp-server.ts", import.meta.url));
    servers.push({ name: CODEBUDDY_MCP_SERVER_NAME, command: process.execPath, args: codeBuddyMcpInvocation(helper, catalog), env: [] });
  }
  function capture(raw: unknown, sibling = false): { id: string; events: AdapterEvent[] } | undefined {
    if (!raw || typeof raw !== "object") return;
    const call = raw as Record<string, unknown>;
    if (typeof call.name !== "string" || typeof call.toolCallId !== "string") return;
    if (!sibling && (call.status === "failed" || call.status === "cancelled")) return;
    const rawInput = call.rawInput ?? call.args;
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return;
    let tool = names.get(call.name);
    let input: unknown = rawInput;
    if (!tool && call.name === LAZY_MCP_TOOL_NAME) {
      const envelope = rawInput as Record<string, unknown>;
      if (envelope.ServerName !== CODEBUDDY_MCP_SERVER_NAME || typeof envelope.ToolName !== "string") return;
      tool = lazyNames.get(envelope.ToolName) ?? names.get(envelope.ToolName);
      input = envelope.Arguments === undefined ? {} : envelope.Arguments;
    }
    if (!tool || !input || typeof input !== "object" || Array.isArray(input)) return;
    const args = { ...input } as Record<string, unknown>;
    const props = tool.schema.properties;
    if (!(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) delete args.toolSummary;
    jsonUtf8Bytes(args, TRANSLATOR_MAX_CALL_ARGUMENT_BYTES, TOOL_ARGUMENT_SHAPE);
    // Each ACP session may number calls starting at one. Responses ids must be unique across sessions.
    return { id: call.toolCallId, events: [
      { type: "tool_call_start", id: "call_" + randomUUID().replaceAll("-", ""), name: tool.wire },
      { type: "tool_call_delta", arguments: JSON.stringify(args) },
      { type: "tool_call_end" },
    ] };
  }
  const instruction = names.size ? [
    'The user is working in the Codex App project. Always use the tools of the "opencodex" MCP server for all local file, directory, and command work on that project; never call built-in file or command tools (such as read_file, write_file, edit_file, or run_command), because your own temporary directory is separate and built-in local tool permissions are denied.',
    'Call independent client tools together in one step (for example several reads or searches); their results will appear in the conversation history. Continue from actual results; report command output and changes you have verified.',
    'This is a replay of the same App conversation. Apply the latest user request to the preceding proposal. A clear go-ahead authorizes that proposal within its scope; preserve host approvals and sandbox limits.',
    'Tool calls and results are execution records. Use the actual outputs and exit codes. When the requested work and checks are complete, return the result and end the turn. Repeat a check only if something changed or the result left a specific question unanswered.',
    ...(declared !== undefined ? [
      `The client declared ${declared} tools, more than this bridge can list. Only its code-mode exec tool${bridge.tools.length > 1 ? " and wait" : ""} is listed here: call every other helper inside exec as tools.<name>(...) and discover the available helpers from ALL_TOOLS.`,
    ] : []),
    'The following pairs map client tool names to their callable MCP names:',
    JSON.stringify(Array.from(names, ([alias, tool]) => [tool.wire, alias])),
  ].join("\n") : "";
  return { servers, instruction, required: bridge.requireToolCall, capture };
}
