import { extractAgentReport } from "../agy-delegation/prompt";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import type { OcxTaskDelegationGptTarget, TaskDelegationComboResult, TaskDelegationGptResult } from "./types";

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

export function isLocalGptExecutionError(
  result: Extract<TaskDelegationGptResult, { status: "failed" }>,
): boolean {
  if (result.localError === true) return true;
  if (result.code && LOCAL_GPT_ERROR_CODES.has(result.code)) return true;
  return false;
}

export function emptyResultBase(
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

export function wrapGptSuccess(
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
