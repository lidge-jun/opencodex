/** ConversationTurnStructure / ConversationStep serialization for Cursor protobuf history replay. */
import { create, toBinary } from "@bufbuild/protobuf";
import type { OcxAssistantContentPart, OcxMessage, OcxTool, OcxToolResultMessage } from "../../types";
import { cursorBlobMaxEntryBytes, storeCursorBlob, type CursorBlobRequestScopeToken } from "./blob-store";
import { decodeCursorCallId } from "./call-id";
import { isCursorExternalWireModel } from "./discovery";
import {
  AgentConversationTurnStructureSchema, AssistantMessageSchema, ConversationStepSchema,
  ConversationTurnStructureSchema, McpArgsSchema, McpToolCallSchema, ThinkingMessageSchema,
  ToolCallSchema, UserMessageSchema,
} from "./gen/agent_pb";
import { CURSOR_VISION_IMAGE_HISTORY_MARKER } from "./image-codec";
import { buildSelectedContext } from "./images";
import {
  argBytes, callBefore, countResultImages, cursorToolResultPart, decodeResultParts,
  formatCursorToolResultText, historyContentText, historyToolResultContentText, lastActionIndex,
  missingToolResultFor, normalizedToolResult, toolCallsByCallId, toolInvocationLine,
} from "./protobuf-tool-replay";
import { OCX_RESPONSES_TOOL_PROVIDER, cursorToolWireName } from "./tool-definitions";
import type { CursorRunRequest } from "./types";

function toolCallStep(
  part: Extract<OcxAssistantContentPart, { type: "toolCall" }>,
  requestScope: CursorBlobRequestScopeToken,
  result?: OcxToolResultMessage,
  codeMode = false,
  catalog?: readonly OcxTool[],
): Uint8Array {
  const args: Record<string, Uint8Array> = {};
  for (const [key, value] of Object.entries(part.arguments ?? {})) args[key] = argBytes(value);
  const toolName = cursorToolWireName(part, catalog);
  const decodedResult = result ? decodeResultParts(result) : undefined;
  const serialize = (maxImages: number): Uint8Array => toBinary(ConversationStepSchema, create(ConversationStepSchema, {
    message: {
      case: "toolCall",
      value: create(ToolCallSchema, {
        tool: {
          case: "mcpToolCall",
          value: create(McpToolCallSchema, {
            args: create(McpArgsSchema, {
              name: toolName, toolName, toolCallId: decodeCursorCallId(part.id),
              providerIdentifier: OCX_RESPONSES_TOOL_PROVIDER, args,
            }),
            ...(result ? { result: cursorToolResultPart(result, codeMode, decodedResult, maxImages) } : {}),
          }),
        },
      }),
    },
  }));
  const limit = cursorBlobMaxEntryBytes();
  const imageCount = countResultImages(decodedResult);
  let encoded = serialize(imageCount);
  for (let allowed = imageCount - 1; allowed >= 0 && encoded.byteLength > limit; allowed--) {
    encoded = serialize(allowed);
  }
  return storeCursorBlob(encoded, requestScope);
}

function assistantTextStep(text: string, requestScope: CursorBlobRequestScopeToken): Uint8Array {
  return storeCursorBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
    message: { case: "assistantMessage", value: create(AssistantMessageSchema, { text }) },
  })), requestScope);
}

function assistantStep(
  part: OcxAssistantContentPart,
  requestScope: CursorBlobRequestScopeToken,
  catalog?: readonly OcxTool[],
): Uint8Array | undefined {
  if (part.type === "toolCall") return toolCallStep(part, requestScope, undefined, false, catalog);
  if (part.type === "thinking") {
    return storeCursorBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: { case: "thinkingMessage", value: create(ThinkingMessageSchema, { text: part.thinking }) },
    })), requestScope);
  }
  return part.text.length > 0 ? assistantTextStep(part.text, requestScope) : undefined;
}

function appendAssistantTurnSteps(
  message: Extract<OcxMessage, { role: "assistant" }>,
  externalModel: boolean,
  steps: Uint8Array[],
  pendingToolCalls: Map<string, Extract<OcxAssistantContentPart, { type: "toolCall" }>>,
  requestScope: CursorBlobRequestScopeToken,
  tools: readonly OcxTool[] | undefined,
): void {
  for (const part of message.content) {
    if (externalModel) {
      if (part.type === "text" && part.text.length > 0) steps.push(assistantTextStep(part.text, requestScope));
      continue;
    }
    if (part.type === "toolCall") { pendingToolCalls.set(part.id, part); continue; }
    const step = assistantStep(part, requestScope, tools);
    if (step) steps.push(step);
  }
}

function appendToolResultTurnStep(
  message: OcxToolResultMessage,
  externalModel: boolean,
  codeMode: boolean,
  fullIndex: number,
  turnCalls: Map<string, Extract<OcxAssistantContentPart, { type: "toolCall" }>> | undefined,
  steps: Uint8Array[],
  pendingToolCalls: Map<string, Extract<OcxAssistantContentPart, { type: "toolCall" }>>,
  requestScope: CursorBlobRequestScopeToken,
  tools: readonly OcxTool[] | undefined,
): void {
  if (externalModel) {
    const normalized = normalizedToolResult(message, historyToolResultContentText(message.content), codeMode);
    const prefix = normalized.isError ? "[Tool Error]" : "[Tool Result]";
    const call = callBefore(turnCalls, decodeCursorCallId(message.toolCallId), fullIndex);
    const invocation = call ? `${toolInvocationLine(call)}\n` : "";
    steps.push(assistantTextStep(`${prefix}\n${invocation}${normalized.text}`, requestScope));
    return;
  }
  const priorCall = pendingToolCalls.get(message.toolCallId);
  if (priorCall) {
    steps.push(toolCallStep(priorCall, requestScope, message, codeMode, tools));
    pendingToolCalls.delete(message.toolCallId);
    return;
  }
  steps.push(assistantTextStep(
    formatCursorToolResultText(message, { codeMode, normalize: true, imageMarker: CURSOR_VISION_IMAGE_HISTORY_MARKER }),
    requestScope,
  ));
}

export function conversationTurns(
  request: CursorRunRequest,
  requestScope: CursorBlobRequestScopeToken,
  codeMode: boolean,
  historyMessageStart = 0,
  knownCalls?: Map<string, Extract<OcxAssistantContentPart, { type: "toolCall" }>>,
  knownCallsOffset = 0,
): Uint8Array[] {
  const messages = request.rawMessages;
  if (!messages?.length) return [];
  const end = lastActionIndex(messages);
  const externalModel = isCursorExternalWireModel(request.modelId);
  const historyEnd = messages.at(-1)?.role === "toolResult" ? messages.length : Math.max(0, end);
  const start = externalModel ? Math.max(0, historyMessageStart) : 0;
  const turnCalls = externalModel ? (knownCalls ?? toolCallsByCallId(messages)) : undefined;
  const turns: Uint8Array[] = [];
  let current: { userMessage: Uint8Array; steps: Uint8Array[] } | undefined;
  const pendingToolCalls = new Map<string, Extract<OcxAssistantContentPart, { type: "toolCall" }>>();

  const flush = () => {
    if (!current) return;
    for (const part of pendingToolCalls.values()) {
      current.steps.push(toolCallStep(part, requestScope, missingToolResultFor(part), codeMode, request.tools));
    }
    turns.push(storeCursorBlob(toBinary(ConversationTurnStructureSchema, create(ConversationTurnStructureSchema, {
      turn: { case: "agentConversationTurn", value: create(AgentConversationTurnStructureSchema, current) },
    })), requestScope));
    current = undefined;
    pendingToolCalls.clear();
  };

  const walked = messages.slice(start, historyEnd);
  for (let w = 0; w < walked.length; w++) {
    const message = walked[w];
    if (!message) continue;
    const fullIndex = knownCallsOffset + start + w;
    if (message.role === "assistant") {
      if (current) appendAssistantTurnSteps(message, externalModel, current.steps, pendingToolCalls, requestScope, request.tools);
      continue;
    }
    if (message.role === "toolResult") {
      if (current) {
        appendToolResultTurnStep(message, externalModel, codeMode, fullIndex, turnCalls, current.steps, pendingToolCalls, requestScope, request.tools);
      }
      continue;
    }
    flush();
    current = {
      userMessage: storeCursorBlob(toBinary(UserMessageSchema, create(UserMessageSchema, {
        text: historyContentText(message), messageId: crypto.randomUUID(),
        selectedContext: buildSelectedContext([], requestScope), mode: 1,
      })), requestScope),
      steps: [],
    };
  }
  flush();
  return turns;
}
