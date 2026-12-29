/** Single-request metadata trace for Codex client tools on the Cursor adapter. */
import { createHmac, randomBytes } from "node:crypto";
import type { OcxMessage, OcxRequestOptions, OcxTool } from "../../types";
import {
  evaluateCursorClientToolTraceStep, matchesObservedToolString, projectCursorWireToolsForTrace,
  resolveObservedToolAliases, type ActiveCursorClientToolTraceTurn, type CursorClientToolTraceEntry,
  type CursorClientToolTraceIngress, type CursorClientToolTraceView, type CursorWireToolMeta,
  type ObservedToolAliases,
} from "./client-tool-trace-eval";

export {
  classifyDeclaredStage, classifyWireStage, evaluateCursorClientToolTraceStep, snapshotCursorClientToolIngress,
  type ActiveCursorClientToolTraceTurn, type CursorClientToolDeclaredStage, type CursorClientToolRelayStage,
  type CursorClientToolReturnStage, type CursorClientToolTraceEntry, type CursorClientToolTraceEvaluateInput,
  type CursorClientToolTraceIngress, type CursorClientToolTraceReason, type CursorClientToolTraceView,
  type CursorClientToolWireStage, type CursorDeclaredToolMeta, type CursorNestedToolAvailability,
  type CursorWireToolMeta,
} from "./client-tool-trace-eval";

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

const emptyTraceState = (epoch: number): TraceState => ({
  epoch, armed: false, armedAt: 0, pendingToolCallTags: new Set(), nextStepOrdinal: 0, inFlight: false,
});

let currentEpoch = 0;
let state: TraceState = emptyTraceState(0);
let nextSeq = 0;
let entries: CursorClientToolTraceEntry[] = [];

const correlationTag = (value: string): string =>
  createHmac("sha256", correlationSalt).update(value).digest("hex").slice(0, 12);

const resetArmedState = (): void => { state = emptyTraceState(++currentEpoch); };

function expireIfStale(now = Date.now()): void {
  if (state.armed && now - state.armedAt >= ARMED_TTL_MS) resetArmedState();
}

export function isValidCursorClientToolTraceTarget(value: string): boolean {
  return TARGET_TOOL_PATTERN.test(value.trim());
}

export function isCursorClientToolTraceArmed(): boolean {
  expireIfStale();
  return state.armed;
}

export function armCursorClientToolTrace(options?: { targetTool?: string }): CursorClientToolTraceView {
  let targetTool: string | undefined;
  if (options?.targetTool !== undefined) {
    const trimmed = options.targetTool.trim();
    if (!isValidCursorClientToolTraceTarget(trimmed)) throw new Error("Invalid cursorClientToolTrace targetTool");
    targetTool = trimmed;
  }
  entries = [];
  state = { ...emptyTraceState(++currentEpoch), armed: true, armedAt: Date.now(), ...(targetTool ? { targetTool } : {}) };
  return getCursorClientToolTraceView();
}

export function disarmCursorClientToolTrace(): CursorClientToolTraceView {
  resetArmedState();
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
    entries: entries.map(entry => ({ ...entry, observedFrames: { ...entry.observedFrames } })),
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
  if (entries.length > MAX_TRACE_ENTRIES) entries = entries.slice(-MAX_TRACE_ENTRIES);
}

function bindOrAdvanceTraceTurn(conversationId: string, rawMessages: readonly OcxMessage[] | undefined): boolean {
  const convTag = correlationTag(conversationId);
  if (state.boundConversationTag === undefined) {
    state.boundConversationTag = convTag;
    state.nextStepOrdinal = 1;
    return true;
  }
  if (state.boundConversationTag !== convTag) return false;
  const tags = trailingToolResultCallIds(rawMessages).map(correlationTag);
  const matchedTags = new Set(tags.filter(tag => state.pendingToolCallTags.has(tag)));
  if (matchedTags.size === 0) {
    if (tags.length && tags.every(tag => state.lastConsumedTags?.has(tag))) return false;
    resetArmedState();
    return false;
  }
  state.lastConsumedTags = matchedTags;
  for (const tag of matchedTags) state.pendingToolCallTags.delete(tag);
  state.nextStepOrdinal += 1;
  return true;
}

class ActiveTraceTurnSession implements ActiveCursorClientToolTraceTurn {
  private readonly aliases: ObservedToolAliases | undefined;
  private adapterOwned = false;
  private finalized = false;
  private upstreamOpened = false;
  private wireTools: readonly CursorWireToolMeta[] | undefined;
  private matchedStructuredTool = false;
  private assistantText = false;
  private upstreamError = false;
  private localError = false;
  private matchedRelayedTool = false;
  private anyRelayedTool = false;
  private transportText = false;
  private adapterRelayedText = false;
  private adapterErrorReason: "unadvertised_tool_rejected" | "adapter_tool_error" | undefined;
  private readonly attemptToolCallTags = new Set<string>();

  constructor(
    private readonly ownerEpoch: number,
    private readonly stepOrdinal: number,
    private readonly targetTool: string | undefined,
    private readonly ingress: CursorClientToolTraceIngress | undefined,
  ) {
    this.aliases = resolveObservedToolAliases(ingress, targetTool);
  }

  private isValid(): boolean { return !this.finalized && state.epoch === this.ownerEpoch; }

  private matchesTool(toolName: string | undefined, fromWire: boolean): boolean {
    if (!this.targetTool) return true;
    return toolName !== undefined && matchesObservedToolString(toolName, this.targetTool, this.aliases, fromWire);
  }

  beginAttempt(): void {
    if (!this.isValid()) return;
    this.upstreamOpened = false;
    this.wireTools = undefined;
    this.matchedStructuredTool = false;
    this.assistantText = false;
    this.upstreamError = false;
    this.localError = false;
    this.matchedRelayedTool = false;
    this.anyRelayedTool = false;
    this.transportText = false;
    this.adapterRelayedText = false;
    this.adapterErrorReason = undefined;
    this.attemptToolCallTags.clear();
  }

  markAdapterOwned(): void { if (this.isValid()) this.adapterOwned = true; }
  isAdapterOwned(): boolean { return this.adapterOwned; }
  updateConversationId(conversationId: string): void {
    if (this.isValid()) state.boundConversationTag = correlationTag(conversationId);
  }
  markUpstreamOpened(): void { if (this.isValid()) this.upstreamOpened = true; }
  noteWireTools(tools: readonly CursorWireToolMeta[] | undefined): void { if (this.isValid()) this.wireTools = tools; }
  noteStructuredTool(toolName?: string): void {
    if (this.isValid() && this.matchesTool(toolName, true)) this.matchedStructuredTool = true;
  }
  noteIncomingAssistantText(): void { if (this.isValid()) this.assistantText = true; }
  noteTransportText(): void { if (this.isValid()) { this.assistantText = true; this.transportText = true; } }
  noteRelayedText(): void { if (this.isValid()) { this.assistantText = true; this.adapterRelayedText = true; } }
  noteRelayedTool(toolName: string, callId?: string, viaTransport = false): void {
    if (!this.isValid() || (viaTransport && this.adapterOwned)) return;
    this.anyRelayedTool = true;
    if (callId) this.attemptToolCallTags.add(correlationTag(callId));
    if (this.matchesTool(toolName, false)) this.matchedRelayedTool = true;
  }
  noteAdapterError(reason: "unadvertised_tool_rejected" | "adapter_tool_error"): void {
    if (this.isValid()) this.adapterErrorReason ??= reason;
  }
  noteThrownError(): void {
    if (!this.isValid()) return;
    if (this.upstreamOpened) this.upstreamError = true;
    else this.localError = true;
  }

  finalize(): CursorClientToolTraceEntry | undefined {
    if (this.finalized) return undefined;
    this.finalized = true;
    const now = Date.now();
    expireIfStale(now);
    if (state.epoch !== this.ownerEpoch) return undefined;
    state.inFlight = false;
    const continuesTurn = this.anyRelayedTool && !this.upstreamError && !this.localError && !this.adapterErrorReason;
    const autoDisarmed = !continuesTurn;
    if (autoDisarmed) {
      resetArmedState();
    } else {
      state.armedAt = now;
      for (const tag of this.attemptToolCallTags) state.pendingToolCallTags.add(tag);
    }
    const entry = evaluateCursorClientToolTraceStep({
      targetTool: this.targetTool, ingress: this.ingress, wireTools: this.wireTools,
      structuredTool: this.matchedStructuredTool, assistantText: this.assistantText,
      upstreamError: this.upstreamError, localError: this.localError,
      relayedTool: this.matchedRelayedTool, anyRelayedTool: this.anyRelayedTool,
      relayedText: this.adapterOwned ? this.adapterRelayedText : this.transportText,
      adapterErrorReason: this.adapterErrorReason, stepOrdinal: this.stepOrdinal,
      autoDisarmed, seq: ++nextSeq, at: now,
    });
    recordTraceEntry(entry);
    return entry;
  }
}

export function claimCursorClientToolTraceTurn(request: {
  conversationId: string;
  rawMessages?: readonly OcxMessage[];
  _clientToolTraceIngress?: CursorClientToolTraceIngress;
  _clientToolTraceTurn?: ActiveCursorClientToolTraceTurn;
}): ActiveCursorClientToolTraceTurn | undefined {
  if (request._clientToolTraceTurn) return request._clientToolTraceTurn;
  expireIfStale();
  if (!state.armed || state.inFlight) return undefined;
  if (!bindOrAdvanceTraceTurn(request.conversationId, request.rawMessages)) return undefined;
  state.inFlight = true;
  return new ActiveTraceTurnSession(state.epoch, state.nextStepOrdinal, state.targetTool, request._clientToolTraceIngress);
}

export function collectCursorWireToolsForTrace(
  visibleTools: readonly OcxTool[] | undefined,
  toolChoice: OcxRequestOptions["toolChoice"] | undefined,
  hasTurnTrace: boolean,
): readonly CursorWireToolMeta[] | undefined {
  if (!hasTurnTrace && !isCursorClientToolTraceArmed()) return undefined;
  return projectCursorWireToolsForTrace(visibleTools, toolChoice);
}
