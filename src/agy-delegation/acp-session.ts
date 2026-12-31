import {
  ACP_AUTH_REQUIRED,
  acpTerminal,
  classifyFrame,
  mapAcpUsage,
  mapAcpUsageUpdate,
  methodNotFoundFrame,
  permissionCancelledFrame,
  sessionCancelFrame,
  type ClassifiedFrame,
} from "../adapters/agy-acp/acp";
import { AGY_INSTALL_HINT } from "../adapters/agy-acp/binary";
import { AcpInvalidArgumentGate } from "../adapters/agy-acp/error-envelope";
import { AcpTurnOutput } from "../adapters/agy-acp/output-redaction";
import { agySpawnCreatedNoProcess, type AgyAcpChild } from "../adapters/agy-acp/process";
import {
  AGY_ACP_QUOTA_EXHAUSTED_CODE,
  AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  AcpQuotaBannerGate,
} from "../adapters/agy-acp/quota-banner";
import { createHarnessFailureScanner } from "../adapters/agy-acp/stderr";
import type { OcxUsage } from "../types/request";
import { createAcpNegotiation } from "./acp-negotiation";
import { createAcpStream } from "./acp-stream";
import { MAX_OUTPUT_CHARS } from "./prompt";
import { timeoutMessage, type SessionOutcome } from "./session-result";
import type { AgyDelegationExecutionMode, AgyDelegationTaskRequest } from "./types";

const CANCEL_GRACE_MS = 1_500;

export interface SessionOptions {
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
}

interface SessionParams extends SessionOptions {
  child: AgyAcpChild;
  workspacePath: string;
  workspaceName: string;
  request: AgyDelegationTaskRequest;
  effectiveMode: AgyDelegationExecutionMode;
  cliVersion: string;
  clientVersion: string;
  timeoutMs: number;
  onSpawnNoProcess: () => void;
}

type Finish = (
  kind: SessionOutcome["kind"],
  code: string,
  message: string,
  flushGates?: boolean,
  stopReason?: string,
) => void;

function createSessionFrames(params: SessionParams, controls: {
  send: (frame: Record<string, unknown>) => void;
  finish: Finish;
  finishCancellation: () => boolean;
  isSettled: () => boolean;
  harnessFailed: () => boolean;
}) {
  const { signal, onProgress } = params;
  const { send, finish, finishCancellation, isSettled } = controls;
  let outputText = "";
  let outputTruncated = false;
  let toolCallsObserved = 0;
  let permissionRefusals = 0;
  let provisionalUsage: OcxUsage | undefined;
  let promptReplyUsage: OcxUsage | undefined;
  const progress = (phase: string): void => onProgress?.({ phase, toolCallsObserved });
  const negotiation = createAcpNegotiation({ ...params, progress, send, finish, isSettled });

  const appendOutput = (text: string): void => {
    if (!text || outputTruncated) return;
    if (outputText.length + text.length > MAX_OUTPUT_CHARS) {
      outputText += text.slice(0, MAX_OUTPUT_CHARS - outputText.length);
      outputTruncated = true;
      return;
    }
    outputText += text;
  };

  const output = new AcpTurnOutput((type, text) => {
    if (type === "text_delta") appendOutput(text);
  });
  const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
  const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));

  const onPromptReply = (r: Record<string, unknown>): void => {
    promptReplyUsage = mapAcpUsage(r.usage) ?? promptReplyUsage;
    const stopReason = typeof r.stopReason === "string" ? r.stopReason : undefined;
    const terminal = acpTerminal(r.stopReason, signal?.aborted === true);
    if (terminal.kind === "aborted") {
      finish("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
      return;
    }
    if (terminal.kind === "refusal") {
      finish("failed", "agy_acp_refusal", "Antigravity refused the delegated task.", true, stopReason);
      return;
    }
    if (terminal.kind === "error") {
      if (terminal.code === "agy_acp_cancelled" && permissionRefusals > 0) {
        finish(
          "failed",
          "agy_permission_refused",
          "Antigravity requested interactive permission that was refused under headless delegation.",
          true,
          stopReason,
        );
        return;
      }
      if (terminal.code === "agy_acp_turn_limit") {
        finish("failed", "agy_acp_turn_limit", "Antigravity reached its turn limit before completing the task.", true, stopReason);
        return;
      }
      finish("failed", terminal.code, "Antigravity failed or cancelled the delegated task.", true, stopReason);
      return;
    }
    if (!terminal.stopReason && invalidEnvelope.finish()) {
      finish("invalid_request", "agy_upstream_invalid_argument", "Antigravity CLI reported an invalid upstream request.");
      return;
    }
    if (!terminal.stopReason && quotaBanner.finishAsQuotaExhausted()) {
      finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE);
      return;
    }
    if (controls.harnessFailed()) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    finish("acp_terminal", "acp_end_turn", "Antigravity ACP turn ended.", true, stopReason);
  };

  const onReply = (frame: Extract<ClassifiedFrame, { kind: "response" }>): void => {
    const kind = negotiation.takePending(frame.id);
    if (!kind) {
      return finish("failed", "agy_acp_protocol", "Antigravity CLI emitted an unexpected JSON-RPC reply.");
    }
    const { result, error } = frame;
    if (error) {
      if (finishCancellation()) return;
      if (error.code === ACP_AUTH_REQUIRED || error.signInRequired) {
        finish("login_required", "agy_login_required", "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.");
        return;
      }
      const codeNum = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
      finish("failed", "agy_acp_protocol", `${kind} failed${codeNum !== undefined ? ` (code ${codeNum})` : ""}.`);
      return;
    }
    const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
    if (kind !== "prompt") return negotiation.acceptReply(kind, r);
    if (!finishCancellation()) onPromptReply(r);
  };

  const handleFrame = (raw: unknown): void => {
    const frame = classifyFrame(raw);
    if (frame.kind === "invalid") {
      finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      return;
    }
    if (frame.kind === "request") {
      if (frame.method === "session/request_permission") {
        permissionRefusals++;
        send(permissionCancelledFrame(frame.id));
        return;
      }
      send(methodNotFoundFrame(frame.id));
      return;
    }
    if (frame.kind === "response") return onReply(frame);
    if (frame.method !== "session/update") return;
    const { sessionId, prompting } = negotiation;
    const fParams = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
    if (!sessionId || fParams?.sessionId !== sessionId) return;
    const update = fParams.update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      negotiation.updateOptions(update.configOptions);
      return;
    }
    if (!prompting) return;
    if (kind === "usage_update") {
      provisionalUsage = mapAcpUsageUpdate(update, provisionalUsage) ?? provisionalUsage;
      progress("running");
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update" || kind === "agent_thought_chunk") {
      if (kind === "tool_call") toolCallsObserved++;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      if (kind !== "agent_thought_chunk") progress(kind === "tool_call" ? "tool_call" : "tool_update");
      return;
    }
    if (kind === "agent_message_chunk") {
      const content = update.content;
      const text = typeof content === "string"
        ? content
        : content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string"
          ? (content as { text: string }).text
          : "";
      if (text) invalidEnvelope.pushText(text);
    }
  };

  return {
    negotiation,
    handleFrame,
    get permissionRefusals() { return permissionRefusals; },
    snapshot(flushGates: boolean) {
      if (flushGates) {
        invalidEnvelope.flush();
        quotaBanner.flush();
        output.flush();
      }
      return {
        outputText, outputTruncated, toolCallsObserved, permissionRefusals,
        selectedModel: negotiation.selectedModel,
        usage: promptReplyUsage ?? provisionalUsage,
      };
    },
  };
}

export async function driveDelegationSession(params: SessionParams): Promise<SessionOutcome> {
  const { child, clientVersion, timeoutMs, signal } = params;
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
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      stdin.write(`${JSON.stringify(frame)}\n`);
    }
  };

  const isSettled = (): boolean => settled;
  const frames = createSessionFrames(params, {
    send,
    finish,
    finishCancellation,
    isSettled,
    harnessFailed: () => harnessFailed,
  });
  const stream = createAcpStream(isSettled, frames.handleFrame, finish);

  const beginCancel = (kind: "cancelled" | "timed_out", code: string, message: string): void => {
    if (settled || cancelPending) return;
    const { sessionId, prompting } = frames.negotiation;
    if (!sessionId || !prompting) {
      finish(kind, code, message);
      return;
    }
    cancelPending = { kind, code, message };
    send(sessionCancelFrame(sessionId));
    cancelTimer = setTimeout(() => finish(kind, code, message), CANCEL_GRACE_MS);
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
