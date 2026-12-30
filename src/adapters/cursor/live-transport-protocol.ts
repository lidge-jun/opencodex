/** Stateless Cursor live-transport protocol helpers, query replies, and frame classifiers. */
import { create, toBinary } from "@bufbuild/protobuf";
import type { OcxProviderConfig, OcxUsage } from "../../types";
import { encodeConnectFrame } from "./framing";
import {
  AgentClientMessageSchema,
  AskQuestionInteractionResponseSchema,
  AskQuestionRejectedSchema,
  AskQuestionResultSchema,
  CreatePlanRequestResponseSchema,
  CreatePlanResultSchema,
  CreatePlanSuccessSchema,
  ExaFetchRequestResponseSchema,
  ExaFetchRequestResponse_ApprovedSchema,
  ExaSearchRequestResponseSchema,
  ExaSearchRequestResponse_ApprovedSchema,
  InteractionResponseSchema,
  SwitchModeRequestResponseSchema,
  SwitchModeRequestResponse_RejectedSchema,
  WebSearchRequestResponseSchema,
  WebSearchRequestResponse_ApprovedSchema,
  type AgentServerMessage,
  type ExecServerMessage,
  type InteractionQuery,
  type InteractionResponse,
} from "./gen/agent_pb";
import {
  createCursorContextUsageTracker,
  mapSyntheticMcpExecToToolEvents,
  mcpArgsFromToolCall,
  resolvedTurnUsage,
  type CursorProtobufEventState,
} from "./protobuf-events";
import { activePromptText } from "./protobuf-tool-replay";
import {
  OCX_RESPONSES_TOOL_PROVIDER,
  cursorRequestHasShellAlias,
  isGenericToolUseCountDemoPrompt,
  requestedCursorToolUseCount,
} from "./tool-definitions";
import type { CursorRunRequest, CursorServerMessage } from "./types";
import { decodeInteractionUpdateExtension, hasCursorTtftBreakdown } from "./wire-extensions";

export const CLIENT_TOOL_FINALIZE_GRACE_MS = 50;
export const CHECKPOINT_CAPTURE_GRACE_MS = 1_500;
const GENERIC_TOOL_COUNT_MIN_FINALIZE_GRACE_MS = 750;
const GENERIC_TOOL_COUNT_MAX_FINALIZE_GRACE_MS = 1_800;
const GENERIC_TOOL_COUNT_PER_TOOL_GRACE_MS = 125;
const NON_INTERACTIVE_REASON = "opencodex bridge is non-interactive; proceed without this interaction.";

export const cursorContextUsageTracker = createCursorContextUsageTracker();

/** Carry context-usage totals across conversation-id rotation for external-model replay. */
export function rekeyCursorContextUsage(fromConversationId: string, toConversationId: string): void {
  cursorContextUsageTracker.rekey(fromConversationId, toConversationId);
}

export class CursorMissingCredentialError extends Error {
  readonly code = "cursor_missing_credential";

  constructor() {
    super("Cursor live transport requires a Cursor access token in provider.apiKey, Authorization, or OPENCODEX_CURSOR_TEST_TOKEN.");
    this.name = "CursorMissingCredentialError";
  }
}

export function resolveCursorToken(provider: OcxProviderConfig, headers?: Headers): string {
  const providerKey = provider.apiKey?.trim();
  if (providerKey) return providerKey;
  const forwarded = headers?.get("authorization") ?? headers?.get("Authorization");
  if (forwarded?.toLowerCase().startsWith("bearer ")) return forwarded.slice("bearer ".length).trim();
  const envToken = process.env.OPENCODEX_CURSOR_TEST_TOKEN?.trim();
  if (envToken) return envToken;
  throw new CursorMissingCredentialError();
}

export function encodeClientMessage(
  message: Parameters<typeof create<typeof AgentClientMessageSchema>>[1],
): Uint8Array {
  return encodeConnectFrame(toBinary(AgentClientMessageSchema, create(AgentClientMessageSchema, message)));
}

/** Decide how to handle an `execServerMessage.mcpArgs` frame for a client (Responses-provider) tool. */
export interface McpArgsPlan {
  handledByResponsesBridge: boolean;
  events: CursorServerMessage[];
  cancelCursorRun: boolean;
  finalizeWhenDrained: boolean;
  writeMcpResult?: never;
}

export function planMcpArgsHandling(
  execMsg: ExecServerMessage,
  state: CursorProtobufEventState,
): McpArgsPlan {
  if (execMsg.message.case !== "mcpArgs" || execMsg.message.value.providerIdentifier !== OCX_RESPONSES_TOOL_PROVIDER) {
    return { handledByResponsesBridge: false, events: [], cancelCursorRun: false, finalizeWhenDrained: false };
  }
  const toolEvents = mapSyntheticMcpExecToToolEvents(execMsg.message.value, `exec_${execMsg.id}`, {
    allowEmptyArgs: true,
    state,
  });
  if (toolEvents.some(event => event.type === "error")) {
    return { handledByResponsesBridge: true, events: toolEvents, cancelCursorRun: true, finalizeWhenDrained: false };
  }
  return {
    handledByResponsesBridge: true,
    events: toolEvents,
    cancelCursorRun: false,
    finalizeWhenDrained: state.openToolCalls.size === 0,
  };
}

export function planInteractionQueryReply(
  query: InteractionQuery,
): { response: InteractionResponse; replyCase: string; planText?: string } {
  const respond = (result: InteractionResponse["result"]): InteractionResponse =>
    create(InteractionResponseSchema, { id: query.id, result });
  const q = query.query;
  switch (q.case) {
    case "createPlanRequestQuery": {
      const args = q.value.args;
      const parts = [
        args?.name ? `Plan: ${args.name}` : undefined,
        args?.overview?.trim() || undefined,
        args?.plan?.trim() || undefined,
      ].filter((part): part is string => typeof part === "string" && part.length > 0);
      return {
        response: respond({
          case: "createPlanRequestResponse",
          value: create(CreatePlanRequestResponseSchema, {
            result: create(CreatePlanResultSchema, { result: { case: "success", value: create(CreatePlanSuccessSchema, {}) } }),
          }),
        }),
        replyCase: "createPlanRequestResponse:success",
        planText: parts.length > 0 ? `${parts.join("\n\n")}\n` : undefined,
      };
    }
    case "askQuestionInteractionQuery":
      return {
        response: respond({
          case: "askQuestionInteractionResponse",
          value: create(AskQuestionInteractionResponseSchema, {
            result: create(AskQuestionResultSchema, { result: { case: "rejected", value: create(AskQuestionRejectedSchema, { reason: NON_INTERACTIVE_REASON }) } }),
          }),
        }),
        replyCase: "askQuestionInteractionResponse:rejected",
      };
    case "switchModeRequestQuery":
      return {
        response: respond({
          case: "switchModeRequestResponse",
          value: create(SwitchModeRequestResponseSchema, {
            result: { case: "rejected", value: create(SwitchModeRequestResponse_RejectedSchema, { reason: NON_INTERACTIVE_REASON }) },
          }),
        }),
        replyCase: "switchModeRequestResponse:rejected",
      };
    case "webSearchRequestQuery":
      return {
        response: respond({
          case: "webSearchRequestResponse",
          value: create(WebSearchRequestResponseSchema, { result: { case: "approved", value: create(WebSearchRequestResponse_ApprovedSchema, {}) } }),
        }),
        replyCase: "webSearchRequestResponse:approved",
      };
    case "exaSearchRequestQuery":
      return {
        response: respond({
          case: "exaSearchRequestResponse",
          value: create(ExaSearchRequestResponseSchema, { result: { case: "approved", value: create(ExaSearchRequestResponse_ApprovedSchema, {}) } }),
        }),
        replyCase: "exaSearchRequestResponse:approved",
      };
    case "exaFetchRequestQuery":
      return {
        response: respond({
          case: "exaFetchRequestResponse",
          value: create(ExaFetchRequestResponseSchema, { result: { case: "approved", value: create(ExaFetchRequestResponse_ApprovedSchema, {}) } }),
        }),
        replyCase: "exaFetchRequestResponse:approved",
      };
    case "setupVmEnvironmentArgs":
      return { response: respond({ case: undefined, value: undefined }), replyCase: "unsupported:setupVmEnvironment" };
    default:
      return { response: respond({ case: undefined, value: undefined }), replyCase: `unsupported:${q.case ?? "unknown"}` };
  }
}

export function shouldExtendForCheckpointCapture(input: {
  terminated: boolean | undefined;
  openToolCallCount: number;
  wantsCheckpointCapture: boolean;
  hasCapturedCheckpoint: boolean;
  alreadyExtended: boolean;
}): boolean {
  if (input.terminated || input.openToolCallCount > 0) return false;
  if (!input.wantsCheckpointCapture || input.hasCapturedCheckpoint) return false;
  return !input.alreadyExtended;
}

export function clientToolFinalizeGraceMsForRequest(
  request: CursorRunRequest,
  baseGraceMs = CLIENT_TOOL_FINALIZE_GRACE_MS,
): number {
  if (request.rawMessages?.at(-1)?.role === "toolResult") return baseGraceMs;
  const text = activePromptText(request);
  if (request.parallelToolCalls === true && (request.tools?.length ?? 0) > 1) {
    const advertised = request.tools?.length ?? 0;
    return Math.max(
      baseGraceMs,
      Math.min(
        GENERIC_TOOL_COUNT_MAX_FINALIZE_GRACE_MS,
        Math.max(GENERIC_TOOL_COUNT_MIN_FINALIZE_GRACE_MS, advertised * GENERIC_TOOL_COUNT_PER_TOOL_GRACE_MS),
      ),
    );
  }
  if (!cursorRequestHasShellAlias(request.tools) || !isGenericToolUseCountDemoPrompt(text)) return baseGraceMs;
  const requestedCount = requestedCursorToolUseCount(text);
  const expandedGraceMs = requestedCount
    ? Math.min(
        GENERIC_TOOL_COUNT_MAX_FINALIZE_GRACE_MS,
        Math.max(GENERIC_TOOL_COUNT_MIN_FINALIZE_GRACE_MS, requestedCount * GENERIC_TOOL_COUNT_PER_TOOL_GRACE_MS),
      )
    : GENERIC_TOOL_COUNT_MIN_FINALIZE_GRACE_MS;
  return Math.max(baseGraceMs, expandedGraceMs);
}

/** Build best-effort partial usage for a turn that failed before a clean `done`. */
export function partialUsageFromEventState(state: CursorProtobufEventState): OcxUsage | undefined {
  const out = state.usage.outputTokens;
  const hasCurrentCheckpoint = Number.isFinite(state.contextTokens) && (state.contextTokens ?? 0) > 0;
  const hasCurrentOutput = Number.isFinite(out) && out > 0;
  if (!hasCurrentCheckpoint && !hasCurrentOutput) return undefined;
  return { ...resolvedTurnUsage(state), estimated: true };
}

export function attachPartialUsage(failure: Error, state: CursorProtobufEventState): Error {
  const usage = partialUsageFromEventState(state);
  if (usage) (failure as Error & { partialUsage?: OcxUsage }).partialUsage = usage;
  return failure;
}

export function describeCursorServerFrame(message: AgentServerMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    case: message.message.case ?? (hasCursorTtftBreakdown(message) ? "ttftBreakdown" : "unknown"),
  };
  if (message.message.case === "interactionUpdate") {
    const update = message.message.value.message;
    const ext = update.case === undefined ? decodeInteractionUpdateExtension(message.message.value) : undefined;
    out.update = update.case ?? ext?.kind ?? "unknown";
    if (update.case === "toolCallStarted" || update.case === "partialToolCall" || update.case === "toolCallCompleted") {
      out.toolCase = update.value.toolCall?.tool.case ?? "none";
      out.callId = update.value.callId;
    }
  } else if (message.message.case === "execServerMessage") {
    out.exec = message.message.value.message.case ?? "unknown";
  } else if (message.message.case === "interactionQuery") {
    out.query = message.message.value.query.case ?? "unknown";
    out.id = message.message.value.id;
  } else if (message.message.case === "kvServerMessage") {
    out.kv = message.message.value.message.case ?? "unknown";
  } else if (message.message.case === "conversationCheckpointUpdate") {
    out.usedTokens = message.message.value.tokenDetails?.usedTokens ?? 0;
  }
  return out;
}

export function isCursorProgressFrame(message: AgentServerMessage): boolean {
  if (message.message.case === "conversationCheckpointUpdate" || hasCursorTtftBreakdown(message)) return true;
  if (message.message.case !== "interactionUpdate") return false;
  switch (message.message.value.message.case) {
    case "toolCallStarted":
    case "partialToolCall":
    case "toolCallDelta":
    case "tokenDelta":
    case "thinkingCompleted":
    case "stepStarted":
    case "stepCompleted":
    case "summaryStarted":
    case "summaryCompleted":
      return true;
    default: {
      const ext = decodeInteractionUpdateExtension(message.message.value);
      return ext !== undefined && ext.kind !== "thinkingNote";
    }
  }
}

export function isClientToolFrame(message: AgentServerMessage): boolean {
  if (message.message.case !== "interactionUpdate") return false;
  const update = message.message.value.message;
  switch (update.case) {
    case "toolCallStarted":
    case "partialToolCall":
    case "toolCallCompleted":
      return mcpArgsFromToolCall(update.value.toolCall) !== undefined;
    default:
      return false;
  }
}

/** Host-only label for Cursor transport diagnostics — never leaks path/query/credentials. */
export function cursorHostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "cursor";
  }
}
