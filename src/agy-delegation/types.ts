import type { OcxUsage } from "../types/request";

export type AgyDelegationExecutionMode = "default" | "plan" | "accept-edits" | "auto";

/**
 * Persisted configuration for opt-in local Antigravity task delegation (`config.agyDelegation`).
 * Separate from the `antigravity-acp` model provider and disabled by default.
 */
export interface OcxAgyDelegationConfig {
  /** Opt-in toggle for explicit Antigravity task delegation. Defaults to false. */
  enabled?: boolean;
  /** Optional absolute path to the official Antigravity CLI executable (`agy` / `agy.exe`). */
  binaryPath?: string;
  /**
   * Explicit allowlist of canonical local directories (workspaces or worktrees) that may be
   * delegated to Antigravity. Empty or absent means no workspace is authorized.
   */
  allowedWorkspaces?: string[];
  /** Default bounded execution timeout in milliseconds (5,000 - 1,800,000; default 300,000). */
  defaultTimeoutMs?: number;
  /** Maximum concurrent delegated Antigravity tasks (1 - 4; default 2). */
  maxConcurrentTasks?: number;
  /**
   * Maximum native Antigravity ACP execution mode authorized by the human operator.
   * Defaults to `"default"` (prompts for edits/commands, which OpenCodex refuses).
   */
  executionMode?: AgyDelegationExecutionMode;
}

export type AgyDelegationEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type AgyDelegationStatus =
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "permission_refused"
  | "unavailable"
  | "login_required"
  | "quota_exhausted"
  | "invalid_request"
  | "busy";

export interface AgyDelegationTaskRequest {
  /** Complete development task description for the independent Antigravity agent. */
  task: string;
  /** Absolute path to an authorized workspace or worktree directory. */
  workspace: string;
  /** Optional explicit constraints the delegated agent must respect. */
  constraints?: string[];
  /** Optional explicit acceptance criteria the delegated agent should satisfy and verify. */
  acceptanceCriteria?: string[];
  /** Optional supported Antigravity model identifier. */
  model?: string;
  /** Optional reasoning effort mapped to Antigravity CLI thinking level. */
  reasoningEffort?: AgyDelegationEffort;
  /** Optional execution timeout override in milliseconds. */
  timeoutMs?: number;
  /** Optional execution mode narrowing override (cannot exceed configured `executionMode`). */
  mode?: AgyDelegationExecutionMode;
}

export interface AgyDelegationObservedEvidence {
  gitRepo: boolean;
  /** Workspace-relative paths whose git status, staged blob, worktree digest, or commit changed during the run. */
  changedFiles: string[];
  changedFilesStatus: "observed" | "unavailable" | "truncated";
  /** True when HEAD moved (e.g. a commit was created) during the delegated run. */
  headChanged: boolean;
  /** True when the workspace had more dirty/untracked entries than the bounded snapshot cap. */
  snapshotTruncated: boolean;
  /** Clarifies that observed workspace deltas are not process-isolated from concurrent external edits. */
  attribution: "workspace_delta_not_process_isolated";
  /** Number of tool-call updates emitted by Antigravity inside its own execution loop. */
  toolCallsObserved: number;
  /** Number of `session/request_permission` requests refused by OpenCodex. */
  permissionRefusals: number;
  /** OpenCodex itself does not execute tests on behalf of the delegated agent. */
  verificationExecutedByOpenCodex: false;
}

export interface AgyDelegationCompletionSemantics {
  /** True when ACP finished with `end_turn` or `max_tokens`. */
  protocolCompleted: boolean;
  stopReason?: string;
  /** Conservative classification of the agent's own text report (never treated as verified truth). */
  agentReportedOutcome: "claimed_complete" | "reported_blocked" | "unknown";
  /** True when at least one `session/request_permission` request was refused during the run. */
  permissionRefused: boolean;
  /** True when execution stopped with partial work (e.g. permission refusal with output/edits, or `max_tokens`). */
  partialExecution: boolean;
  /** Always false: Codex or the operator must independently verify edits and tests. */
  independentlyVerified: false;
}

export interface AgyDelegationAgentReport {
  summary: string;
  changedFiles: string[];
  verificationClaims: string[];
}

export interface AgyDelegationDiagnostics {
  code: string;
  message: string;
  outputTruncated: boolean;
  cleanupUnconfirmed?: boolean;
  lockReleaseFailed?: boolean;
  localError?: boolean;
  retryable?: boolean;
  doNotRetry?: boolean;
  retryAfterMs?: number;
  executionMode?: AgyDelegationExecutionMode;
  model?: string;
  cliVersion?: string;
}

export interface AgyDelegationTaskResult {
  status: AgyDelegationStatus;
  summary: string;
  /** Retained Antigravity delegation session identifier when session reuse is enabled. */
  sessionId?: string;
  /** True when this result reused an existing Antigravity delegation session. */
  sessionReused?: boolean;
  /** Independently observed changed files when determinable (empty if unavailable). */
  changedFiles: string[];
  observed: AgyDelegationObservedEvidence;
  completion: AgyDelegationCompletionSemantics;
  agentReported: AgyDelegationAgentReport;
  diagnostics: AgyDelegationDiagnostics;
  durationMs: number;
  usage?: OcxUsage;
}
