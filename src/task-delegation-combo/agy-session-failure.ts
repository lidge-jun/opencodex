import type { GitDiffResult } from "../agy-delegation/git-evidence";
import { extractAgentReport } from "../agy-delegation/prompt";
import type { AgyDelegationExecutionMode, AgyDelegationStatus, AgyDelegationTaskResult } from "../agy-delegation/types";
import type { OcxUsage } from "../types/request";

export function failResult(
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
