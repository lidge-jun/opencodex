import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../lib/translator-budget";
import { parseToolCatalog } from "../codebuddy/mcp-server";
import { buildCodeBuddyToolBridge, CODEBUDDY_MCP_TOOL_PREFIX, CODEBUDDY_MCP_SERVER_NAME } from "../codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../coding-agent/turn";

const TOOL_ARGUMENT_SHAPE = { maxDepth: 64, maxNodes: 10_000 };
const LAZY_MCP_TOOL_NAME = "call_mcp_tool";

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
  const bridge = buildCodeBuddyToolBridge(parsed);
  const names = new Map(bridge.tools.map(tool => [
    `mcp_${CODEBUDDY_MCP_SERVER_NAME}_${tool.name}`,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const lazyNames = new Map(bridge.tools.map(tool => [
    tool.name,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const servers = [];
  if (names.size) {
    const catalog = join(tmp, "client-tools.json");
    const tools = bridge.tools.map(tool => ({ ...tool, inputSchema: fillMissingArrayItems(tool.inputSchema) }));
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
      { type: "tool_call_start", id: "call_" + randomUUID(), name: tool.wire },
      { type: "tool_call_delta", arguments: JSON.stringify(args) },
      { type: "tool_call_end" },
    ] };
  }
  const instruction = names.size ? [
    'The user is working in the Codex App project. Use the tools of the "opencodex" MCP server for work on that project. Your own temporary directory is separate.',
    'Call independent client tools together in one step (for example several reads or searches); their results will appear in the conversation history. Continue from actual results; report command output and changes you have verified.',
    'This is a replay of the same App conversation. Apply the latest user request to the preceding proposal. A clear go-ahead authorizes that proposal within its scope; preserve host approvals and sandbox limits.',
    'Tool calls and results are execution records. Use the actual outputs and exit codes. When the requested work and checks are complete, return the result and end the turn. Repeat a check only if something changed or the result left a specific question unanswered.',
    'The following pairs map client tool names to their callable MCP names:',
    JSON.stringify(Array.from(names, ([alias, tool]) => [tool.wire, alias])),
  ].join("\n") : "";
  return { servers, instruction, required: bridge.requireToolCall, capture };
}
