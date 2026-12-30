import { createChildShutdownHooks, spawnOwnedCli } from "../../runtime/owned-processes";
import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import type { AdapterEvent } from "../../types";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { killWindowsProcessTree } from "./process-tree";
import { EXIT_DRAIN_MS, killOrphanedGroup, redactSecrets } from "./turn-support";
import type { CodingAgentTurnInput } from "./turn-contract";

export { baseScopedEnv, codeBuddyMcpInvocation, EXIT_DRAIN_MS, killOrphanedGroup, redactSecrets } from "./turn-support";
export type { CodingAgentDeps, CodingAgentFailure, CodingAgentToolBridgeInput, CodingAgentTurnInput, SpawnFn } from "./turn-contract";
import { prepareHeadlessTurn } from "./headless-turn-setup";
import { runHeadlessTurnStream } from "./headless-turn-stream";
import { emitHeadlessTerminalOutcome } from "./headless-turn-finalize";

const shutdownHooks = createChildShutdownHooks();
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const MAX_STDERR_BYTES = 8 * 1024;

async function reapHeadlessChild(input: {
  processLifecycle: Promise<void>;
  setTimeoutFn: typeof setTimeout;
  clearTimeoutFn: typeof clearTimeout;
  reapTimeoutMs: number;
  killGraceMs: number;
  kill: () => void;
  killTimer: () => ReturnType<typeof setTimeout> | undefined;
  childClosed: () => boolean;
  leaderExited: () => boolean;
  platform: NodeJS.Platform;
  child: ChildProcess;
  signalChild: (signal: "SIGTERM" | "SIGKILL") => void;
  killWindowsProcessTree: (pid: number) => void;
}): Promise<void> {
  const graceTimer = input.setTimeoutFn(() => input.kill(), input.killGraceMs);
  let reapTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    input.processLifecycle,
    new Promise<void>(resolve => { reapTimer = input.setTimeoutFn(resolve, input.reapTimeoutMs); }),
  ]);
  input.clearTimeoutFn(graceTimer);
  if (reapTimer) input.clearTimeoutFn(reapTimer);
  const killTimer = input.killTimer();
  if (killTimer) input.clearTimeoutFn(killTimer);
  if (!input.childClosed() && !input.leaderExited()) {
    if (input.platform === "win32" && input.child.pid !== undefined) {
      try { input.killWindowsProcessTree(input.child.pid); } catch { input.signalChild("SIGKILL"); }
    } else {
      input.signalChild("SIGKILL");
    }
  }
}

export async function runCodingAgentTurn(input: CodingAgentTurnInput): Promise<void> {
  const { provider, parsed, incoming, emit, deps, toolBridge } = input;
  if (incoming.abortSignal?.aborted) {
    emit({ type: "error", message: "Coding-agent turn was aborted before start." });
    return;
  }
  const setup = await prepareHeadlessTurn(input);
  if (!setup.ok) {
    emit(setup.error);
    return;
  }
  const { profile, apiKey, env, invocation, platform, toolBridgeDir, wireToolNames } = setup;
  const spawnFn = deps.spawn ?? spawnOwnedCli;
  const timeoutMs = deps.timeoutMs ?? provider.turnTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const reapTimeoutMs = deps.reapTimeoutMs ?? (killGraceMs * 2 + 250);
  const setTimeoutFn = deps.setTimeout ?? setTimeout;
  const clearTimeoutFn = deps.clearTimeout ?? clearTimeout;

  // An opaque CLI invocation is one send. Its internal retries are not observable here;
  // terminal usage still settles the complete amount, including usage above the estimate.
  let producer: { close(): void } | undefined;
  let permit: SingleUseDispatchPermit | undefined;
  try {
  if (incoming.abortSignal?.aborted) {
    emit({ type: "error", message: "Coding-agent turn was aborted before start.", retryable: false });
    return;
  }
  producer = incoming.sendBudget?.beginSpendProducer?.();
  const decision = incoming.sendBudget?.reserveDispatch({
    sendClass: "initial", targetKey: `${provider.adapter}|${profile.canonicalBaseUrl}|${parsed.modelId}`,
  });
  if (decision && !decision.allowed) throw new SendBudgetExhaustedError();
  permit = decision?.allowed ? decision.permit : undefined;
  // Setup above awaits private catalog writes. Fence the actual CLI dispatch, outside
  // spawn-error mapping so the selection owner can rebuild a refused turn.
  incoming.beforePhysicalSend?.();
  if (permit && !permit.use()) throw new SendBudgetExhaustedError();
  incoming.onPhysicalSend?.({ ordinal: 1 });
  const detached = platform !== "win32";
  let child: ChildProcess;
  try {
    child = spawnFn(invocation.file, invocation.args, {
      ...invocation.options,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(detached ? { detached: true } : {}),
    });
  } catch (err) {
    emit({
      type: "error",
      message: redactSecrets(err instanceof Error ? err.message : String(err), profile.tokenEnv, apiKey),
      status: 500,
      errorType: "upstream_error",
      code: "cli_spawn_failed",
      retryable: false,
    });
    return;
  }

  if (!deps.spawn) shutdownHooks.track(child);
  input.onChildSpawned?.(child);

  // `spawn()` reports launch failures such as ENOENT asynchronously through `error`; they are not
  // reliably thrown by the call above. Subscribe immediately and create the lifecycle promise now,
  // before stdout can end, so neither a fast close nor a launch failure can be missed by the reap step.
  let childProcessError: Error | undefined;
  let childClosed = false;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let outputCutOff = false;
  const processLifecycle = new Promise<void>(resolve => {
    const settle = (): void => {
      if (childClosed) return;
      childClosed = true;
      if (exitTimer !== undefined) clearTimeoutFn(exitTimer);
      resolve();
    };
    child.once("error", err => {
      childProcessError = err;
      // A launch failure has no process to reap and is not guaranteed to emit `close` on every runtime.
      if (child.pid === undefined) settle();
    });
    child.once("close", settle);
    if (child.exitCode !== null) settle();
  });
  // A helper of the CLI stays in its process group and can outlive it, also when it ignored the SIGTERM below.
  // An injected spawn may report a made-up pid, so it is left alone.
  let leaderExited = false;
  child.once("exit", () => {
    leaderExited = true;
    if (detached && !deps.spawn && child.pid !== undefined) killOrphanedGroup(child.pid);
    if (childClosed) return;
    exitTimer = setTimeoutFn(() => {
      outputCutOff = true;
      try { child.stdout?.destroy(); } catch { /* already closed */ }
      try { child.stderr?.destroy(); } catch { /* already closed */ }
    }, EXIT_DRAIN_MS);
  });

  let terminalEmitted = false;
  const emitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number): void => {
    if (event.type === "done" || event.type === "error" || event.type === "incomplete") {
      if (terminalEmitted) return;
      terminalEmitted = true;
    }
    if (event.type === "error" && cliOutputError !== undefined) {
      try {
        input.onCliOutputError?.(cliOutputError, rateLimitResetAt);
      } catch {
        // An observer failure must never drop the client's terminal event or turn it into a rejection.
      }
    }
    emit(event);
  };

  let stderrTail = "";
  let killed = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const signalChild = (signal: "SIGTERM" | "SIGKILL"): void => {
    // Signal the POSIX process group first so grandchildren (capture MCP server, wrappers) cannot
    // survive as orphans. Once the leader has exited, a delayed signal could hit a recycled PGID, and `close` can
    // come much later than `exit` while another process holds a pipe.
    if (detached && !leaderExited && !childClosed && typeof child.pid === "number" && child.pid > 0) {
      try { process.kill(-child.pid, signal); } catch { /* group already gone or not leader */ }
    }
    try { child.kill(signal); } catch { /* already gone */ }
  };
  const kill = (): void => {
    // The pid and the group id of a CLI that has exited may belong to somebody else by now.
    if (killed || child.killed || leaderExited) return;
    killed = true;
    if (platform === "win32" && child.pid !== undefined) {
      try {
        (deps.killWindowsProcessTree ?? killWindowsProcessTree)(child.pid);
        return;
      } catch { /* fall back to terminating the direct child */ }
    }
    signalChild("SIGTERM");
    killTimer = setTimeoutFn(() => {
      if (!childClosed) signalChild("SIGKILL");
    }, killGraceMs);
  };

  const stopStream = (): void => {
    try { child.stdout?.destroy(); } catch { /* already closed */ }
  };
  const onAbort = (): void => {
    kill();
    stopStream();
  };
  incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
  const timeoutTimer = timeoutMs === 0 ? undefined : setTimeoutFn(() => {
    kill();
    stopStream();
    emitOnce({ type: "error", message: `${profile.label} turn timed out.`, status: 504, errorType: "upstream_error", code: "timeout", retryable: true });
  }, timeoutMs);

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (!chunk) return;
    if (chunk.length >= MAX_STDERR_BYTES) {
      stderrTail = chunk.slice(-MAX_STDERR_BYTES);
      return;
    }
    stderrTail += chunk;
    if (stderrTail.length > MAX_STDERR_BYTES) {
      stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
    }
  });

  const cleanup = (): void => {
    if (timeoutTimer !== undefined) clearTimeoutFn(timeoutTimer);
    incoming.abortSignal?.removeEventListener("abort", onAbort);
    try { child.stdin?.destroy(); } catch { /* ignore */ }
    // Termination is owned by the reap step below, not here: killing in cleanup would set
    // `child.killed` and let the wait resolve before the process is actually reaped (§三十).
  };

  const streamed = await runHeadlessTurnStream({
    child,
    input,
    provider,
    parsed,
    incoming,
    profile,
    apiKey,
    toolBridge,
    wireToolNames,
    emitOnce,
    kill,
    cleanup,
    outputWasCutOff: () => outputCutOff,
    isTerminalEmitted: () => terminalEmitted,
  });
  const { state, streamProtocolError, streamProtocolCode, turnError, deferredResultDone } = streamed;
  const sawSelectedToolTurnStop = (): boolean => toolBridge?.toolTurnCompletionSignal === "assistant_tool_use_stop"
    ? state.sawAssistantToolUseStop === true
    : state.sawMessageStop === true;


  await reapHeadlessChild({ processLifecycle, setTimeoutFn, clearTimeoutFn, reapTimeoutMs, killGraceMs, kill, killTimer: () => killTimer, childClosed: () => childClosed, leaderExited: () => leaderExited, platform, child, signalChild, killWindowsProcessTree: deps.killWindowsProcessTree ?? killWindowsProcessTree });

  emitHeadlessTerminalOutcome({
    emitOnce,
    terminalEmitted,
    incoming,
    input,
    profile,
    apiKey,
    child,
    stderrTail,
    childProcessError,
    turnError,
    streamProtocolError,
    streamProtocolCode,
    state,
    toolBridge,
    deferredResultDone,
    sawSelectedToolTurnStop,
  });
  } finally {
    try { permit?.release(); }
    finally {
      try { producer?.close(); }
      finally {
        if (toolBridgeDir) await rm(toolBridgeDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
