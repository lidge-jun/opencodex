import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../types";
import { randomUUID } from "node:crypto";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import type { IncomingMeta } from "../base";
import { releaseOpenToolBlocks, toolBridgeInitError, type StreamMessage, type StreamParseState } from "../coding-agent/protocol";
import type { CodingAgentFailure, CodingAgentToolBridgeInput } from "../coding-agent/turn-contract";
import { fitConversationImages } from "../coding-agent/turn-images";
import { CodingAgentInputError, invalidTurnInput } from "../coding-agent/turn-input-error";
import type { ClaudeCliProfile } from "./profiles";
import { LiveClaudeProcess } from "./live-session-process";
import {
  type ClaudeResumeOwner,
  type ClaudeSessionFingerprint,
  type ClaudeSessionPoolOptions,
  type ClaudeSessionWorkspace,
} from "./session-pool";
import { createHistoryRecorder, enrichFreshUserFrame } from "./session-replay";
import { buildStableClaudeConversationInput, buildStableClaudeDeltaInput } from "./stable-replay";
import { createClaudeTurnDiagnosticsState } from "./stream-control";
import { handleClaudeInboundFrame, type ClaudeTurnFrameRuntime } from "./session-turn-frame";
import { finalizeClaudeTurn } from "./session-turn-finalize";

export async function executeTurnOnProcess(ctx: {
  liveProc: LiveClaudeProcess;
  mode:
    | { kind: "live"; sessionId: string; workspace: ClaudeSessionWorkspace; deltaMessages: OcxMessage[]; live: LiveClaudeProcess }
    | { kind: "resume"; sessionId: string; workspace: ClaudeSessionWorkspace; deltaMessages: OcxMessage[] }
    | { kind: "fresh" };
  workspace: ClaudeSessionWorkspace;
  profile: ClaudeCliProfile;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => AdapterEvent | void;
  owner: ClaudeResumeOwner;
  fingerprint: ClaudeSessionFingerprint;
  nonDeveloperMessages: readonly OcxMessage[];
  structuredOutput?: boolean;
  toolBridge?: CodingAgentToolBridgeInput;
  wireToolNames?: ReadonlySet<string>;
  allowedToolNames?: ReadonlySet<string>;
  vendorNameByWire?: ReadonlyMap<string, string>;
  historyCharLimit: number;
  timeoutMs: number;
  interruptGraceMs: number;
  setTimeoutFn: typeof setTimeout;
  clearTimeoutFn: typeof clearTimeout;
  classifyFailure: (failure: CodingAgentFailure) => Extract<AdapterEvent, { type: "error" }>;
  onCliOutputError?: (message: string, rateLimitResetAt?: number) => void;
  onRateLimitEvent?: (frame: StreamMessage) => void;
  allowLiveFallback: boolean;
  allowResumeFallback: boolean;
  poolOptions: ClaudeSessionPoolOptions;
}): Promise<{ keepWorkspace: boolean; keepLive: boolean; retryResume?: true; retryFresh?: true }> {
  const { liveProc, mode, workspace, profile, parsed, incoming, emit, toolBridge, wireToolNames, allowedToolNames } = ctx;
  let sessionId = liveProc.getSessionId();
  let terminalEmitted = false;
  let emittedClientOutput = false;
  let turnOutcome: "done" | "tool_use_parked" | "incomplete" | "error" | "session_error" | "aborted" | "eof" | undefined;
  let turnError: string | undefined;
  let timedOut = false;
  const recorder = createHistoryRecorder(ctx.nonDeveloperMessages);
  const diagnostics = createClaudeTurnDiagnosticsState();
  const state: StreamParseState = {
    sawPartialText: false,
    sawPartialThinking: false,
    sawTerminalResult: false,
    openToolBlocks: new Map(),
    translatorBudget: incoming.translatorBudget,
    maxToolBlockStarts: toolBridge?.maxTurnToolCalls,
    strictToolBlockCapture: Boolean(toolBridge),
    partialToolCallIds: toolBridge ? new Set<string>() : undefined,
    completeAssistantToolUse: toolBridge?.completeAssistantToolUse,
  };
  const emitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number): AdapterEvent | undefined => {
    if (event.type === "done" || event.type === "error" || event.type === "incomplete") {
      if (terminalEmitted) return undefined;
      terminalEmitted = true;
    } else if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "tool_call_start") {
      emittedClientOutput = true;
    }
    recorder.observe(event);
    if (event.type === "error" && cliOutputError !== undefined) {
      try { ctx.onCliOutputError?.(cliOutputError, rateLimitResetAt); } catch { /* observer failure must not drop terminal event */ }
    }
    return emit(event) ?? undefined;
  };
  if (incoming.abortSignal?.aborted) {
    emitOnce({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
    return { keepWorkspace: false, keepLive: false };
  }
  let initValidated = liveProc.isInitValidated();
  if (toolBridge && !initValidated) {
    const earlyInit = liveProc.getLastInitMessage();
    if (earlyInit) {
      const initError = toolBridgeInitError(earlyInit, toolBridge.serverName);
      if (initError) {
        emitOnce({ type: "error", message: initError, status: 502, errorType: "upstream_error", code: "tool_bridge_init_mismatch", retryable: false });
        return { keepWorkspace: false, keepLive: false };
      }
      initValidated = true;
      liveProc.markInitValidated();
    }
  }
  let resolveTurn!: () => void;
  const turnFinished = new Promise<void>(resolve => { resolveTurn = resolve; });
  let settled = false;
  const finishTurn = (outcome: NonNullable<typeof turnOutcome>): void => {
    if (settled) return;
    settled = true;
    turnOutcome = outcome;
    liveProc.endTurn();
    resolveTurn();
  };
  const runtime: ClaudeTurnFrameRuntime = {
    liveProc, profile, incoming, toolBridge, wireToolNames, state, diagnostics, emitOnce, finishTurn,
    classifyFailure: ctx.classifyFailure,
    onRateLimitEvent: ctx.onRateLimitEvent,
    allowLiveFallback: ctx.allowLiveFallback,
    allowResumeFallback: ctx.allowResumeFallback,
    structuredOutput: ctx.structuredOutput,
    sessionId,
    initValidated,
    isTerminalEmitted: () => terminalEmitted,
    hasClientOutput: () => emittedClientOutput,
  };
  const onAbort = (): void => finishTurn("aborted");
  incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
  const timeoutTimer = ctx.timeoutMs === 0 ? undefined : ctx.setTimeoutFn(() => { timedOut = true; finishTurn("error"); }, ctx.timeoutMs);
  let inputLines: string[] = [];
  try {
    const turnUuid = randomUUID();
    const lines = mode.kind === "fresh"
      ? buildStableClaudeConversationInput(parsed, { maxHistoryChars: ctx.historyCharLimit, vendorNameByWire: ctx.vendorNameByWire }).map(line => enrichFreshUserFrame(line, sessionId, turnUuid))
      : buildStableClaudeDeltaInput(mode.deltaMessages, { vendorNameByWire: ctx.vendorNameByWire, sessionId, uuid: turnUuid });
    inputLines = await fitConversationImages(lines, incoming.abortSignal);
  } catch (error) {
    if (error instanceof CodingAgentInputError) emitOnce(invalidTurnInput(error.message, error.code));
    turnError = error instanceof Error ? error.message : String(error);
    finishTurn("error");
  }
  if (!settled) {
    liveProc.beginTurn(allowedToolNames, frame => {
      if (settled) return;
      if (incoming.abortSignal?.aborted) return finishTurn("aborted");
      handleClaudeInboundFrame(runtime, frame);
      sessionId = runtime.sessionId;
      initValidated = runtime.initValidated;
    }, error => {
      if (error) {
        runtime.streamProtocolError = error.message;
        if (isTranslatorBudgetExceededError(error)) runtime.streamProtocolCode = error.code;
        finishTurn("error");
      } else {
        finishTurn("eof");
      }
    });
    if (!settled) {
      for (const line of inputLines) {
        if (!liveProc.writeLine(line)) { finishTurn("eof"); break; }
      }
    }
  }
  await turnFinished;
  if (timeoutTimer !== undefined) ctx.clearTimeoutFn(timeoutTimer);
  incoming.abortSignal?.removeEventListener("abort", onAbort);
  releaseOpenToolBlocks(state);
  return finalizeClaudeTurn({
    context: ctx,
    liveProc,
    workspace,
    profile,
    incoming,
    state,
    diagnostics,
    recorder,
    emitOnce,
    runtime,
    sessionId,
    turnOutcome,
    timedOut,
    turnError,
  });
}
