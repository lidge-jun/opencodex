import {
  MAX_ACP_LINE_BYTES, MAX_ACP_PROMPT_BYTES, acpTerminal, classifyFrame, mapAcpUsage,
  methodNotFoundFrame, permissionCancelledFrame, sessionNewFrame, sessionPromptFrame, sessionResumeFrame,
  setConfigOptionFrame, type JsonRpcId,
} from "../adapters/agy-acp/acp";
import { isFalseServerRestartNotice } from "../adapters/agy-acp/idle-resume";
import {
  currentSelection, effortLabels, findSelector, matchValue, parseConfigOptions, type AcpConfigOption,
} from "../adapters/agy-acp/options";
import type { AgyAcpChild } from "../adapters/agy-acp/process";
import {
  AGY_ACP_QUOTA_EXHAUSTED_CODE,
  AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
} from "../adapters/agy-acp/quota-banner";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import type { AgyDelegationStreamEvent } from "../agy-delegation/stream-events";
import type { AgyDelegationEffort, AgyDelegationExecutionMode } from "../agy-delegation/types";
import type { OcxUsage } from "../types/request";
import { classifyAgyGuardError, type AgyGuardErrorKind } from "./agy-guards";
import { findModeSelector, SESSION_DELETE_GRACE_MS, type PoolTurnOutcome } from "./agy-pool-state";
import { PoolTurnOutput } from "./agy-turn-output";

export interface PoolTurnParams {
  child: AgyAcpChild;
  mode: "new" | "live_followup" | "resume_followup";
  acpSessionId?: string;
  initialState: AcpConfigOption[];
  initialNextId: number;
  workspacePath: string;
  workspaceName: string;
  promptText: string;
  effectiveMode: AgyDelegationExecutionMode;
  requestedModel?: string;
  requestedEffort?: AgyDelegationEffort;
  cliVersion: string;
  clientVersion: string;
  remainingBudget: () => number;
  suppressFalseRestartNotice: boolean;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
  beforePrompt?: (model?: string) => void;
  onSpawnNoProcess: () => void;
  initialBuffer?: string;
}

type Pending = "initialize" | "session/new" | "session/resume" | "session/delete" | "set_mode" | "set_model" | "set_thought" | "prompt";

interface TurnControls {
  finish: (kind: PoolTurnOutcome["kind"], code: string, message: string, flushGates?: boolean, stopReason?: string) => void;
  send: (frame: Record<string, unknown>) => void;
  onDeadline: () => void;
  onCallerAbort: () => void;
}

export class PoolTurnProtocol {
  private readonly outstanding = new Map<JsonRpcId, Pending>();
  nextId: number;
  sessionId?: string;
  state: AcpConfigOption[];
  selectedModel?: string;
  private requestedModelValue: string | undefined;
  prompting = false;
  private deleteSupported = true;
  deletePending: { message: string } | undefined;
  deleteTimer: ReturnType<typeof setTimeout> | undefined;
  settled = false;
  permissionRefusals = 0;
  promptReplyUsage: OcxUsage | undefined;
  harnessFailed = false;
  guardError: AgyGuardErrorKind | undefined;
  resetAtMs: number | undefined;
  cancelPending: { kind: "cancelled" | "timed_out"; code: string; message: string } | undefined;
  readonly stream: PoolTurnOutput;

  constructor(private readonly params: PoolTurnParams, private readonly controls: TurnControls) {
    this.nextId = params.initialNextId;
    this.sessionId = params.acpSessionId;
    this.state = params.initialState;
    const sel = findSelector(this.state, "model");
    this.selectedModel = sel.ok ? currentSelection(sel.selector)?.value : undefined;
    this.stream = new PoolTurnOutput(params.onEvent, params.onProgress);
  }

  sendRequest(kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void {
    const { send } = this.controls;
    const id = this.nextId++;
    this.outstanding.set(id, kind);
    send(build(id));
  }

  private sendPrompt(): void {
    const { signal, promptText, remainingBudget, beforePrompt } = this.params;
    const { finish, onDeadline, onCallerAbort } = this.controls;
    if (this.settled || this.cancelPending || signal?.aborted || !this.sessionId) return;
    if (Buffer.byteLength(promptText, "utf8") > MAX_ACP_PROMPT_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP prompt byte limit.");
      return;
    }
    const frame = sessionPromptFrame(this.nextId, this.sessionId, promptText);
    if (Buffer.byteLength(`${JSON.stringify(frame)}\n`, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP frame limit.");
      return;
    }
    if (remainingBudget() <= 0) return onDeadline();
    try {
      beforePrompt?.(this.selectedModel);
    } catch {
      finish("failed", "agy_send_admission_refused", "The Antigravity prompt was denied by send admission.");
      return;
    }
    if (signal?.aborted) {
      onCallerAbort();
      return;
    }
    this.prompting = true;
    this.sendRequest("prompt", id => sessionPromptFrame(id, this.sessionId!, promptText));
    this.stream.emitProgress({ phase: "running", toolCallsObserved: this.stream.toolCallsObserved });
    this.stream.emitEvent({ type: "phase", phase: "running", sessionId: this.sessionId, toolCallsObserved: this.stream.toolCallsObserved });
  }

  private confirmModeAndSend(): void {
    const { effectiveMode } = this.params;
    const { finish } = this.controls;
    const modeSelector = findModeSelector(this.state);
    if (effectiveMode !== "default") {
      if (!modeSelector) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI dropped the authorized execution mode selector before prompting.");
        return;
      }
      const matched = matchValue(modeSelector.values, [effectiveMode]);
      if (!matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI changed the authorized execution mode before prompting.");
        return;
      }
    } else if (modeSelector) {
      const matched = matchValue(modeSelector.values, ["default"]);
      if (!matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI changed from default execution mode before prompting.");
        return;
      }
    }
    const modelSelector = findSelector(this.state, "model");
    if (modelSelector.ok) this.selectedModel = currentSelection(modelSelector.selector)?.value;
    if (this.requestedModelValue && (!modelSelector.ok || this.selectedModel !== this.requestedModelValue)) {
      finish("failed", "agy_model_unconfirmed", "Antigravity CLI changed or dropped the requested model before prompting.");
      return;
    }
    this.sendPrompt();
  }

  private afterModelSelected(): void {
    const { requestedEffort, requestedModel } = this.params;
    const { finish } = this.controls;
    if (requestedEffort && !isAgyOrchestratorModel(this.selectedModel ?? requestedModel)) {
      const labels = effortLabels(requestedEffort);
      const found = findSelector(this.state, "thought_level");
      if (!found.ok || !labels) {
        finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
        return;
      }
      const match = matchValue(found.selector.values, labels);
      if (!match.ok) {
        finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
        return;
      }
      if (currentSelection(found.selector)?.value !== match.value.value) {
        this.sendRequest("set_thought", id => setConfigOptionFrame(id, this.sessionId!, found.selector.id, match.value.value));
        return;
      }
    }
    this.confirmModeAndSend();
  }

  private finishWithModelNotOffered(message: string): void {
    const { mode, child } = this.params;
    const { send, finish } = this.controls;
    const { stdin } = child;
    if (this.settled || this.deletePending) return;
    if (
      mode === "new"
      && this.sessionId
      && this.deleteSupported
      && stdin
      && !stdin.destroyed
      && !stdin.writableEnded
      && child.exitCode === null
      && child.signalCode === null
    ) {
      this.deletePending = { message };
      const id = this.nextId++;
      this.outstanding.set(id, "session/delete");
      send({ jsonrpc: "2.0", id, method: "session/delete", params: { sessionId: this.sessionId } });
      this.deleteTimer = setTimeout(() => {
        finish("invalid_request", "agy_model_not_offered", message);
      }, SESSION_DELETE_GRACE_MS);
      return;
    }
    finish("invalid_request", "agy_model_not_offered", message);
  }

  private afterModeSelected(): void {
    const { requestedModel } = this.params;
    const modelSelector = findSelector(this.state, "model");
    if (modelSelector.ok) {
      this.selectedModel = currentSelection(modelSelector.selector)?.value;
    }
    if (requestedModel) {
      if (!modelSelector.ok) {
        this.finishWithModelNotOffered("The Antigravity CLI did not expose a model selector.");
        return;
      }
      const matched = matchValue(modelSelector.selector.values, [requestedModel]);
      if (!matched.ok) {
        this.finishWithModelNotOffered("The requested model is not offered by this Antigravity CLI.");
        return;
      }
      this.requestedModelValue = matched.value.value;
      if (currentSelection(modelSelector.selector)?.value !== matched.value.value) {
        this.sendRequest("set_model", id => setConfigOptionFrame(id, this.sessionId!, modelSelector.selector.id, matched.value.value));
        return;
      }
    }
    this.afterModelSelected();
  }

  applyModeOrProceed(): void {
    const { effectiveMode } = this.params;
    const { finish } = this.controls;
    const modeSelector = findModeSelector(this.state);
    if (effectiveMode !== "default") {
      if (!modeSelector) {
        finish("invalid_request", "agy_mode_not_offered", "The Antigravity CLI did not expose a mode selector.");
        return;
      }
      const matched = matchValue(modeSelector.values, [effectiveMode]);
      if (!matched.ok) {
        finish("invalid_request", "agy_mode_not_offered", `The requested mode "${effectiveMode}" is not offered by this Antigravity CLI.`);
        return;
      }
      if (currentSelection(modeSelector)?.value !== matched.value.value) {
        this.sendRequest("set_mode", id => setConfigOptionFrame(id, this.sessionId!, modeSelector.id, matched.value.value));
        return;
      }
    } else if (modeSelector) {
      const matched = matchValue(modeSelector.values, ["default"]);
      if (!matched.ok) {
        finish("invalid_request", "agy_mode_not_offered", "The Antigravity CLI did not offer the configured default execution mode.");
        return;
      }
      if (currentSelection(modeSelector)?.value !== matched.value.value) {
        this.sendRequest("set_mode", id => setConfigOptionFrame(id, this.sessionId!, modeSelector.id, matched.value.value));
        return;
      }
    }
    this.afterModeSelected();
  }

  private onReplyError(
    kind: Pending,
    error: { code?: unknown; signInRequired?: boolean; recovery?: import("../adapters/agy-acp/recovery").AgyRecoveryPlan },
    rawError?: { code?: unknown; message?: unknown; data?: unknown },
  ): void {
    const { finish } = this.controls;
    const classified = classifyAgyGuardError({
      code: rawError?.code ?? error.code,
      message: rawError?.message,
      data: rawError?.data,
      signInRequired: error.signInRequired,
      recovery: error.recovery,
    });
    if (classified.kind === "auth_401") {
      this.guardError = "auth_401";
      finish("login_required", "agy_login_required", "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.");
      return;
    }
    if (classified.kind === "forbidden_403") {
      this.guardError = "forbidden_403";
      finish("unavailable", "agy_access_forbidden", "Antigravity CLI refused access (403/forbidden). Verify account access before retrying.");
      return;
    }
    if (classified.kind === "rate_limit_429") {
      this.guardError = "rate_limit_429";
      this.resetAtMs = classified.resetAtMs;
      this.stream.invalidEnvelope.finish();
      this.stream.quotaBanner.finishAsQuotaExhausted();
      finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE, true);
      return;
    }
    const codeNum = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
    finish("failed", "agy_acp_protocol", `${kind} failed${codeNum !== undefined ? ` (code ${codeNum})` : ""}.`);
    return;
  }

  private onPromptReply(r: Record<string, unknown>): void {
    const { signal } = this.params;
    const { finish, onCallerAbort } = this.controls;
    this.promptReplyUsage = mapAcpUsage(r.usage) ?? this.promptReplyUsage;
    const stopReason = typeof r.stopReason === "string" ? r.stopReason : undefined;
    const terminal = acpTerminal(r.stopReason, signal?.aborted === true);
    signal?.removeEventListener("abort", onCallerAbort);
    if (terminal.kind === "aborted") {
      finish("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
      return;
    }
    if (terminal.kind === "refusal") {
      finish("failed", "agy_acp_refusal", "Antigravity refused the delegated task.", true, stopReason);
      return;
    }
    if (terminal.kind === "error") {
      finish("failed", terminal.code, "Antigravity failed or cancelled the delegated task.", true, stopReason);
      return;
    }
    if (!terminal.stopReason && this.stream.invalidEnvelope.finish()) {
      finish("invalid_request", "agy_upstream_invalid_argument", "Antigravity CLI reported an invalid upstream request.");
      return;
    }
    if (!terminal.stopReason && this.stream.quotaBanner.finishAsQuotaExhausted()) {
      finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE);
      return;
    }
    if (this.harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    finish("acp_terminal", "acp_end_turn", "Antigravity ACP turn ended.", true, stopReason);
    this.stream.emitEvent({ type: "phase", phase: "completed", sessionId: this.sessionId, toolCallsObserved: this.stream.toolCallsObserved });
  }

  private onReply(
    kind: Pending,
    result: unknown,
    error?: { code?: unknown; signInRequired?: boolean; recovery?: import("../adapters/agy-acp/recovery").AgyRecoveryPlan },
    rawError?: { code?: unknown; message?: unknown; data?: unknown },
  ): void {
    const { finish } = this.controls;
    if (this.deletePending) {
      if (kind === "session/delete") {
        finish("invalid_request", "agy_model_not_offered", this.deletePending.message);
      }
      return;
    }
    if (this.cancelPending) {
      if (!error && kind === "prompt" && result && typeof result === "object") {
        this.promptReplyUsage = mapAcpUsage((result as Record<string, unknown>).usage) ?? this.promptReplyUsage;
      }
      finish(this.cancelPending.kind, this.cancelPending.code, this.cancelPending.message, true);
      return;
    }
    if (error) return this.onReplyError(kind, error, rawError);
    const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
    if (kind === "initialize") return this.initializeSession(r);
    if (kind === "session/new" || kind === "session/resume") {
      if (kind === "session/new") {
        if (typeof r.sessionId !== "string" || !r.sessionId) {
          finish("failed", "agy_acp_protocol", "Antigravity CLI did not return a session identifier.");
          return;
        }
        this.sessionId = r.sessionId;
      }
      const parsedState = parseConfigOptions(r.configOptions);
      if (parsedState) this.state = parsedState;
      this.applyModeOrProceed();
      return;
    }
    if (kind === "set_mode" || kind === "set_model" || kind === "set_thought") {
      this.onConfigReply(kind, r);
      return;
    }
    this.onPromptReply(r);
  }

  private initializeSession(r: Record<string, unknown>): void {
    const { mode, workspacePath, cliVersion } = this.params;
    const { finish } = this.controls;
    if (r.protocolVersion !== 1) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI returned an unsupported ACP protocol version.");
      return;
    }
    const caps = r.agentCapabilities as { sessionCapabilities?: { delete?: unknown } } | undefined;
    if (caps?.sessionCapabilities?.delete === false) this.deleteSupported = false;
    if (mode === "resume_followup" && this.sessionId) {
      this.stream.emitEvent({ type: "phase", phase: "resuming", sessionId: this.sessionId, toolCallsObserved: this.stream.toolCallsObserved });
      this.sendRequest("session/resume", id => sessionResumeFrame(id, this.sessionId!, workspacePath, [], cliVersion, false));
    } else {
      this.stream.emitProgress({ phase: "initializing", toolCallsObserved: this.stream.toolCallsObserved });
      this.stream.emitEvent({ type: "phase", phase: "initializing", toolCallsObserved: this.stream.toolCallsObserved });
      this.sendRequest("session/new", id => sessionNewFrame(id, workspacePath, undefined, [], "session", cliVersion, false));
    }
  }

  private onConfigReply(kind: Pending, r: Record<string, unknown>): void {
    const { requestedEffort } = this.params;
    const { finish } = this.controls;
    if (kind === "set_mode") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting mode.");
        return;
      }
      this.state = parsedState;
      this.afterModeSelected();
      return;
    }
    if (kind === "set_model") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting model.");
        return;
      }
      this.state = parsedState;
      const modelSelector = findSelector(this.state, "model");
      if (modelSelector.ok) this.selectedModel = currentSelection(modelSelector.selector)?.value;
      this.afterModelSelected();
      return;
    }
    if (kind === "set_thought") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting reasoning effort.");
        return;
      }
      this.state = parsedState;
      if (requestedEffort) {
        const labels = effortLabels(requestedEffort);
        const found = findSelector(this.state, "thought_level");
        const matched = found.ok && labels ? matchValue(found.selector.values, labels) : { ok: false as const };
        if (!found.ok || !matched.ok || currentSelection(found.selector)?.value !== matched.value.value) {
          finish("failed", "agy_effort_unconfirmed", "Antigravity CLI did not confirm the requested reasoning effort.");
          return;
        }
      }
      this.confirmModeAndSend();
      return;
    }
  }

  handleFrame(raw: unknown): void {
    const { suppressFalseRestartNotice } = this.params;
    const { finish, send } = this.controls;
    const frame = classifyFrame(raw);
    if (frame.kind === "invalid") {
      finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      return;
    }
    if (frame.kind === "request") {
      if (frame.method === "session/request_permission") {
        this.permissionRefusals++;
        send(permissionCancelledFrame(frame.id));
        return;
      }
      send(methodNotFoundFrame(frame.id));
      return;
    }
    if (frame.kind === "response") {
      const kind = this.outstanding.get(frame.id);
      if (!kind) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted an unexpected JSON-RPC reply.");
        return;
      }
      this.outstanding.delete(frame.id);
      const rawObj = raw && typeof raw === "object" ? (raw as { error?: { code?: unknown; message?: unknown; data?: unknown } }).error : undefined;
      this.onReply(kind, frame.result, frame.error, rawObj);
      return;
    }
    if (frame.method !== "session/update") return;
    const fParams = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
    if (!this.sessionId || fParams?.sessionId !== this.sessionId) return;
    const update = fParams.update;
    if (!update || typeof update !== "object") return;
    if (suppressFalseRestartNotice && isFalseServerRestartNotice(update)) return;
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      const parsedState = parseConfigOptions(update.configOptions);
      if (parsedState) this.state = parsedState;
      return;
    }
    if (this.prompting) this.stream.onUpdate(update);
  }
}
