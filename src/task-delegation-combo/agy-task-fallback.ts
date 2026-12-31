import type { ResolvedAgyDelegationConfig } from "../agy-delegation/config";
import type { RunTaskDelegationComboOptions, RunTaskDelegationComboDeps } from "./runner";
import type { AgyDelegationSessionPool } from "./agy-session-pool";
import type { GptTargetQuotaDeps } from "./gpt-quota";
import { emptyResultBase } from "./gpt-task-result";
import { NoEligibleAgyModelsError, selectAgyTargetWithJev } from "./jev-selector";
import type { OcxTaskDelegationComboConfig, TaskDelegationComboRequest, TaskDelegationComboResult, TaskDelegationFallbackReason } from "./types";

export async function runAgyFallback({ request, options, deps, combo, activeComboId, startedAt, now, effectiveQuotaDeps, agyConfig, effectiveTimeoutMs, remainingTimeoutMs, fallbackReason, sessionPool, ownsPool }: {
  request: TaskDelegationComboRequest; options: RunTaskDelegationComboOptions; deps: RunTaskDelegationComboDeps;
  combo: OcxTaskDelegationComboConfig; activeComboId: string; startedAt: number; now: () => number;
  effectiveQuotaDeps: GptTargetQuotaDeps; agyConfig: ResolvedAgyDelegationConfig; effectiveTimeoutMs: number;
  remainingTimeoutMs: () => number | undefined; fallbackReason: TaskDelegationFallbackReason; sessionPool: AgyDelegationSessionPool; ownsPool: boolean;
}): Promise<TaskDelegationComboResult> {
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
}
