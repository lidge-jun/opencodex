import type { OcxUsage } from "../types/request";
import type { GitDiffResult } from "./git-evidence";
import { classifyAgentReportedOutcome, extractAgentReport } from "./prompt";
import type {
  AgyDelegationCompletionSemantics,
  AgyDelegationDiagnostics,
  AgyDelegationExecutionMode,
  AgyDelegationStatus,
  AgyDelegationTaskResult,
} from "./types";

export interface SessionOutcome {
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
}

export function timeoutMessage(timeoutMs: number): string {
  return `The delegated task exceeded the ${timeoutMs} ms timeout.`;
}

function taskResult(params: {
  startedAt: number;
  status: AgyDelegationStatus;
  diagnostics: AgyDelegationDiagnostics;
  completion: AgyDelegationCompletionSemantics;
  report?: string;
  gitDiff?: GitDiffResult;
  outcome?: SessionOutcome;
}): AgyDelegationTaskResult {
  const { startedAt, status, diagnostics, completion, report = "", outcome } = params;
  const gitDiff: GitDiffResult = params.gitDiff ?? {
    gitRepo: false,
    changedFiles: [],
    changedFilesStatus: "unavailable",
    headChanged: false,
    snapshotTruncated: false,
  };
  return {
    status,
    summary: report || diagnostics.message,
    changedFiles: gitDiff.changedFiles,
    observed: {
      ...gitDiff,
      attribution: "workspace_delta_not_process_isolated",
      toolCallsObserved: outcome?.toolCallsObserved ?? 0,
      permissionRefusals: outcome?.permissionRefusals ?? 0,
      verificationExecutedByOpenCodex: false,
    },
    completion,
    agentReported: extractAgentReport(report),
    diagnostics,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(outcome?.usage ? { usage: outcome.usage } : {}),
  };
}

export function makeFailureResult(
  startedAt: number,
  status: AgyDelegationStatus,
  code: string,
  message: string,
  executionMode?: AgyDelegationExecutionMode,
  cleanupUnconfirmed = false,
): AgyDelegationTaskResult {
  return taskResult({
    startedAt,
    status,
    diagnostics: {
      code,
      message,
      outputTruncated: false,
      ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      ...(executionMode ? { executionMode } : {}),
    },
    completion: {
      protocolCompleted: false,
      agentReportedOutcome: classifyAgentReportedOutcome(""),
      permissionRefused: false,
      partialExecution: status === "partial",
      independentlyVerified: false,
    },
  });
}

function emptyGitDiff(): GitDiffResult {
  return {
    gitRepo: false,
    changedFiles: [],
    changedFilesStatus: "unavailable",
    headChanged: false,
    snapshotTruncated: false,
  };
}

export function makeDetailedFailureResult(
  startedAt: number,
  status: AgyDelegationStatus,
  code: string,
  message: string,
  extra?: {
    summary?: string;
    gitDiff?: GitDiffResult;
    toolCallsObserved?: number;
    permissionRefusals?: number;
    outputTruncated?: boolean;
    cleanupUnconfirmed?: boolean;
    executionMode?: AgyDelegationExecutionMode;
    model?: string;
    cliVersion?: string;
    usage?: OcxUsage;
    completion?: AgyDelegationCompletionSemantics;
  },
): AgyDelegationTaskResult {
  const gitDiff = extra?.gitDiff ?? emptyGitDiff();
  const summary = extra?.summary ?? message;
  const permissionRefusals = extra?.permissionRefusals ?? 0;
  return {
    status,
    summary,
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
    completion: extra?.completion ?? {
      protocolCompleted: false,
      agentReportedOutcome: classifyAgentReportedOutcome(extra?.summary ?? ""),
      permissionRefused: permissionRefusals > 0,
      partialExecution: status === "partial",
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(extra?.summary ?? ""),
    diagnostics: {
      code,
      message,
      outputTruncated: extra?.outputTruncated ?? false,
      ...(extra?.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      ...(permissionRefusals > 0 ? { retryable: false, doNotRetry: true } : {}),
      ...(extra?.executionMode ? { executionMode: extra.executionMode } : {}),
      ...(extra?.model ? { model: extra.model } : {}),
      ...(extra?.cliVersion ? { cliVersion: extra.cliVersion } : {}),
    },
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(extra?.usage ? { usage: extra.usage } : {}),
  };
}

export function classifySessionResult(params: {
  startedAt: number;
  outcome: SessionOutcome;
  gitDiff: GitDiffResult;
  effectiveMode: AgyDelegationExecutionMode;
  cliVersion: string;
  cleanupUnconfirmed?: boolean;
  cleanupErrorMessage?: string;
}): AgyDelegationTaskResult {
  const { startedAt, outcome, gitDiff, effectiveMode, cliVersion, cleanupUnconfirmed, cleanupErrorMessage } = params;
  const agentReportedOutcome = classifyAgentReportedOutcome(outcome.outputText);
  const permissionRefused = outcome.permissionRefusals > 0;
  const hasEdits = gitDiff.changedFiles.length > 0;
  const hasOutput = outcome.outputText.trim().length > 0;
  const hasPartialWork = hasEdits || hasOutput;

  let status: AgyDelegationStatus;
  let code = outcome.code;
  let message = outcome.message;
  let protocolCompleted = false;
  let partialExecution = false;

  if (outcome.kind === "acp_terminal") {
    protocolCompleted = outcome.stopReason === "end_turn" || outcome.stopReason === "max_tokens";
    if (permissionRefused) {
      const blockedWithoutProgress = (!hasOutput && !hasEdits) || (agentReportedOutcome === "reported_blocked" && !hasEdits);
      if (blockedWithoutProgress) {
        status = "permission_refused";
        code = "agy_permission_refused";
        message = "Antigravity requested interactive permission that was refused under headless delegation.";
      } else {
        status = "partial";
        code = "agy_partial_permission_refused";
        message = "Antigravity finished with partial output or edits after a permission request was refused.";
        partialExecution = true;
      }
    } else if (outcome.stopReason === "max_tokens") {
      status = "partial";
      code = "agy_max_tokens_truncated";
      message = "Antigravity reached its max_tokens limit before completing the task.";
      partialExecution = true;
    } else {
      status = "completed";
      code = "acp_end_turn";
      message = "Antigravity ACP turn ended (end_turn). Independent verification is still required.";
    }
  } else if (outcome.kind === "failed" && permissionRefused && (outcome.code === "agy_acp_cancelled" || outcome.code === "agy_permission_refused")) {
    status = hasPartialWork ? "partial" : "permission_refused";
    partialExecution = hasPartialWork;
  } else {
    status = outcome.kind;
  }

  if (cleanupUnconfirmed && cleanupErrorMessage) {
    message = `${message} (${cleanupErrorMessage})`;
  }

  return {
    status,
    summary: outcome.outputText || message,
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
      agentReportedOutcome,
      permissionRefused,
      partialExecution,
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(outcome.outputText),
    diagnostics: {
      code,
      message,
      outputTruncated: outcome.outputTruncated,
      ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      ...(permissionRefused ? { retryable: false, doNotRetry: true } : {}),
      executionMode: effectiveMode,
      ...(outcome.selectedModel ? { model: outcome.selectedModel } : {}),
      cliVersion,
    },
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
  };
}
