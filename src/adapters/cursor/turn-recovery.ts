/** Identity derivation, checkpoint commit/cleanup, retry/remint decisions, and error mapping for Cursor turns. */
import { createHash } from "node:crypto";
import { debugProviderDiagnostic } from "../../lib/debug";
import { isDebugEnabled } from "../../lib/debug-settings";
import { estimateTokens } from "../../lib/token-estimate";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { decodeCursorJwtPayload } from "../../oauth/cursor";
import { adapterFailureFromMessage } from "../../lib/errors";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import { normalizeCursorIdentityScope } from "./bounded-map";
import { cursorLiveRosterScope } from "./catalog";
import {
  commitCursorCheckpoint,
  cursorCheckpointRefHash,
  cursorCheckpointShape,
  invalidateCursorCheckpoint,
} from "./checkpoint-store";
import type { ActiveCursorClientToolTraceTurn } from "./client-tool-trace";
import {
  isCursorInvalidArgumentError,
  isCursorOverflowRemintCandidate,
  isCursorRootEnvelopeError,
  safeCursorErrorMessage,
  type CursorSizeContext,
} from "./cursor-errors";
import { cursorCheckpointModelAffinityId, inferCursorContextWindow, isCursorExternalWireModel } from "./discovery";
import {
  CURSOR_ECHO_RETRY_CONTINUATION_TEXT,
  CURSOR_ROUTING_COMMENTARY_RETRY_TEXT,
  CursorRoutingCommentaryError,
  CursorToolResultEchoError,
} from "./envelope-echo";
import { CursorMissingCredentialError, resolveCursorToken } from "./live-transport";
import {
  createCursorRequest,
  cursorClientThreadOwner,
  cursorConversationIdentityScope,
  cursorCoveredPrefixDigest,
  cursorInstructionDigest,
} from "./request-builder";
import {
  clearCursorEnvelopeEchoRemint,
  clearCursorIncompleteToolRemint,
  cursorEnvelopeEchoRemintScopeKey,
  cursorIncompleteToolRemintScopeKey,
  cursorOverflowRemintScopeKey,
  markCursorOverflowSurfaced,
  recordCursorEnvelopeEchoRemint,
  recordCursorIncompleteToolRemint,
  recordCursorOverflowRemint,
  rememberCursorConversationRewrite,
  rememberCursorThreadConversation,
  shouldSkipCursorOverflowRemint,
  shouldSurfaceCursorOverflowFirst,
} from "./thread-continuity";
import { cursorPrincipalCheckpointKey } from "./principal-checkpoint";
import { CursorTransportDisabledError } from "./transport";
import { isRetryableCursorError } from "./transport-retry";
import type { CursorRunRequest } from "./types";

const CURSOR_TRANSPORT_DISABLED_MESSAGE = [
  "An explicit disabled Cursor transport was injected.",
  "Production Cursor requests use live transport when a Cursor access token is configured.",
].join(" ");

function safeCursorTransportError(err: unknown, sizeContext?: CursorSizeContext): string {
  if (err instanceof CursorTransportDisabledError) return CURSOR_TRANSPORT_DISABLED_MESSAGE;
  if (err instanceof CursorMissingCredentialError) {
    return "Cursor live transport is enabled, but no Cursor access token is configured. Set provider.apiKey or OPENCODEX_CURSOR_TEST_TOKEN.";
  }
  if (isCursorRootEnvelopeError(err)) {
    return err instanceof Error ? `Cursor invalid request: ${err.message}` : "Cursor invalid request";
  }
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : undefined;
  return message ? safeCursorErrorMessage(message, sizeContext) : "Cursor upstream error: transport failed before completion.";
}

export function cursorRequestSizeContext(request: {
  modelId: string;
  _cursorIdentityScope?: string;
  system: string[];
  messages: { content: string }[];
}): CursorSizeContext {
  const text = [...request.system, ...request.messages.map(message => message.content)].join("\n");
  return {
    estimatedInputTokens: estimateTokens(text, request.modelId),
    contextWindow: inferCursorContextWindow(request.modelId, {
      identityScope: request._cursorIdentityScope,
    }),
  };
}

/** Resolve credential token, live-roster scope, and tenant-namespaced identity scope once per turn. */
export function resolveCursorTurnIdentity(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
  headers?: Headers,
): { token?: string; liveRosterScope?: string } {
  let token: string | undefined;
  try {
    token = resolveCursorToken(provider, headers);
  } catch {
    return {};
  }
  const liveRosterScope = cursorLiveRosterScope(provider.baseUrl, token);
  if (!parsed._cursorIdentityScope) {
    const jwtSub = decodeCursorJwtPayload(token)?.sub;
    const identitySeed = typeof jwtSub === "string" && jwtSub.trim() ? `sub:${jwtSub.trim()}` : token;
    parsed._cursorIdentityScope = createHash("sha256")
      .update("ocx:cursor:acct:")
      .update(identitySeed)
      .digest("hex")
      .slice(0, 16);
  }
  return { token, liveRosterScope };
}

export function commitCapturedCursorCheckpoint(input: {
  parsed: OcxParsedRequest;
  activeRequest: CursorRunRequest;
  captured?: Uint8Array;
  replayUnsafe: boolean;
  emittedClientTool: boolean;
  capturedAfterClientTool: boolean;
}): void {
  const { parsed, activeRequest, captured, replayUnsafe, emittedClientTool, capturedAfterClientTool } = input;
  const toolSuspendedCommit =
    emittedClientTool
    && capturedAfterClientTool
    && isCursorExternalWireModel(activeRequest.modelId);
  if (
    replayUnsafe
    || (emittedClientTool && !toolSuspendedCommit)
    || activeRequest.contextUsageStoreCheckpoints === false
    || !captured
    || captured.byteLength === 0
  ) {
    debugProviderDiagnostic("cursor", "checkpoint-commit-refused", {
      replayUnsafe,
      emittedClientTool,
      capturedAfterClientTool,
      externalModel: isCursorExternalWireModel(activeRequest.modelId),
      storeCheckpoints: activeRequest.contextUsageStoreCheckpoints !== false,
      capturedBytes: captured?.byteLength ?? 0,
      capturedShape: isDebugEnabled() ? cursorCheckpointShape(captured) : undefined,
    });
    return;
  }
  const previousRef = parsed._providerContinuation?.cursor?.checkpointRef;
  const coveredMessageCount = parsed.context.messages.length;
  const systemDigest = cursorInstructionDigest(parsed);
  const scopedIdentity = cursorConversationIdentityScope(parsed);
  const checkpointRef = commitCursorCheckpoint({
    conversationId: activeRequest.conversationId,
    identityScope: scopedIdentity,
    modelId: cursorCheckpointModelAffinityId(activeRequest.modelId),
    checkpointBytes: captured,
    coveredMessageCount,
    prefixDigest: cursorCoveredPrefixDigest(parsed, coveredMessageCount),
    systemDigest,
    principalKey: cursorClientThreadOwner(parsed) || parsed._cursorIsolateConversation === true
      ? undefined
      : cursorPrincipalCheckpointKey(parsed, systemDigest, activeRequest._replyFingerprint),
    toolSuspended: toolSuspendedCommit,
  });
  if (!checkpointRef) return;
  if (previousRef && previousRef !== checkpointRef) invalidateCursorCheckpoint(previousRef);
  parsed._providerContinuation = {
    ...(parsed._providerContinuation ?? {}),
    cursor: {
      ...(parsed._providerContinuation?.cursor ?? {}),
      conversationId: activeRequest.conversationId,
      checkpointUsable: !toolSuspendedCommit,
      checkpointRef,
    },
  };
  debugProviderDiagnostic("cursor", "checkpoint-continuation", {
    mode: activeRequest.continuationMode ?? "full-replay",
    conversationHash: activeRequest.conversationId.slice(0, 16),
    checkpointRefHash: cursorCheckpointRefHash(checkpointRef),
    checkpointBytes: captured.byteLength,
    wireModel: activeRequest.modelId,
    ...(toolSuspendedCommit ? { toolSuspended: true } : {}),
  });
}

export function remintCursorTurnRequest(input: {
  parsed: OcxParsedRequest;
  failedConversationId: string;
  liveRosterScope?: string;
  traceTurn?: ActiveCursorClientToolTraceTurn;
  rekeyContextUsage: (fromConversationId: string, toConversationId: string) => void;
}): CursorRunRequest {
  const { parsed, failedConversationId, liveRosterScope, traceTurn, rekeyContextUsage } = input;
  parsed._cursorConversationId = undefined;
  const next: CursorRunRequest = {
    ...createCursorRequest(parsed, { forceFreshConversation: true, liveRosterScope }),
    _cursorIdentityScope: normalizeCursorIdentityScope(parsed._cursorIdentityScope),
    _clientToolTraceDecided: true,
    ...(traceTurn ? { _clientToolTraceTurn: traceTurn } : {}),
  };
  traceTurn?.updateConversationId(next.conversationId);
  rekeyContextUsage(failedConversationId, next.conversationId);
  parsed._cursorConversationId = next.conversationId;
  const threadOwner = cursorClientThreadOwner(parsed);
  const scopedIdentity = cursorConversationIdentityScope(parsed);
  if (parsed._cursorIsolateConversation !== true) {
    rememberCursorConversationRewrite(failedConversationId, next.conversationId, scopedIdentity);
    if (threadOwner) {
      rememberCursorThreadConversation(threadOwner, next.conversationId, scopedIdentity);
    }
  }
  return next;
}

type CursorTurnRecoveryDecision =
  | { action: "echo_retry"; retryText: string; diagnostic: "envelope-echo-retry" | "routing-commentary-retry" }
  | { action: "overflow_remint" }
  | { action: "invalid_arg_remint" }
  | { action: "rethrow" };

export function decideCursorTurnRecovery(input: {
  err: unknown;
  parsed: OcxParsedRequest;
  request: CursorRunRequest;
  requestSizeContext?: CursorSizeContext;
  lastRawIsToolResult: boolean;
  emittedOutput: boolean;
  replayUnsafe: boolean;
  aborted: boolean;
}): CursorTurnRecoveryDecision {
  const { err, parsed, request, requestSizeContext, lastRawIsToolResult, emittedOutput, replayUnsafe, aborted } = input;
  if (!aborted) invalidateCursorCheckpoint(request._principalCheckpointRef);
  if (emittedOutput || replayUnsafe || aborted) return { action: "rethrow" };

  if (err instanceof CursorToolResultEchoError) {
    return { action: "echo_retry", retryText: CURSOR_ECHO_RETRY_CONTINUATION_TEXT, diagnostic: "envelope-echo-retry" };
  }
  if (err instanceof CursorRoutingCommentaryError) {
    return { action: "echo_retry", retryText: CURSOR_ROUTING_COMMENTARY_RETRY_TEXT, diagnostic: "routing-commentary-retry" };
  }
  if (lastRawIsToolResult) return { action: "rethrow" };

  const overflowRemintSafe = parsed._cursorIsolateConversation !== true && request.contextUsageStoreCheckpoints !== false;
  const overflowScopeKey = cursorOverflowRemintScopeKey(cursorClientThreadOwner(parsed), cursorConversationIdentityScope(parsed));
  if (overflowScopeKey && overflowRemintSafe && isCursorOverflowRemintCandidate(err, requestSizeContext)) {
    if (shouldSkipCursorOverflowRemint(overflowScopeKey)) return { action: "rethrow" };
    if (shouldSurfaceCursorOverflowFirst(overflowScopeKey)) {
      markCursorOverflowSurfaced(overflowScopeKey);
      return { action: "rethrow" };
    }
    return recordCursorOverflowRemint(overflowScopeKey) ? { action: "overflow_remint" } : { action: "rethrow" };
  }
  if (isCursorInvalidArgumentError(err) && isCursorExternalWireModel(request.modelId)) {
    return { action: "invalid_arg_remint" };
  }
  return { action: "rethrow" };
}

function applyNextTurnRemintBudget(input: {
  triggered: boolean;
  completedNormally: boolean;
  scopeKey: string | null;
  record: (scopeKey: string) => boolean;
  clear: (scopeKey: string) => void;
  remintDiag: string;
  exhaustedDiag: string;
  request: CursorRunRequest;
  inheritedCheckpointRef?: string;
  remint: () => void;
}): void {
  const { triggered, completedNormally, scopeKey, record, clear, remintDiag, exhaustedDiag, request, inheritedCheckpointRef, remint } = input;
  if (!scopeKey) return;
  if (triggered) {
    if (record(scopeKey)) {
      if (inheritedCheckpointRef) invalidateCursorCheckpoint(inheritedCheckpointRef);
      debugProviderDiagnostic("cursor", remintDiag, {
        wireModel: request.modelId,
        conversationHash: request.conversationId.slice(0, 16),
      });
      remint();
    } else {
      debugProviderDiagnostic("cursor", exhaustedDiag, {
        wireModel: request.modelId,
        conversationHash: request.conversationId.slice(0, 16),
      });
    }
  } else if (completedNormally) {
    clear(scopeKey);
  }
}

export function applyPostTurnRemintAndCleanup(input: {
  parsed: OcxParsedRequest;
  request: CursorRunRequest;
  inheritedCheckpointRef?: string;
  completedNormally: boolean;
  sawIncompleteToolCall: boolean;
  sawMidstreamEnvelopeEcho: boolean;
  remint: () => void;
}): void {
  const { parsed, request, inheritedCheckpointRef, completedNormally, sawIncompleteToolCall, sawMidstreamEnvelopeEcho, remint } = input;
  const nonIsolated = parsed._cursorIsolateConversation !== true && request.contextUsageStoreCheckpoints !== false;
  const threadOwner = cursorClientThreadOwner(parsed);
  const scopedIdentity = cursorConversationIdentityScope(parsed);

  applyNextTurnRemintBudget({
    triggered: sawIncompleteToolCall,
    completedNormally,
    scopeKey: nonIsolated ? cursorIncompleteToolRemintScopeKey(threadOwner, scopedIdentity) : null,
    record: recordCursorIncompleteToolRemint,
    clear: clearCursorIncompleteToolRemint,
    remintDiag: "incomplete-tool-remint",
    exhaustedDiag: "incomplete-tool-remint-exhausted",
    request,
    inheritedCheckpointRef,
    remint,
  });

  applyNextTurnRemintBudget({
    triggered: sawMidstreamEnvelopeEcho && !sawIncompleteToolCall,
    completedNormally: completedNormally && !sawIncompleteToolCall,
    scopeKey: nonIsolated ? cursorEnvelopeEchoRemintScopeKey(threadOwner, scopedIdentity, request.conversationId) : null,
    record: recordCursorEnvelopeEchoRemint,
    clear: clearCursorEnvelopeEchoRemint,
    remintDiag: "midstream-envelope-echo-remint",
    exhaustedDiag: "midstream-envelope-echo-remint-exhausted",
    request,
    inheritedCheckpointRef,
    remint,
  });

  if (sawIncompleteToolCall || !completedNormally) invalidateCursorCheckpoint(request._principalCheckpointRef);

  if (request.checkpointInvalidationReason && request.checkpointInvalidationReason !== "missing_ref") {
    invalidateCursorCheckpoint(inheritedCheckpointRef);
    debugProviderDiagnostic("cursor", "checkpoint-invalidated", { reason: request.checkpointInvalidationReason });
  } else if (!completedNormally && request.checkpointInvalidationReason) {
    debugProviderDiagnostic("cursor", "checkpoint-invalidated", { reason: request.checkpointInvalidationReason });
  }

  if (!nonIsolated) {
    const inherited = parsed._providerContinuation?.cursor;
    if (inherited) {
      const { checkpointRef: _ignoredCheckpointRef, ...cursorWithoutCheckpointRef } = inherited;
      parsed._providerContinuation = {
        ...(parsed._providerContinuation ?? {}),
        cursor: cursorWithoutCheckpointRef,
      };
    }
  }
}

type CursorErrorFields = Partial<Pick<Extract<AdapterEvent, { type: "error" }>, "status" | "errorType" | "code" | "retryable">>;

/** Structured fields for a failed turn, agreeing with what the bridge would infer from the same message. */
function cursorErrorFields(err: unknown, message: string): CursorErrorFields {
  if (err instanceof CursorTransportDisabledError) return {};
  if (isTranslatorBudgetExceededError(err)) return { status: 502, errorType: "upstream_error", code: "translation_buffer_limit" };
  if (isCursorRootEnvelopeError(err)) {
    return { status: 400, errorType: "invalid_request_error", code: "cursor_root_envelope_limit", retryable: false };
  }
  if (err instanceof CursorMissingCredentialError) {
    return { status: 401, errorType: "authentication_error", code: err.code, retryable: false };
  }
  const { httpStatus, error } = adapterFailureFromMessage(message);
  // The client-facing prefix says "authentication" for both; only a credential failure merits a 401 replay.
  if (httpStatus === 401 && /permission[_ ]denied/i.test(message) && !/unauthenticated/i.test(message)) {
    return { status: 403, errorType: "permission_error", code: "permission_denied", retryable: false };
  }
  const own = err as { status?: unknown; code?: unknown } | null | undefined;
  const ownStatus = typeof own?.status === "number" && own.status >= 400 && own.status <= 599 ? own.status : undefined;
  const code = ownStatus !== undefined && typeof own?.code === "string" ? own.code : error.code;
  const status = ownStatus ?? httpStatus;
  const retryable = status === 429 || status === 503 || status === 504 || isRetryableCursorError(err);
  return {
    status,
    ...(ownStatus === undefined || ownStatus === httpStatus ? { errorType: error.type } : {}),
    ...(code ? { code } : {}),
    ...(retryable || status < 500 ? { retryable } : {}),
  };
}

export function emitCursorTurnError(
  emit: (event: AdapterEvent) => void,
  err: unknown,
  requestSizeContext?: CursorSizeContext,
): void {
  const partialUsage = (err as { partialUsage?: OcxUsage }).partialUsage;
  const message = isTranslatorBudgetExceededError(err)
    ? "upstream translation buffer exceeded the safe limit"
    : safeCursorTransportError(err, requestSizeContext);
  emit({
    type: "error",
    message,
    ...cursorErrorFields(err, message),
    ...(partialUsage ? { usage: partialUsage } : {}),
  });
}
