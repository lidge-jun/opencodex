import {
  isAllowedToolChoice,
  namespacedToolName,
  requiresToolCall,
  toolChoiceToolPredicate,
  type AdapterEvent,
  type OcxParsedRequest,
  type OcxTool,
} from "../../types";
import type { ToolDef } from "./cloud-direct";

/** The caller's tools that this turn's tool choice still permits. */
export function devinVisibleTools(parsed: OcxParsedRequest): OcxTool[] {
  const tools = parsed.context.tools ?? [];
  return tools.filter(toolChoiceToolPredicate(parsed.options.toolChoice, tools));
}

/** GetChatMessage has no known tool-choice field, so a required call is stated in the system prompt. */
export function devinToolChoiceInstruction(parsed: OcxParsedRequest): string | undefined {
  const choice = parsed.options.toolChoice;
  const visible = requiresToolCall(choice) ? devinVisibleTools(parsed) : [];
  if (visible.length === 0) return undefined;
  return choice !== "required" && !isAllowedToolChoice(choice)
    ? `Tool choice is required for this turn. Call the tool named ${visible[0]!.name} before answering.`
    : "Tool choice is required for this turn. Make at least one call from the current tool catalog before answering.";
}

export function mapOcxToolsToDevin(tools: readonly OcxTool[]): ToolDef[] | undefined {
  if (tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    parameters: tool.parameters ?? { type: "object", properties: {} },
  }));
}

// Devin's request mapper advertises the local tool name, so a namespaced Codex tool such as
// `mcp__cua_repl__js` is sent upstream as `js`. That case is genuinely ambiguous and now fails closed.
export function buildDevinReturnedToolNameMap(
  tools: readonly OcxTool[],
): ReadonlyMap<string, string | null> {
  const names = new Map<string, string | null>();
  const addOwner = (alias: string, canonical: string) => {
    if (!names.has(alias)) {
      names.set(alias, canonical);
    } else if (names.get(alias) !== canonical) {
      names.set(alias, null);
    }
  };
  for (const tool of tools) {
    const canonical = namespacedToolName(tool.namespace, tool.name);
    addOwner(tool.name, canonical);
    addOwner(canonical, canonical);
  }
  return names;
}

function restoreDevinReturnedToolName(
  name: string,
  names: ReadonlyMap<string, string | null>,
): string | null {
  return names.has(name) ? names.get(name)! : name;
}

type DevinMappedToolCallStart =
  | Extract<AdapterEvent, { type: "tool_call_start" }>
  | Extract<AdapterEvent, { type: "error" }>;

export function mapDevinToolCallStart(
  id: string,
  name: string,
  names: ReadonlyMap<string, string | null>,
  toolChoice?: OcxParsedRequest["options"]["toolChoice"],
): DevinMappedToolCallStart {
  if (toolChoice !== undefined && toolChoice !== "auto" && !names.has(name)) {
    return {
      type: "error",
      message: "Devin emitted a tool call outside the request's permitted tool catalog.",
      status: 502,
      code: "undeclared_tool_call",
      retryable: false,
    };
  }
  const restoredName = restoreDevinReturnedToolName(name, names);
  if (restoredName === null) {
    return {
      type: "error",
      message: "Devin emitted a bare client tool name that maps to multiple request-declared tools.",
      status: 502,
      retryable: false,
    };
  }
  return { type: "tool_call_start", id, name: restoredName };
}
