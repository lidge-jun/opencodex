import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { AGY_INSTALL_HINT, readAgyExecutable, type AgyExecutable, type AgyVersionProbe } from "../adapters/agy-acp/binary";
import { agyAcpNetworkEnv, InvalidProviderEgressError } from "../adapters/agy-acp/env";
import type { AgyAcpChild, TurnWorkspace } from "../adapters/agy-acp/process";
import type { OcxProviderConfig } from "../types/provider";
import { driveDelegationSession, type SessionOptions } from "./acp-session";
import { applyRecursiveDelegationMarkerEnv } from "../task-delegation-combo/agy-guards";
import { LaunchedChild, type ChildDependencies, type ChildLifecycle } from "./child-lifecycle";
import {
  captureGitWorkspaceSnapshot,
  diffGitWorkspaceSnapshots,
  type GitWorkspaceSnapshot,
  type RunGitCommand,
} from "./git-evidence";
import type { AcquireSlotResult } from "./lock";
import { classifySessionResult, makeDetailedFailureResult, makeFailureResult, timeoutMessage } from "./session-result";
import { classifyAgentReportedOutcome } from "./prompt";
import type {
  AgyDelegationExecutionMode,
  AgyDelegationStatus,
  AgyDelegationTaskRequest,
  AgyDelegationTaskResult,
} from "./types";
import { validateAuthorizedWorkspace, type WorkspaceFs, type WorkspaceValidationResult } from "./workspace";

export interface LaunchOptions extends SessionOptions {
  providerEgress?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
}

export interface LaunchDependencies extends ChildDependencies {
  workspaceFs?: WorkspaceFs;
  runGit?: RunGitCommand;
  clientVersion?: string;
  env?: NodeJS.ProcessEnv;
}

interface Launch {
  startedAt: number;
  request: AgyDelegationTaskRequest;
  effectiveMode: AgyDelegationExecutionMode;
  options: LaunchOptions;
  deps: LaunchDependencies;
  lifecycle: ChildLifecycle;
  slot: Extract<AcquireSlotResult, { ok: true }>;
  configDir: string;
  mergedAllowed: string[];
  workspace: Extract<WorkspaceValidationResult, { ok: true }>;
  binary: string;
  initialExec: AgyExecutable;
  version: Extract<AgyVersionProbe, { ok: true }>;
  timeoutMs: number;
  remainingMs: () => number;
}

type DirectoryIdentity = { dev: number; ino: number };

export async function launchInWorkspace(run: Launch): Promise<AgyDelegationTaskResult> {
  const { startedAt, request, effectiveMode, options, deps, lifecycle, slot, configDir, mergedAllowed, remainingMs } = run;
  const { platform, makeTempWorkspace, spawnChild } = lifecycle;
  const { workspacePath } = run.workspace;
  const fail = (status: AgyDelegationStatus, code: string, message: string): AgyDelegationTaskResult =>
    makeFailureResult(startedAt, status, code, message, effectiveMode);
  const interruption = (): AgyDelegationTaskResult | undefined => {
    if (options.signal?.aborted) {
      return fail("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.");
    }
    if (remainingMs() <= 0) return fail("timed_out", "agy_delegation_timeout", timeoutMessage(run.timeoutMs));
  };

  let tempWorkspace: TurnWorkspace;
  try {
    tempWorkspace = await makeTempWorkspace();
  } catch {
    return fail("unavailable", "agy_temp_workspace_failed", "Could not create a private temporary directory for Antigravity CLI.");
  }

  let child: AgyAcpChild | undefined;
  let launched: LaunchedChild | undefined;
  let pinnedWorkspaceHandle: FileHandle | undefined;
  try {
    const executable = readAgyExecutable(run.binary);
    let stopped = interruption();
    if (stopped) return stopped;
    if (!executable || executable.identity !== run.initialExec.identity) {
      return fail("unavailable", "agy_binary_changed", "The Antigravity CLI executable changed during startup.");
    }

    let childEnv: Record<string, string>;
    try {
      childEnv = agyAcpNetworkEnv(tempWorkspace, options.providerEgress, deps.env);
      applyRecursiveDelegationMarkerEnv(childEnv, deps.env);
    } catch (error) {
      if (error instanceof InvalidProviderEgressError) {
        return fail("invalid_request", "agy_invalid_proxy", "The Antigravity proxy configuration is invalid.");
      }
      throw error;
    }

    const beforeGit = await captureGitWorkspaceSnapshot(workspacePath, deps.runGit, { timeoutMs: remainingMs(), platform });
    stopped = interruption();
    if (stopped) return stopped;

    // Final TOCTOU re-validation immediately before spawn, plus directory-identity binding.
    const revalidated = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
      configDir,
      platform,
      fs: deps.workspaceFs,
    });
    if (!revalidated.ok || revalidated.workspacePath !== workspacePath) {
      return fail(
        "invalid_request",
        revalidated.ok ? "invalid_workspace" : revalidated.code,
        revalidated.ok ? "Workspace target changed during startup validation." : revalidated.message,
      );
    }

    let pinnedIdentity: DirectoryIdentity | undefined;
    if (!deps.workspaceFs && !deps.spawn) {
      try {
        const preStat = await lstat(workspacePath);
        if (!preStat.isDirectory() || preStat.isSymbolicLink()) {
          return fail("invalid_request", "invalid_workspace", "Workspace target is no longer a real directory.");
        }
        pinnedIdentity = { dev: preStat.dev, ino: preStat.ino };
        if (platform !== "win32") pinnedWorkspaceHandle = await open(workspacePath, "r");
      } catch {
        return fail("invalid_request", "invalid_workspace", "Workspace target could not be pinned before launch.");
      }
    }

    stopped = interruption();
    if (stopped) return stopped;
    if (slot.markChildLaunched && !slot.markChildLaunched()) {
      return fail(
        "unavailable",
        "delegation_lock_unavailable",
        "Could not persist child-launch state in the shared Antigravity delegation lock; refusing to spawn child process.",
      );
    }
    stopped = interruption();
    if (stopped) return stopped;

    try {
      child = spawnChild(executable.path, ["acp", "--sandbox"], { cwd: workspacePath, env: childEnv });
    } catch {
      return fail("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
    }
    launched = new LaunchedChild(child, lifecycle, slot);
    return await runLaunchedChild(run, launched, beforeGit, pinnedIdentity);
  } finally {
    await pinnedWorkspaceHandle?.close().catch(() => { /* ignore */ });
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    if (!launched?.cleanupFailure) {
      await tempWorkspace.remove().catch(() => { /* best-effort temp cleanup */ });
    }
  }
}

async function runLaunchedChild(
  run: Launch,
  launched: LaunchedChild,
  beforeGit: GitWorkspaceSnapshot | null,
  pinnedIdentity?: DirectoryIdentity,
): Promise<AgyDelegationTaskResult> {
  const { startedAt, version, request, effectiveMode, options, deps, remainingMs } = run;
  const { workspacePath, workspaceName } = run.workspace;
  const { platform } = run.lifecycle;
  const { child } = launched;
  let postcheckFailed = false;
  try {
    if (pinnedIdentity) {
      const [postStat, postReal] = await Promise.all([lstat(workspacePath), realpath(workspacePath)]);
      postcheckFailed = !postStat.isDirectory()
        || postStat.isSymbolicLink()
        || postStat.dev !== pinnedIdentity.dev
        || postStat.ino !== pinnedIdentity.ino
        || postReal !== workspacePath;
    }
  } catch {
    postcheckFailed = true;
  } finally {
    launched.detachEarlyListeners();
  }

  const failure = (status: AgyDelegationStatus, code: string, message: string): AgyDelegationTaskResult => {
    const cleanup = launched.cleanupFailure;
    const detail = cleanup?.message ? `${message} (${cleanup.message})` : message;
    return makeFailureResult(startedAt, status, code, detail, effectiveMode, !!cleanup);
  };
  if (postcheckFailed) {
    await launched.reap(true);
    return failure("invalid_request", "invalid_workspace", "Workspace target changed during child launch.");
  }
  if (launched.spawnError) {
    await launched.reap(true);
    return failure("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
  }
  if (launched.closeCode !== undefined || child.exitCode !== null || child.signalCode !== null) {
    await launched.reap(true);
    const exitCode = launched.closeCode ?? child.exitCode ?? "null";
    return failure("failed", "agy_acp_protocol", `Antigravity CLI exited before ACP startup (exit code ${exitCode}).`);
  }

  const sessionBudgetMs = remainingMs();
  if (sessionBudgetMs <= 0) {
    await launched.reap(true);
    return failure("timed_out", "agy_delegation_timeout", timeoutMessage(run.timeoutMs));
  }

  const outcome = await driveDelegationSession({
    child,
    workspacePath,
    workspaceName,
    request,
    effectiveMode,
    cliVersion: version.version,
    clientVersion: deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
    timeoutMs: sessionBudgetMs,
    signal: options.signal,
    onProgress: options.onProgress,
    onEvent: options.onEvent,
    onSpawnNoProcess: () => { launched.spawnFailed = true; },
  });

  if (!launched.spawnFailed) await launched.reap(outcome.kind === "cancelled" || outcome.kind === "timed_out");
  const afterGit = await captureGitWorkspaceSnapshot(workspacePath, deps.runGit, { platform });
  const gitDiff = await diffGitWorkspaceSnapshots(beforeGit, afterGit, deps.runGit, undefined, { platform });
  const cleanupFailure = launched.cleanupFailure;
  if (cleanupFailure && outcome.kind === "acp_terminal" && outcome.stopReason === "end_turn") {
    return makeDetailedFailureResult(startedAt, "failed", "agy_cleanup_unconfirmed", cleanupFailure.message, {
      summary: outcome.outputText || cleanupFailure.message,
      gitDiff, toolCallsObserved: outcome.toolCallsObserved, permissionRefusals: outcome.permissionRefusals,
      outputTruncated: outcome.outputTruncated, cleanupUnconfirmed: true, executionMode: effectiveMode,
      model: outcome.selectedModel, cliVersion: version.version, usage: outcome.usage,
      completion: {
        protocolCompleted: true, stopReason: "end_turn",
        agentReportedOutcome: classifyAgentReportedOutcome(outcome.outputText),
        permissionRefused: outcome.permissionRefusals > 0, partialExecution: false, independentlyVerified: false,
      },
    });
  }
  return classifySessionResult({
    startedAt, outcome, gitDiff, effectiveMode, cliVersion: version.version,
    cleanupUnconfirmed: !!cleanupFailure, cleanupErrorMessage: cleanupFailure?.message,
  });
}
