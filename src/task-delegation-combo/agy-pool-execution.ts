import { type AcpConfigOption } from "../adapters/agy-acp/options";
import { DEFAULT_DELEGATION_TIMEOUT_MS } from "../agy-delegation/config";
import { captureGitWorkspaceSnapshot } from "../agy-delegation/git-evidence";
import { buildDelegationInstruction, buildDelegationPrompt } from "../agy-delegation/prompt";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { validateAuthorizedWorkspace, verifyPinnedWorkspaceAfterSpawn } from "../agy-delegation/workspace";
import { failResult } from "./agy-session-failure";
import type { ReservedTurn } from "./agy-pool-admission";
import { type TurnOwnership, launchPoolChild } from "./agy-pool-launch";
import { type LivePoolChild, reapLiveChild } from "./agy-pool-state";
import { completePoolTurn } from "./agy-pool-completion";
import { drivePoolTurn } from "./agy-turn-driver";

async function runReservedTurn(ctx: ReservedTurn, owner: TurnOwnership) {
  const { request, options, existing, slot, turnSignal, deps, activeDeps, checkTurnGuards,
    configDir, platform, startedAt, effectiveMode, ws, mergedAllowed, retained, reusingSession,
    delegationSessionId, cleanupBlock, childLaunchFailure, concurrencyLimit, pool: { now } } = ctx;
  let initialBuffer = "";
  if (turnSignal.aborted) {
    return failResult(Math.max(0, now() - startedAt), "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before starting.", {
      sessionId: delegationSessionId,
      sessionReused: reusingSession,
      executionMode: effectiveMode,
    });
  }

  const baseTimeoutMs = request.timeoutMs ?? options.config.defaultTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS;
  const deadlineAt = startedAt + Math.min(baseTimeoutMs, options.budgetMs ?? baseTimeoutMs);
  const remainingBudget = () => Math.floor(deadlineAt - now());
  const timeoutMs = Math.max(1, remainingBudget());
  const beforeGit = await captureGitWorkspaceSnapshot(ws.workspacePath, deps.runGit, {
    timeoutMs,
    platform,
  });
  if (remainingBudget() <= 0) {
    return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget before prompting Antigravity.", { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode });
  }

  let mode: "new" | "live_followup" | "resume_followup";
  let acpSessionId: string | undefined;
  let cliVersion = existing?.cliVersion ?? "";
  const clientVersion = deps.clientVersion ?? existing?.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0";
  let initialState: AcpConfigOption[] = [];
  let initialNextId = 1;
  let live: LivePoolChild;

  if (existing?.workspaceIdentity && !await verifyPinnedWorkspaceAfterSpawn(ws.workspacePath, existing.workspaceIdentity)) {
    return failResult(Math.max(0, now() - startedAt), "invalid_request", "invalid_workspace", "Workspace target identity changed since the Antigravity session was created.", { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode });
  }

  if (existing?.live && existing.live.child.exitCode === null && existing.live.child.signalCode === null) {
    const retainedChild = existing.live;
    const revalidatedLive = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
      configDir,
      platform,
      fs: activeDeps.workspaceFs,
    });
    if (!revalidatedLive.ok || revalidatedLive.workspacePath !== ws.workspacePath) {
      return failResult(
        Math.max(0, now() - startedAt),
        "invalid_request",
        revalidatedLive.ok ? "invalid_workspace" : revalidatedLive.code,
        revalidatedLive.ok ? "Workspace target changed during follow-up validation." : revalidatedLive.message,
        { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode },
      );
    }
    if (existing.live !== retainedChild || retainedChild.child.exitCode !== null || retainedChild.child.signalCode !== null) {
      return failResult(Math.max(0, now() - startedAt), "busy", "workspace_busy",
        "The retained Antigravity child exited during workspace validation. Retry after cleanup.",
        { sessionId: delegationSessionId, sessionReused: true, executionMode: effectiveMode, retryable: true });
    }
    const followupBlock = cleanupBlock();
    if (followupBlock) return followupBlock;
    if (remainingBudget() <= 0) {
      return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget before prompting Antigravity.", { sessionId: delegationSessionId, sessionReused: reusingSession, executionMode: effectiveMode });
    }
    if (slot.markChildLaunched && !slot.markChildLaunched(concurrencyLimit)) return childLaunchFailure(delegationSessionId);
    live = retainedChild;
    owner.activeLive = live;
    owner.retainSlot = false;
    existing.live = undefined;
    initialBuffer = live.detachIdle();
    mode = "live_followup";
    acpSessionId = existing.acpSessionId;
    initialState = live.state;
    initialNextId = live.nextId;
  } else {
    if (retained) {
      return failResult(Math.max(0, now() - startedAt), "busy", "workspace_busy", "The retained Antigravity child has exited and is awaiting cleanup.", { executionMode: effectiveMode });
    }
    const launched = await launchPoolChild(ctx, owner, remainingBudget);
    if ("status" in launched) return launched;
    ({ live, cliVersion } = launched);
    mode = existing ? "resume_followup" : "new";
    acpSessionId = existing?.acpSessionId;
  }
  owner.spawnedChild = live;
  owner.activeLive = live;
  if (owner.earlyChildError) throw owner.earlyChildError;

  // Follow-up turns send ONLY the concise new instruction — never host history or systemPrompt.append.
  const promptText = reusingSession
    ? buildDelegationInstruction(request)
    : buildDelegationPrompt(request, ws.workspaceName);

  const turn = drivePoolTurn({
    child: live.child,
    mode,
    acpSessionId,
    initialState,
    initialNextId,
    workspacePath: ws.workspacePath,
    workspaceName: ws.workspaceName,
    promptText,
    effectiveMode,
    requestedModel: existing ? existing.model : request.model,
    requestedEffort: existing ? existing.reasoningEffort : request.reasoningEffort,
    cliVersion,
    clientVersion,
    remainingBudget,
    suppressFalseRestartNotice: mode === "resume_followup" && Boolean(existing?.reclaimedIdle),
    signal: turnSignal,
    onProgress: options.onProgress,
    onEvent: options.onEvent,
    beforePrompt: selected => {
      owner.promptGuardRefusal = checkTurnGuards(selected);
      if (owner.promptGuardRefusal) throw new Error(owner.promptGuardRefusal.message);
      options.beforePrompt?.(selected);
    },
    onSpawnNoProcess: () => { owner.spawnFailed = true; },
    initialBuffer,
  });

  owner.detachEarlyChild?.();
  owner.detachEarlyChild = undefined;
  const outcome = await turn;
  return { outcome, live, cliVersion, clientVersion, beforeGit };
}

export async function executePoolTurn(ctx: ReservedTurn): Promise<AgyDelegationTaskResult> {
  const { existing, deps, platform, slot, ws, delegationSessionId, activeTurn, guardAttemptId,
    effectiveMode, reusingSession, startedAt, pool: { now, sessions, recordUnconfirmedWorkspace, guards,
      clearIdleTimer, scheduleIdleReclaim, activeTurns } } = ctx;
  const owner: TurnOwnership = {
    activeLive: existing?.live, retainSlot: ctx.retained !== undefined, spawnFailed: false, retentionReserved: false,
  };
  let releaseSucceeded = true;
  let taskResult: AgyDelegationTaskResult;
  try {
    const turn = await runReservedTurn(ctx, owner);
    taskResult = "status" in turn ? turn : await completePoolTurn(ctx, owner, turn);
  } catch (error) {
    let cleanupUnconfirmed = false;
    if (owner.spawnedChild && owner.spawnFailed) await owner.spawnedChild.tempWorkspace.remove().catch(() => {});
    const childToReap = owner.spawnedChild ?? owner.activeLive;
    if (childToReap && !owner.spawnFailed) {
      const confirmed = await reapLiveChild(childToReap, existing?.deps ?? deps, platform, true).catch(() => false);
      if (!confirmed) {
        cleanupUnconfirmed = true;
        slot.markCleanupUnconfirmed?.();
        if (deps.limiter) recordUnconfirmedWorkspace(ws.workspacePath, platform);
      }
      owner.retainSlot = false;
    }
    if (existing) {
      existing.inFlight = false;
      sessions.delete(delegationSessionId);
    } else if (childToReap && sessions.get(delegationSessionId)?.live === childToReap) { clearIdleTimer(sessions.get(delegationSessionId)!); sessions.delete(delegationSessionId); }
    guards.recordFailure(now(), guardAttemptId);
    taskResult = failResult(
      Math.max(0, now() - startedAt),
      "failed",
      "agy_session_error",
      error instanceof Error ? error.message : String(error),
      {
        sessionReused: reusingSession,
        executionMode: effectiveMode,
        ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      },
    );
  } finally {
    owner.detachEarlyChild?.();
    await owner.pinnedWorkspaceHandle?.close().catch(() => { /* ignore */ });
    const completedEntry = sessions.get(delegationSessionId);
    if (completedEntry?.activeTurn === activeTurn) {
      completedEntry.inFlight = false;
      completedEntry.activeTurn = undefined;
      if (completedEntry.live) scheduleIdleReclaim(completedEntry);
    }
    if (owner.retentionReserved) ctx.pool.releaseReservation();
    if (!owner.retainSlot) releaseSucceeded = slot.release();
    activeTurns.delete(activeTurn);
    activeTurn.finish();
  }
  if (!releaseSucceeded && !taskResult.diagnostics.cleanupUnconfirmed) {
    return {
      ...taskResult,
      diagnostics: {
        ...taskResult.diagnostics,
        lockReleaseFailed: true,
      },
    };
  }
  return taskResult;
}
