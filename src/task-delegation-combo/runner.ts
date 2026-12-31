/**
 * Orchestrator for the separate task-level delegation combo (`config.taskDelegationCombos`).
 *
 * Execution flow:
 * 1. Reject recursive calls (`OCX_AGY_DELEGATION_ACTIVE=1` / `OCX_AGY_DELEGATION_DEPTH>=1`).
 * 2. Existing `agy-acp` session follow-up -> reuse session directly (NO GPT check, NO JEV call, NO history replay).
 * 3. New task -> passively load external GPT quota snapshot if needed (standalone MCP), then try ALL
 *    available `gptTargets` in priority order. Local execution errors, aborts, and timeouts never fall back.
 * 4. Only after all GPT targets exhaust/fail -> check `agy-acp` guard admission, invoke JEV ONCE at task entry
 *    (excluding temporarily unavailable models), and delegate the whole task to unmodified `agy acp --sandbox`.
 */
import { resolve } from "node:path";
import type { OcxConfig } from "../types";
import type { JevDecision } from "../combos/jev";
import type { ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import type { JevModelInvoke } from "../combos/jev-model-backend";
import { getConfigDir } from "../config/paths";
import { pinWorkspaceBeforeSpawn, validateAuthorizedWorkspace, verifyPinnedWorkspaceAfterSpawn, type PinnedWorkspaceHandle } from "../agy-delegation/workspace";
import { acquireCrossProcessSlot } from "../agy-delegation/lock";
import { isRateLimitOrQuotaFailureMessage } from "../lib/errors";
import {
  isExecutionModeAllowed,
  MAX_DELEGATION_TIMEOUT_MS,
  MIN_DELEGATION_TIMEOUT_MS,
  resolveAgyDelegationConfig,
  type ResolvedAgyDelegationConfig,
} from "../agy-delegation/config";
import type { AgyDelegationDeps } from "../agy-delegation/runner";
import {
  createSafeEventDispatcher,
  type AgyDelegationStreamEvent,
} from "../agy-delegation/stream-events";
import { extractAgentReport } from "../agy-delegation/prompt";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { qualifyProviderModel } from "../server/responses/gpt-compaction-routing";
import { applyRecursiveDelegationMarkerEnv, isRecursiveAgyDelegation } from "./agy-guards";
import { runCodexProcess } from "./codex-process";
import { standaloneCodexRoutingTarget, usesProviderTable, validateCodexRoutingTarget } from "../codex/inject/routing-target";
import { readPid, readRuntimePort } from "../config/process-state";
import { startupDataPlaneToken } from "../lib/service-secrets";
import { createAgyDelegationSessionPool, type AgyDelegationSessionPool } from "./agy-session-pool";
import { resolveTaskDelegationCombosConfig } from "./config";
import {
  loadExternalGptQuotaSnapshot,
  pickAvailableGptTargets,
  type GptTargetQuotaDeps,
} from "./gpt-quota";
import { NoEligibleAgyModelsError, selectAgyTargetWithJev } from "./jev-selector";
import type {
  GptTaskExecutor,
  OcxTaskDelegationComboConfig,
  OcxTaskDelegationGptTarget,
  TaskDelegationComboRequest,
  TaskDelegationComboResult,
  TaskDelegationFallbackReason,
  TaskDelegationGptResult,
} from "./types";

const LOCAL_GPT_ERROR_CODES = new Set([
  "codex_exec_unavailable",
  "codex_exec_timeout",
  "task_timeout",
  "invalid_workspace",
  "workspace_not_authorized",
  "invalid_request",
  "invalid_task_request",
  "unsupported_execution_mode",
  "permission_denied",
  "local_execution_error",
]);

const LOCAL_GPT_STDERR_MARKERS = [
  "enoent",
  "eacces",
  "eperm",
  "command not found",
  "no such file or directory",
  "unknown option",
  "unexpected argument",
  "invalid argument",
  "not a git repository",
  "not inside a trusted directory",
  "failed to spawn",
  "permission denied",
] as const;

export function isLocalGptExecutionError(
  result: Extract<TaskDelegationGptResult, { status: "failed" }>,
): boolean {
  if (result.localError === true) return true;
  if (result.code && LOCAL_GPT_ERROR_CODES.has(result.code)) return true;
  return false;
}

export interface RunTaskDelegationComboOptions {
  config: OcxConfig;
  comboId?: string;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
}

export interface RunTaskDelegationComboDeps {
  sessionPool?: AgyDelegationSessionPool;
  runGptTask?: GptTaskExecutor;
  codexCommand?: readonly [string, ...string[]];
  resolveJevDecision?: (options: ResolveJevComboDecisionOptions) => Promise<JevDecision>;
  invokeJevModel?: JevModelInvoke;
  quotaDeps?: GptTargetQuotaDeps;
  agyRunnerDeps?: AgyDelegationDeps;
  now?: () => number;
}

function resolveComboEntry(
  config: OcxConfig,
  requestedId?: string,
): { comboId: string; combo: OcxTaskDelegationComboConfig } | null {
  const combos = resolveTaskDelegationCombosConfig(config.taskDelegationCombos);
  const ids = Object.keys(combos);
  if (ids.length === 0) return null;
  if (requestedId) {
    return Object.hasOwn(combos, requestedId) ? { comboId: requestedId, combo: combos[requestedId]! } : null;
  }
  const firstId = ids[0]!;
  return { comboId: firstId, combo: combos[firstId]! };
}

function emptyResultBase(
  startedAt: number,
  status: AgyDelegationTaskResult["status"],
  code: string,
  message: string,
  extra?: {
    summary?: string;
    changedFiles?: string[];
    durationMs?: number;
    localError?: boolean;
    retryable?: boolean;
    doNotRetry?: boolean;
    retryAfterMs?: number;
    cleanupUnconfirmed?: boolean;
    partialExecution?: boolean;
  },
): AgyDelegationTaskResult {
  const changedFiles = extra?.changedFiles ?? [];
  const summary = extra?.summary ?? message;
  return {
    status,
    summary,
    changedFiles,
    observed: {
      gitRepo: false,
      changedFiles,
      changedFilesStatus: changedFiles.length > 0 ? "observed" : "unavailable",
      headChanged: false,
      snapshotTruncated: false,
      attribution: "workspace_delta_not_process_isolated",
      toolCallsObserved: 0,
      permissionRefusals: 0,
      verificationExecutedByOpenCodex: false,
    },
    completion: {
      protocolCompleted: status === "completed",
      agentReportedOutcome: status === "completed" ? "claimed_complete" : "unknown",
      permissionRefused: false,
      partialExecution: extra?.partialExecution ?? false,
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(summary),
    diagnostics: {
      code,
      message,
      outputTruncated: false,
      ...(extra?.localError !== undefined ? { localError: extra.localError } : {}),
      ...(extra?.retryable !== undefined ? { retryable: extra.retryable } : {}),
      ...(extra?.doNotRetry !== undefined ? { doNotRetry: extra.doNotRetry } : {}),
      ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
      ...(extra?.cleanupUnconfirmed !== undefined ? { cleanupUnconfirmed: extra.cleanupUnconfirmed } : {}),
    },
    durationMs: extra?.durationMs ?? Math.max(0, Date.now() - startedAt),
  };
}

/** Build the task prompt forwarded to `codex exec`, preserving constraints and acceptance criteria. */
export function buildCodexTaskPrompt(request: TaskDelegationComboRequest): string {
  const sections: string[] = [request.task];
  if (request.constraints?.length) {
    sections.push("", "## Constraints", ...request.constraints.map(item => `- ${item}`));
  }
  if (request.acceptanceCriteria?.length) {
    sections.push("", "## Acceptance Criteria", ...request.acceptanceCriteria.map(item => `- ${item}`));
  }
  return sections.join("\n");
}

/**
 * Map a delegation request onto official `codex exec` arguments.
 * Fails closed before spawn when an unsupported execution mode is requested.
 */
export function buildCodexExecArgs(
  target: OcxTaskDelegationGptTarget,
  request: TaskDelegationComboRequest,
  config?: OcxConfig,
  routingEndpoint?: ReturnType<typeof standaloneCodexRoutingTarget>,
): { ok: true; args: string[] } | { ok: false; message: string } {
  let sandboxMode: "read-only" | "workspace-write";
  if (request.mode === undefined || request.mode === "default" || request.mode === "plan") {
    sandboxMode = "read-only";
  } else if (request.mode === "accept-edits" || request.mode === "auto") {
    sandboxMode = "workspace-write";
  } else {
    return {
      ok: false,
      message: `Unsupported execution mode "${String(request.mode)}" for local codex exec GPT target.`,
    };
  }
  const qualifiedModel = qualifyProviderModel(target.provider, target.model);
  // A qualified selector only has meaning at the proxy that admitted this task.
  const routing: string[] = [];
  if (config) {
    const endpoint = validateCodexRoutingTarget(routingEndpoint ?? standaloneCodexRoutingTarget(config.port, config));
    const url = JSON.stringify(endpoint.baseUrl);
    if (usesProviderTable(endpoint)) {
      const auth = endpoint.requiresAdmissionToken ? `, env_key = "${endpoint.tokenEnv}"` : "";
      routing.push("-c", 'model_provider="opencodex"', "-c",
        `model_providers.opencodex={ name = "OpenCodex", base_url = ${url}, wire_api = "responses", requires_openai_auth = ${!endpoint.desktopAuthless}${auth} }`);
    } else {
      routing.push("-c", 'model_provider="openai"', "-c", `openai_base_url=${url}`);
    }
  }
  return {
    ok: true,
    args: [
      "exec",
      "--json",
      "--sandbox",
      sandboxMode,
      "--model",
      qualifiedModel,
      ...routing,
      ...(target.reasoningEffort ? ["-c", `model_reasoning_effort=${target.reasoningEffort}`] : []),
      "--",
      buildCodexTaskPrompt(request),
    ],
  };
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
  const stop = AbortSignal.any([...(signal ? [signal] : []), ...(deadline ? [deadline] : [])]);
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
  const { summary, refusal, noProgressFailure, quota } = readCodexEvents(stdout, stderr);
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
    message: stderr.trim().slice(0, 400) || `codex exec failed with exit code ${exitCode}.` };
};

// Only an initial refusal can be replayed. Item events (including tool starts),
// malformed lines and unknown events make progress uncertain for the whole turn.
function readCodexEvents(stdout: string, stderr: string) {
  let summary = "";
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
  return { summary, refusal, noProgressFailure: initial && failed, quota: quota || refusal };
}

function wrapGptSuccess(
  comboId: string,
  target: OcxTaskDelegationGptTarget,
  result: Extract<TaskDelegationGptResult, { status: "completed" }>,
): TaskDelegationComboResult {
  return {
    ...emptyResultBase(0, "completed", "gpt_task_completed", "Task completed by GPT target.", {
      summary: result.summary,
      changedFiles: result.changedFiles,
      durationMs: result.durationMs,
    }),
    backend: "gpt",
    comboId,
    selectedModel: target.model,
    selectedProvider: target.provider,
    ...(target.reasoningEffort ? { selectedEffort: target.reasoningEffort } : {}),
    jevInvoked: false,
    sessionReused: false,
  };
}

/**
 * Execute one task through a task-level delegation combo.
 */
export async function runTaskDelegationCombo(
  request: TaskDelegationComboRequest,
  options: RunTaskDelegationComboOptions,
  deps: RunTaskDelegationComboDeps = {},
): Promise<TaskDelegationComboResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const comboId = request.comboId ?? options.comboId;

  if (isRecursiveAgyDelegation(deps.agyRunnerDeps?.env)) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "agy_recursive_delegation_blocked",
        "Recursive Antigravity task delegation is blocked.",
        { retryable: false, doNotRetry: true },
      ),
      backend: "agy-acp",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "antigravity-acp",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  const agyConfig: ResolvedAgyDelegationConfig = resolveAgyDelegationConfig(options.config.agyDelegation);
  if (!agyConfig.enabled) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "delegation_disabled",
        "Antigravity task delegation is disabled. Enable it explicitly with `ocx agy-task enable --workspace <path>`.",
        { retryable: false },
      ),
      backend: "gpt",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  const resolvedEntry = resolveComboEntry(options.config, comboId);
  if (!resolvedEntry) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "task_combo_not_found",
        comboId
          ? `Unknown task delegation combo: ${comboId}`
          : "No taskDelegationCombos entries are configured.",
      ),
      backend: "gpt",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  if (
    request.timeoutMs !== undefined
    && (
      typeof request.timeoutMs !== "number"
      || !Number.isSafeInteger(request.timeoutMs)
      || request.timeoutMs < MIN_DELEGATION_TIMEOUT_MS
      || request.timeoutMs > MAX_DELEGATION_TIMEOUT_MS
    )
  ) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "invalid_task_request",
        `timeoutMs must be an integer between ${MIN_DELEGATION_TIMEOUT_MS} and ${MAX_DELEGATION_TIMEOUT_MS}.`,
        { retryable: false },
      ),
      backend: "gpt",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  const { combo } = resolvedEntry;
  const activeComboId = resolvedEntry.comboId;
  // The operator's ceiling must not grant extra authority on fallback.
  if (!request.sessionId && !request.mode) {
    request = { ...request, mode: agyConfig.executionMode === "plan" ? "plan" : "default" };
  }
  if (request.mode !== undefined && !isExecutionModeAllowed(request.mode, agyConfig.executionMode)) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "mode_not_authorized",
        `Requested mode "${request.mode}" exceeds the configured executionMode ceiling ("${agyConfig.executionMode}").`,
        { retryable: false },
      ),
      backend: "gpt",
      comboId: activeComboId,
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }
  const ownsPool = !deps.sessionPool;
  let workspacePin: PinnedWorkspaceHandle | undefined;
  const sessionPool = deps.sessionPool ?? createAgyDelegationSessionPool({
    defaultIdleTtlMs: combo.sessionIdleTtlMs,
  });
  const effectiveTimeoutMs = request.timeoutMs ?? agyConfig.defaultTimeoutMs;
  const deadlineMs = startedAt + effectiveTimeoutMs;
  const remainingTimeoutMs = (): number | undefined =>
    deadlineMs !== undefined ? Math.max(0, deadlineMs - now()) : undefined;

  try {
    // Step 1: Explicit sessionId MUST exist in the pool; never silently start a new GPT/JEV task.
    if (request.sessionId !== undefined) {
      const requestedSessionId = request.sessionId.trim();
      if (!requestedSessionId || !sessionPool.hasSession(requestedSessionId)) {
        return {
          ...emptyResultBase(
            startedAt,
            "invalid_request",
            "session_not_found",
            `Antigravity delegation session not found: ${requestedSessionId || "(empty)"}.`,
            { retryable: false, doNotRetry: true },
          ),
          backend: "agy-acp",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "antigravity-acp",
          jevInvoked: false,
          sessionReused: false,
        };
      }
      const followupResult = await sessionPool.runTurn(
        {
          task: request.task,
          workspace: request.workspace,
          sessionId: requestedSessionId,
          ...(request.constraints?.length ? { constraints: request.constraints } : {}),
          ...(request.acceptanceCriteria?.length ? { acceptanceCriteria: request.acceptanceCriteria } : {}),
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          mode: request.mode,
          keepSession: true,
        },
        {
          config: agyConfig,
          configDir: options.configDir,
          hostBinaryPath: options.hostBinaryPath,
          extraAllowedWorkspaces: options.extraAllowedWorkspaces,
          idleTtlMs: combo.sessionIdleTtlMs,
          budgetMs: remainingTimeoutMs(),
          signal: options.signal,
          onProgress: options.onProgress,
          onEvent: options.onEvent,
        },
        deps.agyRunnerDeps,
      );
      return {
        ...followupResult,
        backend: "agy-acp",
        comboId: activeComboId,
        selectedModel: followupResult.diagnostics.model ?? "",
        selectedProvider: "antigravity-acp",
        jevInvoked: false,
        sessionReused: followupResult.sessionReused === true,
      };
    }

    // Step 2: Passively load external quota snapshot when running standalone (or when injected).
    let effectiveQuotaDeps: GptTargetQuotaDeps = deps.quotaDeps ?? {};
    const shouldLoadExternal = !effectiveQuotaDeps.externalSnapshot
      && (
        Boolean(effectiveQuotaDeps.fetchProxyQuotaPool)
        || Boolean(effectiveQuotaDeps.readDiskFile)
        || (!effectiveQuotaDeps.readQuotaSignal && !effectiveQuotaDeps.isDestinationQuotaExhausted)
      );
    if (shouldLoadExternal) {
      const externalSnapshot = await loadExternalGptQuotaSnapshot(
        options.config,
        {
          configDir: options.configDir ?? getConfigDir(),
          now: now(),
          signal: options.signal,
        },
        effectiveQuotaDeps,
      );
      if (externalSnapshot) {
        effectiveQuotaDeps = { ...effectiveQuotaDeps, externalSnapshot };
      }
    }

    const workspace = await validateAuthorizedWorkspace(
      request.workspace,
      [...agyConfig.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])],
      { configDir: options.configDir ?? getConfigDir() },
    );
    if (!workspace.ok) {
      return {
        ...emptyResultBase(startedAt, "invalid_request", workspace.code, workspace.message, { retryable: false }),
        backend: "gpt",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "",
        jevInvoked: false,
        sessionReused: false,
      };
    }
    const pin = await pinWorkspaceBeforeSpawn(workspace.workspacePath);
    if (!pin.ok) {
      return {
        ...emptyResultBase(startedAt, "invalid_request", "invalid_workspace", pin.message, { retryable: false }),
        backend: "gpt", comboId: activeComboId, selectedModel: "", selectedProvider: "",
        jevInvoked: false, sessionReused: false,
      };
    }
    workspacePin = pin.pinned;
    if (!await sessionPool.reclaimIdleOverlapping(workspace.workspacePath)) {
      return {
        ...emptyResultBase(startedAt, "busy", "workspace_busy", "An overlapping Antigravity session is active or its cleanup is unconfirmed.", { retryable: true }),
        backend: "gpt",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "",
        jevInvoked: false,
        sessionReused: false,
      };
    }
    const gptRequest = { ...request, workspace: workspace.workspacePath };

    // Try ALL available GPT targets in priority order before falling back to JEV + agy-acp.
    const quotaPick = pickAvailableGptTargets(options.config, combo, now(), effectiveQuotaDeps);
    let fallbackReason: TaskDelegationFallbackReason = "gpt_quota_exhausted";

    if (quotaPick.candidates.length > 0) {
      const gptSlot = acquireCrossProcessSlot(
        options.configDir ?? getConfigDir(),
        agyConfig.maxConcurrentTasks,
        workspace.workspacePath,
        process.platform,
        deps.agyRunnerDeps?.lockHooks,
      );
      if (!gptSlot.ok) {
        return {
          ...emptyResultBase(
            startedAt,
            gptSlot.reason === "lock_unavailable" ? "unavailable" : "busy",
            gptSlot.reason === "workspace_busy" ? "workspace_busy" : gptSlot.reason === "lock_unavailable" ? "delegation_lock_unavailable" : "delegation_busy",
            "Could not acquire the shared Antigravity delegation lock for the GPT task.",
            { retryable: gptSlot.reason !== "lock_unavailable" },
          ),
          backend: "gpt",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "",
          jevInvoked: false,
          sessionReused: false,
        };
      }
      const launchRecorded = gptSlot.markChildLaunched?.();
      if (!launchRecorded) {
        gptSlot.release();
        return {
          ...emptyResultBase(startedAt, "unavailable", "delegation_lock_unavailable", "Could not confirm the shared delegation lock before GPT execution.", { retryable: false }),
          backend: "gpt",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "",
          jevInvoked: false,
          sessionReused: false,
        };
      }
      let executorSettled = true;
      try {
      const runGpt: GptTaskExecutor = deps.runGptTask ?? (params => runLocalCodexGptTask(params, deps.codexCommand, options.config, options.configDir));
      let lastFailure: TaskDelegationComboResult | undefined;
      for (const gptTarget of quotaPick.candidates) {
        if (!await verifyPinnedWorkspaceAfterSpawn(workspace.workspacePath, workspacePin.identity)) {
          return {
            ...emptyResultBase(startedAt, "invalid_request", "invalid_workspace", "Workspace identity changed before GPT execution.", { retryable: false }),
            backend: "gpt", comboId: activeComboId, selectedModel: gptTarget.model, selectedProvider: gptTarget.provider,
            jevInvoked: false, sessionReused: false,
          };
        }
        if (options.signal?.aborted) {
          return {
            ...emptyResultBase(startedAt, "cancelled", "task_cancelled", "Cancelled before starting GPT target."),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
        const remaining = remainingTimeoutMs();
        if (remaining !== undefined && remaining <= 0) {
          return {
            ...emptyResultBase(
              startedAt,
              "timed_out",
              "task_timeout",
              `Task delegation exceeded the ${effectiveTimeoutMs} ms timeout.`,
            ),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }

        let gptResult: TaskDelegationGptResult;
        try {
          gptResult = await runGpt({
            target: gptTarget,
            request: gptRequest,
            timeoutBudgetMs: remaining,
            signal: options.signal,
            onEvent: options.onEvent,
          });
        } catch (error) {
          executorSettled = false;
          throw error;
        }

        if (gptResult.cleanupConfirmed === false) {
          gptSlot.markCleanupUnconfirmed?.();
          const status = gptResult.status === "cancelled" || gptResult.status === "timed_out" ? gptResult.status : "failed";
          const partialExecution = (request.mode === "accept-edits" || request.mode === "auto")
            && gptResult.executionStarted !== false;
          return {
            ...emptyResultBase(startedAt, status, "gpt_cleanup_unconfirmed", "Could not confirm Codex process tree cleanup.", {
              durationMs: gptResult.durationMs, cleanupUnconfirmed: true, doNotRetry: true, retryable: false,
              partialExecution,
            }),
            backend: "gpt", comboId: activeComboId, selectedModel: gptTarget.model, selectedProvider: gptTarget.provider,
            jevInvoked: false, sessionReused: false,
          };
        }
        if (gptResult.status === "completed") {
          return wrapGptSuccess(activeComboId, gptTarget, gptResult);
        }
        if (gptResult.status === "cancelled" || options.signal?.aborted) {
          const cleanupUnconfirmed = !gptResult.cleanupConfirmed && gptResult.executionStarted !== false;
          const partialExecution = (request.mode === "accept-edits" || request.mode === "auto")
            && gptResult.executionStarted !== false;
          if (cleanupUnconfirmed) gptSlot.markCleanupUnconfirmed?.();
          return {
            ...emptyResultBase(startedAt, "cancelled", "task_cancelled", gptResult.message, {
              durationMs: gptResult.durationMs,
              partialExecution,
              ...(partialExecution ? { doNotRetry: true } : {}),
              ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true, doNotRetry: true } : {}),
            }),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
        if (gptResult.status === "timed_out") {
          const cleanupUnconfirmed = !gptResult.cleanupConfirmed && gptResult.executionStarted !== false;
          const partialExecution = (request.mode === "accept-edits" || request.mode === "auto")
            && gptResult.executionStarted !== false;
          if (cleanupUnconfirmed) gptSlot.markCleanupUnconfirmed?.();
          return {
            ...emptyResultBase(startedAt, "timed_out", gptResult.code ?? "codex_exec_timeout", gptResult.message, {
              durationMs: gptResult.durationMs,
              partialExecution,
              ...(partialExecution ? { doNotRetry: true } : {}),
              ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true, doNotRetry: true } : {}),
            }),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
        if (gptResult.status === "quota_exhausted" && gptResult.executionStarted !== false) {
          const partialExecution = request.mode === "accept-edits" || request.mode === "auto";
          return {
            ...emptyResultBase(startedAt, "unavailable", gptResult.code ?? "gpt_quota_exhausted", gptResult.message, {
              durationMs: gptResult.durationMs,
              retryable: false,
              doNotRetry: true,
              partialExecution,
            }),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
        if (gptResult.status === "failed" && isLocalGptExecutionError(gptResult)) {
          const partialExecution = (request.mode === "accept-edits" || request.mode === "auto")
            && gptResult.executionStarted !== false;
          return {
            ...emptyResultBase(startedAt, "failed", gptResult.code ?? "local_execution_error", gptResult.message, {
              durationMs: gptResult.durationMs,
              localError: true,
              retryable: false,
              ...(gptResult.executionStarted !== false ? { doNotRetry: true } : {}),
              partialExecution,
            }),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
        if (
          gptResult.status === "failed"
          && gptResult.executionStarted !== false
        ) {
          const partialExecution = request.mode === "accept-edits" || request.mode === "auto";
          return {
            ...emptyResultBase(startedAt, "failed", gptResult.code ?? "gpt_task_failed", gptResult.message, {
              durationMs: gptResult.durationMs,
              retryable: false,
              doNotRetry: true,
              partialExecution,
            }),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
        if (gptResult.status === "failed") {
          lastFailure = {
            ...emptyResultBase(startedAt, "failed", gptResult.code ?? "gpt_task_failed", gptResult.message, {
              durationMs: gptResult.durationMs,
            }),
            backend: "gpt",
            comboId: activeComboId,
            selectedModel: gptTarget.model,
            selectedProvider: gptTarget.provider,
            ...(gptTarget.reasoningEffort ? { selectedEffort: gptTarget.reasoningEffort } : {}),
            jevInvoked: false,
            sessionReused: false,
          };
        }
      }
      if (lastFailure && combo.fallbackOnGptError === false) return lastFailure;
      fallbackReason = lastFailure ? "gpt_error" : "gpt_quota_exhausted";
      } finally {
        if (!executorSettled) gptSlot.markCleanupUnconfirmed?.();
        gptSlot.release();
      }
    } else {
      const anyQuota = quotaPick.evaluations.some(
        ev => ev.reason === "quota_exhausted" || ev.reason === "quota_threshold_reached",
      );
      fallbackReason = anyQuota ? "gpt_quota_exhausted" : "no_gpt_target";
    }

    // Step 3: Check abort, timeout, and agy-acp guard admission before calling JEV.
    if (options.signal?.aborted) {
      return {
        ...emptyResultBase(startedAt, "cancelled", "task_cancelled", "Cancelled before JEV selection."),
        backend: "agy-acp",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "antigravity-acp",
        fallbackReason,
        jevInvoked: false,
        sessionReused: false,
      };
    }

    const remainingBeforeAgy = remainingTimeoutMs();
    if (remainingBeforeAgy !== undefined && remainingBeforeAgy <= 0) {
      return {
        ...emptyResultBase(
          startedAt,
          "timed_out",
          "task_timeout",
          `Task delegation exceeded the ${effectiveTimeoutMs} ms timeout before Antigravity fallback.`,
        ),
        backend: "agy-acp",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "antigravity-acp",
        fallbackReason,
        jevInvoked: false,
        sessionReused: false,
      };
    }

    const admission = sessionPool.checkAdmission?.(now());
    if (admission && !admission.allowed) {
      return {
        ...emptyResultBase(startedAt, admission.status, admission.code, admission.message, {
          retryable: admission.retryable,
          doNotRetry: admission.doNotRetry,
          retryAfterMs: admission.retryAfterMs,
        }),
        backend: "agy-acp",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "antigravity-acp",
        fallbackReason,
        jevInvoked: false,
        sessionReused: false,
      };
    }

    let chosen: Awaited<ReturnType<typeof selectAgyTargetWithJev>>;
    const jevAbortController = remainingBeforeAgy !== undefined ? new AbortController() : undefined;
    let jevTimedOut = false;
    let jevTimer: ReturnType<typeof setTimeout> | undefined;
    const onParentAbortForJev = (): void => jevAbortController?.abort(options.signal?.reason);
    if (jevAbortController) {
      options.signal?.addEventListener("abort", onParentAbortForJev, { once: true });
      jevTimer = setTimeout(() => {
        jevTimedOut = true;
        jevAbortController.abort(new Error("task_timeout"));
      }, remainingBeforeAgy);
    }
    try {
      chosen = await selectAgyTargetWithJev({
        config: options.config,
        combo,
        request,
        excludedModels: sessionPool.getExcludedModels?.(now()),
        ...(remainingBeforeAgy !== undefined ? { timeoutMs: remainingBeforeAgy } : {}),
        ...(deps.invokeJevModel ? { invokeModel: deps.invokeJevModel } : {}),
        signal: jevAbortController ? jevAbortController.signal : options.signal,
        resolveDecision: deps.resolveJevDecision,
        externalSnapshot: effectiveQuotaDeps.externalSnapshot,
        now,
      });
    } catch (error) {
      if (error instanceof NoEligibleAgyModelsError) {
        return {
          ...emptyResultBase(
            startedAt,
            "unavailable",
            "agy_no_eligible_models",
            error.message,
            { retryable: true },
          ),
          backend: "agy-acp",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "antigravity-acp",
          fallbackReason,
          jevInvoked: false,
          sessionReused: false,
        };
      }
      if (options.signal?.aborted) {
        return {
          ...emptyResultBase(startedAt, "cancelled", "task_cancelled", "Cancelled during JEV selection."),
          backend: "agy-acp",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "antigravity-acp",
          fallbackReason,
          jevInvoked: true,
          sessionReused: false,
        };
      }
      if (jevTimedOut || (remainingTimeoutMs() !== undefined && remainingTimeoutMs()! <= 0)) {
        return {
          ...emptyResultBase(
            startedAt,
            "timed_out",
            "task_timeout",
            `Task delegation exceeded the ${effectiveTimeoutMs} ms timeout during JEV selection.`,
          ),
          backend: "agy-acp",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "antigravity-acp",
          fallbackReason,
          jevInvoked: true,
          sessionReused: false,
        };
      }
      throw new Error("Unexpected JEV selection failure.");
    } finally {
      if (jevTimer) clearTimeout(jevTimer);
      options.signal?.removeEventListener("abort", onParentAbortForJev);
    }

    const remainingAfterJev = remainingTimeoutMs();
    if (remainingAfterJev !== undefined && remainingAfterJev <= 0) {
      return {
        ...emptyResultBase(
          startedAt,
          "timed_out",
          "task_timeout",
          `Task delegation exceeded the ${effectiveTimeoutMs} ms timeout during JEV selection.`,
        ),
        backend: "agy-acp",
        comboId: activeComboId,
        selectedModel: chosen.model,
        selectedProvider: "antigravity-acp",
        ...(chosen.reasoningEffort ? { selectedEffort: chosen.reasoningEffort } : {}),
        fallbackReason,
        jevInvoked: true,
        jevDecision: chosen.decision,
        sessionReused: false,
      };
    }

    const agyResult = await sessionPool.runTurn(
      {
        task: request.task,
        workspace: request.workspace,
        ...(request.constraints?.length ? { constraints: request.constraints } : {}),
        ...(request.acceptanceCriteria?.length ? { acceptanceCriteria: request.acceptanceCriteria } : {}),
        model: chosen.model,
        ...(chosen.reasoningEffort ? { reasoningEffort: chosen.reasoningEffort } : {}),
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        mode: request.mode,
        keepSession: !ownsPool,
      },
      {
        config: agyConfig,
        configDir: options.configDir,
        hostBinaryPath: options.hostBinaryPath,
        extraAllowedWorkspaces: options.extraAllowedWorkspaces,
        idleTtlMs: combo.sessionIdleTtlMs,
        budgetMs: remainingAfterJev,
        signal: options.signal,
        onProgress: options.onProgress,
        onEvent: options.onEvent,
      },
      deps.agyRunnerDeps,
    );

    return {
      ...agyResult,
      backend: "agy-acp",
      comboId: activeComboId,
      selectedModel: chosen.model,
      selectedProvider: "antigravity-acp",
      ...(chosen.reasoningEffort ? { selectedEffort: chosen.reasoningEffort } : {}),
      fallbackReason,
      jevInvoked: true,
      jevDecision: chosen.decision,
      sessionReused: false,
    };
  } finally {
    await workspacePin?.close();
    if (ownsPool) {
      await sessionPool.closeAll().catch(() => { /* best effort */ });
    }
  }
}
