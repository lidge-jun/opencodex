import type { AcpParkedCall } from "../acp-core/parked-mcp";
import { requiresToolCall, type AdapterEvent, type OcxParsedRequest } from "../../types";
import { debugProviderDiagnostic } from "../../lib/debug";
import { buildCodeBuddyToolBridge, CODEBUDDY_MCP_SERVER_NAME, CODEBUDDY_MCP_TOOL_PREFIX } from "../codebuddy/tool-bridge";
import {
  buildCapturedToolEvents,
  reduceCodeModeCatalog,
  stageCodeBuddyMcpServer,
  type AcpMcpServerSpec,
} from "../acp-core/client-tools";
import { AGY_FORCED_TOOL_CHOICE_MESSAGE } from "./messages";

const LAZY_MCP_TOOL_NAME = "call_mcp_tool";

/** A client tool catalog that cannot be staged. The message is fixed text, safe to return to the client. */
export class AgyToolCatalogError extends Error {}

export { AGY_FORCED_TOOL_CHOICE_MESSAGE };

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

function resolvePermission(raw: unknown, names: ReadonlyMap<string, unknown>, lazyNames: ReadonlyMap<string, unknown>) {
  const call = raw as { name?: unknown; mcpServerName?: unknown; rawInput?: { ServerName?: unknown; ToolName?: unknown } } | undefined;
  if (typeof call?.name !== "string") return;
  if (call.mcpServerName !== undefined && call.mcpServerName !== CODEBUDDY_MCP_SERVER_NAME) return;
  const lazy = call.name === LAZY_MCP_TOOL_NAME;
  if ((lazy || call.rawInput?.ServerName !== undefined) && call.rawInput?.ServerName !== CODEBUDDY_MCP_SERVER_NAME) return;
  const name = lazy ? call.rawInput?.ToolName : call.name;
  if (typeof name !== "string") return;
  const tool = lazy && lazyNames.has(name) ? name : names.has(name) ? name.slice(`mcp_${CODEBUDDY_MCP_SERVER_NAME}_`.length) : undefined;
  return tool ? { server: CODEBUDDY_MCP_SERVER_NAME, tool } : undefined;
}

/** Both transports expose the same ordered catalog and completed Gemini schemas. */
export async function stageClientTools(parsed: OcxParsedRequest, tmp: string) {
  const { request, declared } = reduceCodeModeCatalog(parsed, {
    providerLabel: "Antigravity CLI (ACP)",
    createError: message => new AgyToolCatalogError(message),
    validateChoice: choice => {
      if (requiresToolCall(choice)) throw new AgyToolCatalogError(AGY_FORCED_TOOL_CHOICE_MESSAGE);
    },
  });
  const bridge = buildCodeBuddyToolBridge(request);
  if (declared !== undefined) debugProviderDiagnostic("agy-acp", "tool-catalog", { declared, exposed: bridge.tools.length });

  // Canonical ordering keeps the staged MCP catalog and system prompt byte-identical across turns.
  const orderedTools = [...bridge.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const names = new Map(orderedTools.map(tool => [
    `mcp_${CODEBUDDY_MCP_SERVER_NAME}_${tool.name}`,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const lazyNames = new Map(orderedTools.map(tool => [
    tool.name,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));

  const servers: AcpMcpServerSpec[] = [];
  const tools = orderedTools.map(tool => ({ ...tool, inputSchema: fillMissingArrayItems(tool.inputSchema) as Record<string, unknown> }));
  if (names.size) {
    servers.push(await stageCodeBuddyMcpServer(tools, tmp));
  }

  function capture(raw: unknown, sibling = false): { id: string; events: AdapterEvent[] } | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const call = raw as Record<string, unknown>;
    if (typeof call.name !== "string" || typeof call.toolCallId !== "string") return undefined;
    if (!sibling && (call.status === "failed" || call.status === "cancelled")) return undefined;
    const rawInput = call.rawInput ?? call.args;
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
    let tool = names.get(call.name);
    let input: unknown = rawInput;
    if (!tool && call.name === LAZY_MCP_TOOL_NAME) {
      const envelope = rawInput as Record<string, unknown>;
      if (envelope.ServerName !== CODEBUDDY_MCP_SERVER_NAME || typeof envelope.ToolName !== "string") return undefined;
      tool = lazyNames.get(envelope.ToolName) ?? names.get(envelope.ToolName);
      input = envelope.Arguments === undefined ? {} : envelope.Arguments;
    }
    if (!tool || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
    return { id: call.toolCallId, events: toolEvents(tool, input as Record<string, unknown>) };
  }

  function toolEvents(tool: { wire: string; schema: Record<string, unknown> }, input: Record<string, unknown>, id?: string) {
    const args = { ...input };
    const props = tool.schema.properties;
    if (!(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) delete args.toolSummary;
    return buildCapturedToolEvents(tool.wire, args, id).events;
  }

  function parkedEvents(call: AcpParkedCall) {
    return toolEvents(lazyNames.get(call.name)!, call.arguments, call.callId);
  }

  const instruction = names.size ? [
    "Use mcp_opencodex_* directly for host work. They run in the client's runtime, including its browser and filesystem. Built-ins such as read_file and run_command use an empty sandbox and are disabled.",
    "Call independent client tools together in one step. Respect host approvals and report only verified results.",
    ...(declared !== undefined ? [
      `The client declared ${declared} tools, more than this bridge can list. Only its code-mode exec tool${bridge.tools.length > 1 ? " and wait" : ""} is listed here: call every other helper inside exec as tools.<name>(...) and discover the available helpers from ALL_TOOLS.`,
    ] : []),
    'The following pairs map client tool names to their callable MCP names:',
    JSON.stringify(Array.from(names, ([alias, tool]) => [tool.wire, alias])),
  ].join("\n") : "";

  return { servers, instruction, required: bridge.requireToolCall, capture, parkedEvents, permissionIdentity: (raw: unknown) => resolvePermission(raw, names, lazyNames), http: { serverName: CODEBUDDY_MCP_SERVER_NAME, tools } };
}
