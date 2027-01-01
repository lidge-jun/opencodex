import type { AdapterEvent } from "../../types";
import type { StreamParseState } from "../coding-agent/protocol";
import type { ClaudeCliProfile } from "./profiles";
import type { ClaudeResumeOwner, ClaudeSessionFingerprint, ClaudeSessionPoolOptions, ClaudeSessionWorkspace } from "./session-pool";
import type { LiveClaudeProcess } from "./live-session-process";
import type { ClaudeTurnFrameRuntime } from "./session-turn-frame";
import { keepClaudeSession, scheduleWorkspaceRemovalOnClose } from "./session-pool";
import { emitClaudeTerminalOutcome } from "./session-turn-terminal";

type EmitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number) => AdapterEvent | undefined;

interface ClaudeTurnFinalizationContext {
  context: {
    owner: ClaudeResumeOwner;
    fingerprint: ClaudeSessionFingerprint;
    poolOptions: ClaudeSessionPoolOptions;
    interruptGraceMs: number;
    allowLiveFallback: boolean;
    allowResumeFallback: boolean;
    classifyFailure: (failure: { source: "process-exit"; exitCode: number; stderr: string; error: Extract<AdapterEvent, { type: "error" }>; profile: ClaudeCliProfile }) => Extract<AdapterEvent, { type: "error" }>;
  };
  liveProc: LiveClaudeProcess;
  workspace: ClaudeSessionWorkspace;
  profile: ClaudeCliProfile;
  incoming: { abortSignal?: AbortSignal };
  state: StreamParseState;
  diagnostics: ReturnType<typeof import("./stream-control").createClaudeTurnDiagnosticsState>;
  recorder: { hashes: () => readonly string[] };
  emitOnce: EmitOnce;
  runtime: ClaudeTurnFrameRuntime;
  sessionId: string;
  turnOutcome: "done" | "tool_use_parked" | "incomplete" | "error" | "session_error" | "aborted" | "eof" | undefined;
  timedOut: boolean;
  turnError?: string;
}

export async function finalizeClaudeTurn(input: ClaudeTurnFinalizationContext): Promise<{ keepWorkspace: boolean; keepLive: boolean; retryResume?: true; retryFresh?: true }> {
  const { context: ctx, liveProc, workspace, profile, incoming, state, diagnostics, recorder, emitOnce, runtime, sessionId, turnOutcome, timedOut, turnError } = input;
  const terminalEmitted = runtime.isTerminalEmitted();
  const emittedClientOutput = runtime.hasClientOutput();
  const toolBridge = runtime.toolBridge;
  const streamProtocolError = runtime.streamProtocolError;
  const streamProtocolCode = runtime.streamProtocolCode;
  const deferredResultDone = runtime.deferredResultDone;
  const deferredSessionError = runtime.deferredSessionError;
  const sawSelectedToolTurnStop = (): boolean => runtime.toolBridge?.toolTurnCompletionSignal === "assistant_tool_use_stop" ? state.sawAssistantToolUseStop === true : state.sawMessageStop === true;
  // Clean text completion: keep live process AND resumable sessionId.
  // Always pass `live: liveProc` so even a process that hit EOF right after `result` is reaped
  // through `session-pool.ts` and awaited before the next `--resume`.
  if (turnOutcome === "done" && !incoming.abortSignal?.aborted) {
    try {
      keepClaudeSession(
        ctx.owner,
        {
          sessionId,
          fingerprint: ctx.fingerprint,
          expectedHashes: recorder.hashes(),
          workspace,
          live: liveProc,
        },
        ctx.poolOptions,
      );
      return { keepWorkspace: true, keepLive: true };
    } catch {
      return { keepWorkspace: false, keepLive: false };
    }
  }

  // Clean tool-capture completion: unwind parked MCP call via interrupt, reap parked child,
  // and keep sessionId + workspace for `--resume=<session_id>` on the next toolResult turn.
  if (turnOutcome === "tool_use_parked" && !incoming.abortSignal?.aborted) {
    await liveProc.interrupt(ctx.interruptGraceMs);
    let reapFailed = false;
    await liveProc.release().catch(() => { reapFailed = true; });
    if (reapFailed) {
      // Retain workspace while the timed-out process may still read it; delete once it closes.
      scheduleWorkspaceRemovalOnClose(liveProc, workspace);
      return { keepWorkspace: true, keepLive: false };
    }
    try {
      keepClaudeSession(
        ctx.owner,
        {
          sessionId,
          fingerprint: ctx.fingerprint,
          expectedHashes: recorder.hashes(),
          workspace,
        },
        ctx.poolOptions,
      );
      return { keepWorkspace: true, keepLive: false };
    } catch {
      return { keepWorkspace: false, keepLive: false };
    }
  }

  // On abort or timeout: send `control_request` `interrupt` first, then reap the process tree.
  if (turnOutcome === "aborted" || timedOut) {
    await liveProc.interrupt(ctx.interruptGraceMs);
  }
  let reapFailed = false;
  await liveProc.release().catch(() => { reapFailed = true; });

  // Pre-output recovery: a dead live process falls back to cold `--resume=<session_id>`
  // (keeping workspace), and a failing cold `--resume` falls back once to a fresh session.
  const canRecover = !terminalEmitted
    && !emittedClientOutput
    && !incoming.abortSignal?.aborted
    && !timedOut
    && !turnError
    && !streamProtocolError
    && !diagnostics.rateLimitRejected
    && !state.rateLimitRejected
    && state.assistantError !== "authentication_failed";
  if (canRecover && ctx.allowLiveFallback && !reapFailed) {
    return { keepWorkspace: true, keepLive: false, retryResume: true };
  }
  if (canRecover && ctx.allowResumeFallback) {
    if (reapFailed) scheduleWorkspaceRemovalOnClose(liveProc, workspace);
    return { keepWorkspace: reapFailed, keepLive: false, retryFresh: true };
  }

  if (!terminalEmitted && deferredSessionError) {
    emitOnce(deferredSessionError.event, deferredSessionError.cliOutputError, deferredSessionError.resetAt);
  }

  if (reapFailed) {
    scheduleWorkspaceRemovalOnClose(liveProc, workspace);
  }

  if (!runtime.isTerminalEmitted()) {
    emitClaudeTerminalOutcome({
      emitOnce,
      profile,
      incoming,
      liveProc,
      state,
      diagnostics,
      turnOutcome,
      timedOut,
      turnError,
      streamProtocolError,
      streamProtocolCode,
      toolBridge,
      deferredResultDone,
      classifyFailure: ctx.classifyFailure,
      sawSelectedToolTurnStop,
    });
  }

  return { keepWorkspace: reapFailed, keepLive: false };
}
