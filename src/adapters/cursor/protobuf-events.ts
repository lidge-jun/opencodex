import { randomUUID } from "node:crypto";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { AgentServerMessage, ToolCallCompletedUpdate } from "./gen/agent_pb";
import { normalizeCursorIdentityScope } from "./bounded-map";
import { observeContextTokens, resolvedTurnUsage, type CursorContextUsageControls } from "./context-usage-tracker";
import { CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX } from "./cursor-errors";
import { recordObservedCursorContextWindow } from "./discovery";
import {
  bufferToolArgs, commitToolCall, cursorFreeformArgsCommittable, discardBufferedTextToolCalls,
  hasMcpArgBytes, mcpArgsFromToolCall, mcpCursorWireName, normalizeJsonText, recordRealToolCall,
  recordToolCall, resolveAdvertisedClientToolName, resolveCompletedArgs, type CursorProtobufEventState,
} from "./protobuf-tool-calls";
import { drainCursorTextToolCalls } from "./text-toolcall";
import type { CursorServerMessage } from "./types";
import {
  addCursorWireTokenUsage, decodeInteractionUpdateExtension, decodeTurnEndedUsage, hasAnyCursorWireTokenUsage,
} from "./wire-extensions";

export { sanitizeCodexApplyPatch, sanitizeEmittedApplyPatchArgs } from "./apply-patch-sanitize";
export {
  createCursorContextUsageTracker, reportableContextTokens, resolvedTurnUsage, usageFromContextTokens,
  type CursorContextUsageControls, type CursorContextUsageTracker,
} from "./context-usage-tracker";
export { mapSyntheticMcpExecToToolEvents, mcpArgsFromToolCall, type CursorProtobufEventState } from "./protobuf-tool-calls";
export {
  foldSequentialStructuredEdits, translateStructuredEditCall,
  type StructuredEditPair, type StructuredEditTranslation,
} from "./structured-edit-translate";

const DEFAULT_MAX_CLIENT_TOOL_CALLS = 330;

export function createCursorProtobufEventState(options: {
  clientToolNames?: Iterable<string>;
  freeformToolNames?: Iterable<string>;
  parallelToolCalls?: boolean;
  maxClientToolCalls?: number;
  toolSchemas?: Map<string, unknown>;
  cursorToolNameMap?: Map<string, string>;
  syntheticStructuredEditToolNames?: Iterable<string>;
  contextUsage?: CursorContextUsageControls;
  estimatedInputTokens?: number;
  translatorBudget?: TranslatorBudget;
  wireModelId?: string;
  identityScope?: string;
} = {}): CursorProtobufEventState {
  return {
    usage: { inputTokens: 0, outputTokens: 0, estimated: true },
    openToolCalls: new Map(),
    completedToolCalls: new Set(),
    ...(options.clientToolNames ? { clientToolNames: new Set(options.clientToolNames) } : {}),
    ...(options.freeformToolNames ? { freeformToolNames: new Set(options.freeformToolNames) } : {}),
    ...(options.syntheticStructuredEditToolNames
      ? { syntheticStructuredEditToolNames: new Set(options.syntheticStructuredEditToolNames) }
      : {}),
    ...(options.parallelToolCalls !== undefined ? { parallelToolCalls: options.parallelToolCalls } : {}),
    startedClientToolCalls: 0,
    maxClientToolCalls: typeof options.maxClientToolCalls === "number"
      && Number.isFinite(options.maxClientToolCalls)
      && options.maxClientToolCalls > 0
      ? Math.floor(options.maxClientToolCalls)
      : DEFAULT_MAX_CLIENT_TOOL_CALLS,
    ...(options.toolSchemas ? { toolSchemas: options.toolSchemas } : {}),
    ...(options.cursorToolNameMap ? { cursorToolNameMap: options.cursorToolNameMap } : {}),
    ...(options.translatorBudget ? { translatorBudget: options.translatorBudget } : {}),
    ...(options.contextUsage?.carryForwardTokens !== undefined ? { contextCarryForwardTokens: options.contextUsage.carryForwardTokens } : {}),
    ...(options.contextUsage?.recordContextTokens ? { recordContextTokens: options.contextUsage.recordContextTokens } : {}),
    ...(typeof options.estimatedInputTokens === "number"
      && Number.isFinite(options.estimatedInputTokens)
      && options.estimatedInputTokens > 0
      ? { estimatedInputTokens: options.estimatedInputTokens }
      : {}),
    ...(options.wireModelId?.trim() ? { wireModelId: options.wireModelId.trim() } : {}),
    identityScope: normalizeCursorIdentityScope(options.identityScope),
  };
}

function handleTextDeltaUpdate(chunk: string, state: CursorProtobufEventState): CursorServerMessage[] {
  if (!chunk && !state.pendingTextToolCall && !state.suppressedTextToolCall) return [];
  const drained = drainCursorTextToolCalls(state.pendingTextToolCall ?? "", chunk, state.suppressedTextToolCall);
  if (drained.pending) state.pendingTextToolCall = drained.pending;
  else delete state.pendingTextToolCall;
  if (drained.suppressed) state.suppressedTextToolCall = drained.suppressed;
  else delete state.suppressedTextToolCall;

  const out: CursorServerMessage[] = [];
  if (drained.text) out.push({ type: "text", text: drained.text });
  for (const call of drained.calls) {
    const advertised = resolveAdvertisedClientToolName(state, call.name);
    if (
      state.sawRealClientToolCall
      || !state.clientToolNames
      || !advertised
      || (state.bufferedTextToolCalls?.length ?? 0) >= state.maxClientToolCalls
    ) continue;
    const args = normalizeJsonText(call.args, advertised, state);
    const callId = `textcall_${randomUUID().replace(/-/g, "")}`;
    state.translatorBudget?.openCall(callId);
    try {
      const reservation = state.translatorBudget?.reserveTransient(
        Buffer.byteLength(args),
        { kind: "tool_args", callId },
      );
      reservation?.commitRetained();
      (state.bufferedTextToolCalls ??= []).push({ name: advertised, args, callId });
    } catch (error) {
      state.translatorBudget?.closeCall(callId);
      throw error;
    }
  }
  return out;
}

function handleToolCallCompletedUpdate(
  completed: ToolCallCompletedUpdate,
  state: CursorProtobufEventState,
): CursorServerMessage[] {
  if (state.completedToolCalls.has(completed.callId)) return [];
  const name = mcpCursorWireName(completed.toolCall);
  if (name) {
    discardBufferedTextToolCalls(state);
    state.sawRealClientToolCall = true;
  }
  const args = mcpArgsFromToolCall(completed.toolCall);
  const openBeforeStart = state.openToolCalls.get(completed.callId);
  const needsDeferredArgs = openBeforeStart && !hasMcpArgBytes(args) && (
    (name !== undefined && openBeforeStart.args.length === 0)
    || (state.freeformToolNames?.has(openBeforeStart.name) === true
      && !cursorFreeformArgsCommittable(openBeforeStart.args, openBeforeStart.name))
  );
  if (needsDeferredArgs) {
    openBeforeStart.awaitingNativeArgs = true;
    return [];
  }
  if (name && !hasMcpArgBytes(args)) {
    const advertised = state.clientToolNames?.has(name) ?? false;
    if (!openBeforeStart && !advertised) return [];
  }
  const out: CursorServerMessage[] = [];
  if (name) out.push(...recordToolCall(state, completed.callId, name));
  if (out.some(event => event.type === "error")) return out;
  const open = state.openToolCalls.get(completed.callId);
  if (
    !openBeforeStart && open && !hasMcpArgBytes(args)
    && state.freeformToolNames?.has(open.name) === true
    && !cursorFreeformArgsCommittable(open.args, open.name)
  ) {
    open.awaitingNativeArgs = true;
    return [];
  }
  if (open) {
    const finalArgs = resolveCompletedArgs(open.args, args, state, open.name);
    out.push(...commitToolCall(state, completed.callId, finalArgs));
  }
  return out;
}

export function mapCursorProtobufServerMessage(
  serverMessage: AgentServerMessage,
  state: CursorProtobufEventState,
): CursorServerMessage[] {
  if (state.terminated) return [];
  if (serverMessage.message.case === "conversationCheckpointUpdate") {
    const tokenDetails = serverMessage.message.value.tokenDetails;
    observeContextTokens(state, tokenDetails?.usedTokens ?? 0);
    if (state.wireModelId) {
      recordObservedCursorContextWindow(state.wireModelId, tokenDetails?.maxTokens, {
        identityScope: state.identityScope,
      });
    }
    return [];
  }
  if (serverMessage.message.case !== "interactionUpdate") return [];
  const update = serverMessage.message.value.message;
  switch (update.case) {
    case "textDelta":
      return handleTextDeltaUpdate(update.value.text ?? "", state);
    case "thinkingDelta":
      return update.value.text ? [{ type: "thinking", thinking: update.value.text }] : [];
    case "toolCallStarted": {
      const name = mcpCursorWireName(update.value.toolCall);
      return name ? recordRealToolCall(state, update.value.callId, name) : [];
    }
    case "partialToolCall": {
      const out: CursorServerMessage[] = [];
      const name = mcpCursorWireName(update.value.toolCall);
      if (name) out.push(...recordRealToolCall(state, update.value.callId, name));
      if (out.some(event => event.type === "error")) return out;
      if (state.openToolCalls.has(update.value.callId)) {
        bufferToolArgs(state, update.value.callId, update.value.argsTextDelta);
      }
      return out;
    }
    case "toolCallDelta":
      return [];
    case "toolCallCompleted":
      return handleToolCallCompletedUpdate(update.value, state);
    case "tokenDelta":
      state.usage.outputTokens += update.value.tokens;
      return [];
    case "turnEnded": {
      const wireUsage = decodeTurnEndedUsage(update.value);
      if (wireUsage) state.turnEndedUsage = wireUsage;
      return finalizeTurnEvents(state);
    }
    default: {
      const ext = decodeInteractionUpdateExtension(serverMessage.message.value);
      if (ext?.kind === "thinkingNote") return ext.text ? [{ type: "thinking", thinking: ext.text }] : [];
      if (ext?.kind === "modelCallCompleted" && hasAnyCursorWireTokenUsage(ext.usage)) {
        state.modelCallUsage = addCursorWireTokenUsage(state.modelCallUsage, ext.usage);
      }
      return [];
    }
  }
}

/** True when this turn holds textual fallback tool calls that only turn finalization can emit. */
export function hasBufferedTextToolCalls(state: CursorProtobufEventState): boolean {
  return (state.bufferedTextToolCalls?.length ?? 0) > 0;
}

export function finalizeTurnEvents(state: CursorProtobufEventState): CursorServerMessage[] {
  state.terminated = true;
  delete state.pendingTextToolCall;
  delete state.suppressedTextToolCall;
  const bufferedTextToolCalls = state.bufferedTextToolCalls ?? [];
  delete state.bufferedTextToolCalls;
  if (state.openToolCalls.size > 0) {
    for (const call of bufferedTextToolCalls) state.translatorBudget?.closeCall(call.callId);
    const openCallIds = [...state.openToolCalls.keys()];
    for (const callId of openCallIds) state.translatorBudget?.closeCall(callId);
    state.openToolCalls.clear();
    return [{
      type: "error",
      message: `${CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX} ${openCallIds.join(", ")}. Arguments may be truncated; the call was not committed.`,
    }];
  }
  const out: CursorServerMessage[] = [];
  if (!state.sawRealClientToolCall) {
    for (const call of bufferedTextToolCalls) {
      out.push(...recordToolCall(state, call.callId, call.name));
      const open = state.openToolCalls.get(call.callId);
      if (open) {
        open.args = call.args;
        out.push(...commitToolCall(state, call.callId, call.args));
      } else {
        state.translatorBudget?.closeCall(call.callId);
      }
    }
  } else {
    for (const call of bufferedTextToolCalls) state.translatorBudget?.closeCall(call.callId);
  }
  out.push({ type: "done", usage: resolvedTurnUsage(state) });
  return out;
}
