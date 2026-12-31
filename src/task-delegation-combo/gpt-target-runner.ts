import { getConfigDir } from "../config/paths";
import { acquireCrossProcessSlot } from "../agy-delegation/lock";
import { verifyPinnedWorkspaceAfterSpawn, type PinnedWorkspaceHandle } from "../agy-delegation/workspace";
import type { ResolvedAgyDelegationConfig } from "../agy-delegation/config";
import type { RunTaskDelegationComboOptions, RunTaskDelegationComboDeps } from "./runner";
import { runLocalCodexGptTask } from "./codex-task-executor";
import type { GptTargetQuotaDeps } from "./gpt-quota";
import { pickAvailableGptTargets } from "./gpt-target-selection";
import { emptyResultBase, isLocalGptExecutionError, wrapGptSuccess } from "./gpt-task-result";
import type { GptTaskExecutor, OcxTaskDelegationComboConfig, OcxTaskDelegationGptTarget, TaskDelegationComboRequest, TaskDelegationComboResult, TaskDelegationFallbackReason, TaskDelegationGptResult } from "./types";

function interpretInterruptedGptResult({ gptResult, gptSlot, request, options, startedAt, activeComboId, gptTarget }: {
  gptResult: Exclude<TaskDelegationGptResult, { status: "completed" }>; gptSlot: Extract<ReturnType<typeof acquireCrossProcessSlot>, { ok: true }>;
  request: TaskDelegationComboRequest; options: RunTaskDelegationComboOptions; startedAt: number; activeComboId: string;
  gptTarget: OcxTaskDelegationGptTarget;
}): TaskDelegationComboResult | undefined {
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
  return undefined;
}

function interpretGptResult({ gptResult, gptSlot, request, options, startedAt, activeComboId, gptTarget }: {
  gptResult: TaskDelegationGptResult; gptSlot: Extract<ReturnType<typeof acquireCrossProcessSlot>, { ok: true }>;
  request: TaskDelegationComboRequest; options: RunTaskDelegationComboOptions; startedAt: number; activeComboId: string;
  gptTarget: OcxTaskDelegationGptTarget;
}): TaskDelegationComboResult | undefined {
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
        const interrupted = interpretInterruptedGptResult({ gptResult, gptSlot, request, options, startedAt, activeComboId, gptTarget });
        if (interrupted) return interrupted;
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
  return undefined;
}

export async function runGptTargets({ request, options, deps, combo, activeComboId, startedAt, now, effectiveQuotaDeps, workspace, workspacePin, gptRequest, agyConfig, effectiveTimeoutMs, remainingTimeoutMs }: {
  request: TaskDelegationComboRequest; options: RunTaskDelegationComboOptions; deps: RunTaskDelegationComboDeps;
  combo: OcxTaskDelegationComboConfig; activeComboId: string; startedAt: number; now: () => number;
  effectiveQuotaDeps: GptTargetQuotaDeps; workspace: { workspacePath: string }; workspacePin: PinnedWorkspaceHandle;
  gptRequest: TaskDelegationComboRequest; agyConfig: ResolvedAgyDelegationConfig; effectiveTimeoutMs: number; remainingTimeoutMs: () => number | undefined;
}): Promise<TaskDelegationComboResult | TaskDelegationFallbackReason> {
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

        const outcome = interpretGptResult({ gptResult, gptSlot, request, options, startedAt, activeComboId, gptTarget });
        if (outcome) {
          if (gptResult.status === "failed" && gptResult.executionStarted === false && !isLocalGptExecutionError(gptResult) && gptResult.cleanupConfirmed !== false && !options.signal?.aborted) lastFailure = outcome;
          else return outcome;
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

    return fallbackReason;
}
