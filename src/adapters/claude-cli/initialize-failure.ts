import type { AdapterEvent } from "../../types";
import { redactSecrets } from "../coding-agent/turn-support";
import { ClaudeControlUnansweredError, type LiveClaudeProcess } from "./live-session-process";
import type { ClaudeCliProfile } from "./profiles";

type InitializeFailure =
  | { next: "retryFresh" | "retryInitialize" }
  | { next?: undefined; error: Extract<AdapterEvent, { type: "error" }> };

/** Decide how a turn continues when its CLI process did not initialize. Nothing was sent yet. */
export function resolveInitializeFailure(input: {
  error: unknown;
  profile: ClaudeCliProfile;
  liveProc: LiveClaudeProcess;
  aborted: boolean;
  resuming: boolean;
  mayStartFresh: boolean;
  mayRetry: boolean;
}): InitializeFailure {
  const { error, profile } = input;
  if (input.aborted) {
    return { error: { type: "error", message: `${profile.label} turn was aborted.`, retryable: false } };
  }
  const processError = input.liveProc.getProcessError();
  if (processError) {
    return {
      error: {
        type: "error",
        message: `${profile.label} CLI failed to start: ${redactSecrets(processError.message, profile.tokenEnv, "")}`,
        status: 500,
        errorType: "upstream_error",
        code: "cli_spawn_failed",
        retryable: false,
      },
    };
  }
  if (input.resuming && input.mayStartFresh) return { next: "retryFresh" };
  if (!input.resuming && input.mayRetry && error instanceof ClaudeControlUnansweredError) return { next: "retryInitialize" };
  return {
    error: {
      type: "error",
      message: redactSecrets(
        `Claude CLI initialize failed: ${error instanceof Error ? error.message : String(error)}`,
        profile.tokenEnv,
        "",
      ),
      status: 502,
      errorType: "upstream_error",
      code: "protocol_error",
      retryable: false,
    },
  };
}
