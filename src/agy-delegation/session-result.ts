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

export function classifySessionResult(params: {
  startedAt: number;
  outcome: SessionOutcome;
  gitDiff: GitDiffResult;
  effectiveMode: AgyDelegationExecutionMode;
  cliVersion: string;
  cleanupFailure?: { message: string };
}): AgyDelegationTaskResult {
  const { startedAt, outcome, gitDiff, effectiveMode, cliVersion, cleanupFailure } = params;
  const agentReportedOutcome = classifyAgentReportedOutcome(outcome.outputText);
  const permissionRefused = outcome.permissionRefusals > 0;
  const hasEdits = gitDiff.changedFiles.length > 0;
  const hasOutput = outcome.outputText.trim().length > 0;
  const failedAfterEndTurn = !!cleanupFailure && outcome.kind === "acp_terminal" && outcome.stopReason === "end_turn";

  let status: AgyDelegationStatus;
  let code = outcome.code;
  let message = outcome.message;
  const protocolCompleted = outcome.kind === "acp_terminal" && (outcome.stopReason === "end_turn" || outcome.stopReason === "max_tokens");

  if (failedAfterEndTurn) {
    status = "failed";
    code = "agy_cleanup_unconfirmed";
    message = cleanupFailure.message;
  } else if (outcome.kind === "acp_terminal") {
    if (permissionRefused) {
      const blockedWithoutProgress = !hasEdits && (!hasOutput || agentReportedOutcome === "reported_blocked");
      if (blockedWithoutProgress) {
        status = "permission_refused";
        code = "agy_permission_refused";
        message = "Antigravity requested interactive permission that was refused under headless delegation.";
      } else {
        status = "partial";
        code = "agy_partial_permission_refused";
        message = "Antigravity finished with partial output or edits after a permission request was refused.";
      }
    } else if (outcome.stopReason === "max_tokens") {
      status = "partial";
      code = "agy_max_tokens_truncated";
      message = "Antigravity reached its max_tokens limit before completing the task.";
    } else {
      status = "completed";
      code = "acp_end_turn";
      message = "Antigravity ACP turn ended (end_turn). Independent verification is still required.";
    }
  } else if (outcome.kind === "failed" && permissionRefused && (outcome.code === "agy_acp_cancelled" || outcome.code === "agy_permission_refused")) {
    status = hasEdits || hasOutput ? "partial" : "permission_refused";
  } else {
    status = outcome.kind;
  }

  if (!failedAfterEndTurn && cleanupFailure?.message) message = `${message} (${cleanupFailure.message})`;
  return taskResult({
    startedAt,
    status,
    outcome,
    gitDiff,
    report: failedAfterEndTurn ? outcome.outputText || message : outcome.outputText,
    diagnostics: {
      code,
      message,
      outputTruncated: outcome.outputTruncated,
      ...(cleanupFailure ? { cleanupUnconfirmed: true } : {}),
      ...(!failedAfterEndTurn || effectiveMode ? { executionMode: effectiveMode } : {}),
      ...(outcome.selectedModel ? { model: outcome.selectedModel } : {}),
      ...(!failedAfterEndTurn || cliVersion ? { cliVersion } : {}),
    },
    completion: {
      protocolCompleted,
      ...(outcome.stopReason ? { stopReason: outcome.stopReason } : {}),
      agentReportedOutcome,
      permissionRefused,
      partialExecution: status === "partial",
      independentlyVerified: false,
    },
  });
}
