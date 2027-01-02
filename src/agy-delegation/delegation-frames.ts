import {
  ACP_AUTH_REQUIRED,
  acpTerminal,
  classifyFrame,
  mapAcpUsage,
  mapAcpUsageUpdate,
  methodNotFoundFrame,
  permissionCancelledFrame,
  type ClassifiedFrame,
} from "../adapters/agy-acp/acp";
import { AcpInvalidArgumentGate } from "../adapters/agy-acp/error-envelope";
import { AcpTurnOutput } from "../adapters/agy-acp/output-redaction";
import type { AgyAcpChild } from "../adapters/agy-acp/process";
import {
  AGY_ACP_QUOTA_EXHAUSTED_CODE,
  AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  AcpQuotaBannerGate,
} from "../adapters/agy-acp/quota-banner";
import type { OcxUsage } from "../types/request";
import { createAcpNegotiation } from "./acp-negotiation";
import { MAX_OUTPUT_CHARS } from "./prompt";
import type { SessionOutcome } from "./session-result";
import type { AgyDelegationExecutionMode, AgyDelegationTaskRequest } from "./types";
import { createSafeEventDispatcher, createSafeProgressDispatcher, extractToolUpdateMeta, type AgyDelegationStreamEvent } from "./stream-events";

interface SessionOptions {
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
}

export interface SessionParams extends SessionOptions {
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

export type Finish = (
  kind: SessionOutcome["kind"],
  code: string,
  message: string,
  flushGates?: boolean,
  stopReason?: string,
) => void;

export function createSessionFrames(params: SessionParams, controls: {
  send: (frame: Record<string, unknown>) => void;
  finish: Finish;
  finishCancellation: () => boolean;
  isSettled: () => boolean;
  harnessFailed: () => boolean;
}) {
  const { signal } = params;
  const emitEvent = createSafeEventDispatcher(params.onEvent);
  const emitProgress = createSafeProgressDispatcher(params.onProgress);
  const { send, finish, finishCancellation, isSettled } = controls;
  let outputText = "";
  let outputTruncated = false;
  let toolCallsObserved = 0;
  let permissionRefusals = 0;
  let provisionalUsage: OcxUsage | undefined;
  let promptReplyUsage: OcxUsage | undefined;
  const progress = (phase: string): void => {
    if (phase === "running") return;
    emitProgress({ phase, toolCallsObserved });
    if (phase === "initializing") emitEvent({ type: "phase", phase, toolCallsObserved });
  };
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
    if (type === "text_delta") {
      appendOutput(text);
      emitEvent({ type: "text_delta", text });
    } else emitEvent({ type: "thought_delta", text });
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
    invalidEnvelope.flush();
    quotaBanner.flush();
    output.flush();
    emitEvent({ type: "phase", phase: "completed", sessionId: negotiation.sessionId, toolCallsObserved });
    finish("acp_terminal", "acp_end_turn", "Antigravity ACP turn ended.", false, stopReason);
  };

  const onReply = (frame: Extract<ClassifiedFrame, { kind: "response" }>): void => {
    const kind = negotiation.takePending(frame.id);
    if (!kind) {
      return finish("failed", "agy_acp_protocol", "Antigravity CLI emitted an unexpected JSON-RPC reply.");
    }
    const { result, error } = frame;
    if (!error && kind === "prompt" && result && typeof result === "object") {
      promptReplyUsage = mapAcpUsage((result as Record<string, unknown>).usage) ?? promptReplyUsage;
    }
    if (finishCancellation()) return;
    if (error) {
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
    onPromptReply(r);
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
      const nextUsage = mapAcpUsageUpdate(update, provisionalUsage);
      if (nextUsage) {
        provisionalUsage = nextUsage;
        emitEvent({ type: "usage_update", usage: nextUsage });
      }
      emitProgress({ phase: "running", toolCallsObserved });
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update" || kind === "agent_thought_chunk") {
      if (kind === "tool_call") toolCallsObserved++;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      if (kind === "tool_call" || kind === "tool_call_update") {
        const meta = extractToolUpdateMeta(update);
        emitProgress({ phase: kind === "tool_call" ? "tool_call" : "tool_update", toolCallsObserved });
        emitEvent({ type: kind, ...meta, toolCallsObserved });
      } else {
        const content = update.content;
        const text = typeof content === "string" ? content
          : content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string"
            ? (content as { text: string }).text : "";
        if (text) output.push("thinking_delta", text);
      }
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
    get toolCallsObserved() { return toolCallsObserved; },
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
