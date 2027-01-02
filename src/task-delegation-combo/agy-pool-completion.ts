import { captureGitWorkspaceSnapshot, diffGitWorkspaceSnapshots } from "../agy-delegation/git-evidence";
import { classifyAgentReportedOutcome, extractAgentReport } from "../agy-delegation/prompt";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import type { AgyDelegationStatus, AgyDelegationTaskResult } from "../agy-delegation/types";
import type { ReservedTurn } from "./agy-pool-admission";
import type { TurnOwnership } from "./agy-pool-launch";
import { type PoolTurnOutcome, type LivePoolChild, type PoolSessionEntry, attachIdleDrain, reapLiveChild } from "./agy-pool-state";
import type { GitWorkspaceSnapshot, GitDiffResult } from "../agy-delegation/git-evidence";

interface CompletedTurn {
  live: LivePoolChild;
  outcome: PoolTurnOutcome;
  cliVersion: string;
  clientVersion: string;
  beforeGit: GitWorkspaceSnapshot | null;
}

function canPreserve(existing: PoolSessionEntry | undefined, outcome: PoolTurnOutcome, live: LivePoolChild) {
  // A refusal before session/prompt leaves the existing conversation untouched.
  return Boolean(
    existing
    && outcome.code === "agy_send_admission_refused"
    && outcome.acpSessionId
    && live.child.exitCode === null
    && live.child.signalCode === null
    && live.child.stdin
    && !live.child.stdin.destroyed
    && !live.child.stdin.writableEnded
    && !live.stdinWriteFailed
    && live.child.stdout
    && !live.child.stdout.destroyed
    && !live.child.stdout.readableEnded,
  );
}

async function settleSession(ctx: ReservedTurn, owner: TurnOwnership, turn: CompletedTurn) {
  const { live, outcome, cliVersion, clientVersion } = turn;
  const { rawRequest, existing, delegationSessionId, effectiveMode, request, activeDeps, platform, deps,
    ws, configDir, slot, options, activeTurn, pool: { defaultIdleTtlMs, evictIfFull, sessions, recordUnconfirmedWorkspace, reapIdleChild } } = ctx;
  const canPreserveRejectedFollowup = canPreserve(existing, outcome, live);
  const wantsKeepSession = canPreserveRejectedFollowup ||
    (rawRequest.keepSession !== false && outcome.canKeepLive && !live.stdinWriteFailed && Boolean(outcome.acpSessionId));
  const slotIdle = !wantsKeepSession || !slot.markChildIdle || slot.markChildIdle();
  const preserveRejectedFollowup = canPreserveRejectedFollowup && slotIdle;
  let keepSession = wantsKeepSession && slotIdle && !existing?.closeRequested;
  let cleanupUnconfirmed = false;
  if (keepSession && !existing) {
    owner.retentionReserved = await evictIfFull();
    keepSession = owner.retentionReserved;
  }
  if (keepSession && outcome.acpSessionId) {
    live.state = outcome.state;
    live.nextId = outcome.nextId;
    const entry: PoolSessionEntry = existing ?? {
      delegationSessionId,
      acpSessionId: outcome.acpSessionId,
      workspacePath: ws.workspacePath,
      ...(owner.pinnedWorkspaceHandle ? { workspaceIdentity: owner.pinnedWorkspaceHandle.identity } : {}),
      workspaceName: ws.workspaceName,
      executionMode: effectiveMode,
      model: outcome.selectedModel ?? request.model,
      requestedModel: request.model,
      ...(isAgyOrchestratorModel(outcome.selectedModel ?? request.model) ? {} : { reasoningEffort: request.reasoningEffort }),
      cliVersion,
      clientVersion,
      idleTtlMs: options.idleTtlMs ?? defaultIdleTtlMs,
      inFlight: false,
      reclaimedIdle: false,
      deps: activeDeps,
      platform,
      configDir,
      hostBinaryPath: options.hostBinaryPath,
    };
    entry.acpSessionId = outcome.acpSessionId;
    if (existing && !preserveRejectedFollowup) entry.executionMode = effectiveMode;
    entry.model = outcome.selectedModel ?? entry.model;
    entry.inFlight = true;
    entry.activeTurn = activeTurn;
    if (slot.markChildIdle) {
      live.slot = slot;
      owner.retainSlot = true;
    }
    entry.live = live;
    entry.reclaimedIdle = false;
    if (live.child.exitCode !== null || live.child.signalCode !== null) {
      entry.live = undefined;
      entry.reclaimedIdle = true;
      if (!await reapIdleChild(entry, live, true)) {
        sessions.delete(delegationSessionId);
        return { keepSession: false, cleanupUnconfirmed: true };
      }
    } else {
      attachIdleDrain(entry, live, (idle, child) => {
        if (child.stdinWriteFailed) sessions.delete(idle.delegationSessionId);
        void reapIdleChild(idle, child, true);
      }, outcome.stdoutHandoff.buffer, outcome.stdoutHandoff.detach);
    }
    if (existing) sessions.delete(delegationSessionId);
    sessions.set(delegationSessionId, entry);
    if (owner.retentionReserved) { ctx.pool.releaseReservation(); owner.retentionReserved = false; }
  } else {
    outcome.stdoutHandoff.detach();
    if (existing) sessions.delete(delegationSessionId);
    if (!owner.spawnFailed) {
      const immediate = outcome.kind === "cancelled" || outcome.kind === "timed_out";
      const confirmed = await reapLiveChild(live, activeDeps, platform, immediate);
      if (!confirmed) {
        cleanupUnconfirmed = true;
        slot.markCleanupUnconfirmed?.();
        if (deps.limiter) recordUnconfirmedWorkspace(ws.workspacePath, platform);
      }
    } else {
      await live.tempWorkspace.remove().catch(() => { /* best effort */ });
    }
  }
  return { keepSession, cleanupUnconfirmed };
}

function classifyResult(ctx: ReservedTurn, outcome: PoolTurnOutcome, gitDiff: GitDiffResult, cleanupUnconfirmed: boolean) {
  const { existing, request, guardAttemptId, pool: { now, guards } } = ctx;
  const permissionRefused = outcome.permissionRefusals > 0;
  const protocolCompleted = outcome.kind === "acp_terminal" && (outcome.stopReason === "end_turn" || outcome.stopReason === "max_tokens");
  const hasPartialWork = outcome.outputText.trim().length > 0 || gitDiff.changedFiles.length > 0;
  let status: AgyDelegationStatus = outcome.kind === "acp_terminal"
    ? (permissionRefused
      ? (hasPartialWork ? "partial" : "permission_refused")
      : outcome.stopReason === "max_tokens" ? "partial" : "completed")
    : (outcome.kind === "failed" && permissionRefused && (outcome.code === "agy_acp_cancelled" || outcome.code === "agy_permission_refused"))
      ? (hasPartialWork ? "partial" : "permission_refused")
      : outcome.kind;

  let resultCode = outcome.code;
  let retryable: boolean | undefined;
  let doNotRetry: boolean | undefined;
  let finalMessage = outcome.message;

  if (cleanupUnconfirmed && outcome.kind === "acp_terminal" && outcome.stopReason === "end_turn") {
    status = "failed";
    resultCode = "agy_cleanup_unconfirmed";
    finalMessage = "Antigravity child process-tree cleanup was not confirmed; overlapping tasks remain blocked until cleared by a human.";
  }

  if (outcome.code === "agy_model_not_offered" && (existing?.model ?? request.model)) {
    guards.excludeModel((existing?.model ?? request.model)!, now(), undefined, guardAttemptId);
  }

  if (outcome.guardError === "auth_401" || outcome.guardError === "forbidden_403") {
    retryable = false;
    doNotRetry = true;
  } else if (outcome.kind === "quota_exhausted") {
    retryable = !permissionRefused && !hasPartialWork && !outcome.toolCallsObserved && !gitDiff.headChanged && !cleanupUnconfirmed;
    if (!retryable) doNotRetry = true;
  } else if (permissionRefused) {
    retryable = false;
    doNotRetry = true;
    finalMessage = `${finalMessage} Do not automatically retry this task; human operator authorization (executionMode) is required.`;
  } else if (status === "completed" && outcome.code !== "agy_send_admission_refused") {
    guards.recordSuccess(guardAttemptId);
  } else if (
    (status === "failed" || status === "unavailable" || status === "timed_out")
    && outcome.code !== "agy_model_not_offered"
    && outcome.code !== "agy_send_admission_refused"
  ) {
    guards.recordFailure(now(), guardAttemptId);
  }
  return { status, protocolCompleted, permissionRefused, resultCode, finalMessage, retryable, doNotRetry };
}

export async function completePoolTurn(
  ctx: ReservedTurn, owner: TurnOwnership, turn: CompletedTurn,
): Promise<AgyDelegationTaskResult> {
  const { outcome, beforeGit, cliVersion } = turn;
  const { guardAttemptId, ws, activeDeps, platform, reusingSession, delegationSessionId, effectiveMode,
    startedAt, pool: { guards, now } } = ctx;
  if (outcome.guardError === "auth_401" || outcome.guardError === "forbidden_403") guards.recordAuthOrForbidden(outcome.guardError, now(), guardAttemptId);
  else if (outcome.kind === "quota_exhausted") guards.recordRateLimit(now(), outcome.resetAtMs, guardAttemptId);
  const { keepSession, cleanupUnconfirmed } = await settleSession(ctx, owner, turn);
  const afterGit = await captureGitWorkspaceSnapshot(ws.workspacePath, activeDeps.runGit, { platform });
  const gitDiff = await diffGitWorkspaceSnapshots(beforeGit, afterGit, activeDeps.runGit, undefined, { platform });
  const { status, protocolCompleted, permissionRefused, resultCode, finalMessage, retryable, doNotRetry } =
    classifyResult(ctx, outcome, gitDiff, cleanupUnconfirmed);
  return {
    status: owner.promptGuardRefusal?.status ?? status,
    summary: outcome.outputText || owner.promptGuardRefusal?.message || finalMessage,
    ...(keepSession && ctx.pool.sessions.has(delegationSessionId) ? { sessionId: delegationSessionId } : {}),
    sessionReused: reusingSession,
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
      agentReportedOutcome: classifyAgentReportedOutcome(outcome.outputText),
      permissionRefused,
      partialExecution: status === "partial" || (status !== "completed"
        && (outcome.outputText.trim().length > 0 || gitDiff.changedFiles.length > 0 || gitDiff.headChanged)),
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(outcome.outputText),
    diagnostics: {
      code: owner.promptGuardRefusal?.code ?? resultCode,
      message: owner.promptGuardRefusal?.message ?? finalMessage,
      outputTruncated: outcome.outputTruncated,
      ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      ...(owner.promptGuardRefusal?.details ?? {
        ...(retryable !== undefined ? { retryable } : {}),
        ...(doNotRetry !== undefined ? { doNotRetry } : {}),
      }),
      executionMode: effectiveMode,
      ...(outcome.selectedModel ? { model: outcome.selectedModel } : {}),
      cliVersion,
    },
    durationMs: Math.max(0, now() - startedAt),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
  };
}
