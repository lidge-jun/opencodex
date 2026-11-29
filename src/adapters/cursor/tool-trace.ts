import { namespacedToolName, type OcxTool } from "../../types/tools";
import type { AgentServerMessage } from "./gen/agent_pb";
import { cursorToolWireName, normalizeCursorWireName, OCX_RESPONSES_TOOL_PROVIDER } from "./tool-naming";
import { mcpArgsFromToolCall } from "./protobuf-events";

const DIRECT_NAMESPACE = "mcp__codex_app";
const DIRECT_NAME = "send_message_to_thread";
const DIRECT_WIRE = namespacedToolName(DIRECT_NAMESPACE, DIRECT_NAME);
const EXEC_WIRE_NAMES = new Set(["exec", "functions__exec", "functions.exec"]);
export type CursorTraceCatalog = "direct" | "exec_only" | "absent";
export type CursorTraceUpstream = "tool" | "text" | "upstream_error";
export type CursorTraceRelay = "tool" | "text" | "adapter_error";

export interface CursorToolTraceSink {
  declare(value: CursorTraceCatalog): void;
  wire(value: CursorTraceCatalog): void;
  upstream(value: CursorTraceUpstream): void;
  relay(value: CursorTraceRelay): void;
  waitForStream(): void;
  finish(): void;
}

// Bind to the admitted Request object, not a header, session identity or re-created child.
const requestTraces = new WeakMap<Request, CursorToolTraceSink>();
export function bindCursorToolTraceRequest(request: Request, sink: CursorToolTraceSink): void {
  requestTraces.set(request, sink);
}
export function cursorToolTraceForRequest(request: Request): CursorToolTraceSink | undefined {
  return requestTraces.get(request);
}

export function cursorToolTraceParseOptions(request: Request) {
  const sink = cursorToolTraceForRequest(request);
  if (sink) return {
    onClientDeclarations: (tools: readonly Pick<OcxTool, "name" | "namespace" | "freeform">[]) =>
      sink.declare(classifyCursorTraceDeclarations(tools)),
  };
}

export function classifyCursorTraceDeclarations(tools: readonly Pick<OcxTool, "name" | "namespace" | "freeform">[]): CursorTraceCatalog {
  if (tools.some(tool => namespacedToolName(tool.namespace, tool.name) === DIRECT_WIRE)) return "direct";
  return tools.some(tool => tool.freeform && EXEC_WIRE_NAMES.has(namespacedToolName(tool.namespace, tool.name)))
    ? "exec_only" : "absent";
}

/** Ephemeral per-send matcher; wire names never enter the retained trace or its report. */
export type CursorTraceWire = { catalog: CursorTraceCatalog; execNames: ReadonlySet<string> };

export function classifyCursorTraceWire(
  tools: readonly { toolName: string; name: string; providerIdentifier: string }[],
  visible: readonly OcxTool[],
): CursorTraceWire {
  // A plain function called exec is not Codex's freeform entry point.
  const execWireNames = new Set(visible.flatMap(tool =>
    tool.freeform && EXEC_WIRE_NAMES.has(namespacedToolName(tool.namespace, tool.name))
      ? [normalizeCursorWireName(cursorToolWireName(tool, visible))] : []));
  const execNames = new Set<string>();
  let direct = false;
  for (const tool of tools) {
    if (tool.providerIdentifier !== OCX_RESPONSES_TOOL_PROVIDER) continue;
    const name = normalizeCursorWireName(tool.toolName || tool.name);
    if (name === DIRECT_WIRE) direct = true;
    if (execWireNames.has(name)) execNames.add(name);
  }
  return { catalog: direct ? "direct" : execNames.size ? "exec_only" : "absent", execNames };
}

/** Classify only exact bridged tool fields and typed text; never interpret text or tool inputs. */
export function classifyCursorTraceFrame(message: AgentServerMessage, execNames: ReadonlySet<string>): CursorTraceUpstream | undefined {
  const body = message.message;
  if (body.case === "execServerMessage") {
    const exec = body.value.message;
    if (exec.case !== "mcpArgs") return;
    return classifyMcpArgs(exec.value, execNames);
  }
  if (body.case !== "interactionUpdate") return;
  const update = body.value.message;
  switch (update.case) {
    case "textDelta":
      if (update.value.text) return "text";
      return;
    case "toolCallStarted":
    case "partialToolCall":
    case "toolCallCompleted":
      return classifyMcpArgs(mcpArgsFromToolCall(update.value.toolCall), execNames);
  }
}

function classifyMcpArgs(args: { providerIdentifier: string; name: string; toolName: string } | undefined, execNames: ReadonlySet<string>): "tool" | undefined {
  if (args?.providerIdentifier !== OCX_RESPONSES_TOOL_PROVIDER) return;
  const name = normalizeCursorWireName(args.toolName || args.name);
  if (name === DIRECT_WIRE || execNames.has(name)) return "tool";
}

function traceRelayItem(item: unknown): "tool" | "text" | undefined {
  if (typeof item !== "object" || item === null) return;
  const { type, namespace, name, content } = item as Record<string, unknown>;
  if (type === "function_call" || type === "custom_tool_call") {
    if (typeof name !== "string") return;
    const wireName = namespacedToolName(typeof namespace === "string" ? namespace : undefined, name);
    if (wireName === DIRECT_WIRE || (type === "custom_tool_call" && EXEC_WIRE_NAMES.has(wireName))) return "tool";
  }
  if (type === "message" && Array.isArray(content) && content.some(part =>
    part?.type === "output_text" && typeof part.text === "string" && part.text.length > 0)) return "text";
}

export function observeCursorTraceRelay(sink: CursorToolTraceSink, response: { output?: unknown; status?: unknown }): void {
  if (response.status === "failed") sink.relay("adapter_error");
  if (!Array.isArray(response.output)) return;
  for (const item of response.output) {
    const observed = traceRelayItem(item);
    if (observed) sink.relay(observed);
  }
}

/** Called only after emission; collect deltas and offered tools even if the turn later fails. */
export function observeCursorTraceSse(sink: CursorToolTraceSink, name: string, data: Record<string, unknown>): void {
  if (name === "response.output_text.delta" && typeof data.delta === "string" && data.delta.length > 0) sink.relay("text");
  if (name === "response.output_item.added" && traceRelayItem(data.item) === "tool") sink.relay("tool");
}
