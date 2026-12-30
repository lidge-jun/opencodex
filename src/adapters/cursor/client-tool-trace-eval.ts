/** Pure classification and wire-metadata projection for Cursor client-tool tracing. */
import { dottedToolName, namespacedToolName, type OcxRequestOptions, type OcxTool } from "../../types";
import {
  clientSemanticToolNameFromCursorWire,
  cursorToolAllowedByChoice,
  cursorToolWireName,
  isCursorCodeModeExecTool,
  normalizeCursorWireName,
} from "./tool-naming";

export type CursorClientToolDeclaredStage = "direct" | "exec_only" | "absent" | "unobserved";
export type CursorClientToolWireStage = "direct" | "exec_only" | "absent" | "unobserved";
export type CursorClientToolReturnStage = "tool" | "text" | "tool_and_text" | "upstream_error" | "unobserved";
export type CursorClientToolRelayStage = "tool" | "text" | "adapter_error" | "none";
export type CursorNestedToolAvailability = "known" | "unknown_without_host_evidence" | "not_applicable";
export type CursorClientToolTraceReason =
  | "ok"
  | "other_tool_called"
  | "tool_choice_none"
  | "filtered_from_wire"
  | "exec_only_nested_unknown"
  | "assistant_text_without_structured_tool"
  | "unadvertised_tool_rejected"
  | "adapter_tool_error"
  | "local_prepare_error"
  | "upstream_error"
  | "not_declared"
  | "unobserved";

export interface CursorDeclaredToolMeta {
  name: string;
  namespace?: string;
  freeform?: boolean;
}

export interface CursorWireToolMeta {
  wireName: string;
  name: string;
  namespace?: string;
  freeform?: boolean;
}

export interface CursorClientToolTraceIngress {
  declaredTools: readonly CursorDeclaredToolMeta[];
  toolChoiceNone: boolean;
}

export interface CursorClientToolTraceEntry {
  seq: number;
  at: number;
  stepOrdinal: number;
  hasTargetTool: boolean;
  declared: CursorClientToolDeclaredStage;
  cursorWire: CursorClientToolWireStage;
  cursorReturn: CursorClientToolReturnStage;
  relay: CursorClientToolRelayStage;
  nestedToolAvailability: CursorNestedToolAvailability;
  observedFrames: {
    structuredTool: boolean;
    assistantText: boolean;
    upstreamError: boolean;
  };
  reasonCode: CursorClientToolTraceReason;
  autoDisarmed: boolean;
}

export interface CursorClientToolTraceView {
  armed: boolean;
  hasTargetTool: boolean;
  entries: CursorClientToolTraceEntry[];
}

export interface CursorClientToolTraceEvaluateInput {
  targetTool?: string;
  ingress?: CursorClientToolTraceIngress;
  wireTools?: readonly CursorWireToolMeta[];
  structuredTool: boolean;
  assistantText: boolean;
  upstreamError: boolean;
  localError?: boolean;
  relayedTool: boolean;
  anyRelayedTool?: boolean;
  relayedText: boolean;
  adapterErrorReason?: "unadvertised_tool_rejected" | "adapter_tool_error";
  stepOrdinal?: number;
  autoDisarmed?: boolean;
  seq?: number;
  at?: number;
}

export interface ActiveCursorClientToolTraceTurn {
  beginAttempt: () => void;
  markAdapterOwned: () => void;
  isAdapterOwned: () => boolean;
  updateConversationId: (conversationId: string) => void;
  markUpstreamOpened: () => void;
  noteWireTools: (wireTools: readonly CursorWireToolMeta[] | undefined) => void;
  noteStructuredTool: (toolName?: string) => void;
  noteIncomingAssistantText: () => void;
  noteTransportText: () => void;
  noteRelayedText: () => void;
  noteRelayedTool: (toolName: string, callId?: string, viaTransport?: boolean) => void;
  noteAdapterError: (reason: "unadvertised_tool_rejected" | "adapter_tool_error") => void;
  noteThrownError: () => void;
  finalize: () => CursorClientToolTraceEntry | undefined;
}

export interface ObservedToolAliases {
  client: Set<string>;
  wire: Set<string>;
}

export function snapshotCursorClientToolIngress(
  tools: readonly Pick<OcxTool, "name" | "namespace" | "freeform">[] | undefined,
  toolChoice: OcxRequestOptions["toolChoice"] | undefined,
): CursorClientToolTraceIngress {
  return {
    declaredTools: (tools ?? []).map(tool => ({
      name: tool.name,
      ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}),
      ...(tool.freeform !== undefined ? { freeform: tool.freeform } : {}),
    })),
    toolChoiceNone: toolChoice === "none",
  };
}

function isFreeformExecMeta(tool: Pick<CursorDeclaredToolMeta, "name" | "namespace" | "freeform">): boolean {
  return isCursorCodeModeExecTool(tool) || (tool.freeform === true && tool.name === "functions.exec");
}

function matchesTargetToolIdentity(
  tool: Pick<CursorDeclaredToolMeta, "name" | "namespace"> & { wireName?: string },
  targetTool: string,
): boolean {
  const qualified = namespacedToolName(tool.namespace, tool.name);
  const dotted = dottedToolName(tool.namespace, tool.name);
  const fnQualified = tool.namespace ? undefined : `functions.${tool.name}`;
  if (
    tool.name === targetTool
    || qualified === targetTool
    || dotted === targetTool
    || fnQualified === targetTool
  ) {
    return true;
  }
  if (!tool.wireName) return false;
  const normalized = normalizeCursorWireName(tool.wireName);
  const semantic = clientSemanticToolNameFromCursorWire(normalized);
  return tool.wireName === targetTool || normalized === targetTool || semantic === targetTool;
}

function declaredTargetTools(
  tools: readonly CursorDeclaredToolMeta[],
  targetTool: string,
): CursorDeclaredToolMeta[] {
  const byName = tools.filter(tool => matchesTargetToolIdentity(tool, targetTool));
  if (byName.length) return byName;
  return tools.filter(tool => matchesTargetToolIdentity({ ...tool, wireName: cursorToolWireName(tool, tools) }, targetTool));
}

export function resolveObservedToolAliases(
  ingress: CursorClientToolTraceIngress | undefined,
  targetTool: string | undefined,
): ObservedToolAliases | undefined {
  if (!targetTool || !ingress) return undefined;
  const client = new Set<string>();
  const wire = new Set<string>();
  for (const tool of declaredTargetTools(ingress.declaredTools, targetTool)) {
    client.add(namespacedToolName(tool.namespace, tool.name));
    client.add(dottedToolName(tool.namespace, tool.name));
    if (!tool.namespace) client.add(`functions.${tool.name}`);
    wire.add(cursorToolWireName(tool, ingress.declaredTools));
  }
  return wire.size ? { client, wire } : undefined;
}

export function matchesObservedToolString(
  observedName: string,
  targetTool: string,
  aliases: ObservedToolAliases | undefined,
  fromWire: boolean,
): boolean {
  if (!fromWire) return aliases ? aliases.client.has(observedName) : observedName === targetTool;
  const normalized = normalizeCursorWireName(observedName);
  const semantic = clientSemanticToolNameFromCursorWire(normalized);
  if (aliases) return aliases.wire.has(normalized) || (semantic === normalized && aliases.client.has(normalized));
  const targetNormalized = normalizeCursorWireName(targetTool);
  const targetSemantic = clientSemanticToolNameFromCursorWire(targetNormalized);
  if (
    observedName === targetTool
    || normalized === targetNormalized
    || semantic === targetSemantic
    || semantic.endsWith(`__${targetSemantic}`)
    || semantic.endsWith(`.${targetSemantic}`)
  ) {
    return true;
  }
  return semantic === targetSemantic.replace(/\./g, "__");
}

export function classifyDeclaredStage(
  ingress: CursorClientToolTraceIngress | undefined,
  targetTool?: string,
): CursorClientToolDeclaredStage {
  if (ingress === undefined) return "unobserved";
  const tools = ingress.declaredTools;
  if (tools.length === 0) return "absent";
  if (targetTool) {
    if (declaredTargetTools(tools, targetTool).length) return "direct";
    return tools.some(isFreeformExecMeta) ? "exec_only" : "absent";
  }
  if (tools.some(tool => !isFreeformExecMeta(tool))) return "direct";
  return tools.some(isFreeformExecMeta) ? "exec_only" : "absent";
}

export function classifyWireStage(
  wireTools: readonly CursorWireToolMeta[] | undefined,
  targetTool?: string,
  ingress?: CursorClientToolTraceIngress,
): CursorClientToolWireStage {
  if (wireTools === undefined) return "unobserved";
  if (wireTools.length === 0) return "absent";
  if (targetTool) {
    const byName = ingress?.declaredTools.some(tool => matchesTargetToolIdentity(tool, targetTool)) === true;
    const matches = (tool: CursorWireToolMeta) => byName
      ? matchesTargetToolIdentity({ name: tool.name, ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}) }, targetTool)
      : matchesTargetToolIdentity(tool, targetTool);
    if (wireTools.some(matches)) return "direct";
    return wireTools.some(isFreeformExecMeta) ? "exec_only" : "absent";
  }
  if (wireTools.some(tool => !isFreeformExecMeta(tool))) return "direct";
  return wireTools.some(isFreeformExecMeta) ? "exec_only" : "absent";
}

function classifyReasonCode(
  input: CursorClientToolTraceEvaluateInput,
  declared: CursorClientToolDeclaredStage,
  cursorWire: CursorClientToolWireStage,
  cursorReturn: CursorClientToolReturnStage,
  relay: CursorClientToolRelayStage,
  hasTargetTool: boolean,
): CursorClientToolTraceReason {
  if (input.adapterErrorReason) return input.adapterErrorReason;
  if (input.localError) return "local_prepare_error";
  if (input.upstreamError) return "upstream_error";
  if (cursorWire === "exec_only" || (cursorWire === "unobserved" && declared === "exec_only")) {
    return "exec_only_nested_unknown";
  }
  if (declared === "absent") return "not_declared";
  if (input.ingress?.toolChoiceNone && cursorWire === "absent") return "tool_choice_none";
  if (declared !== "unobserved" && cursorWire === "absent") return "filtered_from_wire";
  if (relay === "tool") return "ok";
  if (hasTargetTool && !input.relayedTool && input.anyRelayedTool) return "other_tool_called";
  if (cursorReturn === "text" || (input.assistantText && !input.structuredTool)) {
    return "assistant_text_without_structured_tool";
  }
  if (cursorWire === "unobserved" && cursorReturn === "unobserved") return "unobserved";
  return "ok";
}

export function evaluateCursorClientToolTraceStep(
  input: CursorClientToolTraceEvaluateInput,
): CursorClientToolTraceEntry {
  const declared = classifyDeclaredStage(input.ingress, input.targetTool);
  const cursorWire = classifyWireStage(input.wireTools, input.targetTool, input.ingress);
  const hasTargetTool = input.targetTool !== undefined;

  let cursorReturn: CursorClientToolReturnStage = "unobserved";
  if (input.structuredTool && input.assistantText) cursorReturn = "tool_and_text";
  else if (input.structuredTool) cursorReturn = "tool";
  else if (input.assistantText) cursorReturn = "text";
  else if (input.upstreamError) cursorReturn = "upstream_error";

  let relay: CursorClientToolRelayStage = "none";
  if (input.adapterErrorReason || input.localError) relay = "adapter_error";
  else if (input.relayedTool) relay = "tool";
  else if (input.relayedText) relay = "text";

  const nestedToolAvailability: CursorNestedToolAvailability =
    declared === "exec_only" || cursorWire === "exec_only"
      ? "unknown_without_host_evidence"
      : hasTargetTool && (declared === "direct" || cursorWire === "direct")
        ? "known"
        : "not_applicable";

  return {
    seq: input.seq ?? 0,
    at: input.at ?? Date.now(),
    stepOrdinal: input.stepOrdinal ?? 1,
    hasTargetTool,
    declared,
    cursorWire,
    cursorReturn,
    relay,
    nestedToolAvailability,
    observedFrames: {
      structuredTool: input.structuredTool,
      assistantText: input.assistantText,
      upstreamError: input.upstreamError,
    },
    reasonCode: classifyReasonCode(input, declared, cursorWire, cursorReturn, relay, hasTargetTool),
    autoDisarmed: input.autoDisarmed ?? false,
  };
}

export function projectCursorWireToolsForTrace(
  visibleTools: readonly OcxTool[] | undefined,
  toolChoice: OcxRequestOptions["toolChoice"] | undefined,
): readonly CursorWireToolMeta[] {
  const catalog = visibleTools ?? [];
  return catalog
    .filter(tool => cursorToolAllowedByChoice(tool, toolChoice, catalog))
    .map(tool => ({
      wireName: cursorToolWireName(tool, catalog),
      name: tool.name,
      ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}),
      ...(tool.freeform !== undefined ? { freeform: tool.freeform } : {}),
    }));
}
