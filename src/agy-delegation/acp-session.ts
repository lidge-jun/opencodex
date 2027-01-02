import { sessionCancelFrame } from "../adapters/agy-acp/acp";
import { AGY_INSTALL_HINT } from "../adapters/agy-acp/binary";
import { agySpawnCreatedNoProcess } from "../adapters/agy-acp/process";
import { createHarnessFailureScanner } from "../adapters/agy-acp/stderr";
import { createAcpStream } from "./acp-stream";
import { createSessionFrames, type Finish, type SessionParams } from "./delegation-frames";
import { timeoutMessage, type SessionOutcome } from "./session-result";
import { createSafeEventDispatcher, createSafeProgressDispatcher, type AgyDelegationStreamEvent } from "./stream-events";

export interface SessionOptions {
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
}

const CANCEL_GRACE_MS = 1_500;

export async function driveDelegationSession(params: SessionParams): Promise<SessionOutcome> {
  const { child, clientVersion, timeoutMs, signal } = params;
  const emitEvent = createSafeEventDispatcher(params.onEvent);
  const emitProgress = createSafeProgressDispatcher(params.onProgress);
  const { stdin, stdout, stderr } = child;
  let settled = false;
  let harnessFailed = false;
  let cancelPending: { kind: "cancelled" | "timed_out"; code: string; message: string } | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  const { promise: done, resolve } = Promise.withResolvers<SessionOutcome>();

  const finish: Finish = (kind, code, message, flushGates = false, stopReason) => {
    if (settled) return;
    settled = true;
    clearTimeout(turnTimer);
    clearTimeout(cancelTimer);
    signal?.removeEventListener("abort", onCallerAbort);
    child.off("error", onChildError);
    child.off("close", onChildClose);
    stdout?.off("data", stream.push);
    stdout?.off("end", onStdoutEnd);
    resolve({
      kind, code, message,
      ...(stopReason ? { stopReason } : {}),
      ...frames.snapshot(flushGates),
    });
  };

  const finishCancellation = (): boolean => {
    if (!cancelPending) return false;
    finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
    return true;
  };

  const send = (frame: Record<string, unknown>): void => {
    if (!settled && (!cancelPending || frame.method === "session/cancel" || (frame.method === undefined && frame.id !== undefined)) && stdin && !stdin.destroyed && !stdin.writableEnded) {
      stdin.write(`${JSON.stringify(frame)}\n`);
      if (frame.method === "session/prompt") {
        emitProgress({ phase: "running", toolCallsObserved: frames.toolCallsObserved });
        emitEvent({ type: "phase", phase: "running", sessionId: frames.negotiation.sessionId, toolCallsObserved: frames.toolCallsObserved });
      }
    }
  };

  const isSettled = (): boolean => settled || !!cancelPending || signal?.aborted === true;
  const frames = createSessionFrames(params, {
    send,
    finish,
    finishCancellation,
    isSettled,
    harnessFailed: () => harnessFailed,
  });
  const stream = createAcpStream(() => settled, frames.handleFrame, finish);

  const beginCancel = (kind: "cancelled" | "timed_out", code: string, message: string): void => {
    if (settled || cancelPending) return;
    const { sessionId, prompting } = frames.negotiation;
    if (!sessionId || !prompting || !stdin || stdin.destroyed || stdin.writableEnded
      || child.exitCode !== null || child.signalCode !== null) {
      finish(kind, code, message, true);
      return;
    }
    cancelPending = { kind, code, message };
    emitEvent({ type: "phase", phase: "cancelling", sessionId, toolCallsObserved: frames.toolCallsObserved });
    send(sessionCancelFrame(sessionId));
    cancelTimer = setTimeout(() => finish(kind, code, message, true), CANCEL_GRACE_MS);
  };

  const onCallerAbort = (): void => {
    beginCancel("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
  };

  const onChildError = (error: NodeJS.ErrnoException): void => {
    if (agySpawnCreatedNoProcess(child, error)) params.onSpawnNoProcess();
    finish("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
  };

  const onChildClose = (code: number | null): void => {
    if (settled || finishCancellation()) return;
    stream.flushTail();
    if (settled) return;
    if (harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    if (!stdin || !stdout || !stderr) {
      finish("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
      return;
    }
    if (frames.permissionRefusals > 0) {
      finish(
        "failed",
        "agy_permission_refused",
        "Antigravity exited after a permission request was refused.",
        true,
      );
      return;
    }
    finish(
      "failed",
      "agy_acp_protocol",
      `Antigravity CLI exited before completing the task${typeof code === "number" ? ` (exit code ${code})` : ""}.`,
    );
  };

  const onStdoutEnd = (): void => {
    if (finishCancellation()) return;
    stream.flushTail();
    if (!settled) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI stdout closed before completing the task.");
    }
  };

  turnTimer = setTimeout(() => {
    beginCancel("timed_out", "agy_delegation_timeout", timeoutMessage(timeoutMs));
  }, timeoutMs);

  signal?.addEventListener("abort", onCallerAbort, { once: true });
  child.on("error", onChildError);
  child.on("close", onChildClose);
  if (!stdin || !stdout || !stderr) {
    return done;
  }
  child.on("error", () => { /* prevent unhandled error after settle */ });
  stdin.on("error", () => { /* ignore broken pipe */ });
  const scanStderr = createHarnessFailureScanner(() => {
    harnessFailed = true;
    finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
  });
  stderr.on("data", scanStderr);
  stdout.setEncoding("utf8");
  stdout.on("data", stream.push);
  stdout.on("end", onStdoutEnd);

  if (signal?.aborted) {
    onCallerAbort();
  } else {
    frames.negotiation.initialize(clientVersion);
  }

  return done;
}
