/**
 * Types for the separate task-level delegation combo (`config.taskDelegationCombos`).
 * Intentionally separate from turn-level model combos (`config.combos`).
 */
import type { JevDecision } from "../combos/jev";
import type { AgyDelegationStreamEvent } from "../agy-delegation/stream-events";
import type {
  AgyDelegationEffort,
  AgyDelegationExecutionMode,
  AgyDelegationTaskResult,
} from "../agy-delegation/types";

export interface OcxTaskDelegationGptTarget {
  /** Configured provider id (or Codex account namespace). Must not be an `agy-acp` provider. */
  provider: string;
  /** GPT-family model identifier (e.g. `gpt-6-luna`, `gpt-6.1-sol`). */
  model: string;
  /** Optional default reasoning effort for GPT task execution. */
  reasoningEffort?: AgyDelegationEffort;
}

export interface OcxTaskDelegationAgyTarget {
  /** Antigravity-served Gemini or Claude model identifier. */
  model: string;
  /** Optional reasoning effort ladder offered to JEV. Defaults to `["low", "medium", "high"]`. */
  reasoningEfforts?: AgyDelegationEffort[];
  /** Optional operator capability note forwarded to JEV. */
  modelProfile?: string;
  /** Optional operator-assigned relative cost tier for JEV. */
  costTier?: "low" | "medium" | "high";
}

export interface OcxTaskDelegationComboConfig {
  /** Preferred GPT-family targets tried when quota/usage has headroom. */
  gptTargets: OcxTaskDelegationGptTarget[];
  /** Antigravity (`agy-acp`) targets chosen by a 1-shot JEV call on fallback. */
  agyTargets: OcxTaskDelegationAgyTarget[];
  /** Treat GPT target as quota-exhausted at or above this used percentage (1..100, default 95). */
  gptQuotaExhaustedPercent?: number;
  /** Fall back to JEV + `agy-acp` when GPT errors (default true). Caller abort never falls back. */
  fallbackOnGptError?: boolean;
  /** Optional JEV decision provider row id (defaults to canonical TypeSafe `jev`). */
  decisionProvider?: string;
  /** Optional opencodex-routed model used as JEV decision backend. */
  decisionModel?: string;
  /** Bounded JEV decision timeout in ms (1,000..120,000). */
  decisionTimeoutMs?: number;
  /** Include loaded quota signals in JEV criteria (default true). */
  decisionQuotaSignals?: boolean;
  /** Trust operator `modelProfile` notes inside JEV instructions (default false). */
  decisionTrustModelProfiles?: boolean;
  /** Idle TTL for retained live `agy-acp` delegation sessions in ms (10,000..3,600,000; default 900,000). */
  sessionIdleTtlMs?: number;
}

export interface TaskDelegationComboRequest {
  /** Optional combo id from `config.taskDelegationCombos` (defaults to the first configured entry). */
  comboId?: string;
  /** Task prompt or concise follow-up instruction when `sessionId` is supplied. */
  task: string;
  /** Absolute path to an authorized workspace or worktree directory. */
  workspace: string;
  /** Existing Antigravity delegation session id to continue without re-calling GPT or JEV. */
  sessionId?: string;
  /** Optional constraints passed to the initial delegated task. */
  constraints?: string[];
  /** Optional acceptance criteria passed to the initial delegated task. */
  acceptanceCriteria?: string[];
  /** Optional bounded execution timeout override in ms. */
  timeoutMs?: number;
  /** Optional execution mode narrowing override. */
  mode?: AgyDelegationExecutionMode;
}

export type TaskDelegationFallbackReason =
  | "gpt_quota_exhausted"
  | "gpt_error"
  | "no_gpt_target";

export type TaskDelegationGptResult =
  | {
    status: "completed";
    summary: string;
    durationMs: number;
    changedFiles?: string[];
    executionStarted?: boolean;
  }
  | {
    status: "quota_exhausted";
    message: string;
    code?: string;
    durationMs: number;
    executionStarted?: boolean;
  }
  | {
    status: "failed";
    message: string;
    code?: string;
    localError?: boolean;
    durationMs: number;
    executionStarted?: boolean;
  }
  | {
    status: "timed_out";
    message: string;
    code?: string;
    durationMs: number;
    executionStarted?: boolean;
  }
  | {
    status: "cancelled";
    message: string;
    durationMs: number;
    executionStarted?: boolean;
  };

export type GptTaskExecutor = (params: {
  target: OcxTaskDelegationGptTarget;
  request: TaskDelegationComboRequest;
  /** Internal remaining deadline budget in ms; separated from public `request.timeoutMs`. */
  timeoutBudgetMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
}) => Promise<TaskDelegationGptResult>;

export interface TaskDelegationComboResult extends AgyDelegationTaskResult {
  backend: "gpt" | "agy-acp";
  comboId: string;
  selectedModel: string;
  selectedProvider: string;
  selectedEffort?: AgyDelegationEffort;
  fallbackReason?: TaskDelegationFallbackReason;
  jevInvoked: boolean;
  jevDecision?: JevDecision;
  sessionReused: boolean;
}
