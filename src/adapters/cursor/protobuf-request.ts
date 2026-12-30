import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { debugProviderDiagnostic } from "../../lib/debug";
import { estimateTokens } from "../../lib/token-estimate";
import {
  createCursorBlobRequestScope, cursorBlobByteLength, cursorBlobTextForEstimate,
  releaseCursorBlobRequestScope, sealCursorBlobRequestScope, type CursorBlobRequestScopeToken,
} from "./blob-store";
import { collectCursorWireToolsForTrace, type CursorWireToolMeta } from "./client-tool-trace";
import { latestUserRequestText } from "./current-request";
import { CursorRootEnvelopeLimitError } from "./cursor-errors";
import { cursorCheckpointModelAffinityId, cursorNeedsExternalToolContinuation, isCursorExternalWireModel } from "./discovery";
import {
  AgentClientMessageSchema, AgentRunRequestSchema, ConversationActionSchema, ConversationStateStructureSchema,
  McpToolsSchema, ModelDetailsSchema, RequestedModelSchema, RequestedModel_ModelParameterbytesSchema,
  ResumeActionSchema, UserMessageActionSchema, UserMessageSchema,
  type ConversationStateStructure, type McpToolDefinition,
} from "./gen/agent_pb";
import { buildSelectedContext } from "./images";
import {
  CURSOR_ECHO_RETRY_PROVENANCE_NOTE, CURSOR_EXTERNAL_CURRENT_REQUEST_GUIDANCE, CURSOR_EXTERNAL_ROOT_BLOB_LIMIT,
  CURSOR_EXTERNAL_ROOT_BYTE_LIMIT, CURSOR_EXTERNAL_TOOL_CONTINUATION_TEXT,
  CURSOR_GROK_CODE_MODE_CONTINUATION_GUIDANCE, CURSOR_ROUTING_LEVEL_PARAMETER_ID,
  activePromptText, buildRequestContext, contentText, conversationTurns,
  rootPromptMessages, systemPromptBlobs, toolCallsByCallId,
} from "./protobuf-history";
import { cursorStructuredOutputInstructions } from "./structured-output";
import {
  appendCursorGenericToolUseHint, buildCursorToolDefinitions, cursorRequestUsesCodeMode, cursorToolsForActivePrompt,
} from "./tool-definitions";
import type { CursorRunRequest } from "./types";

export {
  CURSOR_EXTERNAL_CURRENT_REQUEST_GUIDANCE, CURSOR_EXTERNAL_ROOT_BLOB_LIMIT, CURSOR_EXTERNAL_ROOT_BYTE_LIMIT,
  CURSOR_EXTERNAL_TOOL_CONTINUATION_TEXT, CURSOR_GROK_CODE_MODE_CONTINUATION_GUIDANCE,
  CURSOR_INVOCATION_ARGUMENTS_BYTE_LIMIT, CURSOR_MISSING_TOOL_RESULT, CURSOR_ROUTING_LEVEL_PARAMETER_ID,
  activePromptText, cursorToolResultPart,
} from "./protobuf-history";

function modelVisibleToolText(definition: McpToolDefinition): string {
  let inputSchema: unknown;
  try {
    inputSchema = toJson(ValueSchema, fromBinary(ValueSchema, definition.inputSchema));
  } catch {
    inputSchema = undefined;
  }
  return JSON.stringify({
    name: definition.toolName || definition.name,
    description: definition.description,
    ...(inputSchema !== undefined ? { inputSchema } : {}),
  });
}

export interface PreparedCursorRunRequest {
  bytes: Uint8Array;
  blobRequestScope: CursorBlobRequestScopeToken;
  /** Only present when the caller asked for it; see prepareCursorRunRequest(). */
  estimatedInputTokens?: number;
  /** Metadata-only wire tool registrations captured while client-tool trace is armed. */
  wireTools?: readonly CursorWireToolMeta[];
}

function buildConversationAction(
  request: CursorRunRequest,
  requestScope: CursorBlobRequestScopeToken,
  rawText: string,
  codeMode: boolean,
) {
  const lastRole = request.messages.at(-1)?.role;
  const text = lastRole === "user" || lastRole === "developer"
    ? appendCursorGenericToolUseHint(request.tools, rawText)
    : rawText;
  const lastRawIsToolResult = request.rawMessages?.at(-1)?.role === "toolResult";
  const selectedImages = request.selectedImages ?? [];
  const externalToolContinuation = lastRawIsToolResult && cursorNeedsExternalToolContinuation(request.modelId);
  const actionCase: "userMessageAction" | "resumeAction" = (
    externalToolContinuation
    || (!lastRawIsToolResult && (text.trim().length > 0 || selectedImages.length > 0))
  )
    ? "userMessageAction"
    : "resumeAction";

  let actionText = externalToolContinuation
    ? (request.echoRetryContinuationText ?? CURSOR_EXTERNAL_TOOL_CONTINUATION_TEXT)
    : request.echoRetryContinuationText
      ? `${text}\n\n[correction] ${request.echoRetryContinuationText}`
      : text;
  if (lastRawIsToolResult && isCursorExternalWireModel(request.modelId)) {
    if (request.echoRetryContinuationText) actionText += `\n\n${CURSOR_ECHO_RETRY_PROVENANCE_NOTE}`;
    const currentRequest = latestUserRequestText(request.rawMessages, contentText);
    if (currentRequest.trim()) {
      actionText += `\n\n${CURSOR_EXTERNAL_CURRENT_REQUEST_GUIDANCE}\n\n[Current user request]\n${currentRequest}`;
    }
    const sources = selectedImages.flatMap((image, index) => image.sourceLabel ? [`${index + 1}. ${image.sourceLabel}`] : []);
    if (sources.length > 0) {
      actionText += `\n\n[Client-supplied tool screenshot sources (attachment order)]\n${sources.join("\n")}`;
    }
  }
  if (externalToolContinuation && codeMode && cursorCheckpointModelAffinityId(request.modelId) === "grok-4.6") {
    actionText += `\n\n${CURSOR_GROK_CODE_MODE_CONTINUATION_GUIDANCE}`;
  }
  const outputInstructions = cursorStructuredOutputInstructions(request.textFormat);
  if (outputInstructions) actionText += `\n\n${outputInstructions}`;

  const action = create(ConversationActionSchema, {
    action: actionCase === "userMessageAction"
      ? {
          case: "userMessageAction",
          value: create(UserMessageActionSchema, {
            userMessage: create(UserMessageSchema, {
              text: actionText,
              messageId: crypto.randomUUID(),
              selectedContext: buildSelectedContext(selectedImages, requestScope),
              mode: 1,
            }),
            requestContext: buildRequestContext(),
          }),
        }
      : {
          case: "resumeAction",
          value: create(ResumeActionSchema, { requestContext: buildRequestContext() }),
        },
  });
  return { action, actionCase, actionText, lastRawIsToolResult };
}

function tryResolveCheckpointState(
  request: CursorRunRequest,
  requestScope: CursorBlobRequestScopeToken,
  codeMode: boolean,
): {
  continuationMode: "full-replay" | "checkpoint";
  checkpointInvalidationReason: CursorRunRequest["checkpointInvalidationReason"];
  conversationState?: ConversationStateStructure;
  rootPromptMessagesState?: ReturnType<typeof rootPromptMessages>;
} {
  let continuationMode: "full-replay" | "checkpoint" = "full-replay";
  let checkpointInvalidationReason = request.checkpointInvalidationReason;
  let conversationState: ConversationStateStructure | undefined;
  let rootPromptMessagesState: ReturnType<typeof rootPromptMessages> | undefined;
  if (!request.checkpointBytes || request.checkpointBytes.byteLength === 0) {
    return { continuationMode, checkpointInvalidationReason };
  }
  try {
    conversationState = fromBinary(ConversationStateStructureSchema, request.checkpointBytes);
    continuationMode = "checkpoint";
    const suffixStart = request.checkpointSuffixStart;
    const hasSuffix = typeof suffixStart === "number"
      && Number.isSafeInteger(suffixStart)
      && suffixStart >= 0
      && request.rawMessages !== undefined
      && suffixStart < request.rawMessages.length;
    if (!hasSuffix) {
      return { continuationMode, checkpointInvalidationReason, conversationState };
    }
    const suffixRequest: CursorRunRequest = {
      ...request,
      system: [],
      rawMessages: request.rawMessages!.slice(suffixStart),
    };
    const fullHistoryCalls = toolCallsByCallId(request.rawMessages!);
    let carriedBytes = 0;
    for (const blobId of conversationState.rootPromptMessagesJson) carriedBytes += cursorBlobByteLength(blobId) ?? 0;
    const carriedRoots = { count: conversationState.rootPromptMessagesJson.length, byteLength: carriedBytes };
    const suffixRoots = rootPromptMessages(suffixRequest, requestScope, codeMode, fullHistoryCalls, suffixStart, carriedRoots);
    const suffixSystemCount = systemPromptBlobs(suffixRequest).length;
    const suffixMessages = suffixRequest.rawMessages ?? [];
    const resultReplayedAsRoot = cursorNeedsExternalToolContinuation(request.modelId);
    let trailingStart = suffixMessages.length;
    while (trailingStart > 0 && suffixMessages[trailingStart - 1]?.role === "toolResult") trailingStart -= 1;
    const trailingIndexes = suffixRoots.activeMessageIndexes.length > 0
      ? suffixRoots.activeMessageIndexes
      : suffixMessages.slice(trailingStart).map((_, offset) => trailingStart + offset);
    const keptEnough = trailingIndexes.every(index =>
      suffixRoots.historyMessageIndexes.includes(index) && !suffixRoots.historyOutputElided.includes(index));
    const suffixKeptItsResult = !resultReplayedAsRoot
      || suffixMessages[suffixMessages.length - 1]?.role !== "toolResult"
      || keptEnough;
    if (
      carriedRoots.count + suffixSystemCount >= CURSOR_EXTERNAL_ROOT_BLOB_LIMIT
      || (resultReplayedAsRoot && suffixRoots.ids.length <= suffixSystemCount)
      || !suffixKeptItsResult
    ) {
      conversationState = undefined;
      continuationMode = "full-replay";
      checkpointInvalidationReason = "envelope_exhausted";
    } else {
      const suffixTurns = conversationTurns(suffixRequest, requestScope, codeMode, suffixRoots.historyMessageStart, fullHistoryCalls, suffixStart);
      const suffixHistoryIds = suffixRoots.ids.slice(suffixSystemCount);
      const suffixHistorySerialized = suffixRoots.serialized.slice(suffixSystemCount);
      conversationState = create(ConversationStateStructureSchema, {
        ...conversationState,
        rootPromptMessagesJson: [...conversationState.rootPromptMessagesJson, ...suffixHistoryIds],
        turns: [...conversationState.turns, ...suffixTurns],
      });
      rootPromptMessagesState = {
        ...suffixRoots,
        ids: suffixHistoryIds,
        serialized: suffixHistorySerialized,
      };
    }
  } catch {
    conversationState = undefined;
    continuationMode = "full-replay";
    checkpointInvalidationReason = "decode_failed";
  }
  return { continuationMode, checkpointInvalidationReason, conversationState, rootPromptMessagesState };
}

function measureRootEnvelope(conversationState: ConversationStateStructure): {
  rootCount: number;
  rootBytes: number;
  unmeasuredRoots: number;
} {
  let rootBytes = 0;
  let unmeasuredRoots = 0;
  for (const blobId of conversationState.rootPromptMessagesJson) {
    const size = cursorBlobByteLength(blobId);
    if (size === null) unmeasuredRoots += 1;
    else rootBytes += size;
  }
  return { rootCount: conversationState.rootPromptMessagesJson.length, rootBytes, unmeasuredRoots };
}

function estimatePreparedInputTokens(
  request: CursorRunRequest,
  conversationState: ConversationStateStructure,
  rootPromptMessagesState: ReturnType<typeof rootPromptMessages> | undefined,
  actionCase: "userMessageAction" | "resumeAction",
  actionText: string,
  mcpToolDefs: readonly McpToolDefinition[],
): number {
  let rootTexts: string[] = [];
  try {
    rootTexts = isCursorExternalWireModel(request.modelId)
      ? conversationState.rootPromptMessagesJson.flatMap(blobId => {
        const text = cursorBlobTextForEstimate(blobId);
        return text === null ? [] : [text];
      })
      : rootPromptMessagesState?.serialized ?? [];
  } catch {
    debugProviderDiagnostic("cursor", "root-text-estimate-failed", {
      wireModel: request.modelId,
      rootBlobs: conversationState.rootPromptMessagesJson.length,
    });
    rootTexts = rootPromptMessagesState?.serialized ?? [];
  }
  const modelVisibleParts = [
    ...rootTexts,
    ...(actionCase === "userMessageAction" ? [actionText] : []),
    ...mcpToolDefs.map(modelVisibleToolText),
  ];
  return estimateTokens(modelVisibleParts.join("\n"), request.modelId);
}

function encodeAgentRunRequestMessage(
  request: CursorRunRequest,
  conversationState: ConversationStateStructure,
  action: ReturnType<typeof buildConversationAction>["action"],
  mcpToolDefs: readonly McpToolDefinition[],
): Uint8Array {
  const requestedModelParameters = [
    ...(request.requestedModelParameters ?? []),
    ...(request.routingLevel ? [{ id: CURSOR_ROUTING_LEVEL_PARAMETER_ID, value: request.routingLevel }] : []),
  ];
  const hasExplicitModelParameters = (request.requestedModelParameters?.length ?? 0) > 0;
  const runRequest = create(AgentRunRequestSchema, {
    conversationId: request.conversationId,
    conversationState,
    action,
    ...(!hasExplicitModelParameters ? {
      modelDetails: create(ModelDetailsSchema, {
        modelId: request.modelId,
        displayModelId: request.modelId,
        displayName: request.modelId,
        displayNameShort: request.modelId,
        aliases: [],
        ...(request.maxMode === true ? { maxMode: true } : {}),
      }),
    } : {}),
    ...(requestedModelParameters.length > 0 || request.maxMode === true ? {
      requestedModel: create(RequestedModelSchema, {
        modelId: request.modelId,
        maxMode: request.maxMode === true,
        parameters: requestedModelParameters.map(parameter =>
          create(RequestedModel_ModelParameterbytesSchema, parameter)),
      }),
    } : {}),
    ...(mcpToolDefs.length > 0 || request.suppressDefaultCursorToolCatalog === true
      ? { mcpTools: create(McpToolsSchema, { mcpTools: [...mcpToolDefs] }) }
      : {}),
  });
  return toBinary(AgentClientMessageSchema, create(AgentClientMessageSchema, {
    message: { case: "runRequest", value: runRequest },
  }));
}

function buildPreparedCursorRunRequest(
  request: CursorRunRequest,
  requestScope: CursorBlobRequestScopeToken,
  options?: { estimateInputTokens?: boolean },
): PreparedCursorRunRequest {
  const rawText = activePromptText(request);
  const visibleTools = cursorToolsForActivePrompt(request.tools, rawText, request.toolChoice);
  const codeMode = cursorRequestUsesCodeMode(visibleTools, request.toolChoice);
  const { action, actionCase, actionText, lastRawIsToolResult } = buildConversationAction(
    request, requestScope, rawText, codeMode,
  );
  const resolvedState = tryResolveCheckpointState(request, requestScope, codeMode);
  let { continuationMode, checkpointInvalidationReason, conversationState, rootPromptMessagesState } = resolvedState;
  if (!conversationState) {
    rootPromptMessagesState = rootPromptMessages(request, requestScope, codeMode);
    conversationState = create(ConversationStateStructureSchema, {
      rootPromptMessagesJson: rootPromptMessagesState.ids,
      turns: conversationTurns(request, requestScope, codeMode, rootPromptMessagesState.historyMessageStart),
      todos: [], pendingToolCalls: [], previousWorkspaceUris: [], fileStates: {}, fileStatesV2: {},
      summaryArchives: [], turnTimings: [], subagentStates: {}, readPaths: [],
    });
  }

  const mcpToolDefs = buildCursorToolDefinitions(visibleTools, request.toolChoice);
  const { rootCount, rootBytes, unmeasuredRoots } = measureRootEnvelope(conversationState);
  if (
    isCursorExternalWireModel(request.modelId)
    && (rootCount > CURSOR_EXTERNAL_ROOT_BLOB_LIMIT || rootBytes > CURSOR_EXTERNAL_ROOT_BYTE_LIMIT)
  ) {
    if (continuationMode === "checkpoint" && Array.isArray(request.rawMessages) && request.rawMessages.length > 0) {
      debugProviderDiagnostic("cursor", "checkpoint-envelope-exhausted", {
        wireModel: request.modelId, rootBlobs: rootCount, rootBytes,
      });
      return buildPreparedCursorRunRequest({
        ...request, checkpointBytes: undefined, checkpointSuffixStart: undefined,
        checkpointInvalidationReason: "envelope_exhausted",
      }, requestScope, options);
    }
    throw new CursorRootEnvelopeLimitError(rootCount, rootBytes, CURSOR_EXTERNAL_ROOT_BLOB_LIMIT, CURSOR_EXTERNAL_ROOT_BYTE_LIMIT);
  }

  debugProviderDiagnostic("cursor", "run-request", {
    wireModel: request.modelId, action: actionCase, conversationId: request.conversationId,
    turnType: lastRawIsToolResult ? "tool-continuation" : "initial",
    externalModel: isCursorExternalWireModel(request.modelId),
    rawMessages: request.rawMessages?.length ?? 0,
    continuationMode, checkpointPresent: continuationMode === "checkpoint",
    checkpointBytes: continuationMode === "checkpoint" ? request.checkpointBytes?.byteLength : undefined,
    checkpointInvalidationReason, rootBlobs: rootCount, rootBytes,
    ...(unmeasuredRoots > 0 ? { unmeasuredRoots } : {}),
    turnBlobs: conversationState.turns.length, tools: request.tools?.length ?? 0,
  });

  const bytes = encodeAgentRunRequestMessage(request, conversationState, action, mcpToolDefs);
  const wireTools = collectCursorWireToolsForTrace(visibleTools, request.toolChoice, request._clientToolTraceTurn !== undefined);
  if (!options?.estimateInputTokens) {
    return { bytes, blobRequestScope: requestScope, ...(wireTools ? { wireTools } : {}) };
  }
  return {
    bytes, blobRequestScope: requestScope,
    estimatedInputTokens: estimatePreparedInputTokens(
      request, conversationState, rootPromptMessagesState, actionCase, actionText, mcpToolDefs,
    ),
    ...(wireTools ? { wireTools } : {}),
  };
}

export function prepareCursorRunRequest(
  request: CursorRunRequest,
  options?: { estimateInputTokens?: boolean },
): PreparedCursorRunRequest {
  const requestScope = createCursorBlobRequestScope();
  try {
    const prepared = buildPreparedCursorRunRequest(request, requestScope, options);
    sealCursorBlobRequestScope(requestScope);
    return prepared;
  } catch (error) {
    releaseCursorBlobRequestScope(requestScope);
    throw error;
  }
}

/** Back-compat wrapper: callers that only need the wire bytes. */
export function encodeCursorRunRequest(request: CursorRunRequest): Uint8Array {
  return prepareCursorRunRequest(request).bytes;
}
