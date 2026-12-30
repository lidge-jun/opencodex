import type { AdapterEvent } from "../../types";
import type { StreamParseState } from "../coding-agent/protocol";
import type { ClaudeCliProfile } from "./profiles";
import type { LiveClaudeProcess } from "./live-session-process";
import { redactSecrets } from "../coding-agent/turn-support";
import type { createClaudeTurnDiagnosticsState } from "./stream-control";

type EmitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number) => AdapterEvent | undefined;

export function emitClaudeTerminalOutcome(input: {
  emitOnce: EmitOnce;
  profile: ClaudeCliProfile;
  incoming: { abortSignal?: AbortSignal };
  liveProc: LiveClaudeProcess;
  state: StreamParseState;
  diagnostics: ReturnType<typeof createClaudeTurnDiagnosticsState>;
  turnOutcome: string | undefined;
  timedOut: boolean;
  turnError?: string;
  streamProtocolError?: string;
  streamProtocolCode?: string;
  toolBridge?: { toolTurnCompletionSignal?: "message_stop" | "assistant_tool_use_stop" };
  deferredResultDone?: Extract<AdapterEvent, { type: "done" }>;
  classifyFailure: (failure: { source: "process-exit"; exitCode: number; stderr: string; error: Extract<AdapterEvent, { type: "error" }>; profile: ClaudeCliProfile }) => Extract<AdapterEvent, { type: "error" }>;
  sawSelectedToolTurnStop: () => boolean;
}): void {
  const { emitOnce, profile, incoming, liveProc, state, diagnostics, turnOutcome, timedOut, turnError, streamProtocolError, streamProtocolCode, toolBridge, deferredResultDone, classifyFailure, sawSelectedToolTurnStop } = input;
  const stderr = redactSecrets(liveProc.getStderrTail().trim(), profile.tokenEnv, "");
  const resetAt = diagnostics.rateLimitResetAt ?? state.rateLimitResetAt;
  const processError = liveProc.getProcessError();
  const exitCode = liveProc.getExitCode();
  if (incoming.abortSignal?.aborted || turnOutcome === "aborted") {
    emitOnce({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
  } else if (timedOut) {
    emitOnce({ type: "error", message: `${profile.label} turn timed out.`, status: 504, errorType: "upstream_error", code: "timeout", retryable: true });
  } else if (processError) {
    emitOnce({ type: "error", message: `${profile.label} CLI failed to start: ${redactSecrets(processError.message, profile.tokenEnv, "")}`, status: 500, errorType: "upstream_error", code: "cli_spawn_failed", retryable: false });
  } else if (turnError) {
    emitOnce({ type: "error", message: redactSecrets(turnError, profile.tokenEnv, ""), status: 502, errorType: "upstream_error" });
  } else if (streamProtocolError) {
    emitOnce({ type: "error", message: redactSecrets(streamProtocolError, profile.tokenEnv, ""), status: 502, errorType: "upstream_error", code: streamProtocolCode ?? "protocol_error", retryable: false });
  } else if (exitCode !== null && exitCode !== 0) {
    const message = stderr ? `${profile.label} CLI exited with code ${exitCode}: ${stderr}` : `${profile.label} CLI exited with non-zero exit code ${exitCode}`;
    const error: Extract<AdapterEvent, { type: "error" }> = { type: "error", message, status: 502, errorType: "upstream_error", code: "process_exit_error", retryable: false };
    emitOnce(classifyFailure({ source: "process-exit", exitCode, stderr, error, profile }), stderr || undefined, resetAt);
  } else if (toolBridge && deferredResultDone !== undefined && !sawSelectedToolTurnStop()) {
    emitOnce({ type: "error", message: `${profile.label} CLI delivered a terminal result before the authoritative tool-turn stop on a tool-bridge turn.`, status: 502, errorType: "upstream_error", code: "protocol_error", retryable: false });
  } else if (!state.sawTerminalResult) {
    const message = stderr ? `${profile.label} CLI ended without a terminal result frame: ${stderr}` : `${profile.label} CLI ended without a terminal result frame`;
    emitOnce({ type: "error", message, status: 502, errorType: "upstream_error", code: "protocol_error", retryable: false }, stderr || undefined, resetAt);
  }
}
