import type http2 from "node:http2";
import type { OcxProviderConfig } from "../../types";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { AgentServerMessage, McpResult } from "./gen/agent_pb";
import type { CursorBlobRequestScopeToken } from "./blob-store";
import type { ActiveCursorClientToolTraceTurn } from "./client-tool-trace";
import type { CursorHttp1BidiConnection } from "./http1-bidi";
import type { CursorNativeExecContext } from "./native-exec";
import type { BackgroundShellTerminationReport } from "./native-exec-shell";
import type { CursorForegroundShellOwner } from "./native-foreground-shell";
import type { CursorProtobufEventState } from "./protobuf-events";
import type { CursorClientMessage, CursorRunRequest, CursorServerMessage } from "./types";

export interface CursorTransport {
  run(request: CursorRunRequest, signal?: AbortSignal): AsyncIterable<CursorServerMessage>;
  writeClient(message: CursorClientMessage): void | Promise<void>;
  close?(): void | Promise<void>;
  /** Whether the run request has been committed to the wire. */
  requestCommitted?(): boolean;
  /** Last ConversationStateStructure captured from conversationCheckpointUpdate on this transport. */
  capturedConversationCheckpoint?(): Uint8Array | undefined;
}

export interface CursorTransportFactoryInput {
  provider: OcxProviderConfig;
  translatorBudget: TranslatorBudget;
  headers?: Headers;
  /** Router-prepared fetch that preserves provider overrides and per-request pacing. */
  fetch?: typeof globalThis.fetch;
  /** Consumes the run's admission and publishes its receipt at transport dispatch. */
  onRunDispatch?: () => void;
  /** Pre-first-frame deadline (dial + first server frame). Defaults to 30s when omitted. */
  firstFrameTimeoutMs?: number;
  /** Grace (ms) between close() and the force-destroy fallback after a first-frame timeout. Defaults to 1s. */
  timeoutDestroyGraceMs?: number;
  /** T04 watchdog: maximum inbound decoded-frame silence (ms) after the first frame before the turn is failed. */
  streamSilenceFailMs?: number;
  /** T04 watchdog: maximum heartbeat/checkpoint-only traffic (ms) without turn progress before the turn is failed. */
  streamHeartbeatOnlyFailMs?: number;
  /** Grace window (ms) before a drained client-tool turn is finalized. Defaults to 50ms. */
  clientToolFinalizeGraceMs?: number;
  /** True when inbound request text carries the legacy Codex full-access sandbox marker. */
  requestDeclaresFullAccess?: boolean;
  /** Stable Cursor Connect `x-session-id` across transport rebuilds for the same client thread. */
  sessionId?: string;
  /** Test-only clock for the T04 inbound stream-health watchdog. */
  streamHealthClock?: CursorStreamHealthClock;
}

/** The three time primitives the T04 watchdog uses. Production binds all three to the globals. */
export interface CursorStreamHealthClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

/** A client tool exec Cursor is waiting on: both exec ids are echoed, `callId` is the id the client saw. */
export interface HeldCursorExec {
  id: number;
  execId: string;
  callId: string;
}

export interface HeldCursorResume {
  results: Array<{ exec: HeldCursorExec; result: McpResult }>;
}

export interface CursorTurnHandlers {
  push: (message: CursorServerMessage) => void;
  fail: (error: Error) => void;
  finish: () => void;
  parkComplete: () => void;
}

export interface CursorStreamBinding {
  state: CursorProtobufEventState;
  push: (message: CursorServerMessage) => void;
  fail: (error: Error) => void;
  finish: () => void;
  signal?: AbortSignal;
  /** Parked held-run reader: decoded messages go here and no turn timers/abort listeners are armed. */
  onMessage?: (message: AgentServerMessage) => Promise<void>;
  /** Ends the request's generator when its run is parked, without the finish closure's releases. */
  parkComplete?: () => void;
}

export interface CursorStreamIo {
  useHttp1: boolean;
  baseUrl: string;
  requestId: string;
  session?: http2.ClientHttp2Session;
  stream?: http2.ClientHttp2Stream;
}

export interface CursorStreamPipeline {
  /** The request signal was already aborted when the pipeline attached; nothing may be written. */
  aborted: boolean;
  detach: () => void;
}

/** Host surface shared by stream-pipeline, held-run-transport, and dispatch helpers without cycling on LiveCursorTransport. */
export interface CursorStreamHost extends CursorTransport {
  input: CursorTransportFactoryInput;
  readonly token: string;
  readonly sessionId: string;
  readonly streamHealthClock: CursorStreamHealthClock;
  readonly foregroundShellOwner: CursorForegroundShellOwner;
  requestSignal?: AbortSignal;
  pipeline?: CursorStreamPipeline;
  currentBinding?: CursorStreamBinding;
  heldRunKey?: string;
  heldModelId?: string;
  heldPolicy?: string;
  heldPending: HeldCursorExec[];
  heldResume?: HeldCursorResume;
  parked: boolean;
  resumeCommitted?: boolean;
  parkedBudget?: TranslatorBudget;
  session?: http2.ClientHttp2Session;
  stream?: http2.ClientHttp2Stream;
  http1Connection?: CursorHttp1BidiConnection;
  heartbeat?: ReturnType<typeof setInterval>;
  firstFrameTimer?: ReturnType<typeof setTimeout>;
  lastInboundFrameAt: number;
  lastMeaningfulFrameAt: number;
  streamHealthFail?: (error: Error) => void;
  committed: boolean;
  expectedClose: boolean;
  frameAbort?: AbortController;
  afterReceivedFrames?: (run: () => void) => void;
  finishSuspendedRun?: () => void;
  emittedTerminal: boolean;
  pendingFinalize?: ReturnType<typeof setTimeout>;
  pendingFinalizeRun?: () => void;
  checkpointGraceExtended: boolean;
  translatorBudget: TranslatorBudget;
  pendingTransportFrames: number;
  pendingCompressedDecodes: number;
  transportBacklogPartialOnly: boolean;
  transportBufferedBytes: number;
  execContext: CursorNativeExecContext;
  releaseMcpObservation?: () => void;
  blobRequestScope?: CursorBlobRequestScopeToken;
  turnStartedAt: number;
  framesReceived: number;
  sawAssistantText: boolean;
  firstFrameAt?: number;
  firstFrameLogged: boolean;
  traceSession?: ActiveCursorClientToolTraceTurn;
  capturedCheckpointBytes?: Uint8Array;

  reserveTransportBytes(bytes: number): void;
  releaseTransportBytes(bytes: number): void;
  updateTransportFlowControl(): void;
  writeConnectFrame(frame: Uint8Array): void;
  clearFirstFrameTimer(): void;
  clearStreamHealthTimer(): void;
  noteInboundFrame(livenessOnly: boolean): void;
  markProtocolComplete(): void;
  startShellCleanup(): Promise<BackgroundShellTerminationReport>;
  close(): Promise<void>;
  cancelCursorRun(): void;
  closeAfterTurnEnded(): void;
  clearPendingFinalize(): void;
  noteClientToolActivity(): void;
  scheduleClientToolFinalize(
    state: CursorProtobufEventState,
    push: (message: CursorServerMessage) => void,
    graceMsOverride?: number,
  ): void;
  prepareTurnState(activeRequest: CursorRunRequest): {
    buildState: (estimatedInputTokens?: number) => CursorProtobufEventState;
  };
  startHeartbeat(): void;
  handleServerMessage(
    message: AgentServerMessage,
    state: CursorProtobufEventState,
    push: (message: CursorServerMessage) => void,
  ): Promise<void>;
  closeHeld(): Promise<void>;
  armHeldRun(key: string, modelId: string, policy: string): void;
  adoptHeldRun(input: CursorTransportFactoryInput, resume: HeldCursorResume): CursorTransport;
}

export type CursorTransportFactory = (input: CursorTransportFactoryInput) => CursorTransport;

export class CursorTransportDisabledError extends Error {
  readonly code = "cursor_transport_disabled";

  constructor(message = "live Cursor transport is disabled") {
    super(message);
    this.name = "CursorTransportDisabledError";
  }
}

export function createDisabledCursorTransport(): CursorTransport {
  return {
    async *run() {
      throw new CursorTransportDisabledError();
    },
    writeClient() {},
    close() {},
  };
}
