/** Active server-message dispatch and shared turn-host atomic helpers for Cursor live transport. */
import { toBinary } from "@bufbuild/protobuf";
import { debugProviderDiagnostic } from "../../lib/debug";
import { handleCursorNativeKv } from "./blob-store";
import { encodeConnectFrame } from "./framing";
import {
  ConversationStateStructureSchema,
  type AgentServerMessage,
  type ConversationStateStructure,
  type ExecServerMessage,
  type InteractionQuery,
  type InteractionUpdate,
  type KvServerMessage,
  type McpToolDefinition,
} from "./gen/agent_pb";
import { heldCursorExecFrom } from "./held-run";
import {
  describeCursorServerFrame,
  encodeClientMessage,
  isClientToolFrame,
  isCursorProgressFrame,
  planInteractionQueryReply,
  planMcpArgsHandling,
} from "./live-transport-protocol";
import { handleCursorNativeExec } from "./native-exec";
import {
  mapCursorProtobufServerMessage,
  mcpArgsFromToolCall,
  type CursorProtobufEventState,
} from "./protobuf-events";
import type { CursorStreamHost } from "./transport";
import type { CursorServerMessage } from "./types";

/** Reset per-turn host counters/flags before opening a fresh or resumed held turn. */
export function resetCursorTurnHostCounters(host: CursorStreamHost): void {
  host.turnStartedAt = Date.now();
  host.framesReceived = 0;
  host.checkpointGraceExtended = false;
  host.capturedCheckpointBytes = undefined;
  host.sawAssistantText = false;
  host.emittedTerminal = false;
  host.firstFrameAt = undefined;
  host.firstFrameLogged = false;
}

/** Capture serialized checkpoint bytes from a `conversationCheckpointUpdate` frame. */
export function captureCursorCheckpointFromMessage(
  host: CursorStreamHost,
  checkpoint: ConversationStateStructure,
): void {
  try {
    host.capturedCheckpointBytes = toBinary(ConversationStateStructureSchema, checkpoint);
  } catch {
    host.capturedCheckpointBytes = undefined;
  }
}

/** Answer a server KV request (`getBlobArgs` / `setBlobArgs`) on the host stream. */
export function respondCursorNativeKv(host: CursorStreamHost, kvMsg: KvServerMessage): void {
  host.writeConnectFrame(encodeConnectFrame(handleCursorNativeKv(kvMsg, host.blobRequestScope)));
}

/** Observe externally capped MCP tool definitions against the host's active translator budget. */
export function observeCursorMcpPayload(
  host: CursorStreamHost,
  mcpToolDefs: readonly McpToolDefinition[] | undefined,
): void {
  if (!mcpToolDefs) return;
  host.releaseMcpObservation?.();
  host.releaseMcpObservation = host.translatorBudget.observeExternallyCapped(
    "mcp_payload",
    Buffer.byteLength(JSON.stringify(mcpToolDefs)),
  );
}

async function handleExecServerMessage(
  host: CursorStreamHost,
  execMsg: ExecServerMessage,
  state: CursorProtobufEventState,
  push: (message: CursorServerMessage) => void,
): Promise<void> {
  if (execMsg.message.case === "mcpArgs") {
    const plan = planMcpArgsHandling(execMsg, state);
    if (plan.handledByResponsesBridge) {
      host.noteClientToolActivity();
      if (!state.terminated) {
        host.traceSession?.noteStructuredTool(execMsg.message.value.toolName || execMsg.message.value.name || undefined);
      }
      for (const event of plan.events) push(event);
      if (host.heldRunKey && !plan.cancelCursorRun) host.heldPending.push(heldCursorExecFrom(execMsg));
      if (plan.cancelCursorRun) host.cancelCursorRun();
      else if (plan.finalizeWhenDrained) host.scheduleClientToolFinalize(state, push);
      return;
    }
  }
  push({ type: "local_side_effect" });
  const replies = await handleCursorNativeExec(execMsg, {
    ...host.execContext,
    foregroundShellOwner: host.foregroundShellOwner,
    signal: host.requestSignal,
  });
  for (const reply of replies) host.writeConnectFrame(encodeConnectFrame(reply));
}

function handleInteractionQuery(
  host: CursorStreamHost,
  query: InteractionQuery,
  state: CursorProtobufEventState,
  push: (message: CursorServerMessage) => void,
): void {
  const plan = planInteractionQueryReply(query);
  debugProviderDiagnostic("cursor", "interaction-query", {
    id: query.id,
    queryCase: query.query.case ?? "unknown",
    reply: plan.replyCase,
  });
  host.writeConnectFrame(encodeClientMessage({ message: { case: "interactionResponse", value: plan.response } }));
  if (!state.terminated) {
    if (plan.planText) {
      host.sawAssistantText = true;
      host.traceSession?.noteIncomingAssistantText();
      push({ type: "text", text: plan.planText });
    }
    push({ type: "heartbeat" });
  }
}

function handleCheckpointUpdate(host: CursorStreamHost, checkpoint: ConversationStateStructure): void {
  captureCursorCheckpointFromMessage(host, checkpoint);
  if (host.checkpointGraceExtended && host.pendingFinalizeRun && host.capturedCheckpointBytes) {
    const run = host.pendingFinalizeRun;
    host.clearPendingFinalize();
    host.pendingFinalize = setTimeout(run, 0);
    host.pendingFinalizeRun = run;
  }
}

function toolStateBeforeMapping(
  update: InteractionUpdate["message"] | undefined,
  state: CursorProtobufEventState,
) {
  const completesOpenClientTool = update?.case === "toolCallCompleted" && state.openToolCalls.has(update.value.callId);
  const awaitedNativeArgsBeforeMapping = update?.case === "toolCallCompleted"
    && state.openToolCalls.get(update.value.callId)?.awaitingNativeArgs === true;
  const incomingToolArgs = update?.case === "toolCallStarted" || update?.case === "partialToolCall" || update?.case === "toolCallCompleted"
    ? mcpArgsFromToolCall(update.value.toolCall)
    : undefined;
  const incomingToolName = incomingToolArgs?.toolName || incomingToolArgs?.name
    || (update?.case === "toolCallCompleted" ? state.openToolCalls.get(update.value.callId)?.name : undefined);
  return { completesOpenClientTool, awaitedNativeArgsBeforeMapping, incomingToolName };
}

/** Dispatch one decoded `AgentServerMessage` for an active (non-parked) Cursor turn. */
export async function dispatchCursorServerMessage(
  host: CursorStreamHost,
  message: AgentServerMessage,
  state: CursorProtobufEventState,
  push: (message: CursorServerMessage) => void,
): Promise<void> {
  if (!host.stream && !host.http1Connection) return;
  debugProviderDiagnostic("cursor", "frame", describeCursorServerFrame(message));
  if (message.message.case === "conversationCheckpointUpdate") {
    handleCheckpointUpdate(host, message.message.value);
  }
  if (message.message.case === "kvServerMessage") {
    respondCursorNativeKv(host, message.message.value);
    return;
  }
  if (message.message.case === "execServerMessage") {
    await handleExecServerMessage(host, message.message.value, state, push);
    return;
  }
  if (message.message.case === "interactionQuery") {
    handleInteractionQuery(host, message.message.value, state, push);
    return;
  }

  const update = message.message.case === "interactionUpdate" ? message.message.value.message : undefined;
  if (!state.terminated && update?.case === "textDelta" && update.value.text.length > 0) {
    host.traceSession?.noteIncomingAssistantText();
  }
  if (update?.case === "turnEnded") host.closeAfterTurnEnded();

  const { completesOpenClientTool, awaitedNativeArgsBeforeMapping, incomingToolName } = toolStateBeforeMapping(update, state);
  const mapped = mapCursorProtobufServerMessage(message, state);
  if (mapped.some(event => event.type === "text")) {
    host.sawAssistantText = true;
    host.traceSession?.noteIncomingAssistantText();
  }
  const beganAwaitingNativeClientToolArgs = update?.case === "toolCallCompleted"
    && !awaitedNativeArgsBeforeMapping
    && state.openToolCalls.get(update.value.callId)?.awaitingNativeArgs === true;

  if (!state.terminated && (completesOpenClientTool || isClientToolFrame(message) || beganAwaitingNativeClientToolArgs)) {
    host.traceSession?.noteStructuredTool(incomingToolName);
  }
  if (mapped.length > 0) {
    const clientToolFrame = completesOpenClientTool || isClientToolFrame(message);
    if (clientToolFrame) host.noteClientToolActivity();
    for (const event of mapped) push(event);
    if (clientToolFrame && state.openToolCalls.size === 0 && mapped.some(event => event.type === "tool_call_end")) {
      host.scheduleClientToolFinalize(state, push);
    }
    return;
  }
  if (!state.terminated && (isCursorProgressFrame(message) || beganAwaitingNativeClientToolArgs)) {
    if (isClientToolFrame(message) || beganAwaitingNativeClientToolArgs) host.noteClientToolActivity();
    push({ type: "heartbeat" });
  }
}
