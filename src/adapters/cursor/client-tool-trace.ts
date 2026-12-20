/**
 * Single-request metadata trace for Codex client tools on the Cursor adapter (#8866).
 *
 * Opt-in, process-local diagnostic trace armed for at most ONE turn (plus only that turn's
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

const TARGET_TOOL_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/;
const MAX_TRACE_ENTRIES = 8;
const ARMED_TTL_MS = 5 * 60_000;
const correlationSalt = randomBytes(16).toString("hex");

interface TraceState {
  epoch: number;
  armed: boolean;
  armedAt: number;
  targetTool?: string;
  boundConversationTag?: string;
  pendingToolCallTags: Set<string>;
  lastConsumedTags?: ReadonlySet<string>;
  nextStepOrdinal: number;
  inFlight: boolean;
}

let currentEpoch = 0;
let state: TraceState = {
  epoch: 0,
  armed: false,
  armedAt: 0,
  pendingToolCallTags: new Set(),
  nextStepOrdinal: 0,
  inFlight: false,
};
let nextSeq = 0;
let entries: CursorClientToolTraceEntry[] = [];

function correlationTag(value: string): string {
  return createHmac("sha256", correlationSalt).update(value).digest("hex").slice(0, 12);
}

function expireIfStale(now = Date.now()): void {
  if (state.armed && now - state.armedAt >= ARMED_TTL_MS) {
    state = {
      epoch: ++currentEpoch,
      armed: false,
      armedAt: 0,
      pendingToolCallTags: new Set(),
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
    epoch: ++currentEpoch,
    armed: true,
    armedAt: Date.now(),
    ...(targetTool ? { targetTool } : {}),
    pendingToolCallTags: new Set(),
    nextStepOrdinal: 0,
    inFlight: false,
  };
  return getCursorClientToolTraceView();
}

/** Disarm and flush retained entries (same clean-on-off privacy contract as inbound debug). */
export function disarmCursorClientToolTrace(): CursorClientToolTraceView {
  state = {
    epoch: ++currentEpoch,
    armed: false,
    armedAt: 0,
    pendingToolCallTags: new Set(),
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

/** Declared tools the target selects. A target spelled as an advertised wire name (for example
 * `ocx_client_read` for a bare `read`) applies only when no declared tool matches it by name.
 */
function declaredTargetTools(
  tools: readonly CursorDeclaredToolMeta[],
  targetTool: string,
): CursorDeclaredToolMeta[] {
  const byName = tools.filter(tool => matchesTargetToolIdentity(tool, targetTool));
  if (byName.length) return byName;
  return tools.filter(tool => matchesTargetToolIdentity({ ...tool, wireName: cursorToolWireName(tool, tools) }, targetTool));
}

/** Match the advertised wire name separately from the decoded client name.
 * A client tool can itself be called ocx_client_read. Its wire name then has two prefixes.
 */
function resolveObservedToolAliases(
  ingress: CursorClientToolTraceIngress | undefined,
  targetTool: string | undefined,
) {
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

function matchesObservedToolString(
  observedName: string,
  targetTool: string,
  aliases: ReturnType<typeof resolveObservedToolAliases>,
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
  // Compare dotted target against flattened `<namespace>__<name>`.
  const dottedCandidate = targetSemantic.replace(/\./g, "__");
  return semantic === dottedCandidate;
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
    if (tools.some(isFreeformExecMeta)) return "exec_only";
    return "absent";
  }
  if (tools.some(tool => !isFreeformExecMeta(tool))) return "direct";
  if (tools.some(isFreeformExecMeta)) return "exec_only";
  return "absent";
}

export function classifyWireStage(
  wireTools: readonly CursorWireToolMeta[] | undefined,
  targetTool?: string,
  ingress?: CursorClientToolTraceIngress,
): CursorClientToolWireStage {
  if (wireTools === undefined) return "unobserved";
  if (wireTools.length === 0) return "absent";
  if (targetTool) {
    // Same precedence as declaredTargetTools: when a declared tool has the target's name, only that
    // tool counts on the wire, so another tool's wire alias cannot stand in for it.
    const byName = ingress?.declaredTools.some(tool => matchesTargetToolIdentity(tool, targetTool)) === true;
    const matches = (tool: CursorWireToolMeta) => byName
      ? matchesTargetToolIdentity({ name: tool.name, ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}) }, targetTool)
      : matchesTargetToolIdentity(tool, targetTool);
    if (wireTools.some(matches)) return "direct";
    if (wireTools.some(isFreeformExecMeta)) return "exec_only";
    return "absent";
  }
  if (wireTools.some(tool => !isFreeformExecMeta(tool))) return "direct";
  if (wireTools.some(isFreeformExecMeta)) return "exec_only";
  return "absent";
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

  let reasonCode: CursorClientToolTraceReason;
  if (input.adapterErrorReason) {
    reasonCode = input.adapterErrorReason;
  } else if (input.localError) {
    reasonCode = "local_prepare_error";
  } else if (input.upstreamError) {
    reasonCode = "upstream_error";
  } else if (cursorWire === "exec_only" || (cursorWire === "unobserved" && declared === "exec_only")) {
    reasonCode = "exec_only_nested_unknown";
  } else if (declared === "absent") {
    reasonCode = "not_declared";
  } else if (input.ingress?.toolChoiceNone && cursorWire === "absent") {
    reasonCode = "tool_choice_none";
  } else if (declared !== "unobserved" && cursorWire === "absent") {
    reasonCode = "filtered_from_wire";
  } else if (relay === "tool") {
    reasonCode = "ok";
  } else if (hasTargetTool && !input.relayedTool && input.anyRelayedTool) {
    reasonCode = "other_tool_called";
  } else if (cursorReturn === "text" || (input.assistantText && !input.structuredTool)) {
    reasonCode = "assistant_text_without_structured_tool";
  } else if (declared === "unobserved" && cursorWire === "unobserved" && cursorReturn === "unobserved") {
    reasonCode = "unobserved";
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

function trailingToolResultCallIds(messages: readonly OcxMessage[] | undefined): string[] {
  if (!messages?.length) return [];
  const ids: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "toolResult") break;
    if (msg.toolCallId) ids.push(msg.toolCallId);
  }
  return ids;
}

function recordTraceEntry(entry: CursorClientToolTraceEntry): void {
  entries.push(entry);
  if (entries.length > MAX_TRACE_ENTRIES) {
    entries = entries.slice(-MAX_TRACE_ENTRIES);
  }
}

/**
 * Claim the currently armed single-turn trace if this Cursor request belongs to it.
 * - Idempotent when `request._clientToolTraceTurn` is already attached for the active epoch.
 * - Initial armed turn (no bound conversation yet): binds this conversation HMAC tag and step 1.
 * - Correlated continuation: only claims when trailing contiguous messages are `toolResult` rows
 *   on the SAME conversation HMAC tag whose `toolCallId` matches a call relayed by the traced turn.
 * - Unrelated user turns on the same conversation disarm the prior capture immediately; unrelated
 *   concurrent conversations never hijack a bound turn.
 */
export function claimCursorClientToolTraceTurn(request: {
  conversationId: string;
  rawMessages?: readonly OcxMessage[];
  _clientToolTraceIngress?: CursorClientToolTraceIngress;
  _clientToolTraceTurn?: ActiveCursorClientToolTraceTurn;
}): ActiveCursorClientToolTraceTurn | undefined {
  if (request._clientToolTraceTurn) return request._clientToolTraceTurn;
  expireIfStale();
  if (!state.armed || state.inFlight) return undefined;

  const convTag = correlationTag(request.conversationId);
  const trailingIds = trailingToolResultCallIds(request.rawMessages);

  if (state.boundConversationTag === undefined) {
    state.boundConversationTag = convTag;
    state.nextStepOrdinal = 1;
  } else if (state.boundConversationTag !== convTag) {
    return undefined;
  } else {
    const tags = trailingIds.map(correlationTag);
    const matchedTags = new Set(tags.filter(tag => state.pendingToolCallTags.has(tag)));
    if (matchedTags.size === 0) {
      // Replaying the last delivery must not cancel a newer pending result.
      if (tags.length && tags.every(tag => state.lastConsumedTags?.has(tag))) return undefined;
      // Same conversation started a fresh turn or submitted an unrelated tool result: disarm cleanly.
      state = {
        epoch: ++currentEpoch,
        armed: false,
        armedAt: 0,
        pendingToolCallTags: new Set(),
        nextStepOrdinal: 0,
        inFlight: false,
      };
      return undefined;
    }
    // A logical continuation consumes the call IDs its results answer; other outstanding
    // parallel calls stay eligible for their own continuations.
    state.lastConsumedTags = matchedTags;
    for (const tag of matchedTags) state.pendingToolCallTags.delete(tag);
    state.nextStepOrdinal += 1;
  }

  state.inFlight = true;
  const ownerEpoch = state.epoch;
  const stepOrdinal = state.nextStepOrdinal;
  const capturedTargetTool = state.targetTool;
  const capturedIngress = request._clientToolTraceIngress;
  const capturedTargetAliases = resolveObservedToolAliases(capturedIngress, capturedTargetTool);
  let adapterOwned = false;
  let finalized = false;

  // Attempt-level accumulators (reset cleanly on retry via beginAttempt).
  let upstreamOpened = false;
  let wireTools: readonly CursorWireToolMeta[] | undefined;
  let matchedStructuredTool = false;
  let assistantText = false;
  let upstreamError = false;
  let localError = false;
  let matchedRelayedTool = false;
  let anyRelayedTool = false;
  let transportText = false;
  let adapterRelayedText = false;
  let adapterErrorReason: "unadvertised_tool_rejected" | "adapter_tool_error" | undefined;
  const attemptToolCallTags = new Set<string>();

  const isOwnerValid = (): boolean => !finalized && state.epoch === ownerEpoch;
  const matchesTool = (toolName: string | undefined, fromWire: boolean): boolean => {
    if (!capturedTargetTool) return true;
    return toolName !== undefined && matchesObservedToolString(toolName, capturedTargetTool, capturedTargetAliases, fromWire);
  };

  const handle: ActiveCursorClientToolTraceTurn = {
    beginAttempt() {
      if (!isOwnerValid()) return;
      upstreamOpened = false;
      wireTools = undefined;
      matchedStructuredTool = false;
      assistantText = false;
      upstreamError = false;
      localError = false;
      matchedRelayedTool = false;
      anyRelayedTool = false;
      transportText = false;
      adapterRelayedText = false;
      adapterErrorReason = undefined;
      attemptToolCallTags.clear();
    },
    markAdapterOwned() {
      if (isOwnerValid()) adapterOwned = true;
    },
    isAdapterOwned() {
      return adapterOwned;
    },
    updateConversationId(conversationId: string) {
      if (!isOwnerValid()) return;
      state.boundConversationTag = correlationTag(conversationId);
    },
    markUpstreamOpened() {
      if (isOwnerValid()) upstreamOpened = true;
    },
    noteWireTools(tools) {
      if (isOwnerValid()) wireTools = tools;
    },
    noteStructuredTool(toolName?: string) {
      if (!isOwnerValid()) return;
      if (matchesTool(toolName, true)) matchedStructuredTool = true;
    },
    noteIncomingAssistantText() {
      if (isOwnerValid()) assistantText = true;
    },
    noteTransportText() {
      if (!isOwnerValid()) return;
      assistantText = true;
      transportText = true;
    },
    noteRelayedText() {
      if (!isOwnerValid()) return;
      assistantText = true;
      adapterRelayedText = true;
    },
    noteRelayedTool(toolName: string, callId?: string, viaTransport = false) {
      if (!isOwnerValid()) return;
      if (viaTransport && adapterOwned) {
        // Wait for adapter delivery after guards; structured presence is only recorded by the
        // frame observer via noteStructuredTool(), never inferred from a relayed call.
        return;
      }
      anyRelayedTool = true;
      if (callId) attemptToolCallTags.add(correlationTag(callId));
      if (matchesTool(toolName, false)) matchedRelayedTool = true;
    },
    noteAdapterError(reason) {
      if (!isOwnerValid()) return;
      adapterErrorReason ??= reason;
    },
    noteThrownError() {
      if (!isOwnerValid()) return;
      if (upstreamOpened) upstreamError = true;
      else localError = true;
    },
    finalize() {
      if (finalized) return undefined;
      finalized = true;
      const now = Date.now();
      expireIfStale(now);
      // Ignore late completion after expiry, reset or replacement.
      if (state.epoch !== ownerEpoch) return undefined;

      state.inFlight = false;
      const continuesTurn = anyRelayedTool && !upstreamError && !localError && !adapterErrorReason;
      const autoDisarmed = !continuesTurn;

      if (autoDisarmed) {
        state = {
          epoch: ++currentEpoch,
          armed: false,
          armedAt: 0,
          pendingToolCallTags: new Set(),
          nextStepOrdinal: 0,
          inFlight: false,
        };
      } else {
        state.armedAt = now;
        for (const tag of attemptToolCallTags) {
          state.pendingToolCallTags.add(tag);
        }
      }

      const relayedText = adapterOwned ? adapterRelayedText : transportText;
      const entry = evaluateCursorClientToolTraceStep({
        targetTool: capturedTargetTool,
        ingress: capturedIngress,
        wireTools,
        structuredTool: matchedStructuredTool,
        assistantText,
        upstreamError,
        localError,
        relayedTool: matchedRelayedTool,
        anyRelayedTool,
        relayedText,
        adapterErrorReason,
        stepOrdinal,
        autoDisarmed,
        seq: ++nextSeq,
        at: now,
      });
      recordTraceEntry(entry);
      return entry;
    },
  };

  return handle;
}

/**
 * Project the filtered visible Cursor tools into wire trace metadata when the single-turn
 * client-tool trace is armed or attached to an active turn.
 */
export function collectCursorWireToolsForTrace(
  visibleTools: readonly OcxTool[] | undefined,
  toolChoice: OcxRequestOptions["toolChoice"] | undefined,
  hasTurnTrace: boolean,
): readonly CursorWireToolMeta[] | undefined {
  if (!hasTurnTrace && !isCursorClientToolTraceArmed()) return undefined;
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
