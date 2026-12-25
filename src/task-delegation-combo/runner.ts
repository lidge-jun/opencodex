/**
 * Orchestrator for the separate task-level delegation combo (`config.taskDelegationCombos`).
 *
 * Execution flow:
 * 1. Existing `agy-acp` session follow-up -> reuse session directly (NO GPT check, NO JEV call, NO history replay).
 * 2. New task -> check GPT quota headroom; if available, execute on GPT target first.
 * 3. On GPT quota exhaustion or error -> invoke JEV ONCE at task entry to pick model + reasoning_effort,
 *    then hand off the whole task to unmodified `agy acp --sandbox` via the session pool.
 */
import type { OcxConfig } from "../types";
import type { JevDecision } from "../combos/jev";
import type { ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import { isRateLimitOrQuotaFailureMessage } from "../lib/errors";
import { resolveAgyDelegationConfig, type ResolvedAgyDelegationConfig } from "../agy-delegation/config";
import type { AgyDelegationDeps } from "../agy-delegation/runner";
import type { AgyDelegationStreamEvent } from "../agy-delegation/stream-events";
import { extractAgentReport } from "../agy-delegation/prompt";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { createAgyDelegationSessionPool, type AgyDelegationSessionPool } from "./agy-session-pool";
import { resolveTaskDelegationCombosConfig } from "./config";
import { pickAvailableGptTarget, type GptTargetQuotaDeps } from "./gpt-quota";
import { selectAgyTargetWithJev } from "./jev-selector";
import type {
  GptTaskExecutor,
  OcxTaskDelegationComboConfig,
  OcxTaskDelegationGptTarget,
  TaskDelegationComboRequest,
  TaskDelegationComboResult,
  TaskDelegationFallbackReason,
  TaskDelegationGptResult,
} from "./types";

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
  extra?: { summary?: string; changedFiles?: string[]; durationMs?: number },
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
      message: error instanceof Error ? error.message : String(error),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const onAbort = (): void => {
    try { proc.kill(); } catch { /* ignore */ }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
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
    return {
      status: "failed",
      code: `codex_exec_exit_${exitCode}`,
      message: combined.slice(0, 400) || `codex exec failed with exit code ${exitCode}.`,
      durationMs,
    };
  } finally {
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
  const startedAt = Date.now();
  const comboId = request.comboId ?? options.comboId;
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
  const now = deps.now ?? Date.now;

  try {
    // Step 1: Follow-up instructions inside an existing agy-acp session bypass GPT & JEV completely.
    if (request.sessionId && sessionPool.hasSession(request.sessionId)) {
      const followupResult = await sessionPool.runTurn(
        {
          task: request.task,
          workspace: request.workspace,
          sessionId: request.sessionId,
          timeoutMs: request.timeoutMs,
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

    // Step 2: Check GPT quota headroom and prefer GPT when available.
    const quotaPick = pickAvailableGptTarget(options.config, combo, now(), deps.quotaDeps);
    let fallbackReason: TaskDelegationFallbackReason = "gpt_quota_exhausted";

    if (quotaPick.selected) {
      const gptTarget = quotaPick.selected;
      const runGpt = deps.runGptTask ?? runLocalCodexGptTask;
      const gptResult = await runGpt({
        target: gptTarget,
        request,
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
      fallbackReason = gptResult.status === "quota_exhausted" ? "gpt_quota_exhausted" : "gpt_error";
    } else {
      const anyQuota = quotaPick.evaluations.some(
        ev => ev.reason === "quota_exhausted" || ev.reason === "quota_threshold_reached",
      );
      fallbackReason = anyQuota ? "gpt_quota_exhausted" : "no_gpt_target";
    }

    // Step 3: Call JEV once at task entry to pick model + reasoningEffort, then delegate to agy-acp.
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

    let chosen: Awaited<ReturnType<typeof selectAgyTargetWithJev>>;
    try {
      chosen = await selectAgyTargetWithJev({
        config: options.config,
        combo,
        request,
        signal: options.signal,
        resolveDecision: deps.resolveJevDecision,
        now,
      });
    } catch {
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
        timeoutMs: request.timeoutMs,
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
