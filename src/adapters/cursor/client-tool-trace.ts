/**
 * Single-request metadata trace for Codex client tools on the Cursor adapter (#8866).
 *
 * Opt-in, local-only diagnostic trace armed for at most ONE turn (plus only that turn's
 * correlated tool-result continuations), then automatically disarmed. Captures stage
 * classifications only (ingress declaration, Cursor wire registration, upstream return
 * frames, and downstream Responses relay) without prompts, arguments, tool outputs,
 * schemas, raw wire frames, headers, credentials, or account/conversation identifiers.
 */
import { createHmac, randomBytes } from "node:crypto";
import { dottedToolName, namespacedToolName, type OcxMessage, type OcxRequestOptions, type OcxTool } from "../../types";
import {
  clientSemanticToolNameFromCursorWire,
  CODEX_UNIFIED_EXEC_TOOL,
  isCursorCodeModeExecTool,
  normalizeCursorWireName,
} from "./tool-naming";

export type CursorClientToolDeclaredStage = "direct" | "exec_only" | "absent";
export type CursorClientToolWireStage = "direct" | "exec_only" | "absent" | "unobserved";
export type CursorClientToolReturnStage = "tool" | "text" | "tool_and_text" | "upstream_error" | "unobserved";
export type CursorClientToolRelayStage = "tool" | "text" | "adapter_error" | "none";
export type CursorNestedToolAvailability = "known" | "unknown_without_host_evidence" | "not_applicable";
export type CursorClientToolTraceReason =
  | "ok"
  | "tool_choice_none"
  | "filtered_from_wire"
  | "exec_only_nested_unknown"
  | "assistant_text_without_structured_tool"
  | "unadvertised_tool_rejected"
  | "adapter_tool_error"
  | "upstream_error"
  | "not_declared"
  | "unobserved";

export interface CursorDeclaredToolMeta {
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
  wireToolNames?: readonly string[];
  structuredTool: boolean;
  assistantText: boolean;
  upstreamError: boolean;
  relayedTool: boolean;
  relayedText: boolean;
  adapterErrorReason?: "unadvertised_tool_rejected" | "adapter_tool_error";
  stepOrdinal?: number;
  autoDisarmed?: boolean;
  seq?: number;
  at?: number;
}

export interface ActiveCursorClientToolTraceTurn {
  finalize: (outcome: {
    wireToolNames?: readonly string[];
    structuredTool: boolean;
    assistantText: boolean;
    upstreamError: boolean;
    relayedTool: boolean;
    relayedText: boolean;
    adapterErrorReason?: "unadvertised_tool_rejected" | "adapter_tool_error";
  }) => CursorClientToolTraceEntry | undefined;
}

const TARGET_TOOL_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/;
const MAX_TRACE_ENTRIES = 8;
const ARMED_TTL_MS = 5 * 60_000;
const correlationSalt = randomBytes(16).toString("hex");

interface TraceState {
  armed: boolean;
  armedAt: number;
  targetTool?: string;
  boundConversationTag?: string;
  nextStepOrdinal: number;
  inFlight: boolean;
}

let state: TraceState = {
  armed: false,
  armedAt: 0,
  nextStepOrdinal: 0,
  inFlight: false,
};
let nextSeq = 0;
let entries: CursorClientToolTraceEntry[] = [];

function correlationTag(conversationId: string): string {
  return createHmac("sha256", correlationSalt).update(conversationId).digest("hex").slice(0, 12);
}

function expireIfStale(now = Date.now()): void {
  if (state.armed && now - state.armedAt > ARMED_TTL_MS) {
    state = {
      armed: false,
      armedAt: 0,
      nextStepOrdinal: 0,
      inFlight: false,
    };
  }
}

export function isValidCursorClientToolTraceTarget(value: string): boolean {
  const trimmed = value.trim();
  return TARGET_TOOL_PATTERN.test(trimmed);
}

export function isCursorClientToolTraceArmed(): boolean {
  expireIfStale();
  return state.armed;
}

export function armCursorClientToolTrace(options?: { targetTool?: string }): CursorClientToolTraceView {
  let targetTool: string | undefined;
  if (options?.targetTool !== undefined) {
    const trimmed = options.targetTool.trim();
    if (!isValidCursorClientToolTraceTarget(trimmed)) {
      throw new Error("Invalid cursorClientToolTrace targetTool");
    }
    targetTool = trimmed;
  }
  entries = [];
  state = {
    armed: true,
    armedAt: Date.now(),
    ...(targetTool ? { targetTool } : {}),
    nextStepOrdinal: 0,
    inFlight: false,
  };
  return getCursorClientToolTraceView();
}

/** Disarm and flush retained entries (same clean-on-off privacy contract as inbound debug). */
export function disarmCursorClientToolTrace(): CursorClientToolTraceView {
  state = {
    armed: false,
    armedAt: 0,
    nextStepOrdinal: 0,
    inFlight: false,
  };
  entries = [];
  return getCursorClientToolTraceView();
}

export function resetCursorClientToolTraceForTests(): void {
  disarmCursorClientToolTrace();
  nextSeq = 0;
}

export function getCursorClientToolTraceView(): CursorClientToolTraceView {
  expireIfStale();
  return {
    armed: state.armed,
    hasTargetTool: state.targetTool !== undefined,
    entries: entries.map(entry => ({
      ...entry,
      observedFrames: { ...entry.observedFrames },
    })),
  };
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

function isFreeformExecMeta(tool: CursorDeclaredToolMeta): boolean {
  return isCursorCodeModeExecTool(tool) || (tool.freeform === true && tool.name === "functions.exec");
}

function matchesTargetToolName(tool: CursorDeclaredToolMeta, targetTool: string): boolean {
  const qualified = namespacedToolName(tool.namespace, tool.name);
  const dotted = dottedToolName(tool.namespace, tool.name);
  const fnQualified = tool.namespace ? undefined : `functions.${tool.name}`;
  return tool.name === targetTool
    || qualified === targetTool
    || dotted === targetTool
    || fnQualified === targetTool;
}

function isWireExecName(wireName: string): boolean {
  const semantic = clientSemanticToolNameFromCursorWire(normalizeCursorWireName(wireName));
  return semantic === CODEX_UNIFIED_EXEC_TOOL || semantic === "functions.exec";
}

function matchesWireTarget(wireName: string, targetTool: string): boolean {
  const normalized = normalizeCursorWireName(wireName);
  const semantic = clientSemanticToolNameFromCursorWire(normalized);
  return wireName === targetTool
    || normalized === targetTool
    || semantic === targetTool
    || semantic.endsWith(`__${targetTool}`)
    || semantic.endsWith(`.${targetTool}`);
}

export function classifyDeclaredStage(
  ingress: CursorClientToolTraceIngress | undefined,
  targetTool?: string,
): CursorClientToolDeclaredStage {
  const tools = ingress?.declaredTools ?? [];
  if (tools.length === 0) return "absent";
  if (targetTool) {
    if (tools.some(tool => matchesTargetToolName(tool, targetTool))) return "direct";
    if (tools.some(isFreeformExecMeta)) return "exec_only";
    return "absent";
  }
  if (tools.some(tool => !isFreeformExecMeta(tool))) return "direct";
  if (tools.some(isFreeformExecMeta)) return "exec_only";
  return "absent";
}

export function classifyWireStage(
  wireToolNames: readonly string[] | undefined,
  targetTool?: string,
): CursorClientToolWireStage {
  if (wireToolNames === undefined) return "unobserved";
  if (wireToolNames.length === 0) return "absent";
  if (targetTool) {
    if (wireToolNames.some(name => matchesWireTarget(name, targetTool))) return "direct";
    if (wireToolNames.some(isWireExecName)) return "exec_only";
    return "absent";
  }
  if (wireToolNames.some(name => !isWireExecName(name))) return "direct";
  if (wireToolNames.some(isWireExecName)) return "exec_only";
  return "absent";
}

export function evaluateCursorClientToolTraceStep(
  input: CursorClientToolTraceEvaluateInput,
): CursorClientToolTraceEntry {
  const declared = classifyDeclaredStage(input.ingress, input.targetTool);
  const cursorWire = classifyWireStage(input.wireToolNames, input.targetTool);
  const hasTargetTool = input.targetTool !== undefined;

  let cursorReturn: CursorClientToolReturnStage = "unobserved";
  if (input.structuredTool && input.assistantText) cursorReturn = "tool_and_text";
  else if (input.structuredTool) cursorReturn = "tool";
  else if (input.assistantText) cursorReturn = "text";
  else if (input.upstreamError) cursorReturn = "upstream_error";

  let relay: CursorClientToolRelayStage = "none";
  if (input.adapterErrorReason) relay = "adapter_error";
  else if (input.relayedTool) relay = "tool";
  else if (input.relayedText) relay = "text";

  const nestedToolAvailability: CursorNestedToolAvailability =
    declared === "exec_only" || cursorWire === "exec_only"
      ? "unknown_without_host_evidence"
      : hasTargetTool && (declared === "direct" || cursorWire === "direct")
        ? "known"
        : "not_applicable";

  let reasonCode: CursorClientToolTraceReason;
  if (input.adapterErrorReason) {
    reasonCode = input.adapterErrorReason;
  } else if (input.upstreamError) {
    reasonCode = "upstream_error";
  } else if (cursorWire === "exec_only" || (cursorWire === "unobserved" && declared === "exec_only")) {
    reasonCode = "exec_only_nested_unknown";
  } else if (declared === "absent") {
    reasonCode = "not_declared";
  } else if (input.ingress?.toolChoiceNone && cursorWire === "absent") {
    reasonCode = "tool_choice_none";
  } else if (cursorWire === "absent") {
    reasonCode = "filtered_from_wire";
  } else if (relay === "tool") {
    reasonCode = "ok";
  } else if (cursorReturn === "text" || (input.assistantText && !input.structuredTool)) {
    reasonCode = "assistant_text_without_structured_tool";
  } else if (cursorWire === "unobserved" && cursorReturn === "unobserved") {
    reasonCode = "unobserved";
  } else {
    reasonCode = "ok";
  }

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
    reasonCode,
    autoDisarmed: input.autoDisarmed ?? false,
  };
}

function recordTraceEntry(entry: CursorClientToolTraceEntry): void {
  entries.push(entry);
  if (entries.length > MAX_TRACE_ENTRIES) {
    entries = entries.slice(-MAX_TRACE_ENTRIES);
  }
}

/**
 * Claim the currently armed single-turn trace if this Cursor request belongs to it.
 * - Initial armed turn (no bound conversation yet): binds this conversation HMAC tag and step 1.
 * - Correlated continuation: only claims when trailing message is a `toolResult` on the SAME
 *   conversation HMAC tag after a previous step yielded a client tool call (`relay === "tool"`).
 * - Unrelated concurrent/subsequent conversations never hijack a bound turn, and any terminal or
 *   non-tool step automatically disarms the trace.
 */
export function claimCursorClientToolTraceTurn(request: {
  conversationId: string;
  rawMessages?: readonly OcxMessage[];
  _clientToolTraceIngress?: CursorClientToolTraceIngress;
}): ActiveCursorClientToolTraceTurn | undefined {
  expireIfStale();
  if (!state.armed || state.inFlight) return undefined;

  const convTag = correlationTag(request.conversationId);
  const isToolContinuation = request.rawMessages?.at(-1)?.role === "toolResult";

  if (state.boundConversationTag === undefined) {
    state.boundConversationTag = convTag;
    state.nextStepOrdinal = 1;
  } else if (state.boundConversationTag !== convTag || !isToolContinuation) {
    return undefined;
  } else {
    state.nextStepOrdinal += 1;
  }

  state.inFlight = true;
  const stepOrdinal = state.nextStepOrdinal;
  const capturedTargetTool = state.targetTool;
  const capturedIngress = request._clientToolTraceIngress;
  let finalized = false;

  return {
    finalize(outcome) {
      if (finalized) return undefined;
      finalized = true;
      state.inFlight = false;

      const continuesTurn = outcome.relayedTool && !outcome.upstreamError && !outcome.adapterErrorReason;
      const autoDisarmed = !continuesTurn;
      if (autoDisarmed) {
        state = {
          armed: false,
          armedAt: 0,
          nextStepOrdinal: 0,
          inFlight: false,
        };
      } else {
        state.armedAt = Date.now();
      }

      const entry = evaluateCursorClientToolTraceStep({
        targetTool: capturedTargetTool,
        ingress: capturedIngress,
        wireToolNames: outcome.wireToolNames,
        structuredTool: outcome.structuredTool,
        assistantText: outcome.assistantText,
        upstreamError: outcome.upstreamError,
        relayedTool: outcome.relayedTool,
        relayedText: outcome.relayedText,
        adapterErrorReason: outcome.adapterErrorReason,
        stepOrdinal,
        autoDisarmed,
        seq: ++nextSeq,
        at: Date.now(),
      });
      recordTraceEntry(entry);
      return entry;
    },
  };
}
