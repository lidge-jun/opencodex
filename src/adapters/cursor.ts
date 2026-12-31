import { debugProviderDiagnostic } from "../lib/debug";
import { createAdapterTierMetadata } from "../providers/fastwire";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../types";
import type { ProviderAdapter, IncomingMeta } from "./base";
import { normalizeCursorIdentityScope } from "./cursor/bounded-map";
import { invalidateCursorCheckpoint } from "./cursor/checkpoint-store";
import { claimCursorClientToolTraceTurn, type ActiveCursorClientToolTraceTurn } from "./cursor/client-tool-trace";
import { isCursorBenignCancelError, isCursorIncompleteToolCallMessage, type CursorSizeContext } from "./cursor/cursor-errors";
import { cursorRequestDeclaresFullAccess } from "./cursor/exec-policy";
import { cursorHeldRunTransportFactory } from "./cursor/held-run";
import { createCursorKvStore, type CursorKvStore } from "./cursor/kv-store";
import { capturedCursorCheckpointBytes, createLiveCursorTransport, rekeyCursorContextUsage } from "./cursor/live-transport";
import { mapCursorServerMessage } from "./cursor/message-mapper";
import { createCursorRequest, cursorReasoningLog, cursorRequestEmitsFastVariant } from "./cursor/request-builder";
import { CURSOR_OVERFLOW_REMINT_MAX } from "./cursor/thread-continuity";
import type { CursorTransportFactory } from "./cursor/transport";
import { CURSOR_RETRY_ATTEMPTS, runCursorTurnWithRetry } from "./cursor/transport-retry";
import { CursorTurnOutputGuard } from "./cursor/turn-output-guard";
import {
  applyPostTurnRemintAndCleanup, commitCapturedCursorCheckpoint, cursorRequestSizeContext,
  decideCursorTurnRecovery, emitCursorTurnError, remintCursorTurnRequest, resolveCursorTurnIdentity,
} from "./cursor/turn-recovery";
import type { CursorRunRequest } from "./cursor/types";

const CURSOR_API_URL = "https://api2.cursor.sh";
interface CursorAdapterDeps {
  createTransport?: CursorTransportFactory;
  kv?: CursorKvStore;
  /** Test seam: observe/replace context-usage rekeying on conversation-id rotation. */
  rekeyContextUsage?: (fromConversationId: string, toConversationId: string) => void;
}

interface TurnRunTracker {
  physicalSends: number;
  emittedOutput: boolean;
  replayUnsafe: boolean;
  completedNormally: boolean;
  lastTransport?: { captured?: Uint8Array };
  emittedClientTool: boolean;
  sawIncompleteToolCall: boolean;
  sawMidstreamEnvelopeEcho: boolean;
  capturedAfterClientTool: boolean;
}

function emitCursorDoneWithProviderState(
  parsed: OcxParsedRequest,
  activeRequest: CursorRunRequest,
  doneEvent: Extract<AdapterEvent, { type: "done" }>,
  tracker: TurnRunTracker,
  emit: (event: AdapterEvent) => void,
): void {
  commitCapturedCursorCheckpoint({
    parsed,
    activeRequest,
    captured: tracker.lastTransport?.captured,
    replayUnsafe: tracker.replayUnsafe,
    emittedClientTool: tracker.emittedClientTool,
    capturedAfterClientTool: tracker.capturedAfterClientTool,
  });
  const inheritedCursor = parsed._providerContinuation?.cursor;
  const isolatedOrCompaction =
    parsed._cursorIsolateConversation === true
    || activeRequest.contextUsageStoreCheckpoints === false;
  const providerState = inheritedCursor
    ? {
        cursor: isolatedOrCompaction
          ? {
              conversationId: activeRequest.conversationId,
              ...(inheritedCursor.checkpointUsable !== undefined
                ? { checkpointUsable: inheritedCursor.checkpointUsable }
                : {}),
            }
          : { ...inheritedCursor, conversationId: activeRequest.conversationId },
      }
    : undefined;
  emit(providerState ? { ...doneEvent, providerState } : doneEvent);
}

async function runCursorSingleAttempt(input: {
  provider: OcxProviderConfig;
  makeTransport: CursorTransportFactory;
  kv: CursorKvStore;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  activeRequest: CursorRunRequest;
  token?: string;
  traceTurn?: ActiveCursorClientToolTraceTurn;
  tracker: TurnRunTracker;
  emit: (event: AdapterEvent) => void;
}): Promise<void> {
  const { provider, makeTransport, kv, parsed, incoming, activeRequest, token, traceTurn, tracker, emit } = input;
  const outputGuard = new CursorTurnOutputGuard({
    parsed, activeRequest, emit, traceTurn,
    onEmittedOutput: () => { tracker.emittedOutput = true; },
    onMidstreamEcho: () => { tracker.sawMidstreamEnvelopeEcho = true; },
  });
  // Resuming a held run sends only tool results, so it skips this factory.
  const freshTransport: CursorTransportFactory = options => {
    incoming.onReasoningLog?.(cursorReasoningLog(activeRequest, parsed.options.reasoning));
    return makeTransport(options);
  };
  await runCursorTurnWithRetry(
    cursorHeldRunTransportFactory(freshTransport, activeRequest, provider, token),
    {
      provider,
      headers: incoming.headers,
      translatorBudget: incoming.translatorBudget,
      requestDeclaresFullAccess: cursorRequestDeclaresFullAccess(activeRequest),
      sessionId: activeRequest.conversationId,
      ...(incoming.providerFetch ? { fetch: incoming.providerFetch } : {}),
    },
    activeRequest,
    incoming.abortSignal,
    (message, activeTransport) => {
      if (incoming.abortSignal?.aborted) {
        emit({ type: "error", message: "Cursor turn was aborted." });
        return;
      }
      if (message.type === "local_side_effect") tracker.replayUnsafe = true;
      if (message.type === "done") tracker.completedNormally = true;
      if (message.type === "tool_call_end") tracker.emittedClientTool = true;
      const captured = capturedCursorCheckpointBytes(activeTransport);
      if (captured) {
        if (captured !== tracker.lastTransport?.captured) tracker.capturedAfterClientTool = tracker.emittedClientTool;
        tracker.lastTransport = { captured };
      }
      const events = mapCursorServerMessage(message, {
        kv, writeClient: clientMessage => { void activeTransport.writeClient(clientMessage); },
      });
      for (const event of events) {
        if (event.type === "error" && isCursorIncompleteToolCallMessage(event.message)) {
          tracker.sawIncompleteToolCall = true;
        }
        if (!outputGuard.handleEvent(event)) continue;
        outputGuard.flushBeforeDone();
        emitCursorDoneWithProviderState(parsed, activeRequest, event, tracker, emit);
      }
    },
    {
      sendBudget: incoming.sendBudget,
      beforePhysicalSend: incoming.beforePhysicalSend,
      onPhysicalSend: send => incoming.onPhysicalSend?.({ ...send, ordinal: ++tracker.physicalSends }),
    },
  );
}

async function runCursorAttemptLoop(input: {
  initialRequest: CursorRunRequest;
  parsed: OcxParsedRequest;
  requestSizeContext: CursorSizeContext | undefined;
  inheritedCheckpointRef: string | undefined;
  lastRawIsToolResult: boolean;
  aborted: () => boolean;
  tracker: TurnRunTracker;
  runOnce: (activeRequest: CursorRunRequest) => Promise<void>;
  remint: (failedConversationId: string) => CursorRunRequest;
}): Promise<CursorRunRequest> {
  const { parsed, requestSizeContext, inheritedCheckpointRef, lastRawIsToolResult, aborted, tracker, runOnce, remint } = input;
  let request = input.initialRequest;
  for (;;) {
    try {
      await runOnce(request);
      return request;
    } catch (err) {
      const decision = decideCursorTurnRecovery({
        err, parsed, request, requestSizeContext, lastRawIsToolResult,
        emittedOutput: tracker.emittedOutput, replayUnsafe: tracker.replayUnsafe, aborted: aborted(),
      });
      if (decision.action === "echo_retry") {
        debugProviderDiagnostic("cursor", decision.diagnostic, {
          wireModel: request.modelId, conversationHash: request.conversationId.slice(0, 16),
        });
        request = { ...remint(request.conversationId), echoRetryContinuationText: decision.retryText };
        await runOnce(request);
        return request;
      }
      if (decision.action === "overflow_remint") {
        if (inheritedCheckpointRef) invalidateCursorCheckpoint(inheritedCheckpointRef);
        request = remint(request.conversationId);
        continue;
      }
      if (decision.action === "invalid_arg_remint") {
        request = remint(request.conversationId);
        await runOnce(request);
        return request;
      }
      throw err;
    }
  }
}

async function runCursorAdapterTurn(
  provider: OcxProviderConfig,
  deps: CursorAdapterDeps,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): Promise<void> {
  if (incoming.abortSignal?.aborted) {
    emit({ type: "error", message: "Cursor turn was aborted before start." });
    return;
  }
  let requestSizeContext: CursorSizeContext | undefined;
  let traceTurn: ActiveCursorClientToolTraceTurn | undefined;
  try {
    const makeTransport = deps.createTransport ?? createLiveCursorTransport;
    const kv = deps.kv ?? createCursorKvStore({}, incoming.translatorBudget);
    const rekeyContextUsage = deps.rekeyContextUsage ?? rekeyCursorContextUsage;
    const { token, liveRosterScope } = resolveCursorTurnIdentity(parsed, provider, incoming.headers);
    const inheritedCheckpointRef = parsed._providerContinuation?.cursor?.checkpointRef;
    const previousConversationId = parsed._cursorConversationId;

    const initialRequest: CursorRunRequest = {
      ...createCursorRequest(parsed, { liveRosterScope }),
      _cursorIdentityScope: normalizeCursorIdentityScope(parsed._cursorIdentityScope),
      _clientToolTraceDecided: true,
    };
    traceTurn = claimCursorClientToolTraceTurn(initialRequest);
    if (traceTurn) initialRequest._clientToolTraceTurn = traceTurn;
    traceTurn?.markAdapterOwned();
    requestSizeContext = cursorRequestSizeContext(initialRequest);
    if (previousConversationId && initialRequest.conversationId !== previousConversationId && parsed._cursorIsolateConversation !== true) {
      rekeyContextUsage(previousConversationId, initialRequest.conversationId);
    }
    parsed._cursorConversationId = initialRequest.conversationId;

    const tracker: TurnRunTracker = {
      physicalSends: 0, emittedOutput: false, replayUnsafe: false, completedNormally: false,
      emittedClientTool: false, sawIncompleteToolCall: false, sawMidstreamEnvelopeEcho: false, capturedAfterClientTool: false,
    };
    const runOnce = (activeRequest: CursorRunRequest) => runCursorSingleAttempt({
      provider, makeTransport, kv, parsed, incoming, activeRequest, token, traceTurn, tracker, emit,
    });
    const remint = (failedConversationId: string): CursorRunRequest => {
      tracker.lastTransport = undefined;
      return remintCursorTurnRequest({ parsed, failedConversationId, liveRosterScope, traceTurn, rekeyContextUsage });
    };

    const request = await runCursorAttemptLoop({
      initialRequest, parsed, requestSizeContext, inheritedCheckpointRef,
      lastRawIsToolResult: parsed.context.messages.at(-1)?.role === "toolResult",
      aborted: () => incoming.abortSignal?.aborted === true,
      tracker, runOnce, remint,
    });

    applyPostTurnRemintAndCleanup({
      parsed, request, inheritedCheckpointRef,
      completedNormally: tracker.completedNormally,
      sawIncompleteToolCall: tracker.sawIncompleteToolCall,
      sawMidstreamEnvelopeEcho: tracker.sawMidstreamEnvelopeEcho,
      remint: () => { remint(request.conversationId); },
    });
  } catch (err) {
    if (isCursorBenignCancelError(err)) return;
    traceTurn?.noteThrownError();
    emitCursorTurnError(emit, err, requestSizeContext);
  } finally {
    traceTurn?.finalize();
  }
}

export function createCursorAdapter(provider: OcxProviderConfig, deps: CursorAdapterDeps = {}): ProviderAdapter {
  return {
    name: "cursor",
    hostedIterationSendLimit: (2 + CURSOR_OVERFLOW_REMINT_MAX) * CURSOR_RETRY_ATTEMPTS,
    reportsPhysicalSends: true,
    tierLogForRunTurn(parsed) {
      const fast = cursorRequestEmitsFastVariant(parsed);
      return createAdapterTierMetadata(
        parsed.options.tierObservation, parsed.options.tierDecision,
        fast ? "cursor-variant" : null, fast ? "fast" : null,
      );
    },
    buildRequest() {
      return { url: provider.baseUrl || CURSOR_API_URL, method: "POST", headers: {}, body: "" };
    },
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield { type: "error", message: "Cursor adapter uses runTurn; the fetch/parseStream path is disabled." };
    },
    runTurn(parsed, incoming, emit) {
      return runCursorAdapterTurn(provider, deps, parsed, incoming, emit);
    },
  };
}
