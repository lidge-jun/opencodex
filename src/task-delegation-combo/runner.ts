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
import type { OcxConfig } from "../types";
import type { JevDecision } from "../combos/jev";
import type { ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import { getConfigDir } from "../config/paths";
import { isRateLimitOrQuotaFailureMessage } from "../lib/errors";
import { resolveAgyDelegationConfig, type ResolvedAgyDelegationConfig } from "../agy-delegation/config";
import type { AgyDelegationDeps } from "../agy-delegation/runner";
import type { AgyDelegationStreamEvent } from "../agy-delegation/stream-events";
import { extractAgentReport } from "../agy-delegation/prompt";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { isRecursiveAgyDelegation } from "./agy-guards";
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
  resolveJevDecision?: (options: ResolveJevComboDecisionOptions) => Promise<JevDecision>;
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
      partialExecution: false,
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
    },
    durationMs: extra?.durationMs ?? Math.max(0, Date.now() - startedAt),
  };
}

/**
 * Default local GPT task executor using the official `codex exec` CLI.
 * Never extracts credentials or alters the Codex runtime.
 */
export const runLocalCodexGptTask: GptTaskExecutor = async ({ target, request, signal, onEvent }) => {
  const startedAt = Date.now();
  if (signal?.aborted) {
    return { status: "cancelled", message: "Cancelled before starting GPT task.", durationMs: 0 };
  }
  if (request.timeoutMs !== undefined && request.timeoutMs <= 0) {
    return {
      status: "timed_out",
      code: "codex_exec_timeout",
      message: "GPT task timed out before starting.",
      durationMs: 0,
    };
  }
  onEvent?.({ type: "phase", phase: "running", toolCallsObserved: 0 });
  const args = [
    "exec",
    "--model",
    target.model,
    ...(target.reasoningEffort ? ["-c", `model_reasoning_effort=${target.reasoningEffort}`] : []),
    request.task,
  ];
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["codex", ...args], {
      cwd: request.workspace,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return {
      status: "failed",
      code: "codex_exec_unavailable",
      localError: true,
      message: error instanceof Error ? error.message : String(error),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    try { proc.kill(); } catch { /* ignore */ }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch { /* ignore */ }
    }, request.timeoutMs);
  }
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
    ]);
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (signal?.aborted) {
      return { status: "cancelled", message: "GPT task cancelled.", durationMs };
    }
    if (timedOut) {
      return {
        status: "timed_out",
        code: "codex_exec_timeout",
        message: `GPT task exceeded the ${request.timeoutMs} ms timeout.`,
        durationMs,
      };
    }
    if (exitCode === 0) {
      onEvent?.({ type: "phase", phase: "completed", toolCallsObserved: 0 });
      return { status: "completed", summary: stdout.trim() || "GPT task completed.", durationMs };
    }
    const combined = `${stderr}\n${stdout}`.trim();
    if (isRateLimitOrQuotaFailureMessage(combined)) {
      return {
        status: "quota_exhausted",
        code: "gpt_quota_exhausted",
        message: combined.slice(0, 400) || "GPT quota exhausted.",
        durationMs,
      };
    }
    const lowerCombined = combined.toLowerCase();
    const isLocal = LOCAL_GPT_STDERR_MARKERS.some(marker => lowerCombined.includes(marker));
    return {
      status: "failed",
      code: `codex_exec_exit_${exitCode}`,
      ...(isLocal ? { localError: true } : {}),
      message: combined.slice(0, 400) || `codex exec failed with exit code ${exitCode}.`,
      durationMs,
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    signal?.removeEventListener("abort", onAbort);
  }
};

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

  const { combo } = resolvedEntry;
  const activeComboId = resolvedEntry.comboId;
  const agyConfig: ResolvedAgyDelegationConfig = resolveAgyDelegationConfig(options.config.agyDelegation);
  const ownsPool = !deps.sessionPool;
  const sessionPool = deps.sessionPool ?? createAgyDelegationSessionPool({
    defaultIdleTtlMs: combo.sessionIdleTtlMs,
  });
  const deadlineMs = request.timeoutMs !== undefined ? startedAt + request.timeoutMs : undefined;
  const remainingTimeoutMs = (): number | undefined =>
    deadlineMs !== undefined ? Math.max(0, deadlineMs - now()) : undefined;

  try {
    // Step 1: Follow-up instructions inside an existing agy-acp session bypass GPT & JEV completely.
    if (request.sessionId && sessionPool.hasSession(request.sessionId)) {
      const followupResult = await sessionPool.runTurn(
        {
          task: request.task,
          workspace: request.workspace,
          sessionId: request.sessionId,
          timeoutMs: remainingTimeoutMs() ?? request.timeoutMs,
          mode: request.mode,
          keepSession: true,
        },
        {
          config: agyConfig,
          configDir: options.configDir,
          hostBinaryPath: options.hostBinaryPath,
          extraAllowedWorkspaces: options.extraAllowedWorkspaces,
          idleTtlMs: combo.sessionIdleTtlMs,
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
        sessionReused: true,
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

    // Try ALL available GPT targets in priority order before falling back to JEV + agy-acp.
    const quotaPick = pickAvailableGptTargets(options.config, combo, now(), effectiveQuotaDeps);
    let fallbackReason: TaskDelegationFallbackReason = "gpt_quota_exhausted";

    if (quotaPick.candidates.length > 0) {
      const runGpt = deps.runGptTask ?? runLocalCodexGptTask;
      let sawError = false;
      for (const gptTarget of quotaPick.candidates) {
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
              `Task delegation exceeded the ${request.timeoutMs} ms timeout.`,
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

        const requestWithBudget: TaskDelegationComboRequest = remaining !== undefined
          ? { ...request, timeoutMs: remaining }
          : request;
        const gptResult = await runGpt({
          target: gptTarget,
          request: requestWithBudget,
          signal: options.signal,
          onEvent: options.onEvent,
        });

        if (gptResult.status === "completed") {
          return wrapGptSuccess(activeComboId, gptTarget, gptResult);
        }
        if (gptResult.status === "cancelled" || options.signal?.aborted) {
          return {
            ...emptyResultBase(startedAt, "cancelled", "task_cancelled", gptResult.message, {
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
        if (gptResult.status === "timed_out") {
          return {
            ...emptyResultBase(startedAt, "timed_out", gptResult.code ?? "codex_exec_timeout", gptResult.message, {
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
        if (gptResult.status === "failed" && isLocalGptExecutionError(gptResult)) {
          return {
            ...emptyResultBase(startedAt, "failed", gptResult.code ?? "local_execution_error", gptResult.message, {
              durationMs: gptResult.durationMs,
              localError: true,
              retryable: false,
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
        if (gptResult.status === "failed" && combo.fallbackOnGptError === false) {
          return {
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
        if (gptResult.status === "failed") {
          sawError = true;
        }
      }
      fallbackReason = sawError ? "gpt_error" : "gpt_quota_exhausted";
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
          `Task delegation exceeded the ${request.timeoutMs} ms timeout before Antigravity fallback.`,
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
    try {
      chosen = await selectAgyTargetWithJev({
        config: options.config,
        combo,
        request,
        excludedModels: sessionPool.getExcludedModels?.(now()),
        signal: options.signal,
        resolveDecision: deps.resolveJevDecision,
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
            { retryable: false },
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
      throw new Error("Unexpected JEV selection failure.");
    }

    const agyResult = await sessionPool.runTurn(
      {
        task: request.task,
        workspace: request.workspace,
        ...(request.constraints?.length ? { constraints: request.constraints } : {}),
        ...(request.acceptanceCriteria?.length ? { acceptanceCriteria: request.acceptanceCriteria } : {}),
        model: chosen.model,
        ...(chosen.reasoningEffort ? { reasoningEffort: chosen.reasoningEffort } : {}),
        timeoutMs: remainingBeforeAgy ?? request.timeoutMs,
        mode: request.mode,
        keepSession: !ownsPool,
      },
      {
        config: agyConfig,
        configDir: options.configDir,
        hostBinaryPath: options.hostBinaryPath,
        extraAllowedWorkspaces: options.extraAllowedWorkspaces,
        idleTtlMs: combo.sessionIdleTtlMs,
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
    if (ownsPool) {
      await sessionPool.closeAll().catch(() => { /* best effort */ });
    }
  }
}
