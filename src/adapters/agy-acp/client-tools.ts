/** Capture-only MCP client-tool bridge for Antigravity CLI (`agy acp`). */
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

/** Stage client tools into the capture-only MCP server with Gemini schema completion and canonical ordering. */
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
  if (names.size) {
    const tools = orderedTools.map(tool => ({ ...tool, inputSchema: fillMissingArrayItems(tool.inputSchema) }));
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
    const args = { ...(input as Record<string, unknown>) };
    const props = tool.schema.properties;
    if (!(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) delete args.toolSummary;
    const { events } = buildCapturedToolEvents(tool.wire, args);
    return { id: call.toolCallId, events };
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
