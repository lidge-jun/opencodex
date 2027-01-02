import { randomUUID } from "node:crypto";
import { isExecutionModeAllowed } from "../agy-delegation/config";
import { validateTaskRequest } from "../agy-delegation/prompt";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import { acquireCrossProcessSlot } from "../agy-delegation/lock";
import { type AgyDelegationDeps } from "../agy-delegation/runner";
import type { AgyDelegationExecutionMode, AgyDelegationTaskRequest, AgyDelegationTaskResult } from "../agy-delegation/types";
import { validateAuthorizedWorkspace } from "../agy-delegation/workspace";
import { getConfigDir } from "../config/paths";
import { failResult } from "./agy-session-failure";
import { isRecursiveAgyDelegation } from "./agy-guards";
import {
  type AgySessionTurnOptions, type AgySessionTurnRequest, type PoolSessionEntry,
  pendingIdleReaps, POOL_MAX_CONCURRENT_PROMPTS,
} from "./agy-pool-state";
import type { WorkspaceValidationResult } from "../agy-delegation/workspace";
import type { PoolRuntime } from "./agy-session-pool";
import { executePoolTurn } from "./agy-pool-execution";

interface SessionContext {
  pool: PoolRuntime;
  rawRequest: AgySessionTurnRequest;
  options: AgySessionTurnOptions;
  deps: AgyDelegationDeps;
  startedAt: number;
  platform: NodeJS.Platform;
  configDir: string;
  existing?: PoolSessionEntry;
  request: AgyDelegationTaskRequest;
  ws: Extract<WorkspaceValidationResult, { ok: true }>;
  mergedAllowed: string[];
  effectiveMode: AgyDelegationExecutionMode;
}

function checkExistingSession(ctx: SessionContext) {
  const { existing, configDir, platform, ws, request, startedAt, effectiveMode, pool: { now } } = ctx;
  if (existing) {
    if (existing.configDir !== configDir || existing.platform !== platform) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_session_host_mismatch", "The retained Antigravity session belongs to a different host lock context.", { sessionId: existing.delegationSessionId, retryable: false, doNotRetry: true });
    }
    if (existing.workspacePath !== ws.workspacePath) {
      return failResult(
        Math.max(0, now() - startedAt),
        "invalid_request",
        "workspace_mismatch",
        "Follow-up task workspace does not match the existing Antigravity delegation session.",
        { sessionId: existing.delegationSessionId, executionMode: effectiveMode },
      );
    }
    if (request.model !== undefined && request.model !== existing.requestedModel && request.model !== existing.model) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_session_model_mismatch", "The requested model does not match the retained Antigravity session.", { sessionId: existing.delegationSessionId, retryable: false, doNotRetry: true });
    }
    if (!isAgyOrchestratorModel(existing.model) && request.reasoningEffort !== undefined && request.reasoningEffort !== existing.reasoningEffort) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_session_effort_mismatch", "The requested reasoning effort does not match the retained Antigravity session.", { sessionId: existing.delegationSessionId, retryable: false, doNotRetry: true });
    }
    if (existing.inFlight) {
      return failResult(
        Math.max(0, now() - startedAt),
        "busy",
        "session_busy",
        "Another turn is already running on this Antigravity delegation session.",
        { sessionId: existing.delegationSessionId, executionMode: effectiveMode },
      );
    }
  }
}

function reserveTurn(ctx: SessionContext, idleReclaimBlocked: boolean) {
  const { existing, configDir, platform, ws, request, startedAt, effectiveMode, options, deps, rawRequest } = ctx;
  const { sessions, now, guards, activeTurns, clearIdleTimer, isWorkspaceUnconfirmed, overlapsWorkspace } = ctx.pool;
  const reusingSession = Boolean(existing);
  if (ctx.pool.shuttingDown) {
    return failResult(Math.max(0, now() - startedAt), "busy", "agy_pool_shutting_down", "Antigravity task delegation is shutting down.");
  }
  if (existing && sessions.get(existing.delegationSessionId) !== existing) {
    return failResult(Math.max(0, now() - startedAt), "invalid_request", "session_not_found", "The requested Antigravity delegation session is no longer available.", { retryable: false, doNotRetry: true });
  }
  if (existing?.inFlight || existing?.closeRequested) {
    return failResult(Math.max(0, now() - startedAt), "busy", "session_busy", "Another turn is already running on this Antigravity delegation session.", { sessionId: existing.delegationSessionId, executionMode: effectiveMode });
  }

  // Cleanup can also start during async launch or follow-up validation.
  const cleanupBlock = (): AgyDelegationTaskResult | undefined => {
    if (isWorkspaceUnconfirmed(ws.workspacePath, platform)) {
      return failResult(
        Math.max(0, now() - startedAt),
        "busy",
        "workspace_busy",
        "Antigravity child process-tree cleanup was not confirmed for this workspace; overlapping tasks remain blocked until cleared by a human.",
        { executionMode: effectiveMode, cleanupUnconfirmed: true, retryable: false },
      );
    }
    for (const held of pendingIdleReaps.keys()) {
      if (overlapsWorkspace(ws.workspacePath, held.workspacePath, platform)) {
        return failResult(
          Math.max(0, now() - startedAt),
          "busy",
          "workspace_busy",
          "Antigravity child process-tree cleanup is still in progress for this workspace.",
          { executionMode: effectiveMode, retryable: true },
        );
      }
    }
    if (idleReclaimBlocked) return failResult(Math.max(0, now() - startedAt), "busy", "workspace_busy", "An overlapping Antigravity session is still active or being cleaned up.", { executionMode: effectiveMode });
  };
  const blocked = cleanupBlock();
  if (blocked) return blocked;

  const checkTurnGuards = (effectiveModel = existing?.model ?? request.model) => {
    const ts = now();
    const admission = guards.checkAdmission(ts);
    if (!admission.allowed) {
      const { status, code, message, retryable, doNotRetry, retryAfterMs } = admission;
      return { status, code, message, details: { retryable, doNotRetry, retryAfterMs } };
    }
    if (effectiveModel && guards.isModelExcluded(effectiveModel, ts)) {
      return {
        status: "invalid_request" as const, code: "agy_model_temporarily_excluded",
        message: `Model "${effectiveModel}" is temporarily excluded after being reported unavailable by Antigravity CLI.`,
        details: { model: effectiveModel, retryable: false },
      };
    }
  };
  const refusal = checkTurnGuards();
  if (refusal) return failResult(Math.max(0, now() - startedAt), refusal.status, refusal.code, refusal.message,
    { executionMode: effectiveMode, ...refusal.details });

  const concurrencyLimit = options.config.maxConcurrentTasks ?? POOL_MAX_CONCURRENT_PROMPTS;
  if (activeTurns.size >= concurrencyLimit) {
    return failResult(
      Math.max(0, now() - startedAt),
      "busy",
      "delegation_busy",
      `Antigravity session pool allows at most ${concurrencyLimit} concurrent prompts at a time.`,
      { executionMode: effectiveMode },
    );
  }

  const retained = existing?.live?.slot;
  const slot = retained ?? (deps.limiter
    ? deps.limiter.tryAcquire(concurrencyLimit, ws.workspacePath, platform)
    : acquireCrossProcessSlot(configDir, concurrencyLimit, ws.workspacePath, platform, deps.lockHooks));
  if (!slot.ok) {
    if (slot.reason === "lock_unavailable") {
      return failResult(
        Math.max(0, now() - startedAt),
        "unavailable",
        "delegation_lock_unavailable",
        "Could not acquire the shared Antigravity delegation lock; refusing to admit overlapping work.",
        { executionMode: effectiveMode },
      );
    }
    return failResult(
      Math.max(0, now() - startedAt),
      "busy",
      slot.reason === "workspace_busy" ? "workspace_busy" : "delegation_busy",
      `Antigravity task delegation concurrency limit (${concurrencyLimit}) or workspace lock reached.`,
      { executionMode: effectiveMode, ...(slot.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}) },
    );
  }
  const childLaunchFailure = (sessionId?: string): AgyDelegationTaskResult => {
    const concurrencyLimited = slot.getLaunchFailureReason?.() === "concurrency_limit";
    return failResult(Math.max(0, now() - startedAt), concurrencyLimited ? "busy" : "unavailable", concurrencyLimited ? "delegation_busy" : "delegation_lock_unavailable", concurrencyLimited ? `Antigravity task delegation concurrency limit (${concurrencyLimit}) reached.` : "Could not persist child-launch state in the shared Antigravity delegation lock.", { executionMode: effectiveMode, ...(sessionId ? { sessionId, sessionReused: reusingSession } : {}) });
  };

  const guardAttemptId = guards.beginAttempt();
  const turnController = new AbortController();
  const turnSignal = options.signal
    ? AbortSignal.any([options.signal, turnController.signal])
    : turnController.signal;
  let finishTurn!: () => void;
  const activeTurn = {
    controller: turnController,
    done: new Promise<void>(resolve => { finishTurn = resolve; }),
    finish: () => finishTurn(),
  };
  activeTurns.add(activeTurn);
  const delegationSessionId = existing?.delegationSessionId ?? (rawRequest.sessionId?.trim() || `agy-sess-${randomUUID()}`);
  if (existing) {
    existing.inFlight = true;
    existing.activeTurn = activeTurn;
    clearIdleTimer(existing);
  }
  return {
    ...ctx, retained, slot, turnSignal, guardAttemptId, delegationSessionId, activeTurn, reusingSession,
    concurrencyLimit, childLaunchFailure, cleanupBlock, checkTurnGuards, activeDeps: existing?.deps ?? deps,
  };
}

export type ReservedTurn = Exclude<ReturnType<typeof reserveTurn>, AgyDelegationTaskResult>;

export async function runPoolTurn(
  pool: PoolRuntime,
  rawRequest: AgySessionTurnRequest,
  options: AgySessionTurnOptions,
  deps: AgyDelegationDeps = {},
): Promise<AgyDelegationTaskResult> {
  const { now, sessions, reclaimIdleOverlapping } = pool;
  const startedAt = now();
  const platform = deps.platform ?? process.platform;
  const configDir = options.configDir ?? getConfigDir();

  if (pool.shuttingDown) {
    return failResult(Math.max(0, now() - startedAt), "busy", "agy_pool_shutting_down", "Antigravity task delegation is shutting down.");
  }
  if (!options.config.enabled) {
    return failResult(
      Math.max(0, now() - startedAt),
      "invalid_request",
      "delegation_disabled",
      "Antigravity task delegation is disabled. Enable it explicitly with `ocx agy-task enable --workspace <path>`.",
    );
  }
  if (isRecursiveAgyDelegation(deps.env)) {
    return failResult(
      Math.max(0, now() - startedAt),
      "invalid_request",
      "agy_recursive_delegation_blocked",
      "Recursive Antigravity task delegation is blocked.",
      { retryable: false, doNotRetry: true },
    );
  }

  const validated = validateTaskRequest(rawRequest);
  if (!validated.ok) {
    return failResult(Math.max(0, now() - startedAt), "invalid_request", "invalid_task_request", validated.message);
  }
  const request = validated.request;
  if (options.budgetMs !== undefined && options.budgetMs <= 0) {
    return failResult(
      Math.max(0, now() - startedAt),
      "timed_out",
      "agy_delegation_timeout",
      "The delegated task exceeded its timeout budget before starting Antigravity.",
    );
  }
  const mergedAllowed = [...options.config.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])];
  const ws = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
    configDir,
    platform,
    fs: deps.workspaceFs,
  });
  if (pool.shuttingDown) {
    return failResult(Math.max(0, now() - startedAt), "busy", "agy_pool_shutting_down", "Antigravity task delegation is shutting down.");
  }
  const existing = rawRequest.sessionId ? sessions.get(rawRequest.sessionId) : undefined;
  const effectiveMode = request.mode ?? existing?.executionMode ?? options.config.executionMode;
  if (!isExecutionModeAllowed(effectiveMode, options.config.executionMode)) {
    return failResult(
      Math.max(0, now() - startedAt),
      "invalid_request",
      "mode_not_authorized",
      `Requested mode "${effectiveMode}" exceeds the configured executionMode ceiling ("${options.config.executionMode}").`,
      { executionMode: effectiveMode },
    );
  }
  if (!ws.ok) {
    return failResult(Math.max(0, now() - startedAt), "invalid_request", ws.code, ws.message, { executionMode: effectiveMode });
  }

  if (rawRequest.sessionId && !existing) {
    return failResult(Math.max(0, now() - startedAt), "invalid_request", "session_not_found", "The requested Antigravity delegation session is no longer available.", { retryable: false, doNotRetry: true });
  }
  const ctx = {
    pool, rawRequest, options, deps, startedAt, platform, configDir, request, ws, mergedAllowed, existing, effectiveMode,
  };
  const mismatch = checkExistingSession(ctx);
  if (mismatch) return mismatch;
  const idleReclaimBlocked = !existing?.live && !await reclaimIdleOverlapping(ws.workspacePath, platform);
  const turn = reserveTurn(ctx, idleReclaimBlocked);
  if ("status" in turn) return turn;
  return executePoolTurn(turn);
}
