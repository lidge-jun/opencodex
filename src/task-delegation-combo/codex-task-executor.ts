import { resolve } from "node:path";
import type { OcxConfig } from "../types";
import { getConfigDir } from "../config/paths";
import { isRateLimitOrQuotaFailureMessage } from "../lib/errors";
import { redactSecretString } from "../lib/redact";
import { createSafeEventDispatcher } from "../agy-delegation/stream-events";
import { applyRecursiveDelegationMarkerEnv } from "./agy-guards";
import { runCodexProcess } from "./codex-process";
import { standaloneCodexRoutingTarget } from "../codex/inject/routing-target";
import { buildCodexExecArgs } from "./codex-task-arguments";
import { readPid, readRuntimePort } from "../config/process-state";
import { startupDataPlaneToken } from "../lib/service-secrets";
import type { GptTaskExecutor, TaskDelegationGptResult } from "./types";

const LOCAL_GPT_STDERR_MARKERS = ["enoent", "eacces", "eperm", "command not found", "no such file or directory", "unknown option", "unexpected argument", "invalid argument", "not a git repository", "not inside a trusted directory", "failed to spawn", "permission denied"] as const;

function combineTaskSignals(signal?: AbortSignal, deadline?: AbortSignal): AbortSignal {
  return AbortSignal.any([...(signal ? [signal] : []), ...(deadline ? [deadline] : [])]);
}

/**
 * Default local GPT task executor using the official `codex exec` CLI.
 * Never extracts credentials or alters the Codex runtime.
 */
export const runLocalCodexGptTask = async (
  { target, request, timeoutBudgetMs, signal, onEvent }: Parameters<GptTaskExecutor>[0],
  command: readonly [string, ...string[]] = ["codex"],
  config?: OcxConfig,
  configDir?: string,
): Promise<TaskDelegationGptResult> => {
  const startedAt = Date.now();
  const emitEvent = createSafeEventDispatcher(onEvent);
  const effectiveTimeoutMs = timeoutBudgetMs ?? request.timeoutMs;
  if (signal?.aborted) {
    return { status: "cancelled", message: "Cancelled before starting GPT task.", durationMs: 0, executionStarted: false };
  }
  if (effectiveTimeoutMs !== undefined && effectiveTimeoutMs <= 0) {
    return {
      status: "timed_out",
      code: "codex_exec_timeout",
      message: "GPT task timed out before starting.",
      durationMs: 0,
      executionStarted: false,
    };
  }
  let routingEndpoint: ReturnType<typeof standaloneCodexRoutingTarget> | undefined;
  let built: ReturnType<typeof buildCodexExecArgs>;
  try {
    // Runtime port discovery and service credentials belong to the process config home.
    if (configDir !== undefined && resolve(configDir) !== resolve(getConfigDir())) {
      throw new Error("The local Codex executor requires the process config directory.");
    }
    const runtimePid = readPid();
    const runtime = runtimePid === null ? null : readRuntimePort(runtimePid);
    routingEndpoint = config
      ? standaloneCodexRoutingTarget(runtime?.port ?? config.port, config)
      : undefined;
    built = buildCodexExecArgs(target, request, config, routingEndpoint);
  } catch (error) {
    return {
      status: "failed",
      code: "invalid_codex_routing_target",
      localError: true,
      message: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
      executionStarted: false,
    };
  }
  if (!built.ok) {
    return {
      status: "failed",
      code: "unsupported_execution_mode",
      localError: true,
      message: built.message,
      durationMs: 0,
      executionStarted: false,
    };
  }
  const childEnv = { ...process.env };
  applyRecursiveDelegationMarkerEnv(childEnv);
  if (routingEndpoint) {
    if (routingEndpoint.requiresAdmissionToken && !childEnv.OPENCODEX_API_AUTH_TOKEN?.trim()) {
      const token = startupDataPlaneToken(process.env, { authRequired: true });
      if (!token) {
        return {
          status: "failed",
          code: "codex_admission_token_unavailable",
          localError: true,
          message: "The local proxy requires an admission token, but no service token is available to Codex.",
          durationMs: Date.now() - startedAt,
          executionStarted: false,
        };
      }
      childEnv.OPENCODEX_API_AUTH_TOKEN = token;
    }
  }
  emitEvent({ type: "phase", phase: "running", toolCallsObserved: 0 });
  const deadline = effectiveTimeoutMs === undefined ? undefined : AbortSignal.timeout(effectiveTimeoutMs);
  const stop = combineTaskSignals(signal, deadline);
  let result: Awaited<ReturnType<typeof runCodexProcess>>;
  try {
    result = await runCodexProcess([...command, ...built.args], request.workspace, stop, childEnv);
  } catch (error) {
    const beforeLaunch = { durationMs: Date.now() - startedAt, executionStarted: false };
    if (signal?.aborted) return { ...beforeLaunch, status: "cancelled", message: "GPT task cancelled." };
    if (deadline?.aborted) return { ...beforeLaunch, status: "timed_out", message: "GPT task timed out." };
    return {
      ...beforeLaunch, status: "failed", code: "codex_exec_unavailable", localError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const { exitCode, stdout, stderr, cleanupConfirmed } = result;
  const details = { durationMs: Date.now() - startedAt, executionStarted: true, cleanupConfirmed };
  if (signal?.aborted) return { ...details, status: "cancelled", message: "GPT task cancelled." };
  if (deadline?.aborted) {
    return { ...details, status: "timed_out", code: "codex_exec_timeout",
      message: `GPT task exceeded the ${effectiveTimeoutMs} ms timeout.` };
  }
  if (result.failed || !cleanupConfirmed) {
    return { ...details, status: "failed", code: "local_execution_error", localError: true,
      message: "Could not confirm local Codex execution." };
  }
  const { summary, refusal, noProgressFailure, quota, terminalError } = readCodexEvents(stdout, stderr);
  if (exitCode === 0) {
    emitEvent({ type: "phase", phase: "completed", toolCallsObserved: 0 });
    return { ...details, status: "completed", summary: summary || "GPT task completed." };
  }
  if (quota) {
    return { ...details, status: "quota_exhausted", code: "gpt_quota_exhausted",
      message: "GPT quota exhausted.", executionStarted: !refusal };
  }
  const localError = LOCAL_GPT_STDERR_MARKERS.some(marker => stderr.toLowerCase().includes(marker));
  const preExecutionRefusal = stderr.toLowerCase().includes("not inside a trusted directory");
  return { ...details, status: "failed", code: `codex_exec_exit_${exitCode}`, localError,
    executionStarted: preExecutionRefusal ? false : localError || !noProgressFailure,
    message: redactSecretString(terminalError || stderr.trim()).slice(0, 400) || `codex exec failed with exit code ${exitCode}.` };
};

// Only an initial refusal can be replayed. Item events (including tool starts),
// malformed lines and unknown events make progress uncertain for the whole turn.
function readCodexEvents(stdout: string, stderr: string) {
  let summary = "";
  let terminalError = "";
  let quota = isRateLimitOrQuotaFailureMessage(stderr);
  let initial = true, thread = false, turn = false, refused = false, failed = false, pendingError = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch { initial = false; continue; }
    if (pendingError && event?.type !== "turn.failed") initial = false;
    pendingError = false;
    if (event?.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
      summary = event.item.text.trim();
    }
    if (refused || failed) initial = false;
    if (event?.type === "thread.started" && !thread && !turn) thread = true;
    else if (event?.type === "turn.started" && !turn) turn = true;
    else if (event?.type === "error" || event?.type === "turn.failed") {
      const message = event.error?.message ?? event.message;
      if (event.type === "turn.failed" && typeof message === "string") terminalError = message.trim();
      if (typeof message === "string" && isRateLimitOrQuotaFailureMessage(message)) {
        quota = true;
        if (event.type === "turn.failed") refused = true;
      } else if (event.type === "turn.failed" && initial) failed = true;
      else if (event.type === "error" && initial) pendingError = true;
      else initial = false;
    } else initial = false;
  }
  const bare = /^(429|402)$/.test(stderr.trim());
  const refusal = initial && ((!stdout.trim() && bare) || refused);
  return { summary, terminalError, refusal, noProgressFailure: initial && failed, quota: quota || refusal };
}
