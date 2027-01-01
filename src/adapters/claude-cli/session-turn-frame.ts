import type { AdapterEvent } from "../../types";
import { markProxyError } from "../../lib/client-error-body";
import { REQUIRED_TOOL_CONTRACT_CODE } from "../../lib/errors";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { isTruncatedStopReason } from "../../responses/truncated-stop-reason";
import {
  MAX_TOOL_BLOCK_STARTS,
  mapStreamMessageToEvents,
  toolBridgeInitError,
  type StreamMessage,
  type StreamParseState,
} from "../coding-agent/protocol";
import type { CodingAgentFailure, CodingAgentToolBridgeInput } from "../coding-agent/turn-contract";
import { redactSecrets } from "../coding-agent/turn-support";
import type { ClaudeCliProfile } from "./profiles";
import { LiveClaudeProcess } from "./live-session-process";
import { attachClaudeUsageDiagnostics, createClaudeTurnDiagnosticsState, observeClaudeDiagnosticsFrame, type ClaudeInboundFrame } from "./stream-control";

type EmitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number) => AdapterEvent | undefined;

export interface ClaudeTurnFrameRuntime {
  liveProc: LiveClaudeProcess;
  profile: ClaudeCliProfile;
  incoming: { abortSignal?: AbortSignal; translatorBudget?: unknown };
  toolBridge?: CodingAgentToolBridgeInput;
  wireToolNames?: ReadonlySet<string>;
  state: StreamParseState;
  diagnostics: ReturnType<typeof createClaudeTurnDiagnosticsState>;
  emitOnce: EmitOnce;
  finishTurn: (outcome: "done" | "tool_use_parked" | "incomplete" | "error" | "session_error" | "aborted" | "eof") => void;
  classifyFailure: (failure: CodingAgentFailure) => Extract<AdapterEvent, { type: "error" }>;
  onRateLimitEvent?: (frame: StreamMessage) => void;
  allowLiveFallback: boolean;
  allowResumeFallback: boolean;
  structuredOutput?: boolean;
  sessionId: string;
  initValidated: boolean;
  deferredResultDone?: Extract<AdapterEvent, { type: "done" }>;
  deferredSessionError?: {
    event: Extract<AdapterEvent, { type: "error" }>;
    cliOutputError?: string;
    resetAt?: number;
  };
  streamProtocolError?: string;
  streamProtocolCode?: string;
  isTerminalEmitted: () => boolean;
  hasClientOutput: () => boolean;
}

function selectedToolTurnStop(runtime: ClaudeTurnFrameRuntime): boolean {
  return runtime.toolBridge?.toolTurnCompletionSignal === "assistant_tool_use_stop"
    ? runtime.state.sawAssistantToolUseStop === true
    : runtime.state.sawMessageStop === true;
}

function fail(runtime: ClaudeTurnFrameRuntime, message: string, code = "protocol_error"): void {
  runtime.emitOnce(markProxyError({ type: "error" as const, message, status: 502, errorType: "upstream_error", code, retryable: false }));
  runtime.finishTurn("error");
}

function validateToolBridgeMessage(runtime: ClaudeTurnFrameRuntime, message: StreamMessage): boolean {
  const bridge = runtime.toolBridge;
  if (!bridge) return true;
  const initError = toolBridgeInitError(message, bridge.serverName);
  if (initError) {
    fail(runtime, initError, "tool_bridge_init_mismatch");
    return false;
  }
  if (message.type === "system" && message.subtype === "init") {
    runtime.initValidated = true;
    runtime.liveProc.markInitValidated();
  }
  const rawEvent = message.type === "stream_event" && message.event !== null && typeof message.event === "object"
    ? message.event as Record<string, unknown>
    : undefined;
  const rawBlock = rawEvent?.content_block;
  if (
    !runtime.initValidated
    && rawEvent?.type === "content_block_start"
    && rawBlock !== null
    && typeof rawBlock === "object"
    && !Array.isArray(rawBlock)
    && (rawBlock as Record<string, unknown>).type === "tool_use"
  ) {
    fail(runtime, "Coding-agent CLI called a tool before the tool bridge init handshake completed.", "tool_bridge_init_missing");
    return false;
  }
  return true;
}

function emitMappedToolEvent(runtime: ClaudeTurnFrameRuntime, event: AdapterEvent): boolean | undefined {
  const bridge = runtime.toolBridge;
  if (!bridge) return undefined;
  if (!runtime.initValidated && event.type === "done") {
    fail(runtime, "Coding-agent CLI ended before the tool bridge init handshake completed.", "tool_bridge_init_missing");
    return false;
  }
  if (event.type === "tool_call_start") {
    const wireName = bridge.emittedNameMap.get(event.name) ?? (runtime.wireToolNames?.has(event.name) ? event.name : undefined);
    if (wireName === undefined) {
      fail(runtime, "Coding-agent CLI called a tool outside the isolated catalog.", "undeclared_tool_call");
      return false;
    }
    runtime.emitOnce({ ...event, name: wireName });
    return true;
  }
  if (
    bridge.requireToolCall === true
    && !runtime.isTerminalEmitted()
    && event.type === "done"
    && event.stopReason !== "tool_use"
    && (runtime.state.completedToolCalls ?? 0) === 0
  ) {
    fail(runtime, "Coding-agent CLI finished without calling the required tool.", REQUIRED_TOOL_CONTRACT_CODE);
    return false;
  }
  if (
    !runtime.isTerminalEmitted()
    && event.type === "done"
    && (runtime.state.toolBlockStarts ?? 0) > 0
    && (runtime.state.completedToolCalls ?? 0) !== (runtime.state.toolBlockStarts ?? 0)
  ) {
    fail(runtime, "Coding-agent CLI ended with an incomplete tool call.");
    return false;
  }
  if (
    !runtime.isTerminalEmitted()
    && event.type === "done"
    && (runtime.state.toolBlockStarts ?? 0) > 0
    && (runtime.state.completedToolCalls ?? 0) === (runtime.state.toolBlockStarts ?? 0)
  ) {
    runtime.deferredResultDone = event;
    return true;
  }
  return undefined;
}

function emitMappedTerminalEvent(runtime: ClaudeTurnFrameRuntime, message: StreamMessage, event: AdapterEvent): boolean | undefined {
  const resetAt = runtime.diagnostics.rateLimitResetAt ?? runtime.state.rateLimitResetAt;
  if (event.type === "done" || event.type === "incomplete") {
    const usage = attachClaudeUsageDiagnostics(event.usage, runtime.diagnostics);
    const delivered = runtime.emitOnce({ ...event, ...(usage ? { usage } : {}) });
    const withheldTruncation = event.type === "done"
      && runtime.structuredOutput === true
      && isTruncatedStopReason(event.stopReason);
    runtime.finishTurn(event.type === "done" && delivered?.type === "done" && !withheldTruncation ? "done" : "incomplete");
    return false;
  }
  if (event.type === "error") {
    const usage = attachClaudeUsageDiagnostics(event.usage, runtime.diagnostics);
    const redacted = redactSecrets(event.message, runtime.profile.tokenEnv, "");
    const redactedEvent: Extract<AdapterEvent, { type: "error" }> = { ...event, message: redacted, ...(usage ? { usage } : {}) };
    const cliErr = message.type === "result" ? redacted : undefined;
    const cliResetAt = message.type === "result" ? resetAt : undefined;
    if (
      (runtime.allowResumeFallback || runtime.allowLiveFallback)
      && !runtime.hasClientOutput()
      && message.type === "result"
      && isRecoverableSessionError(redactedEvent, runtime.state, runtime.diagnostics)
    ) {
      runtime.deferredSessionError = { event: redactedEvent, cliOutputError: cliErr, resetAt: cliResetAt };
      runtime.finishTurn("session_error");
      return false;
    }
    runtime.emitOnce(redactedEvent, cliErr, cliResetAt);
    runtime.finishTurn("error");
    return false;
  }
  return undefined;
}

function emitMappedEvent(runtime: ClaudeTurnFrameRuntime, message: StreamMessage, event: AdapterEvent): boolean {
  const toolResult = emitMappedToolEvent(runtime, event);
  if (toolResult !== undefined) return toolResult;
  const terminalResult = emitMappedTerminalEvent(runtime, message, event);
  if (terminalResult !== undefined) return terminalResult;
  runtime.emitOnce(event);
  return true;
}

function processMappedEvents(runtime: ClaudeTurnFrameRuntime, message: StreamMessage): void {
  const mapped = mapStreamMessageToEvents(message, runtime.state).map(event => {
    if (message.type !== "result" || event.type !== "error") return event;
    return runtime.classifyFailure({ source: "result", frame: message, error: event, profile: runtime.profile });
  });
  if (runtime.state.toolCallLimitExceeded) {
    fail(runtime, `Coding-agent CLI returned more than the ${Math.min(MAX_TOOL_BLOCK_STARTS, runtime.state.maxToolBlockStarts ?? MAX_TOOL_BLOCK_STARTS)}-tool-call turn limit.`, "tool_call_limit");
    return;
  }
  if (runtime.toolBridge && runtime.state.uncapturedToolUse) {
    fail(runtime, "Coding-agent CLI returned a tool call without a partial tool capture.");
    return;
  }
  for (const event of mapped) {
    if (!emitMappedEvent(runtime, message, event)) return;
  }
  if (runtime.isTerminalEmitted()) return;
  const stopped = selectedToolTurnStop(runtime);
  if (
    runtime.toolBridge
    && stopped
    && (runtime.state.toolBlockStarts ?? 0) > 0
    && (runtime.state.completedToolCalls ?? 0) !== (runtime.state.toolBlockStarts ?? 0)
  ) {
    fail(runtime, "Coding-agent CLI ended with an incomplete tool call.");
    return;
  }
  if (
    runtime.toolBridge
    && stopped
    && (runtime.state.toolBlockStarts ?? 0) > 0
    && (runtime.state.completedToolCalls ?? 0) === (runtime.state.toolBlockStarts ?? 0)
  ) {
    if (!runtime.initValidated) {
      fail(runtime, "Coding-agent CLI ended before the tool bridge init handshake completed.", "tool_bridge_init_missing");
      return;
    }
    const usage = attachClaudeUsageDiagnostics(runtime.deferredResultDone?.usage ?? runtime.state.partialUsage, runtime.diagnostics);
    const delivered = runtime.emitOnce({ type: "done", stopReason: "tool_use", endTurn: false, ...(usage ? { usage } : {}) });
    runtime.finishTurn(delivered?.type === "done" ? "tool_use_parked" : "incomplete");
  }
}

export function handleClaudeInboundFrame(runtime: ClaudeTurnFrameRuntime, frame: ClaudeInboundFrame): void {
  if (frame.kind === "keep_alive") {
    runtime.emitOnce({ type: "heartbeat" });
    return;
  }
  if (frame.kind !== "message") return;
  const message = frame.message;
  try {
    if (message.type === "rate_limit_event") runtime.onRateLimitEvent?.(message);
    const observed = observeClaudeDiagnosticsFrame(message, runtime.diagnostics);
    if (observed.sessionId) {
      runtime.sessionId = observed.sessionId;
      runtime.liveProc.setSessionId(observed.sessionId);
    }
    if (observed.emitHeartbeat) runtime.emitOnce({ type: "heartbeat" });
    if (validateToolBridgeMessage(runtime, message)) processMappedEvents(runtime, message);
  } catch (error) {
    runtime.streamProtocolError = error instanceof Error ? error.message : String(error);
    if (isTranslatorBudgetExceededError(error)) runtime.streamProtocolCode = error.code;
    runtime.finishTurn("error");
  }
}

function isRecoverableSessionError(
  event: Extract<AdapterEvent, { type: "error" }>,
  state: StreamParseState,
  diagnostics: ReturnType<typeof createClaudeTurnDiagnosticsState>,
): boolean {
  return !(
    event.status === 401
    || event.status === 429
    || event.status === 503
    || event.code === "context_length_exceeded"
    || event.code === "insufficient_quota"
    || event.code === "model_not_found"
    || diagnostics.rateLimitRejected
    || state.rateLimitRejected
    || state.assistantError === "authentication_failed"
  );
}
