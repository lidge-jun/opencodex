import { initializeFrame, MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES, sessionCancelFrame } from "../adapters/agy-acp/acp";
import { AGY_INSTALL_HINT } from "../adapters/agy-acp/binary";
import { agySpawnCreatedNoProcess } from "../adapters/agy-acp/process";
import { createHarnessFailureScanner } from "../adapters/agy-acp/stderr";
import { CANCEL_GRACE_MS, idleConfigUpdate, type PoolTurnOutcome } from "./agy-pool-state";
import { PoolTurnProtocol, type PoolTurnParams } from "./agy-turn-protocol";

function createTurnReader(
  params: PoolTurnParams,
  turn: PoolTurnProtocol,
  finish: (kind: PoolTurnOutcome["kind"], code: string, message: string, flushGates?: boolean) => void,
) {
  const { child } = params;
  let sawFrame = false;
  let totalBytes = 0;
  let lineParts: string[] = params.initialBuffer ? [params.initialBuffer] : [];
  let lineBytes = Buffer.byteLength(params.initialBuffer ?? "", "utf8");
  const stdoutHandoff = { buffer: "", detach: (): void => {} };

  const flushLine = (rawLine: string): void => {
    if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
      return;
    }
    const line = rawLine.trim();
    if (!line || turn.settled) return;
    let parsedFrame: unknown;
    try {
      parsedFrame = JSON.parse(line);
    } catch {
      if (sawFrame || line.startsWith("{")) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      }
      return;
    }
    sawFrame = true;
    turn.handleFrame(parsedFrame);
  };

  const onChildError = (error: NodeJS.ErrnoException): void => {
    const noProcess = agySpawnCreatedNoProcess(child, error);
    const missingBinary = error.code === "ENOENT" && noProcess;
    if (noProcess) params.onSpawnNoProcess();
    finish("unavailable", "agy_spawn_failed", missingBinary ? AGY_INSTALL_HINT : `Antigravity CLI failed to start (${error.code ?? "unknown error"}).`);
  };

  const onChildClose = (code: number | null): void => {
    if (turn.settled) return;
    if (turn.deletePending) {
      finish("invalid_request", "agy_model_not_offered", turn.deletePending.message);
      return;
    }
    if (turn.cancelPending) {
      finish(turn.cancelPending.kind, turn.cancelPending.code, turn.cancelPending.message, true);
      return;
    }
    const tail = lineParts.join("");
    lineParts = [];
    lineBytes = 0;
    flushLine(tail);
    if (turn.settled) return;
    finish(
      "failed",
      "agy_acp_protocol",
      `Antigravity CLI exited before completing the task${typeof code === "number" ? ` (exit code ${code})` : ""}.`,
    );
  };

  const onStdoutData = (chunk: string): void => {
    if (turn.settled) {
      if (!turn.sessionId) return;
      const lines = (stdoutHandoff.buffer + chunk).split("\n");
      stdoutHandoff.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = idleConfigUpdate(line, turn.sessionId);
        if (parsed) turn.state.splice(0, turn.state.length, ...parsed);
      }
      if (stdoutHandoff.buffer.length > MAX_ACP_LINE_BYTES) stdoutHandoff.buffer = "";
      return;
    }
    totalBytes += Buffer.byteLength(chunk, "utf8");
    if (totalBytes > MAX_ACP_TOTAL_BYTES) {
      finish("failed", "agy_acp_output_limit", "Antigravity CLI stdout exceeded the per-task byte limit.");
      return;
    }
    let start = 0;
    while (true) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) break;
      const segment = chunk.slice(start, nl);
      const line = lineParts.length ? `${lineParts.join("")}${segment}` : segment;
      lineParts = [];
      lineBytes = 0;
      start = nl + 1;
      if (!turn.settled) flushLine(line);
      else if (turn.sessionId) {
        const parsed = idleConfigUpdate(line, turn.sessionId);
        if (parsed) turn.state.splice(0, turn.state.length, ...parsed);
      }
    }
    if (turn.settled) {
      stdoutHandoff.buffer = chunk.slice(start);
      return;
    }
    const rem = chunk.slice(start);
    if (rem.length > 0) {
      lineBytes += Buffer.byteLength(rem, "utf8");
      if (lineBytes > MAX_ACP_LINE_BYTES) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
        return;
      }
      lineParts.push(rem);
    }
  };

  const onStdoutEnd = (): void => {
    if (turn.deletePending) { finish("invalid_request", "agy_model_not_offered", turn.deletePending.message); return; }
    if (turn.cancelPending) {
      finish(turn.cancelPending.kind, turn.cancelPending.code, turn.cancelPending.message, true);
      return;
    }
    const tail = lineParts.join("");
    lineParts = [];
    lineBytes = 0;
    flushLine(tail);
    if (!turn.settled) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI stdout closed before completing the task.");
    }
  };

  return { onChildError, onChildClose, onStdoutData, onStdoutEnd, stdoutHandoff };
}

export async function drivePoolTurn(params: PoolTurnParams): Promise<PoolTurnOutcome> {
  const { child, mode, clientVersion, signal, remainingBudget } = params;
  const { stdin, stdout, stderr } = child;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTurn!: (outcome: PoolTurnOutcome) => void;
  const done = new Promise<PoolTurnOutcome>(resolve => { resolveTurn = resolve; });

  const scanStderr = createHarnessFailureScanner(() => {
    turn.harnessFailed = true;
    finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
  });

  const finish = (
    kind: PoolTurnOutcome["kind"],
    code: string,
    message: string,
    flushGates = false,
    stopReason?: string,
  ): void => {
    if (turn.settled) return;
    turn.settled = true;
    clearTimeout(turnTimer);
    clearTimeout(cancelTimer);
    clearTimeout(turn.deleteTimer);
    signal?.removeEventListener("abort", onCallerAbort);
    child.off("error", onChildError);
    child.off("close", onChildClose);
    stdin?.off("error", onStdinError);
    stdout?.off("end", onStdoutEnd);
    stderr?.off("data", scanStderr);
    if (!flushGates && kind === "failed") {
      turn.stream.invalidEnvelope.finish();
      turn.stream.quotaBanner.finishAsQuotaExhausted();
      flushGates = true;
    }
    if (flushGates) turn.stream.flush();
    const { permissionRefusals, harnessFailed, sessionId, selectedModel, promptReplyUsage, state, nextId, guardError, resetAtMs } = turn;
    const { outputText, outputTruncated, toolCallsObserved, provisionalUsage } = turn.stream;
    const canKeepLive = kind === "acp_terminal"
      && stopReason === "end_turn"
      && permissionRefusals === 0
      && !harnessFailed
      && Boolean(sessionId)
      && Boolean(stdin && !stdin.destroyed && !stdin.writableEnded)
      && Boolean(stdout && !stdout.destroyed && !stdout.readableEnded)
      && child.exitCode === null
      && child.signalCode === null;
    if (canKeepLive || (mode === "live_followup" && code === "agy_send_admission_refused")) {
      stdoutHandoff.detach = () => stdout?.off("data", onStdoutData);
    } else stdout?.off("data", onStdoutData);
    resolveTurn({
      kind,
      code,
      message,
      ...(stopReason ? { stopReason } : {}),
      outputText,
      outputTruncated,
      toolCallsObserved,
      permissionRefusals,
      stdoutHandoff,
      selectedModel,
      usage: promptReplyUsage && provisionalUsage?.contextTotalTokens !== undefined
        ? { ...promptReplyUsage, contextTotalTokens: provisionalUsage.contextTotalTokens }
        : promptReplyUsage ?? provisionalUsage,
      acpSessionId: sessionId,
      state,
      nextId,
      canKeepLive,
      ...(guardError ? { guardError } : {}),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    });
  };

  const send = (frame: Record<string, unknown>): void => {
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      stdin.write(`${JSON.stringify(frame)}\n`, error => {
        if (error) onStdinError(error);
      });
    }
  };

  const onStdinError = (error: Error): void => {
    finish("failed", "agy_acp_stdin_write_failed", `Antigravity CLI stdin write failed: ${error.message}`);
  };

  const beginCancel = (kind: "cancelled" | "timed_out", code: string, message: string): void => {
    const { sessionId, prompting } = turn;
    if (turn.settled || turn.cancelPending) return;
    if (
      !sessionId
      || !prompting
      || !stdin
      || stdin.destroyed
      || stdin.writableEnded
      || child.exitCode !== null
      || child.signalCode !== null
    ) {
      finish(kind, code, message, true);
      return;
    }
    turn.cancelPending = { kind, code, message };
    turn.stream.emitEvent({ type: "phase", phase: "cancelling", sessionId, toolCallsObserved: turn.stream.toolCallsObserved });
    send(sessionCancelFrame(sessionId));
    cancelTimer = setTimeout(() => finish(kind, code, message, true), CANCEL_GRACE_MS);
  };

  const onCallerAbort = (): void => {
    beginCancel("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
  };

  const onDeadline = () => beginCancel("timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget.");

  const turn = new PoolTurnProtocol(params, { finish, send, onCallerAbort, onDeadline });
  const { onChildError, onChildClose, onStdoutData, onStdoutEnd, stdoutHandoff } = createTurnReader(params, turn, finish);
  turnTimer = setTimeout(onDeadline, Math.max(1, remainingBudget()));

  signal?.addEventListener("abort", onCallerAbort, { once: true });
  child.on("error", onChildError);
  child.on("close", onChildClose);
  stdin?.on("error", onStdinError);
  stderr?.on("data", scanStderr);
  stdout?.setEncoding("utf8");
  stdout?.on("data", onStdoutData);
  stdout?.on("end", onStdoutEnd);

  if (child.exitCode !== null || child.signalCode !== null) {
    onChildClose(child.exitCode);
  } else if (signal?.aborted) {
    onCallerAbort();
  } else if (mode === "live_followup") {
    turn.applyModeOrProceed();
  } else {
    turn.sendRequest("initialize", id => initializeFrame(id, clientVersion));
  }

  return done;
}
