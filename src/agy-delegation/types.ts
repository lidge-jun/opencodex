import type { OcxUsage } from "../types/request";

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
}

export type AgyDelegationEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type AgyDelegationStatus =
  | "completed"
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
}

export interface AgyDelegationObservedEvidence {
  gitRepo: boolean;
  /** Workspace-relative paths whose git status changed or appeared during the run. */
  changedFiles: string[];
  changedFilesStatus: "observed" | "unavailable" | "truncated";
  /** Number of tool-call updates emitted by Antigravity inside its own execution loop. */
  toolCallsObserved: number;
  /** Number of `session/request_permission` requests refused by OpenCodex. */
  permissionRefusals: number;
  /** OpenCodex itself does not execute tests on behalf of the delegated agent. */
  verificationExecutedByOpenCodex: false;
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
  model?: string;
  cliVersion?: string;
}

export interface AgyDelegationTaskResult {
  status: AgyDelegationStatus;
  summary: string;
  /** Independently observed changed files when determinable (empty if unavailable). */
  changedFiles: string[];
  observed: AgyDelegationObservedEvidence;
  agentReported: AgyDelegationAgentReport;
  diagnostics: AgyDelegationDiagnostics;
  durationMs: number;
  usage?: OcxUsage;
}
