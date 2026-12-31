/**
 * Persistent whole-task `agy acp --sandbox` session pool for follow-up instructions.
 *
 * Keeps unmodified Antigravity's own agent loop and built-in tools intact
 * (`mcpServers: []`, `clientCapabilities: {}`, `restrictLocalBuiltins: false`).
 * Follow-up turns reuse the live ACP session (or cold-resume via `session/resume`
 * after idle reclaim) and send ONLY the concise follow-up instruction string —
 * never replaying host chat history or injecting `systemPrompt.append`.
 */
import { randomUUID } from "node:crypto";
import {
  MAX_ACP_LINE_BYTES, MAX_ACP_PROMPT_BYTES, MAX_ACP_TOTAL_BYTES,
  acpTerminal, classifyFrame, initializeFrame, mapAcpUsage, mapAcpUsageUpdate,
  methodNotFoundFrame, permissionCancelledFrame, sessionCancelFrame, sessionNewFrame,
  sessionPromptFrame, sessionResumeFrame, setConfigOptionFrame, type JsonRpcId,
} from "../adapters/agy-acp/acp";
import {
  AGY_ACP_MIN_VERSION, AGY_INSTALL_HINT, readAgyExecutable,
} from "../adapters/agy-acp/binary";
import { agyAcpNetworkEnv, InvalidProviderEgressError } from "../adapters/agy-acp/env";
import { AcpInvalidArgumentGate } from "../adapters/agy-acp/error-envelope";
import { isFalseServerRestartNotice } from "../adapters/agy-acp/idle-resume";
import {
  currentSelection, effortLabels, findSelector, matchValue, parseConfigOptions, type AcpConfigOption,
} from "../adapters/agy-acp/options";
import { AcpTurnOutput } from "../adapters/agy-acp/output-redaction";
import {
  AgyAcpCleanupError,
  agySpawnCreatedNoProcess,
  createTurnWorkspace,
  defaultAgyAcpSpawn,
  reapProcessTree,
  type AgyAcpChild,
  type AgyAcpSpawn,
  type TurnWorkspace,
} from "../adapters/agy-acp/process";
import {
  AGY_ACP_QUOTA_EXHAUSTED_CODE,
  AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  AcpQuotaBannerGate,
} from "../adapters/agy-acp/quota-banner";
import { killTrackedAgyProcesses, trackAgyChild } from "../adapters/agy-acp/shutdown";
import { createHarnessFailureScanner } from "../adapters/agy-acp/stderr";
import {
  DEFAULT_DELEGATION_TIMEOUT_MS,
  isExecutionModeAllowed,
  resolveDelegationBinary,
  type ResolvedAgyDelegationConfig,
} from "../agy-delegation/config";
import {
  captureGitWorkspaceSnapshot,
  diffGitWorkspaceSnapshots,
  type GitDiffResult,
} from "../agy-delegation/git-evidence";
import {
  buildDelegationInstruction,
  buildDelegationPrompt,
  classifyAgentReportedOutcome,
  extractAgentReport,
  MAX_OUTPUT_CHARS,
  validateTaskRequest,
} from "../agy-delegation/prompt";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import { acquireCrossProcessSlot, taintWorkspaceCleanupUnconfirmed, type AcquireSlotResult } from "../agy-delegation/lock";
import { probeDelegationVersion, type AgyDelegationDeps } from "../agy-delegation/runner";
import {
  createSafeEventDispatcher,
  createSafeProgressDispatcher,
  extractToolUpdateMeta,
  type AgyDelegationStreamEvent,
} from "../agy-delegation/stream-events";
import type {
  AgyDelegationEffort,
  AgyDelegationExecutionMode,
  AgyDelegationStatus,
  AgyDelegationTaskRequest,
  AgyDelegationTaskResult,
} from "../agy-delegation/types";
import {
  isPathWithinRoot,
  pinWorkspaceBeforeSpawn,
  validateAuthorizedWorkspace,
  verifyPinnedWorkspaceAfterSpawn,
  type PinnedWorkspaceHandle,
} from "../agy-delegation/workspace";
import { getConfigDir } from "../config/paths";
import { registerAsyncOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import type { OcxUsage } from "../types/request";
import {
  applyRecursiveDelegationMarkerEnv,
  classifyAgyGuardError,
  createAgyDelegationGuards,
  isRecursiveAgyDelegation,
  type AgyDelegationGuards,
  type AgyGuardAdmission,
  type AgyGuardErrorKind,
} from "./agy-guards";
import { DEFAULT_SESSION_IDLE_TTL_MS } from "./config";

const AGY_DELEGATION_ARGS = ["acp", "--sandbox"] as const;
const CANCEL_GRACE_MS = 1_500;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;
const SESSION_DELETE_GRACE_MS = 500;
const DEFAULT_MAX_SESSIONS = 4;
const POOL_MAX_CONCURRENT_PROMPTS = 1;
const poolShutdownDrains = new Set<() => Promise<void>>();
const drainAgySessionPools = async (): Promise<void> => { await Promise.all([...poolShutdownDrains].map(drain => drain())); };

export interface AgySessionTurnRequest extends AgyDelegationTaskRequest {
  /** Existing delegation session id to continue. Omit to start a fresh session. */
  sessionId?: string;
  /** Keep the session alive/resumable after a clean `end_turn` (default true). */
  keepSession?: boolean;
}

export interface AgySessionTurnOptions {
  config: ResolvedAgyDelegationConfig;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  idleTtlMs?: number;
  /** Internal remaining deadline budget in ms; separated from public `request.timeoutMs` validation. */
  budgetMs?: number;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
  /** Recheck admission immediately before each ACP prompt frame is sent. */
  beforePrompt?: (model?: string) => void;
}

interface LivePoolChild {
  slot?: Extract<AcquireSlotResult, { ok: true }>;
  child: AgyAcpChild;
  tempWorkspace: TurnWorkspace;
  state: AcpConfigOption[];
  nextId: number;
  detachIdle: () => string;
  untrack?: () => void;
  retainTempOnClose: boolean;
  stdinWriteFailed: boolean;
}

interface PoolSessionEntry {
  delegationSessionId: string;
  acpSessionId: string;
  workspacePath: string;
  workspaceIdentity?: { dev: number; ino: number };
  workspaceName: string;
  executionMode: AgyDelegationExecutionMode;
  model?: string;
  requestedModel?: string;
  reasoningEffort?: AgyDelegationEffort;
  cliVersion: string;
  clientVersion: string;
  idleTtlMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  live?: LivePoolChild;
  inFlight: boolean;
  closeRequested?: boolean;
  activeTurn?: { controller: AbortController; done: Promise<void> };
  reclaimedIdle: boolean;
  deps: AgyDelegationDeps;
  platform: NodeJS.Platform;
  configDir: string;
  hostBinaryPath?: string;
}

export interface AgyDelegationSessionPool {
  hasSession(sessionId: string): boolean;
  size(): number;
  checkAdmission(now?: number): AgyGuardAdmission;
  getExcludedModels(now?: number): ReadonlySet<string>;
  isModelExcluded(model: string, now?: number): boolean;
  readonly guards: AgyDelegationGuards;
  runTurn(
    request: AgySessionTurnRequest,
    options: AgySessionTurnOptions,
    deps?: AgyDelegationDeps,
  ): Promise<AgyDelegationTaskResult>;
  reclaimIdle(sessionId: string): Promise<boolean>;
  reclaimIdleOverlapping(workspacePath: string, platform?: NodeJS.Platform): Promise<boolean>;
  closeSession(sessionId: string, idleOnly?: boolean): Promise<boolean>;
  closeAll(): Promise<void>;
}

function failResult(
  durationMs: number,
  status: AgyDelegationStatus,
  code: string,
  message: string,
  extra?: {
    sessionId?: string;
    sessionReused?: boolean;
    executionMode?: AgyDelegationExecutionMode;
    model?: string;
    cliVersion?: string;
    gitDiff?: GitDiffResult;
    toolCallsObserved?: number;
    permissionRefusals?: number;
    outputTruncated?: boolean;
    cleanupUnconfirmed?: boolean;
    lockReleaseFailed?: boolean;
    localError?: boolean;
    retryable?: boolean;
    doNotRetry?: boolean;
    retryAfterMs?: number;
    usage?: OcxUsage;
  },
): AgyDelegationTaskResult {
  const gitDiff: GitDiffResult = extra?.gitDiff ?? { gitRepo: false, changedFiles: [], changedFilesStatus: "unavailable", headChanged: false, snapshotTruncated: false };
  const permissionRefusals = extra?.permissionRefusals ?? 0;
  return {
    status,
    summary: message,
    ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
    ...(extra?.sessionReused !== undefined ? { sessionReused: extra.sessionReused } : {}),
    changedFiles: gitDiff.changedFiles,
    observed: {
      gitRepo: gitDiff.gitRepo,
      changedFiles: gitDiff.changedFiles,
      changedFilesStatus: gitDiff.changedFilesStatus,
      headChanged: gitDiff.headChanged,
      snapshotTruncated: gitDiff.snapshotTruncated,
      attribution: "workspace_delta_not_process_isolated",
      toolCallsObserved: extra?.toolCallsObserved ?? 0,
      permissionRefusals,
      verificationExecutedByOpenCodex: false,
    },
    completion: {
      protocolCompleted: false,
      agentReportedOutcome: "unknown",
      permissionRefused: permissionRefusals > 0,
      partialExecution: status === "partial",
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(""),
    diagnostics: {
      code,
      message,
      outputTruncated: extra?.outputTruncated ?? false,
      ...(extra?.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      ...(extra?.lockReleaseFailed ? { lockReleaseFailed: true } : {}),
      ...(extra?.localError !== undefined ? { localError: extra.localError } : {}),
      ...(extra?.retryable !== undefined ? { retryable: extra.retryable } : {}),
      ...(extra?.doNotRetry !== undefined ? { doNotRetry: extra.doNotRetry } : {}),
      ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
      ...(extra?.executionMode ? { executionMode: extra.executionMode } : {}),
      ...(extra?.model ? { model: extra.model } : {}),
      ...(extra?.cliVersion ? { cliVersion: extra.cliVersion } : {}),
    },
    durationMs,
    ...(extra?.usage ? { usage: extra.usage } : {}),
  };
}

function findModeSelector(state: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  const select = state.filter(option => option.type === "select");
  const byCategory = select.filter(option => option.category === "mode");
  const candidates = byCategory.length ? byCategory : select.filter(option => option.id === "mode");
  return candidates.length === 1 ? candidates[0] : undefined;
}

function defaultReap(child: AgyAcpChild, immediate: boolean, platform: NodeJS.Platform): Promise<void> {
  return reapProcessTree(child, {
    graceMs: immediate ? 0 : KILL_GRACE_MS,
    reapTimeoutMs: REAP_TIMEOUT_MS,
    platform,
  });
}

async function reapLiveChild(
  live: LivePoolChild,
  deps: AgyDelegationDeps,
  platform: NodeJS.Platform,
  immediate: boolean,
): Promise<boolean> {
  live.detachIdle();
  let cleanupConfirmed = true;
  try {
    const reap = () => deps.reap ? deps.reap(live.child, immediate) : defaultReap(live.child, immediate, platform);
    // On Windows taskkill needs the leader PID before stdin EOF can end it.
    const pending = platform === "win32" ? reap() : undefined;
    try { live.child.stdin?.end(); } catch { /* ignore */ }
    await (pending ?? reap());
    live.untrack?.();
    live.untrack = undefined;
  } catch {
    cleanupConfirmed = false;
    live.retainTempOnClose = true;
  }
  try { live.child.stdout?.destroy(); } catch { /* ignore */ }
  try { live.child.stderr?.destroy(); } catch { /* ignore */ }
  if (cleanupConfirmed && !live.retainTempOnClose) {
    await live.tempWorkspace.remove().catch(() => { /* best effort */ });
  }
  return cleanupConfirmed;
}

interface PoolTurnOutcome {
  kind:
    | "acp_terminal"
    | "cancelled"
    | "timed_out"
    | "failed"
    | "unavailable"
    | "invalid_request"
    | "login_required"
    | "quota_exhausted";
  code: string;
  message: string;
  stopReason?: string;
  outputText: string;
  outputTruncated: boolean;
  toolCallsObserved: number;
  permissionRefusals: number;
  selectedModel?: string;
  usage?: OcxUsage;
  acpSessionId?: string;
  state: AcpConfigOption[];
  nextId: number;
  canKeepLive: boolean;
  guardError?: AgyGuardErrorKind;
  resetAtMs?: number;
  stdoutHandoff: { buffer: string; detach: () => void };
}

async function drivePoolTurn(params: {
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
}): Promise<PoolTurnOutcome> {
  const {
    child,
    mode,
    workspacePath,
    workspaceName,
    promptText,
    effectiveMode,
    requestedModel,
    requestedEffort,
    cliVersion,
    clientVersion,
    remainingBudget,
    suppressFalseRestartNotice,
    signal,
    onProgress,
    onEvent,
    beforePrompt,
  } = params;
  const emitEvent = createSafeEventDispatcher(onEvent);
  const emitProgress = createSafeProgressDispatcher(onProgress);
  const { stdin, stdout, stderr } = child;

  type Pending = "initialize" | "session/new" | "session/resume" | "session/delete" | "set_mode" | "set_model" | "set_thought" | "prompt";
  const outstanding = new Map<JsonRpcId, Pending>();
  let nextId = params.initialNextId;
  let sessionId = params.acpSessionId;
  let state = params.initialState;
  let selectedModel = (() => {
    const sel = findSelector(state, "model");
    return sel.ok ? currentSelection(sel.selector)?.value : undefined;
  })();
  let requestedModelValue: string | undefined;
  let prompting = false;
  let deleteSupported = true;
  let deletePending: { message: string } | undefined;
  let deleteTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let sawFrame = false;
  let totalBytes = 0;
  let lineParts: string[] = params.initialBuffer ? [params.initialBuffer] : [];
  let lineBytes = Buffer.byteLength(params.initialBuffer ?? "", "utf8");
  let outputText = "";
  let outputTruncated = false;
  let toolCallsObserved = 0;
  let permissionRefusals = 0;
  let provisionalUsage: OcxUsage | undefined;
  let promptReplyUsage: OcxUsage | undefined;
  let harnessFailed = false;
  let guardError: AgyGuardErrorKind | undefined;
  let resetAtMs: number | undefined;
  let cancelPending: { kind: "cancelled" | "timed_out"; code: string; message: string } | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;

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
    } else if (type === "thinking_delta") {
      emitEvent({ type: "thought_delta", text });
    }
  });
  const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
  const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));

  let resolveTurn!: (outcome: PoolTurnOutcome) => void;
  const done = new Promise<PoolTurnOutcome>(resolve => { resolveTurn = resolve; });
  const stdoutHandoff = { buffer: "", detach: (): void => {} };

  const scanStderr = createHarnessFailureScanner(() => {
    harnessFailed = true;
    finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
  });

  const finish = (
    kind: PoolTurnOutcome["kind"],
    code: string,
    message: string,
    flushGates = false,
    stopReason?: string,
  ): void => {
    if (settled) return;
    settled = true;
    clearTimeout(turnTimer);
    clearTimeout(cancelTimer);
    clearTimeout(deleteTimer);
    signal?.removeEventListener("abort", onCallerAbort);
    child.off("error", onChildError);
    child.off("close", onChildClose);
    stdin?.off("error", onStdinError);
    stdout?.off("end", onStdoutEnd);
    stderr?.off("data", scanStderr);
    if (flushGates) {
      invalidEnvelope.flush();
      quotaBanner.flush();
      output.flush();
    }
    const canKeepLive = kind === "acp_terminal"
      && stopReason === "end_turn"
      && permissionRefusals === 0
      && !harnessFailed
      && Boolean(sessionId)
      && Boolean(stdin && !stdin.destroyed && !stdin.writableEnded)
      && Boolean(stdout && !stdout.destroyed && !stdout.readableEnded)
      && child.exitCode === null
      && child.signalCode === null;
    if (canKeepLive) stdoutHandoff.detach = () => stdout?.off("data", onStdoutData); else stdout?.off("data", onStdoutData);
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

  const sendRequest = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
    const id = nextId++;
    outstanding.set(id, kind);
    send(build(id));
  };

  const beginCancel = (kind: "cancelled" | "timed_out", code: string, message: string): void => {
    if (settled || cancelPending) return;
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
    cancelPending = { kind, code, message };
    emitEvent({ type: "phase", phase: "cancelling", sessionId, toolCallsObserved });
    send(sessionCancelFrame(sessionId));
    cancelTimer = setTimeout(() => finish(kind, code, message, true), CANCEL_GRACE_MS);
  };

  const onCallerAbort = (): void => {
    beginCancel("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
  };

  const onDeadline = () => beginCancel("timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget.");
  const sendPrompt = (): void => {
    if (settled || cancelPending || signal?.aborted || !sessionId) return;
    if (Buffer.byteLength(promptText, "utf8") > MAX_ACP_PROMPT_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP prompt byte limit.");
      return;
    }
    const frame = sessionPromptFrame(nextId, sessionId, promptText);
    if (Buffer.byteLength(`${JSON.stringify(frame)}\n`, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP frame limit.");
      return;
    }
    if (remainingBudget() <= 0) return onDeadline();
    try {
      beforePrompt?.(selectedModel);
    } catch {
      finish("failed", "agy_send_admission_refused", "The Antigravity prompt was denied by send admission.");
      return;
    }
    if (signal?.aborted) {
      onCallerAbort();
      return;
    }
    prompting = true;
    sendRequest("prompt", id => sessionPromptFrame(id, sessionId!, promptText));
    emitProgress({ phase: "running", toolCallsObserved });
    emitEvent({ type: "phase", phase: "running", sessionId, toolCallsObserved });
  };

  const confirmModeAndSend = (): void => {
    const modeSelector = findModeSelector(state);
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
    const modelSelector = findSelector(state, "model");
    if (modelSelector.ok) selectedModel = currentSelection(modelSelector.selector)?.value;
    if (requestedModelValue && (!modelSelector.ok || selectedModel !== requestedModelValue)) {
      finish("failed", "agy_model_unconfirmed", "Antigravity CLI changed or dropped the requested model before prompting.");
      return;
    }
    sendPrompt();
  };

  const afterModelSelected = (): void => {
    if (requestedEffort && !isAgyOrchestratorModel(selectedModel ?? requestedModel)) {
      const labels = effortLabels(requestedEffort);
      const found = findSelector(state, "thought_level");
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
        sendRequest("set_thought", id => setConfigOptionFrame(id, sessionId!, found.selector.id, match.value.value));
        return;
      }
    }
    confirmModeAndSend();
  };

  const finishWithModelNotOffered = (message: string): void => {
    if (settled || deletePending) return;
    if (
      mode === "new"
      && sessionId
      && deleteSupported
      && stdin
      && !stdin.destroyed
      && !stdin.writableEnded
      && child.exitCode === null
      && child.signalCode === null
    ) {
      deletePending = { message };
      const id = nextId++;
      outstanding.set(id, "session/delete");
      send({ jsonrpc: "2.0", id, method: "session/delete", params: { sessionId } });
      deleteTimer = setTimeout(() => {
        finish("invalid_request", "agy_model_not_offered", message);
      }, SESSION_DELETE_GRACE_MS);
      return;
    }
    finish("invalid_request", "agy_model_not_offered", message);
  };

  const afterModeSelected = (): void => {
    const modelSelector = findSelector(state, "model");
    if (modelSelector.ok) {
      selectedModel = currentSelection(modelSelector.selector)?.value;
    }
    if (requestedModel) {
      if (!modelSelector.ok) {
        finishWithModelNotOffered("The Antigravity CLI did not expose a model selector.");
        return;
      }
      const matched = matchValue(modelSelector.selector.values, [requestedModel]);
      if (!matched.ok) {
        finishWithModelNotOffered("The requested model is not offered by this Antigravity CLI.");
        return;
      }
      requestedModelValue = matched.value.value;
      if (currentSelection(modelSelector.selector)?.value !== matched.value.value) {
        sendRequest("set_model", id => setConfigOptionFrame(id, sessionId!, modelSelector.selector.id, matched.value.value));
        return;
      }
    }
    afterModelSelected();
  };

  const applyModeOrProceed = (): void => {
    const modeSelector = findModeSelector(state);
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
        sendRequest("set_mode", id => setConfigOptionFrame(id, sessionId!, modeSelector.id, matched.value.value));
        return;
      }
    } else if (modeSelector) {
      const matched = matchValue(modeSelector.values, ["default"]);
      if (!matched.ok) {
        finish("invalid_request", "agy_mode_not_offered", "The Antigravity CLI did not offer the configured default execution mode.");
        return;
      }
      if (currentSelection(modeSelector)?.value !== matched.value.value) {
        sendRequest("set_mode", id => setConfigOptionFrame(id, sessionId!, modeSelector.id, matched.value.value));
        return;
      }
    }
    afterModeSelected();
  };

  const onReply = (
    kind: Pending,
    result: unknown,
    error?: { code?: unknown; signInRequired?: boolean; recovery?: import("../adapters/agy-acp/recovery").AgyRecoveryPlan },
    rawError?: { code?: unknown; message?: unknown; data?: unknown },
  ): void => {
    if (deletePending) {
      if (kind === "session/delete") {
        finish("invalid_request", "agy_model_not_offered", deletePending.message);
      }
      return;
    }
    if (cancelPending) {
      if (!error && kind === "prompt" && result && typeof result === "object") {
        promptReplyUsage = mapAcpUsage((result as Record<string, unknown>).usage) ?? promptReplyUsage;
      }
      finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
      return;
    }
    if (error) {
      const classified = classifyAgyGuardError({
        code: rawError?.code ?? error.code,
        message: rawError?.message,
        data: rawError?.data,
        signInRequired: error.signInRequired,
        recovery: error.recovery,
      });
      if (classified.kind === "auth_401") {
        guardError = "auth_401";
        finish("login_required", "agy_login_required", "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.");
        return;
      }
      if (classified.kind === "forbidden_403") {
        guardError = "forbidden_403";
        finish("unavailable", "agy_access_forbidden", "Antigravity CLI refused access (403/forbidden). Verify account access before retrying.");
        return;
      }
      if (classified.kind === "rate_limit_429") {
        guardError = "rate_limit_429";
        resetAtMs = classified.resetAtMs;
        finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE);
        return;
      }
      const codeNum = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
      finish("failed", "agy_acp_protocol", `${kind} failed${codeNum !== undefined ? ` (code ${codeNum})` : ""}.`);
      return;
    }
    const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
    if (kind === "initialize") {
      if (r.protocolVersion !== 1) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned an unsupported ACP protocol version.");
        return;
      }
      const caps = r.agentCapabilities as { sessionCapabilities?: { delete?: unknown } } | undefined;
      if (caps?.sessionCapabilities?.delete === false) deleteSupported = false;
      if (mode === "resume_followup" && sessionId) {
        emitEvent({ type: "phase", phase: "resuming", sessionId, toolCallsObserved });
        sendRequest("session/resume", id => sessionResumeFrame(id, sessionId!, workspacePath, [], cliVersion, false));
      } else {
        emitProgress({ phase: "initializing", toolCallsObserved });
        emitEvent({ type: "phase", phase: "initializing", toolCallsObserved });
        sendRequest("session/new", id => sessionNewFrame(id, workspacePath, undefined, [], "session", cliVersion, false));
      }
      return;
    }
    if (kind === "session/new" || kind === "session/resume") {
      if (kind === "session/new") {
        if (typeof r.sessionId !== "string" || !r.sessionId) {
          finish("failed", "agy_acp_protocol", "Antigravity CLI did not return a session identifier.");
          return;
        }
        sessionId = r.sessionId;
      }
      const parsedState = parseConfigOptions(r.configOptions);
      if (parsedState) state = parsedState;
      applyModeOrProceed();
      return;
    }
    if (kind === "set_mode") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting mode.");
        return;
      }
      state = parsedState;
      afterModeSelected();
      return;
    }
    if (kind === "set_model") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting model.");
        return;
      }
      state = parsedState;
      const modelSelector = findSelector(state, "model");
      if (modelSelector.ok) selectedModel = currentSelection(modelSelector.selector)?.value;
      afterModelSelected();
      return;
    }
    if (kind === "set_thought") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting reasoning effort.");
        return;
      }
      state = parsedState;
      if (requestedEffort) {
        const labels = effortLabels(requestedEffort);
        const found = findSelector(state, "thought_level");
        const matched = found.ok && labels ? matchValue(found.selector.values, labels) : { ok: false as const };
        if (!found.ok || !matched.ok || currentSelection(found.selector)?.value !== matched.value.value) {
          finish("failed", "agy_effort_unconfirmed", "Antigravity CLI did not confirm the requested reasoning effort.");
          return;
        }
      }
      confirmModeAndSend();
      return;
    }

    promptReplyUsage = mapAcpUsage(r.usage) ?? promptReplyUsage;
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
    if (!terminal.stopReason && invalidEnvelope.finish()) {
      finish("invalid_request", "agy_upstream_invalid_argument", "Antigravity CLI reported an invalid upstream request.");
      return;
    }
    if (!terminal.stopReason && quotaBanner.finishAsQuotaExhausted()) {
      finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE);
      return;
    }
    if (harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    finish("acp_terminal", "acp_end_turn", "Antigravity ACP turn ended.", true, stopReason);
    emitEvent({ type: "phase", phase: "completed", sessionId, toolCallsObserved });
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
    if (frame.kind === "response") {
      const kind = outstanding.get(frame.id);
      if (!kind) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted an unexpected JSON-RPC reply.");
        return;
      }
      outstanding.delete(frame.id);
      const rawObj = raw && typeof raw === "object" ? (raw as { error?: { code?: unknown; message?: unknown; data?: unknown } }).error : undefined;
      onReply(kind, frame.result, frame.error, rawObj);
      return;
    }
    if (frame.method !== "session/update") return;
    const fParams = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
    if (!sessionId || fParams?.sessionId !== sessionId) return;
    const update = fParams.update;
    if (!update || typeof update !== "object") return;
    if (suppressFalseRestartNotice && isFalseServerRestartNotice(update)) return;
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      const parsedState = parseConfigOptions(update.configOptions);
      if (parsedState) state = parsedState;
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
    if (kind === "tool_call") {
      toolCallsObserved++;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      const meta = extractToolUpdateMeta(update);
      emitProgress({ phase: "tool_call", toolCallsObserved });
      emitEvent({ type: "tool_call", ...meta, toolCallsObserved });
      return;
    }
    if (kind === "tool_call_update") {
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      const meta = extractToolUpdateMeta(update);
      emitProgress({ phase: "tool_update", toolCallsObserved });
      emitEvent({ type: "tool_call_update", ...meta, toolCallsObserved });
      return;
    }
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = update.content;
      const text = typeof content === "string"
        ? content
        : content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string"
          ? (content as { text: string }).text
          : "";
      if (kind === "agent_message_chunk") {
        if (text) invalidEnvelope.pushText(text);
      } else {
        invalidEnvelope.flush();
        quotaBanner.onNonTextActivity();
        if (text) output.push("thinking_delta", text);
      }
    }
  };

  const flushLine = (rawLine: string): void => {
    if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
      return;
    }
    const line = rawLine.trim();
    if (!line || settled) return;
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
    handleFrame(parsedFrame);
  };

  const onChildError = (error: NodeJS.ErrnoException): void => {
    const missingBinary = error.code === "ENOENT" && agySpawnCreatedNoProcess(child, error);
    if (missingBinary) params.onSpawnNoProcess();
    finish("unavailable", "agy_spawn_failed", missingBinary ? AGY_INSTALL_HINT : `Antigravity CLI failed to start (${error.code ?? "unknown error"}).`);
  };

  const onChildClose = (code: number | null): void => {
    if (settled) return;
    if (deletePending) {
      finish("invalid_request", "agy_model_not_offered", deletePending.message);
      return;
    }
    if (cancelPending) {
      finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
      return;
    }
    const tail = lineParts.join("");
    lineParts = [];
    lineBytes = 0;
    flushLine(tail);
    if (settled) return;
    finish(
      "failed",
      "agy_acp_protocol",
      `Antigravity CLI exited before completing the task${typeof code === "number" ? ` (exit code ${code})` : ""}.`,
    );
  };

  const onStdoutData = (chunk: string): void => {
    if (settled) {
      if (!sessionId) return;
      const lines = (stdoutHandoff.buffer + chunk).split("\n");
      stdoutHandoff.buffer = lines.pop() ?? "";
      for (const line of lines) { const parsed = idleConfigUpdate(line, sessionId); if (parsed) state.splice(0, state.length, ...parsed); }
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
      if (!settled) flushLine(line);
      else if (sessionId) {
        const parsed = idleConfigUpdate(line, sessionId);
        if (parsed) state.splice(0, state.length, ...parsed);
      }
    }
    if (settled) {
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
    if (deletePending) { finish("invalid_request", "agy_model_not_offered", deletePending.message); return; }
    if (cancelPending) {
      finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
      return;
    }
    const tail = lineParts.join("");
    lineParts = [];
    lineBytes = 0;
    flushLine(tail);
    if (!settled) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI stdout closed before completing the task.");
    }
  };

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
    applyModeOrProceed();
  } else {
    sendRequest("initialize", id => initializeFrame(id, clientVersion));
  }

  return done;
}

function idleConfigUpdate(line: string, sessionId: string) {
  if (!line || Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) return;
  try {
    const frame = JSON.parse(line) as {
      method?: unknown;
      params?: { sessionId?: unknown; update?: { sessionUpdate?: unknown; configOptions?: unknown } };
    };
    const params = frame.params;
    if (frame.method === "session/update" && params?.sessionId === sessionId
      && params.update?.sessionUpdate === "config_option_update") {
      return parseConfigOptions(params.update.configOptions);
    }
  } catch { /* Ignore non-JSON lines outside an active turn. */ }
}

function attachIdleDrain(
  entry: PoolSessionEntry,
  live: LivePoolChild,
  onUnexpectedClose: (entry: PoolSessionEntry, live: LivePoolChild) => void,
  initialBuffer = "",
  detachActiveDrain?: () => void,
): void {
  detachActiveDrain?.();
  let buf = initialBuffer;
  const onData = (chunk: string): void => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const parsed = idleConfigUpdate(line, entry.acpSessionId);
      if (parsed) live.state = parsed;
    }
    if (buf.length > MAX_ACP_LINE_BYTES) buf = "";
  };
  const onClose = (): void => {
    if (entry.live === live) {
      entry.live = undefined;
      entry.reclaimedIdle = true;
      onUnexpectedClose(entry, live);
    }
  };
  const onStdinError = (): void => {
    live.stdinWriteFailed = true;
    onClose();
  };
  live.child.stdout?.on("data", onData);
  live.child.once("close", onClose);
  live.child.stdin?.on("error", onStdinError);
  live.detachIdle = () => {
    live.child.stdout?.off("data", onData);
    live.child.off("close", onClose);
    live.child.stdin?.off("error", onStdinError);
    return buf;
  };
}

// Closing or evicting a session removes it before its child finishes exiting.
// Track each reap independently, even when multiple sessions share a workspace.
const pendingIdleReaps = new Map<PoolSessionEntry, Promise<void>>();

/**
 * Create a bounded session pool for whole-task `agy acp --sandbox` delegation.
 */
export function createAgyDelegationSessionPool(poolOptions: {
  maxSessions?: number;
  defaultIdleTtlMs?: number;
  guards?: AgyDelegationGuards;
  now?: () => number;
} = {}): AgyDelegationSessionPool {
  const maxSessions = Math.max(1, poolOptions.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const defaultIdleTtlMs = poolOptions.defaultIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
  const guards = poolOptions.guards ?? createAgyDelegationGuards();
  const now = poolOptions.now ?? Date.now;
  const sessions = new Map<string, PoolSessionEntry>();
  const unconfirmedWorkspaces: Array<{ workspacePath: string; platform: NodeJS.Platform }> = [];
  const activeTurns = new Set<{ controller: AbortController; done: Promise<void>; finish: () => void }>();
  let activeTurnCount = 0;
  let retentionReservations = 0;
  let shuttingDown = false;
  let shutdownDrain: Promise<void> | undefined;

  const overlapsWorkspace = (workspacePath: string, held: string, platform: NodeJS.Platform): boolean =>
    isPathWithinRoot(workspacePath, held, platform) || isPathWithinRoot(held, workspacePath, platform);

  const isWorkspaceUnconfirmed = (workspacePath: string, platform: NodeJS.Platform): boolean =>
    unconfirmedWorkspaces.some(held => overlapsWorkspace(workspacePath, held.workspacePath, platform));

  const recordUnconfirmedWorkspace = (workspacePath: string, platform: NodeJS.Platform): void => {
    if (!isWorkspaceUnconfirmed(workspacePath, platform)) {
      unconfirmedWorkspaces.push({ workspacePath, platform });
    }
  };

  const taintWorkspaceForEntry = (entry: PoolSessionEntry): void => {
    recordUnconfirmedWorkspace(entry.workspacePath, entry.platform);
    if (entry.deps.limiter) {
      const s = entry.deps.limiter.tryAcquire(POOL_MAX_CONCURRENT_PROMPTS, entry.workspacePath, entry.platform);
      if (s.ok) {
        s.markCleanupUnconfirmed?.();
        s.release();
        return;
      }
    }
    taintWorkspaceCleanupUnconfirmed(entry.configDir, entry.workspacePath, entry.deps.lockHooks);
  };

  const reapIdleChild = (entry: PoolSessionEntry, live: LivePoolChild, immediate: boolean): Promise<void> => {
    const pending = reapLiveChild(live, entry.deps, entry.platform, immediate)
      .catch(() => false)
      .then(confirmed => {
        if (live.slot) {
          if (!confirmed) live.slot.markCleanupUnconfirmed?.();
          live.slot.release();
        } else if (!confirmed) taintWorkspaceForEntry(entry);
      })
      .finally(() => {
        pendingIdleReaps.delete(entry);
      });
    pendingIdleReaps.set(entry, pending);
    return pending;
  };

  const clearIdleTimer = (entry: PoolSessionEntry): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  };

  const scheduleIdleReclaim = (entry: PoolSessionEntry): void => {
    clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      void reclaimIdle(entry.delegationSessionId);
    }, entry.idleTtlMs);
    entry.idleTimer.unref?.();
  };

  const evictIfFull = async (): Promise<boolean> => {
    retentionReservations++;
    while (sessions.size + retentionReservations > maxSessions) {
      const candidateId = [...sessions].find(([, entry]) => !entry.inFlight)?.[0];
      if (!candidateId) { retentionReservations--; return false; }
      await closeSession(candidateId);
    }
    return true;
  };

  const reclaimIdle = async (sessionId: string): Promise<boolean> => {
    const entry = sessions.get(sessionId);
    if (!entry || entry.inFlight || !entry.live) return false;
    clearIdleTimer(entry);
    const live = entry.live;
    entry.live = undefined;
    entry.reclaimedIdle = true;
    await reapIdleChild(entry, live, false);
    return true;
  };

  const reclaimIdleOverlapping = async (workspacePath: string, platform = process.platform): Promise<boolean> => {
    if (isWorkspaceUnconfirmed(workspacePath, platform)) return false;
    const overlapping = [...sessions.values()].filter(entry =>
      overlapsWorkspace(workspacePath, entry.workspacePath, platform));
    if (overlapping.some(entry => entry.inFlight) || [...pendingIdleReaps.keys()].some(entry =>
      overlapsWorkspace(workspacePath, entry.workspacePath, platform))) return false;
    for (const entry of overlapping) {
      if (entry.live && !await reclaimIdle(entry.delegationSessionId)) return false;
    }
    return !isWorkspaceUnconfirmed(workspacePath, platform);
  };

  const closeSession = async (sessionId: string, idleOnly = false): Promise<boolean> => {
    const entry = sessions.get(sessionId);
    if (!entry || (idleOnly && entry.inFlight)) return false;
    if (entry.inFlight && entry.activeTurn) {
      entry.closeRequested = true;
      entry.activeTurn.controller.abort();
      await entry.activeTurn.done;
    }
    clearIdleTimer(entry);
    sessions.delete(sessionId);
    if (entry.live) {
      const live = entry.live;
      entry.live = undefined;
      await reapIdleChild(entry, live, false);
    } else {
      await pendingIdleReaps.get(entry);
    }
    return true;
  };

  const closeAll = async (): Promise<void> => {
    const ids = [...sessions.keys()];
    await Promise.all(ids.map(id => closeSession(id)));
    while (pendingIdleReaps.size > 0) {
      await Promise.all([...pendingIdleReaps.values()]);
    }
  };

  const drainForShutdown = (): Promise<void> => {
    if (!shutdownDrain) {
      shutdownDrain = (async () => {
        shuttingDown = true;
        const active = [...activeTurns];
        for (const turn of active) turn.controller.abort();
        await Promise.all(active.map(turn => turn.done));
        await closeAll();
      })();
    }
    return shutdownDrain;
  };

  poolShutdownDrains.add(drainForShutdown);
  registerAsyncOptionalShutdownHook("agy-delegation-session-pool", drainAgySessionPools, killTrackedAgyProcesses);

  const runTurn = async (
    rawRequest: AgySessionTurnRequest,
    options: AgySessionTurnOptions,
    deps: AgyDelegationDeps = {},
  ): Promise<AgyDelegationTaskResult> => {
    const startedAt = now();
    const platform = deps.platform ?? process.platform;
    const configDir = options.configDir ?? getConfigDir();

    if (shuttingDown) {
      return failResult(Math.max(0, now() - startedAt), "busy", "agy_pool_shutting_down", "Antigravity task delegation is shutting down.");
    }
    if (!options.config.enabled) {
      return failResult(
        Math.max(0, now() - startedAt),
        "invalid_request",
        "delegation_disabled",
        "Antigravity task delegation is disabled. Enable it explicitly with `ocx agy-task enable --workspace <path>`.",
      );
    }
    if (isRecursiveAgyDelegation(deps.env)) {
      return failResult(
        Math.max(0, now() - startedAt),
        "invalid_request",
        "agy_recursive_delegation_blocked",
        "Recursive Antigravity task delegation is blocked.",
        { retryable: false, doNotRetry: true },
      );
    }

    const validated = validateTaskRequest(rawRequest);
    if (!validated.ok) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "invalid_task_request", validated.message);
    }
    const request = validated.request;
    if (options.budgetMs !== undefined && options.budgetMs <= 0) {
      return failResult(
        Math.max(0, now() - startedAt),
        "timed_out",
        "agy_delegation_timeout",
        "The delegated task exceeded its timeout budget before starting Antigravity.",
      );
    }
    const mergedAllowed = [...options.config.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])];
    const ws = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
      configDir,
      platform,
      fs: deps.workspaceFs,
    });
    if (shuttingDown) {
      return failResult(Math.max(0, now() - startedAt), "busy", "agy_pool_shutting_down", "Antigravity task delegation is shutting down.");
    }
    const existing = rawRequest.sessionId ? sessions.get(rawRequest.sessionId) : undefined;
    const effectiveMode = request.mode ?? existing?.executionMode ?? options.config.executionMode;
    if (!isExecutionModeAllowed(effectiveMode, options.config.executionMode)) {
      return failResult(
        Math.max(0, now() - startedAt),
        "invalid_request",
        "mode_not_authorized",
        `Requested mode "${effectiveMode}" exceeds the configured executionMode ceiling ("${options.config.executionMode}").`,
        { executionMode: effectiveMode },
      );
    }
    if (!ws.ok) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", ws.code, ws.message, { executionMode: effectiveMode });
    }

    if (rawRequest.sessionId && !existing) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "session_not_found", "The requested Antigravity delegation session is no longer available.", { retryable: false, doNotRetry: true });
    }
    const reusingSession = Boolean(existing);
    if (existing) {
      if (existing.configDir !== configDir || existing.platform !== platform) {
        return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_session_host_mismatch", "The retained Antigravity session belongs to a different host lock context.", { sessionId: existing.delegationSessionId, retryable: false, doNotRetry: true });
      }
      if (existing.workspacePath !== ws.workspacePath) {
        return failResult(
          Math.max(0, now() - startedAt),
          "invalid_request",
          "workspace_mismatch",
          "Follow-up task workspace does not match the existing Antigravity delegation session.",
          { sessionId: existing.delegationSessionId, executionMode: effectiveMode },
        );
      }
      if (request.model !== undefined && request.model !== existing.requestedModel && request.model !== existing.model) {
        return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_session_model_mismatch", "The requested model does not match the retained Antigravity session.", { sessionId: existing.delegationSessionId, retryable: false, doNotRetry: true });
      }
      if (!isAgyOrchestratorModel(existing.model) && request.reasoningEffort !== undefined && request.reasoningEffort !== existing.reasoningEffort) {
        return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_session_effort_mismatch", "The requested reasoning effort does not match the retained Antigravity session.", { sessionId: existing.delegationSessionId, retryable: false, doNotRetry: true });
      }
      if (existing.inFlight) {
        return failResult(
          Math.max(0, now() - startedAt),
          "busy",
          "session_busy",
          "Another turn is already running on this Antigravity delegation session.",
          { sessionId: existing.delegationSessionId, executionMode: effectiveMode },
        );
      }
    }

    const idleReclaimBlocked = !existing?.live && !await reclaimIdleOverlapping(ws.workspacePath, platform);
    if (shuttingDown) {
      return failResult(Math.max(0, now() - startedAt), "busy", "agy_pool_shutting_down", "Antigravity task delegation is shutting down.");
    }
    if (existing && sessions.get(existing.delegationSessionId) !== existing) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "session_not_found", "The requested Antigravity delegation session is no longer available.", { retryable: false, doNotRetry: true });
    }
    if (existing?.inFlight) {
      return failResult(Math.max(0, now() - startedAt), "busy", "session_busy", "Another turn is already running on this Antigravity delegation session.", { sessionId: existing.delegationSessionId, executionMode: effectiveMode });
    }

    // Cleanup can also start during async launch or follow-up validation.
    const cleanupBlock = (): AgyDelegationTaskResult | undefined => {
      if (isWorkspaceUnconfirmed(ws.workspacePath, platform)) {
        return failResult(
          Math.max(0, now() - startedAt),
          "busy",
          "workspace_busy",
          "Antigravity child process-tree cleanup was not confirmed for this workspace; overlapping tasks remain blocked until cleared by a human.",
          { executionMode: effectiveMode, cleanupUnconfirmed: true, retryable: false },
        );
      }
      for (const held of pendingIdleReaps.keys()) {
        if (overlapsWorkspace(ws.workspacePath, held.workspacePath, platform)) {
          return failResult(
            Math.max(0, now() - startedAt),
            "busy",
            "workspace_busy",
            "Antigravity child process-tree cleanup is still in progress for this workspace.",
            { executionMode: effectiveMode, retryable: true },
          );
        }
      }
      if (idleReclaimBlocked) return failResult(Math.max(0, now() - startedAt), "busy", "workspace_busy", "An overlapping Antigravity session is still active or being cleaned up.", { executionMode: effectiveMode });
    };
    const blocked = cleanupBlock();
    if (blocked) return blocked;

    const checkTurnGuards = (effectiveModel = existing?.model ?? request.model) => {
      const ts = now();
      const admission = guards.checkAdmission(ts);
      if (!admission.allowed) {
        const { status, code, message, retryable, doNotRetry, retryAfterMs } = admission;
        return { status, code, message, details: { retryable, doNotRetry, retryAfterMs } };
      }
      if (effectiveModel && guards.isModelExcluded(effectiveModel, ts)) {
        return {
          status: "invalid_request" as const, code: "agy_model_temporarily_excluded",
          message: `Model "${effectiveModel}" is temporarily excluded after being reported unavailable by Antigravity CLI.`,
          details: { model: effectiveModel, retryable: false },
        };
      }
    };
    const refusal = checkTurnGuards();
    if (refusal) return failResult(Math.max(0, now() - startedAt), refusal.status, refusal.code, refusal.message,
      { executionMode: effectiveMode, ...refusal.details });

    const concurrencyLimit = options.config.maxConcurrentTasks ?? POOL_MAX_CONCURRENT_PROMPTS;
    if (activeTurnCount >= concurrencyLimit) {
      return failResult(
        Math.max(0, now() - startedAt),
        "busy",
        "delegation_busy",
        `Antigravity session pool allows at most ${concurrencyLimit} concurrent prompts at a time.`,
        { executionMode: effectiveMode },
      );
    }

    const retained = existing?.live?.slot;
    const slot = retained ?? (deps.limiter
      ? deps.limiter.tryAcquire(concurrencyLimit, ws.workspacePath, platform)
      : acquireCrossProcessSlot(configDir, concurrencyLimit, ws.workspacePath, platform, deps.lockHooks));
    if (!slot.ok) {
      if (slot.reason === "lock_unavailable") {
        return failResult(
          Math.max(0, now() - startedAt),
          "unavailable",
          "delegation_lock_unavailable",
          "Could not acquire the shared Antigravity delegation lock; refusing to admit overlapping work.",
          { executionMode: effectiveMode },
        );
      }
      return failResult(
        Math.max(0, now() - startedAt),
        "busy",
        slot.reason === "workspace_busy" ? "workspace_busy" : "delegation_busy",
        `Antigravity task delegation concurrency limit (${concurrencyLimit}) or workspace lock reached.`,
        { executionMode: effectiveMode, ...(slot.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}) },
      );
    }
    const childLaunchFailure = (sessionId?: string): AgyDelegationTaskResult => {
      const concurrencyLimited = slot.getLaunchFailureReason?.() === "concurrency_limit";
      return failResult(Math.max(0, now() - startedAt), concurrencyLimited ? "busy" : "unavailable", concurrencyLimited ? "delegation_busy" : "delegation_lock_unavailable", concurrencyLimited ? `Antigravity task delegation concurrency limit (${concurrencyLimit}) reached.` : "Could not persist child-launch state in the shared Antigravity delegation lock.", { executionMode: effectiveMode, ...(sessionId ? { sessionId, sessionReused: reusingSession } : {}) });
    };

    activeTurnCount++;
    const guardAttemptId = guards.beginAttempt();
    let promptGuardRefusal: ReturnType<typeof checkTurnGuards>;
    const turnController = new AbortController();
    const turnSignal = options.signal
      ? AbortSignal.any([options.signal, turnController.signal])
      : turnController.signal;
    let finishTurn!: () => void;
    const activeTurn = {
      controller: turnController,
      done: new Promise<void>(resolve => { finishTurn = resolve; }),
      finish: () => finishTurn(),
    };
    activeTurns.add(activeTurn);
    const delegationSessionId = existing?.delegationSessionId ?? (rawRequest.sessionId?.trim() || `agy-sess-${randomUUID()}`);
    if (existing) {
      existing.inFlight = true;
      existing.activeTurn = activeTurn;
      clearIdleTimer(existing);
    }

    let spawnedChild: LivePoolChild | undefined;
    let initialBuffer = "";
    let activeLive: LivePoolChild | undefined = existing?.live;
    let spawnFailed = false;
    let detachEarlyChild: (() => void) | undefined;
    let earlyChildError: NodeJS.ErrnoException | undefined;
    let releaseSucceeded = true;
    let retainSlot = retained !== undefined;
    let retentionReserved = false;
    let pinnedWorkspaceHandle: PinnedWorkspaceHandle | undefined;
    let taskResult: AgyDelegationTaskResult;
    try {
      if (turnSignal.aborted) {
        return failResult(Math.max(0, now() - startedAt), "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before starting.", {
          sessionId: delegationSessionId,
          sessionReused: reusingSession,
          executionMode: effectiveMode,
        });
      }

      const baseTimeoutMs = request.timeoutMs ?? options.config.defaultTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS;
      const deadlineAt = startedAt + Math.min(baseTimeoutMs, options.budgetMs ?? baseTimeoutMs);
      const remainingBudget = () => Math.floor(deadlineAt - now());
      const timeoutMs = Math.max(1, remainingBudget());
      const beforeGit = await captureGitWorkspaceSnapshot(ws.workspacePath, deps.runGit, {
        timeoutMs,
        platform,
      });
      if (remainingBudget() <= 0) {
        return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget before prompting Antigravity.", { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode });
      }

      const activeDeps = existing?.deps ?? deps;
      let mode: "new" | "live_followup" | "resume_followup";
      let acpSessionId: string | undefined;
      let cliVersion = existing?.cliVersion ?? "";
      const clientVersion = deps.clientVersion ?? existing?.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0";
      let initialState: AcpConfigOption[] = [];
      let initialNextId = 1;
      let live: LivePoolChild;

      if (existing?.workspaceIdentity && !await verifyPinnedWorkspaceAfterSpawn(ws.workspacePath, existing.workspaceIdentity)) {
        return failResult(Math.max(0, now() - startedAt), "invalid_request", "invalid_workspace", "Workspace target identity changed since the Antigravity session was created.", { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode });
      }

      if (existing?.live && existing.live.child.exitCode === null && existing.live.child.signalCode === null) {
        const revalidatedLive = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
          configDir,
          platform,
          fs: activeDeps.workspaceFs,
        });
        if (!revalidatedLive.ok || revalidatedLive.workspacePath !== ws.workspacePath) {
          return failResult(
            Math.max(0, now() - startedAt),
            "invalid_request",
            revalidatedLive.ok ? "invalid_workspace" : revalidatedLive.code,
            revalidatedLive.ok ? "Workspace target changed during follow-up validation." : revalidatedLive.message,
            { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode },
          );
        }
        const followupBlock = cleanupBlock();
        if (followupBlock) return followupBlock;
        if (remainingBudget() <= 0) {
          return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget before prompting Antigravity.", { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode });
        }
        if (slot.markChildLaunched && !slot.markChildLaunched(concurrencyLimit)) return childLaunchFailure(delegationSessionId);
        live = existing.live;
        activeLive = live;
        retainSlot = false;
        existing.live = undefined;
        initialBuffer = live.detachIdle();
        mode = "live_followup";
        acpSessionId = existing.acpSessionId;
        initialState = live.state;
        initialNextId = live.nextId;
      } else {
        if (retained) {
          return failResult(Math.max(0, now() - startedAt), "busy", "workspace_busy", "The retained Antigravity child has exited and is awaiting cleanup.", { executionMode: effectiveMode });
        }
        if (options.config.invalidBinaryPath && !activeDeps.resolveBinary && (options.hostBinaryPath ?? existing?.hostBinaryPath) === undefined) {
          return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_binary_invalid", "The configured Antigravity CLI binary path is invalid.", { executionMode: effectiveMode });
        }
        const binary = activeDeps.resolveBinary
          ? activeDeps.resolveBinary()
          : resolveDelegationBinary({
            hostBinaryPath: options.hostBinaryPath ?? existing?.hostBinaryPath,
            configBinaryPath: options.config.binaryPath,
            env: activeDeps.env,
            which: activeDeps.which,
          });
        if (!binary) {
          return failResult(Math.max(0, now() - startedAt), "unavailable", "agy_binary_missing", AGY_INSTALL_HINT, { executionMode: effectiveMode });
        }
        const execInfo = readAgyExecutable(binary);
        if (!execInfo) {
          return failResult(Math.max(0, now() - startedAt), "unavailable", "agy_binary_unreadable", AGY_INSTALL_HINT, { executionMode: effectiveMode });
        }
        const makeTempWorkspace = activeDeps.createTempWorkspace ?? (() => createTurnWorkspace(configDir));
        const spawnChild: AgyAcpSpawn = (bin, args, spawnOpts) =>
          (activeDeps.spawn ?? defaultAgyAcpSpawn)(bin, args, spawnOpts);
        const reapChild = async (child: AgyAcpChild, immediate: boolean): Promise<void> => {
          if (activeDeps.reap) await activeDeps.reap(child, immediate);
          else await defaultReap(child, immediate, platform);
        };
        const probe = await probeDelegationVersion(
          execInfo.path, turnSignal, remainingBudget(), activeDeps.probeVersion, makeTempWorkspace, spawnChild, reapChild, platform,
        );
        if (turnSignal.aborted) return failResult(Math.max(0, now() - startedAt), "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled during CLI verification.", { executionMode: effectiveMode });
        if (remainingBudget() <= 0) return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget during CLI verification.", { executionMode: effectiveMode });
        if (!probe.ok) {
          const detail = probe.reason === "too_old"
            ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required; found ${probe.version}.`
            : "The Antigravity CLI version could not be verified.";
          return failResult(Math.max(0, now() - startedAt), "unavailable", "agy_version_unsupported", detail, { executionMode: effectiveMode });
        }
        cliVersion = probe.version;
        const tempWorkspace = await (activeDeps.createTempWorkspace ?? (() => createTurnWorkspace(configDir)))();
        let childEnv: Record<string, string>;
        try {
          childEnv = agyAcpNetworkEnv(tempWorkspace, undefined, activeDeps.env);
          applyRecursiveDelegationMarkerEnv(childEnv, activeDeps.env);
        } catch (error) {
          await tempWorkspace.remove().catch(() => { /* best effort */ });
          if (error instanceof InvalidProviderEgressError) {
            return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_invalid_proxy", "The Antigravity proxy configuration is invalid.", {
              executionMode: effectiveMode,
            });
          }
          throw error;
        }
        const revalidated = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
          configDir,
          platform,
          fs: activeDeps.workspaceFs,
        });
        if (!revalidated.ok || revalidated.workspacePath !== ws.workspacePath) {
          await tempWorkspace.remove().catch(() => { /* best effort */ });
          return failResult(
            Math.max(0, now() - startedAt),
            "invalid_request",
            revalidated.ok ? "invalid_workspace" : revalidated.code,
            revalidated.ok ? "Workspace target changed during startup validation." : revalidated.message,
            { executionMode: effectiveMode },
          );
        }
        if (!activeDeps.workspaceFs && !activeDeps.spawn) {
          const pin = await pinWorkspaceBeforeSpawn(ws.workspacePath, platform);
          if (!pin.ok) {
            await tempWorkspace.remove().catch(() => { /* best effort */ });
            return failResult(Math.max(0, now() - startedAt), "invalid_request", "invalid_workspace", pin.message, {
              executionMode: effectiveMode,
            });
          }
          pinnedWorkspaceHandle = pin.pinned;
        }
        if (turnSignal.aborted) {
          await tempWorkspace.remove().catch(() => {});
          return failResult(Math.max(0, now() - startedAt), "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.", { executionMode: effectiveMode });
        }
        if (remainingBudget() <= 0) {
          await tempWorkspace.remove().catch(() => {});
          return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget before launch.", { executionMode: effectiveMode });
        }
        const launchBlock = cleanupBlock();
        if (launchBlock || (slot.markChildLaunched && !slot.markChildLaunched())) {
          await pinnedWorkspaceHandle?.close().catch(() => { /* ignore */ });
          pinnedWorkspaceHandle = undefined;
          await tempWorkspace.remove().catch(() => { /* best effort */ });
          if (launchBlock) return launchBlock;
          return childLaunchFailure();
        }
        let child: AgyAcpChild;
        try {
          child = (activeDeps.spawn ?? defaultAgyAcpSpawn)(execInfo.path, [...AGY_DELEGATION_ARGS], {
            cwd: ws.workspacePath,
            env: childEnv,
          });
        } catch (error) {
          await tempWorkspace.remove().catch(() => {});
          throw error;
        }
        const onEarlyError = (error: NodeJS.ErrnoException) => {
          earlyChildError = error;
          spawnFailed = agySpawnCreatedNoProcess(child, error);
        };
        child.on("error", onEarlyError);
        detachEarlyChild = () => { child.off("error", onEarlyError); };
        const untrack = !activeDeps.spawn && child.pid !== undefined ? trackAgyChild(child) : undefined;
        live = {
          child,
          tempWorkspace,
          state: [],
          nextId: 1,
          detachIdle: () => "",
          untrack,
          retainTempOnClose: false,
          stdinWriteFailed: false,
        };
        spawnedChild = live;
        activeLive = live;
        // A write callback may settle the turn before the stream emits its error.
        // Keep a listener across turn/idle transitions and through child cleanup.
        const owned = live;
        child.stdin?.on("error", () => { owned.stdinWriteFailed = true; });
        if (pinnedWorkspaceHandle) {
          const identityMatches = await verifyPinnedWorkspaceAfterSpawn(ws.workspacePath, pinnedWorkspaceHandle.identity);
          if (!identityMatches) {
            const confirmed = spawnFailed || await reapLiveChild(live, activeDeps, platform, true);
            if (spawnFailed) await tempWorkspace.remove().catch(() => {});
            if (!confirmed) {
              slot.markCleanupUnconfirmed?.();
              if (deps.limiter) recordUnconfirmedWorkspace(ws.workspacePath, platform);
            }
            return failResult(
              Math.max(0, now() - startedAt),
              "invalid_request",
              "invalid_workspace",
              "Workspace target changed during child launch.",
              { executionMode: effectiveMode, ...(confirmed ? {} : { cleanupUnconfirmed: true }) },
            );
          }
        }
        mode = existing ? "resume_followup" : "new";
        acpSessionId = existing?.acpSessionId;
      }
      spawnedChild = live;
      activeLive = live;
      if (earlyChildError) throw earlyChildError;

      // Follow-up turns send ONLY the concise new instruction — never host history or systemPrompt.append.
      const promptText = reusingSession
        ? buildDelegationInstruction(request)
        : buildDelegationPrompt(request, ws.workspaceName);

      const turn = drivePoolTurn({
        child: live.child,
        mode,
        acpSessionId,
        initialState,
        initialNextId,
        workspacePath: ws.workspacePath,
        workspaceName: ws.workspaceName,
        promptText,
        effectiveMode,
        requestedModel: existing ? existing.model : request.model,
        requestedEffort: existing ? existing.reasoningEffort : request.reasoningEffort,
        cliVersion,
        clientVersion,
        remainingBudget,
        suppressFalseRestartNotice: mode === "resume_followup" && Boolean(existing?.reclaimedIdle),
        signal: turnSignal,
        onProgress: options.onProgress,
        onEvent: options.onEvent,
        beforePrompt: selected => {
          promptGuardRefusal = checkTurnGuards(selected);
          if (promptGuardRefusal) throw new Error(promptGuardRefusal.message);
          options.beforePrompt?.(selected);
        },
        onSpawnNoProcess: () => { spawnFailed = true; },
        initialBuffer,
      });

      detachEarlyChild?.();
      detachEarlyChild = undefined;
      const outcome = await turn;
      if (outcome.guardError === "auth_401" || outcome.guardError === "forbidden_403") guards.recordAuthOrForbidden(outcome.guardError, now(), guardAttemptId);
      else if (outcome.kind === "quota_exhausted") guards.recordRateLimit(now(), outcome.resetAtMs, guardAttemptId);
      // A refusal before session/prompt leaves the existing conversation untouched.
      const canPreserveRejectedFollowup = Boolean(
        existing
        && outcome.code === "agy_send_admission_refused"
        && outcome.acpSessionId
        && live.child.exitCode === null
        && live.child.signalCode === null
        && live.child.stdin
        && !live.child.stdin.destroyed
        && !live.child.stdin.writableEnded
        && !live.stdinWriteFailed
        && live.child.stdout
        && !live.child.stdout.destroyed
        && !live.child.stdout.readableEnded,
      );
      const wantsKeepSession = canPreserveRejectedFollowup ||
        (rawRequest.keepSession !== false && outcome.canKeepLive && !live.stdinWriteFailed && Boolean(outcome.acpSessionId));
      const slotIdle = !wantsKeepSession || !slot.markChildIdle || slot.markChildIdle();
      const preserveRejectedFollowup = canPreserveRejectedFollowup && slotIdle;
      let keepSession = wantsKeepSession && slotIdle && !existing?.closeRequested;
      let cleanupUnconfirmed = false;
      if (keepSession && !existing) {
        retentionReserved = await evictIfFull();
        keepSession = retentionReserved;
      }
      if (keepSession && outcome.acpSessionId) {
        live.state = outcome.state;
        live.nextId = outcome.nextId;
        const entry: PoolSessionEntry = existing ?? {
          delegationSessionId,
          acpSessionId: outcome.acpSessionId,
          workspacePath: ws.workspacePath,
          ...(pinnedWorkspaceHandle ? { workspaceIdentity: pinnedWorkspaceHandle.identity } : {}),
          workspaceName: ws.workspaceName,
          executionMode: effectiveMode,
          model: outcome.selectedModel ?? request.model,
          requestedModel: request.model,
          ...(isAgyOrchestratorModel(outcome.selectedModel ?? request.model) ? {} : { reasoningEffort: request.reasoningEffort }),
          cliVersion,
          clientVersion,
          idleTtlMs: options.idleTtlMs ?? defaultIdleTtlMs,
          inFlight: false,
          reclaimedIdle: false,
          deps: activeDeps,
          platform,
          configDir,
          hostBinaryPath: options.hostBinaryPath,
        };
        entry.acpSessionId = outcome.acpSessionId;
        if (existing && !preserveRejectedFollowup) entry.executionMode = effectiveMode;
        entry.model = outcome.selectedModel ?? entry.model;
        entry.inFlight = true;
        entry.activeTurn = activeTurn;
        if (slot.markChildIdle) {
          live.slot = slot;
          retainSlot = true;
        }
        entry.live = live;
        entry.reclaimedIdle = false;
        if (live.child.exitCode !== null || live.child.signalCode !== null) {
          entry.live = undefined;
          entry.reclaimedIdle = true;
          await reapIdleChild(entry, live, true);
        } else {
          attachIdleDrain(entry, live, (idle, child) => {
            if (child.stdinWriteFailed) sessions.delete(idle.delegationSessionId);
            void reapIdleChild(idle, child, true);
          }, outcome.stdoutHandoff.buffer, outcome.stdoutHandoff.detach);
        }
        if (existing) sessions.delete(delegationSessionId);
        sessions.set(delegationSessionId, entry);
        if (retentionReserved) { retentionReservations--; retentionReserved = false; }
      } else {
        if (existing) sessions.delete(delegationSessionId);
        if (!spawnFailed) {
          const immediate = outcome.kind === "cancelled" || outcome.kind === "timed_out";
          const confirmed = await reapLiveChild(live, activeDeps, platform, immediate);
          if (!confirmed) {
            cleanupUnconfirmed = true;
            slot.markCleanupUnconfirmed?.();
            if (deps.limiter) recordUnconfirmedWorkspace(ws.workspacePath, platform);
          }
        } else {
          await live.tempWorkspace.remove().catch(() => { /* best effort */ });
        }
      }

      const afterGit = await captureGitWorkspaceSnapshot(ws.workspacePath, activeDeps.runGit, { platform });
      const gitDiff = await diffGitWorkspaceSnapshots(beforeGit, afterGit, activeDeps.runGit, undefined, { platform });
      const permissionRefused = outcome.permissionRefusals > 0;
      const protocolCompleted = outcome.kind === "acp_terminal" && (outcome.stopReason === "end_turn" || outcome.stopReason === "max_tokens");
      const hasPartialWork = outcome.outputText.trim().length > 0 || gitDiff.changedFiles.length > 0;
      let status: AgyDelegationStatus = outcome.kind === "acp_terminal"
        ? (permissionRefused
          ? (hasPartialWork ? "partial" : "permission_refused")
          : outcome.stopReason === "max_tokens" ? "partial" : "completed")
        : (outcome.kind === "failed" && permissionRefused && (outcome.code === "agy_acp_cancelled" || outcome.code === "agy_permission_refused"))
          ? (hasPartialWork ? "partial" : "permission_refused")
          : outcome.kind;

      let resultCode = outcome.code;
      let retryable: boolean | undefined;
      let doNotRetry: boolean | undefined;
      let finalMessage = outcome.message;

      if (cleanupUnconfirmed && outcome.kind === "acp_terminal" && outcome.stopReason === "end_turn") {
        status = "failed";
        resultCode = "agy_cleanup_unconfirmed";
        finalMessage = "Antigravity child process-tree cleanup was not confirmed; overlapping tasks remain blocked until cleared by a human.";
      }

      if (outcome.code === "agy_model_not_offered" && (existing?.model ?? request.model)) {
        guards.excludeModel((existing?.model ?? request.model)!, now(), undefined, guardAttemptId);
      }

      if (outcome.guardError === "auth_401" || outcome.guardError === "forbidden_403") {
        retryable = false;
        doNotRetry = true;
      } else if (outcome.kind === "quota_exhausted") {
        retryable = !permissionRefused;
        if (permissionRefused) doNotRetry = true;
      } else if (permissionRefused) {
        retryable = false;
        doNotRetry = true;
        finalMessage = `${finalMessage} Do not automatically retry this task; human operator authorization (executionMode) is required.`;
      } else if (status === "completed" && outcome.code !== "agy_send_admission_refused") {
        guards.recordSuccess(guardAttemptId);
      } else if (
        (status === "failed" || status === "unavailable" || status === "timed_out")
        && outcome.code !== "agy_model_not_offered"
        && outcome.code !== "agy_send_admission_refused"
      ) {
        guards.recordFailure(now(), guardAttemptId);
      }

      taskResult = {
        status: promptGuardRefusal?.status ?? status,
        summary: outcome.outputText || promptGuardRefusal?.message || finalMessage,
        ...(keepSession ? { sessionId: delegationSessionId } : {}),
        sessionReused: reusingSession,
        changedFiles: gitDiff.changedFiles,
        observed: {
          gitRepo: gitDiff.gitRepo,
          changedFiles: gitDiff.changedFiles,
          changedFilesStatus: gitDiff.changedFilesStatus,
          headChanged: gitDiff.headChanged,
          snapshotTruncated: gitDiff.snapshotTruncated,
          attribution: "workspace_delta_not_process_isolated",
          toolCallsObserved: outcome.toolCallsObserved,
          permissionRefusals: outcome.permissionRefusals,
          verificationExecutedByOpenCodex: false,
        },
        completion: {
          protocolCompleted,
          ...(outcome.stopReason ? { stopReason: outcome.stopReason } : {}),
          agentReportedOutcome: classifyAgentReportedOutcome(outcome.outputText),
          permissionRefused,
          partialExecution: status === "partial",
          independentlyVerified: false,
        },
        agentReported: extractAgentReport(outcome.outputText),
        diagnostics: {
          code: promptGuardRefusal?.code ?? resultCode,
          message: promptGuardRefusal?.message ?? finalMessage,
          outputTruncated: outcome.outputTruncated,
          ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
          ...(promptGuardRefusal?.details ?? {
            ...(retryable !== undefined ? { retryable } : {}),
            ...(doNotRetry !== undefined ? { doNotRetry } : {}),
          }),
          executionMode: effectiveMode,
          ...(outcome.selectedModel ? { model: outcome.selectedModel } : {}),
          cliVersion,
        },
        durationMs: Math.max(0, now() - startedAt),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
      };
    } catch (error) {
      let cleanupUnconfirmed = false;
      if (spawnedChild && spawnFailed) await spawnedChild.tempWorkspace.remove().catch(() => {});
      const childToReap = spawnedChild ?? activeLive;
      if (childToReap && !spawnFailed) {
        const confirmed = await reapLiveChild(childToReap, existing?.deps ?? deps, platform, true).catch(() => false);
        if (!confirmed) {
          cleanupUnconfirmed = true;
          slot.markCleanupUnconfirmed?.();
          if (deps.limiter) recordUnconfirmedWorkspace(ws.workspacePath, platform);
        }
        retainSlot = false;
      }
      if (existing) {
        existing.inFlight = false;
        sessions.delete(delegationSessionId);
      } else if (childToReap && sessions.get(delegationSessionId)?.live === childToReap) { clearIdleTimer(sessions.get(delegationSessionId)!); sessions.delete(delegationSessionId); }
      guards.recordFailure(now(), guardAttemptId);
      taskResult = failResult(
        Math.max(0, now() - startedAt),
        "failed",
        "agy_session_error",
        error instanceof Error ? error.message : String(error),
        {
          sessionReused: reusingSession,
          executionMode: effectiveMode,
          ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
        },
      );
    } finally {
      detachEarlyChild?.();
      await pinnedWorkspaceHandle?.close().catch(() => { /* ignore */ });
      activeTurnCount = Math.max(0, activeTurnCount - 1);
      const completedEntry = sessions.get(delegationSessionId);
      if (completedEntry?.activeTurn === activeTurn) {
        completedEntry.inFlight = false;
        completedEntry.activeTurn = undefined;
        if (completedEntry.live) scheduleIdleReclaim(completedEntry);
      }
      if (retentionReserved) retentionReservations--;
      if (!retainSlot) releaseSucceeded = slot.release();
      activeTurns.delete(activeTurn);
      activeTurn.finish();
    }
    if (!releaseSucceeded && !taskResult.diagnostics.cleanupUnconfirmed) {
      return {
        ...taskResult,
        diagnostics: {
          ...taskResult.diagnostics,
          lockReleaseFailed: true,
        },
      };
    }
    return taskResult;
  };

  return {
    hasSession: sessionId => sessions.has(sessionId),
    size: () => sessions.size,
    checkAdmission: ts => guards.checkAdmission(ts ?? now()),
    getExcludedModels: ts => guards.getExcludedModels(ts ?? now()),
    isModelExcluded: (model, ts) => guards.isModelExcluded(model, ts ?? now()),
    guards,
    runTurn,
    reclaimIdle,
    reclaimIdleOverlapping,
    closeSession,
    closeAll,
  };
}
