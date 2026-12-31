import type { ChildProcess } from "node:child_process";
import type { AdapterEvent } from "../../types";
import type { CodingAgentTurnInput, CodingAgentToolBridgeInput } from "./turn-contract";
import type { CodingAgentProviderProfile } from "./profile";
import { redactSecrets } from "./turn-support";

type EmitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number) => void;

export function emitHeadlessTerminalOutcome(input: {
  emitOnce: EmitOnce;
  terminalEmitted: boolean;
  incoming: CodingAgentTurnInput["incoming"];
  input: CodingAgentTurnInput;
  profile: CodingAgentProviderProfile;
  apiKey: string;
  child: ChildProcess;
  stderrTail: string;
  childProcessError?: Error;
  turnError?: string;
  streamProtocolError?: string;
  streamProtocolCode?: string;
  state: { sawTerminalResult: boolean; rateLimitResetAt?: number };
  toolBridge?: CodingAgentToolBridgeInput;
  deferredResultDone?: Extract<AdapterEvent, { type: "done" }>;
  sawSelectedToolTurnStop: () => boolean;
}): void {
  const { emitOnce, terminalEmitted, incoming, input: requestInput, profile, apiKey, child, stderrTail, childProcessError, turnError, streamProtocolError, streamProtocolCode, state, toolBridge, deferredResultDone, sawSelectedToolTurnStop } = input;
if (!terminalEmitted) {
  const stderr = redactSecrets(stderrTail.trim(), profile.tokenEnv, apiKey);
  if (incoming.abortSignal?.aborted) {
    emitOnce({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
  } else if (childProcessError) {
    emitOnce({
      type: "error",
      message: `${profile.label} CLI failed to start: ${redactSecrets(childProcessError.message, profile.tokenEnv, apiKey)}`,
      status: 500,
      errorType: "upstream_error",
      code: "cli_spawn_failed",
      retryable: false,
    });
  } else if (turnError) {
    emitOnce({
      type: "error",
      message: redactSecrets(turnError, profile.tokenEnv, apiKey),
      status: 502,
      errorType: "upstream_error",
    });
  } else if (streamProtocolError) {
    emitOnce({
      type: "error",
      message: redactSecrets(streamProtocolError, profile.tokenEnv, apiKey),
      status: 502,
      errorType: "upstream_error",
      code: streamProtocolCode ?? "protocol_error",
      retryable: false,
    });
  } else if (child.exitCode !== null && child.exitCode !== 0) {
    const exitMsg = stderr
      ? `${profile.label} CLI exited with code ${child.exitCode}: ${stderr}`
      : `${profile.label} CLI exited with non-zero exit code ${child.exitCode}`;
    const error: Extract<AdapterEvent, { type: "error" }> = {
      type: "error", message: exitMsg, status: 502, errorType: "upstream_error",
      code: "process_exit_error", retryable: false,
    };
      emitOnce(requestInput.classifyFailure
        ? requestInput.classifyFailure({ source: "process-exit", exitCode: child.exitCode, stderr, error, profile })
      : error, stderr || undefined, state.rateLimitResetAt);
  } else if (toolBridge && deferredResultDone !== undefined && !sawSelectedToolTurnStop()) {
    emitOnce({
      type: "error",
      message: `${profile.label} CLI delivered a terminal result before the authoritative tool-turn stop on a tool-bridge turn.`,
      status: 502,
      errorType: "upstream_error",
      code: "protocol_error",
      retryable: false,
    });
  } else if (!state.sawTerminalResult) {
    const msg = stderr
      ? `${profile.label} CLI ended without a terminal result frame: ${stderr}`
      : `${profile.label} CLI ended without a terminal result frame`;
    emitOnce({
      type: "error",
      message: msg,
      status: 502,
      errorType: "upstream_error",
      code: "protocol_error",
      retryable: false,
    }, stderr || undefined, state.rateLimitResetAt);
  }

}
}
