import http2 from "node:http2";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { namespacedToolName } from "../../types";
import { releaseCursorBlobRequestScope, type CursorBlobRequestScopeToken } from "./blob-store";
import type { ActiveCursorClientToolTraceTurn } from "./client-tool-trace";
import { isCursorExternalWireModel } from "./discovery";
import { effectiveCursorNativeExecAllow } from "./exec-policy";
import type { AgentServerMessage } from "./gen/agent_pb";
import { sameHeldRunToolSelection } from "./held-run";
import { closeHeldCursorRun, parkCursorRunForReuse } from "./held-run-transport";
import type { CursorHttp1BidiConnection } from "./http1-bidi";
import { prepareCursorRawMessages, resolveActiveCursorImages } from "./images";
import { dispatchCursorServerMessage, observeCursorMcpPayload } from "./live-transport-dispatch";
import {
  CHECKPOINT_CAPTURE_GRACE_MS, CLIENT_TOOL_FINALIZE_GRACE_MS,
  clientToolFinalizeGraceMsForRequest, cursorContextUsageTracker,
  resolveCursorToken, shouldExtendForCheckpointCapture,
} from "./live-transport-protocol";
import { openCursorTransportStream, runCursorTransportLoop, startCursorTransportHeartbeat } from "./live-transport-session";
import { resolveMcpServers } from "./mcp-config";
import { CursorMcpManager } from "./mcp-manager";
import type { CursorNativeExecContext } from "./native-exec";
import { desktopDepsFromConfig } from "./native-exec-desktop";
import { buildMcpToolDefinitions, mcpDepsFromManager } from "./native-exec-mcp";
import { terminateBackgroundShellsForSession, type BackgroundShellTerminationReport } from "./native-exec-shell";
import type { CursorNativeToolDeps } from "./native-exec-tools";
import { CursorForegroundShellOwner } from "./native-foreground-shell";
import { createCursorProtobufEventState, type CursorProtobufEventState } from "./protobuf-events";
import { activePromptText, prepareCursorRunRequest } from "./protobuf-request";
import { cursorRequestMessagesFromRaw } from "./request-builder";
import {
  REAL_STREAM_HEALTH_CLOCK, applyCursorTransportFlowControl, armCursorStreamHealthTimer,
  releaseCursorTransportBytes, reserveCursorTransportBytes, scheduleCursorTurnEndedClose,
} from "./stream-health-watchdog";
import { finalizeAfterDrain } from "./stream-pipeline";
import {
  buildCursorToolDefinitions, cursorRequestAdvertisesApplyPatch, cursorToolArgNormalizeSchema,
  cursorToolWireName, cursorToolsForActivePrompt, isCursorSyntheticStructuredEditTool,
} from "./tool-definitions";
import { cursorNativeExecRedirectHint, cursorUsesPlainToolWording } from "./tool-wording";
import type {
  CursorStreamBinding, CursorStreamHealthClock, CursorStreamHost, CursorStreamPipeline,
  CursorTransport, CursorTransportFactoryInput, CursorTurnHandlers, HeldCursorExec, HeldCursorResume,
} from "./transport";
import type { CursorClientMessage, CursorRunRequest, CursorServerMessage } from "./types";

export { armTimeoutDestroyFallback, createTerminalSettler, finalizeAfterDrain, parseConnectEndStreamError } from "./stream-pipeline";
export {
  CursorMissingCredentialError, clientToolFinalizeGraceMsForRequest, isClientToolFrame,
  partialUsageFromEventState, planInteractionQueryReply, planMcpArgsHandling,
  rekeyCursorContextUsage, resolveCursorToken, shouldExtendForCheckpointCapture, type McpArgsPlan,
} from "./live-transport-protocol";

export class LiveCursorTransport implements CursorStreamHost {
  pipeline?: CursorStreamPipeline;
  currentBinding?: CursorStreamBinding;
  heldRunKey?: string;
  heldModelId?: string;
  heldPolicy?: string;
  heldPending: HeldCursorExec[] = [];
  heldResume?: HeldCursorResume;
  parked = false;
  resumeCommitted?: boolean;
  parkedBudget?: TranslatorBudget;
  session?: http2.ClientHttp2Session;
  stream?: http2.ClientHttp2Stream;
  http1Connection?: CursorHttp1BidiConnection;
  heartbeat?: ReturnType<typeof setInterval>;
  firstFrameTimer?: ReturnType<typeof setTimeout>;
  private turnEndedCloseTimer?: ReturnType<typeof setTimeout>;
  private streamHealthTimer?: ReturnType<typeof setTimeout>;
  lastInboundFrameAt = 0;
  lastMeaningfulFrameAt = 0;
  streamHealthFail?: (error: Error) => void;
  readonly streamHealthClock: CursorStreamHealthClock;
  committed = false;
  expectedClose = false;
  frameAbort?: AbortController;
  afterReceivedFrames?: (run: () => void) => void;
  finishSuspendedRun?: () => void;
  emittedTerminal = false;
  pendingFinalize?: ReturnType<typeof setTimeout>;
  pendingFinalizeRun?: () => void;
  checkpointGraceExtended = false;
  private wantsCheckpointCapture = false;
  private readonly clientToolFinalizeGraceMs: number;
  private activeClientToolFinalizeGraceMs: number;
  readonly token: string;
  private readonly mcpManager?: CursorMcpManager;
  translatorBudget: TranslatorBudget;
  pendingTransportFrames = 0;
  pendingCompressedDecodes = 0;
  private transportHighWaterPaused = false;
  transportBacklogPartialOnly = true;
  transportBufferedBytes = 0;
  private readonly desktopDeps: CursorNativeToolDeps;
  execContext: CursorNativeExecContext = {};
  private mcpPrepared?: Promise<void>;
  releaseMcpObservation?: () => void;
  blobRequestScope?: CursorBlobRequestScopeToken;
  readonly foregroundShellOwner = new CursorForegroundShellOwner();
  requestSignal?: AbortSignal;
  private shellCleanup?: Promise<BackgroundShellTerminationReport>;
  turnStartedAt = 0;
  framesReceived = 0;
  sawAssistantText = false;
  firstFrameAt?: number;
  firstFrameLogged = false;
  traceSession?: ActiveCursorClientToolTraceTurn;
  readonly sessionId: string;
  private readonly shellOwnerId = crypto.randomUUID();
  capturedCheckpointBytes?: Uint8Array;

  constructor(public input: CursorTransportFactoryInput) {
    this.sessionId = input.sessionId?.trim() || crypto.randomUUID();
    this.translatorBudget = input.translatorBudget;
    this.token = resolveCursorToken(input.provider, input.headers);
    this.clientToolFinalizeGraceMs = input.clientToolFinalizeGraceMs ?? CLIENT_TOOL_FINALIZE_GRACE_MS;
    this.activeClientToolFinalizeGraceMs = this.clientToolFinalizeGraceMs;
    this.streamHealthClock = input.streamHealthClock ?? REAL_STREAM_HEALTH_CLOCK;
    this.desktopDeps = desktopDepsFromConfig(input.provider.desktopExecutor);
    this.execContext = {
      ...this.desktopDeps,
      sessionId: this.shellOwnerId,
      unsafeAllowNativeLocalExec: effectiveCursorNativeExecAllow(input.provider, input.requestDeclaresFullAccess === true),
    };
    const servers = resolveMcpServers(input.provider);
    if (servers.length > 0) {
      this.mcpManager = new CursorMcpManager(servers, {
        log: message => console.warn(message),
        maxTools: input.provider.mcpMaxTools,
        maxSchemaBytes: input.provider.mcpMaxSchemaBytes,
        maxResultBytes: input.provider.mcpMaxResultBytes,
      });
    }
  }

  private prepareMcp(): Promise<void> {
    if (!this.mcpManager) return Promise.resolve();
    if (!this.mcpPrepared) {
      this.mcpPrepared = (async () => {
        try {
          const mcpToolDefs = await buildMcpToolDefinitions(this.mcpManager!);
          observeCursorMcpPayload(this, mcpToolDefs);
          this.execContext = {
            ...this.desktopDeps,
            ...mcpDepsFromManager(this.mcpManager!),
            mcpToolDefs,
            sessionId: this.shellOwnerId,
            unsafeAllowNativeLocalExec: effectiveCursorNativeExecAllow(this.input.provider, this.input.requestDeclaresFullAccess === true),
          };
        } catch (err) {
          throw new Error(`Cursor MCP preparation failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      })();
    }
    return this.mcpPrepared;
  }

  toJSON(): Record<string, string> { return { type: "LiveCursorTransport", credential: "redacted" }; }

  run(request: CursorRunRequest, signal?: AbortSignal): AsyncIterable<CursorServerMessage> {
    return runCursorTransportLoop(
      this, request, signal,
      () => this.releaseBlobRequestScope(),
      (req, sig, handlers) => this.startTurn(req, sig, handlers),
    );
  }

  writeClient(_message: CursorClientMessage): void {}
  reserveTransportBytes(bytes: number): void { reserveCursorTransportBytes(this, bytes); }
  releaseTransportBytes(bytes: number): void { releaseCursorTransportBytes(this, bytes); }
  updateTransportFlowControl(): void {
    this.transportHighWaterPaused = applyCursorTransportFlowControl(this, this.transportHighWaterPaused);
  }
  writeConnectFrame(frame: Uint8Array): void {
    if (this.http1Connection) this.http1Connection.write(frame);
    else this.stream?.write(frame);
  }
  requestCommitted(): boolean { return this.resumeCommitted ?? this.committed; }
  armHeldRun(key: string, modelId: string, policy: string): void {
    this.heldRunKey = key;
    this.heldModelId = modelId;
    this.heldPolicy = policy;
  }
  adoptHeldRun(input: CursorTransportFactoryInput, resume: HeldCursorResume): this {
    this.input = input;
    this.heldResume = resume;
    return this;
  }
  closeHeld(): Promise<void> { return closeHeldCursorRun(this); }

  clearFirstFrameTimer(): void {
    if (!this.firstFrameTimer) return;
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = undefined;
  }

  clearStreamHealthTimer(): void {
    if (this.streamHealthTimer) {
      this.streamHealthClock.clearTimeout(this.streamHealthTimer);
      this.streamHealthTimer = undefined;
    }
    this.streamHealthFail = undefined;
  }

  noteInboundFrame(livenessOnly: boolean): void {
    const now = this.streamHealthClock.now();
    this.lastInboundFrameAt = now;
    if (!livenessOnly) this.lastMeaningfulFrameAt = now;
    if (this.streamHealthFail) {
      armCursorStreamHealthTimer(this, this.streamHealthFail, this.streamHealthTimer, t => { this.streamHealthTimer = t; });
    }
  }

  markProtocolComplete(): void {
    this.expectedClose = true;
    this.clearPendingFinalize();
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
    this.clearFirstFrameTimer();
    this.clearStreamHealthTimer();
  }

  startShellCleanup(): Promise<BackgroundShellTerminationReport> {
    if (!this.shellCleanup) {
      const foregroundCleanup = this.foregroundShellOwner.close();
      this.shellCleanup = Promise.all([
        terminateBackgroundShellsForSession(this.shellOwnerId),
        foregroundCleanup,
      ]).then(([backgroundReport]) => backgroundReport);
    }
    return this.shellCleanup;
  }

  async close(): Promise<void> {
    if (this.parked) return;
    this.frameAbort?.abort();
    const shellCleanup = this.startShellCleanup();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.turnEndedCloseTimer) clearTimeout(this.turnEndedCloseTimer);
    this.clearPendingFinalize();
    this.clearFirstFrameTimer();
    this.clearStreamHealthTimer();
    this.stream?.close();
    this.session?.close();
    this.http1Connection?.close();
    this.releaseBlobRequestScope();
    this.releaseMcpObservation?.();
    this.releaseMcpObservation = undefined;
    void this.mcpManager?.dispose();
    await shellCleanup;
  }

  cancelCursorRun(): void {
    this.frameAbort?.abort();
    void this.startShellCleanup().catch(() => undefined);
    this.expectedClose = true;
    this.finishSuspendedRun?.();
    this.clearPendingFinalize();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.clearFirstFrameTimer();
    this.clearStreamHealthTimer();
    if (this.http1Connection) {
      this.http1Connection.close();
    } else {
      try { this.stream?.close(http2.constants.NGHTTP2_CANCEL); } catch { this.stream?.destroy(); }
      this.session?.close();
    }
    this.releaseBlobRequestScope();
    this.releaseMcpObservation?.();
    this.releaseMcpObservation = undefined;
    void this.mcpManager?.dispose();
  }

  closeAfterTurnEnded(): void {
    if (this.turnEndedCloseTimer) return;
    this.turnEndedCloseTimer = scheduleCursorTurnEndedClose(this, () => { this.turnEndedCloseTimer = undefined; });
  }

  releaseBlobRequestScope(): void {
    const scope = this.blobRequestScope;
    if (!scope) return;
    this.blobRequestScope = undefined;
    releaseCursorBlobRequestScope(scope);
  }

  clearPendingFinalize(): void {
    if (this.pendingFinalize) { clearTimeout(this.pendingFinalize); this.pendingFinalize = undefined; }
    this.pendingFinalizeRun = undefined;
  }

  noteClientToolActivity(): void { this.clearPendingFinalize(); }

  scheduleClientToolFinalize(
    state: CursorProtobufEventState,
    push: (message: CursorServerMessage) => void,
    graceMsOverride?: number,
  ): void {
    this.clearPendingFinalize();
    const run = (): void => this.afterReceivedFrames?.(() => {
      if (this.pendingFinalizeRun !== run) return;
      this.pendingFinalize = undefined;
      this.pendingFinalizeRun = undefined;
      if (this.expectedClose) return;
      if (shouldExtendForCheckpointCapture({
        terminated: state.terminated,
        openToolCallCount: state.openToolCalls.size,
        wantsCheckpointCapture: this.wantsCheckpointCapture,
        hasCapturedCheckpoint: this.capturedCheckpointBytes !== undefined,
        alreadyExtended: this.checkpointGraceExtended,
      })) {
        this.checkpointGraceExtended = true;
        this.scheduleClientToolFinalize(state, push, CHECKPOINT_CAPTURE_GRACE_MS);
        return;
      }
      const terminal = finalizeAfterDrain(state);
      if (terminal.length === 0) return;
      for (const event of terminal) push(event);
      debugProviderDiagnostic("cursor", "client-tool-suspend", {
        reason: "Responses bridge owns client tools; ending turn without fake mcpResult",
        framesReceived: this.framesReceived, elapsedMs: Date.now() - this.turnStartedAt,
        graceMs: graceMsOverride ?? this.activeClientToolFinalizeGraceMs,
        checkpointGraceExtended: this.checkpointGraceExtended,
      });
      if (!parkCursorRunForReuse(this)) this.cancelCursorRun();
    });
    this.pendingFinalizeRun = run;
    this.pendingFinalize = setTimeout(run, graceMsOverride ?? this.activeClientToolFinalizeGraceMs);
  }

  prepareTurnState(activeRequest: CursorRunRequest): {
    contextUsage: ReturnType<typeof cursorContextUsageTracker.controlsForConversation>;
    buildState: (estimatedInputTokens?: number) => CursorProtobufEventState;
  } {
    const activeText = activePromptText(activeRequest);
    this.activeClientToolFinalizeGraceMs = clientToolFinalizeGraceMsForRequest(activeRequest, this.clientToolFinalizeGraceMs);
    this.wantsCheckpointCapture = activeRequest.contextUsageStoreCheckpoints !== false;
    const cursorVisibleTools = cursorToolsForActivePrompt(activeRequest.tools, activeText, activeRequest.toolChoice);
    const clientToolDefs = buildCursorToolDefinitions(cursorVisibleTools, activeRequest.toolChoice);
    const syntheticStructuredEditToolNames = new Set(
      (cursorVisibleTools ?? []).filter(isCursorSyntheticStructuredEditTool).map(tool => cursorToolWireName(tool, cursorVisibleTools)),
    );
    const freeformToolNames = new Set(
      (cursorVisibleTools ?? []).filter(tool => tool.freeform).map(tool => namespacedToolName(tool.namespace, tool.name)),
    );
    this.execContext = {
      ...this.execContext,
      clientToolDefs,
      rejectNativeFileMutations: cursorRequestAdvertisesApplyPatch(activeRequest.tools, activeRequest.toolChoice),
      structuredEditAvailable: syntheticStructuredEditToolNames.size > 0,
      nativeExecRedirectHint: cursorNativeExecRedirectHint(cursorVisibleTools, this.execContext.mcpToolDefs ?? [], activeRequest.modelId),
      plainToolWording: cursorUsesPlainToolWording(activeRequest.modelId),
    };
    const toolSchemas = new Map<string, unknown>();
    const cursorToolNameMap = new Map<string, string>();
    for (const tool of cursorVisibleTools ?? []) {
      const cursorWireName = cursorToolWireName(tool, cursorVisibleTools);
      toolSchemas.set(cursorWireName, cursorToolArgNormalizeSchema(tool));
      cursorToolNameMap.set(cursorWireName, namespacedToolName(tool.namespace, tool.name));
    }
    const contextUsage = cursorContextUsageTracker.controlsForConversation(activeRequest.conversationId, {
      clearPrior: activeRequest.contextUsageReset === true,
      storeCheckpoints: activeRequest.contextUsageStoreCheckpoints !== false,
    });
    return {
      contextUsage,
      buildState: (estimatedInputTokens?: number) => createCursorProtobufEventState({
        clientToolNames: clientToolDefs.map(tool => tool.toolName || tool.name),
        freeformToolNames, parallelToolCalls: activeRequest.parallelToolCalls,
        toolSchemas, cursorToolNameMap, syntheticStructuredEditToolNames,
        translatorBudget: this.translatorBudget, contextUsage,
        wireModelId: activeRequest.modelId, identityScope: activeRequest._cursorIdentityScope,
        ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
      }),
    };
  }

  private async startTurn(
    request: CursorRunRequest,
    signal: AbortSignal | undefined,
    handlers: CursorTurnHandlers,
  ): Promise<CursorProtobufEventState> {
    await this.prepareMcp();
    const externalToolImages = isCursorExternalWireModel(request.modelId)
      && request.rawMessages?.at(-1)?.role === "toolResult";
    const preparedRaw = await prepareCursorRawMessages(request.rawMessages, signal, { trailingToolImages: externalToolImages });
    const preparedRawMessages = preparedRaw.messages;
    const selectedImages = externalToolImages
      ? preparedRaw.images
      : await resolveActiveCursorImages(preparedRawMessages, signal, preparedRaw.images);
    const activeRequest: CursorRunRequest = {
      ...request,
      messages: preparedRawMessages === request.rawMessages ? request.messages : cursorRequestMessagesFromRaw(preparedRawMessages),
      rawMessages: preparedRawMessages,
      selectedImages,
    };
    if (this.heldRunKey && preparedRawMessages !== request.rawMessages && !sameHeldRunToolSelection(request, activeRequest)) {
      this.heldRunKey = undefined;
    }
    const turn = this.prepareTurnState(activeRequest);
    const prepared = prepareCursorRunRequest(activeRequest, {
      estimateInputTokens: turn.contextUsage.carryForwardTokens === undefined,
    });
    this.traceSession?.noteWireTools(prepared.wireTools);
    this.blobRequestScope = prepared.blobRequestScope;
    try {
      const state = turn.buildState(prepared.estimatedInputTokens);
      this.open(prepared.bytes, signal, state, handlers.push, handlers.fail, handlers.finish, handlers.parkComplete);
      return state;
    } catch (error) {
      this.releaseBlobRequestScope();
      throw error;
    }
  }

  private open(
    encodedRequest: Uint8Array,
    signal: AbortSignal | undefined,
    state: CursorProtobufEventState,
    push: (message: CursorServerMessage) => void,
    fail: (error: Error) => void,
    finish: () => void,
    parkComplete: () => void,
  ): void {
    openCursorTransportStream(this, encodedRequest, signal, state, { push, fail, finish, parkComplete });
  }

  startHeartbeat(): void { startCursorTransportHeartbeat(this); }
  capturedConversationCheckpoint(): Uint8Array | undefined { return this.capturedCheckpointBytes; }
  handleServerMessage(
    message: AgentServerMessage,
    state: CursorProtobufEventState,
    push: (message: CursorServerMessage) => void,
  ): Promise<void> {
    return dispatchCursorServerMessage(this, message, state, push);
  }
}

export function createLiveCursorTransport(input: CursorTransportFactoryInput): CursorTransport {
  return new LiveCursorTransport(input);
}

export function capturedCursorCheckpointBytes(transport: CursorTransport): Uint8Array | undefined {
  return transport.capturedConversationCheckpoint?.();
}
