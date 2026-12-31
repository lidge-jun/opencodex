import { AGY_ACP_MIN_VERSION, AGY_INSTALL_HINT, readAgyExecutable } from "../adapters/agy-acp/binary";
import { agyAcpNetworkEnv, InvalidProviderEgressError } from "../adapters/agy-acp/env";
import { agySpawnCreatedNoProcess, createTurnWorkspace, defaultAgyAcpSpawn, type AgyAcpChild, type AgyAcpSpawn } from "../adapters/agy-acp/process";
import { trackAgyChild } from "../adapters/agy-acp/shutdown";
import { resolveDelegationBinary } from "../agy-delegation/config";
import { probeDelegationVersion } from "../agy-delegation/runner";
import { pinWorkspaceBeforeSpawn, validateAuthorizedWorkspace, verifyPinnedWorkspaceAfterSpawn, type PinnedWorkspaceHandle } from "../agy-delegation/workspace";
import { failResult } from "./agy-session-failure";
import { applyRecursiveDelegationMarkerEnv } from "./agy-guards";
import type { ReservedTurn } from "./agy-pool-admission";
import { type LivePoolChild, defaultReap, reapLiveChild } from "./agy-pool-state";

const AGY_DELEGATION_ARGS = ["acp", "--sandbox"] as const;

export interface TurnOwnership {
  spawnedChild?: LivePoolChild;
  activeLive?: LivePoolChild;
  spawnFailed: boolean;
  detachEarlyChild?: () => void;
  earlyChildError?: NodeJS.ErrnoException;
  retainSlot: boolean;
  retentionReserved: boolean;
  pinnedWorkspaceHandle?: PinnedWorkspaceHandle;
  promptGuardRefusal?: ReturnType<ReservedTurn["checkTurnGuards"]>;
}

async function verifyCli(ctx: ReservedTurn, remainingBudget: () => number) {
  const { activeDeps, existing, options, configDir, turnSignal, startedAt, effectiveMode, platform, pool: { now } } = ctx;
  if (options.config.invalidBinaryPath && !activeDeps.resolveBinary && (options.hostBinaryPath ?? existing?.hostBinaryPath) === undefined) {
    return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_binary_invalid", "The configured Antigravity CLI binary path is invalid.", { executionMode: effectiveMode });
  }
  const binary = activeDeps.resolveBinary
    ? activeDeps.resolveBinary()
    : resolveDelegationBinary({
      hostBinaryPath: options.hostBinaryPath ?? existing?.hostBinaryPath,
      configBinaryPath: options.config.binaryPath,
      env: activeDeps.env,
      which: activeDeps.which,
    });
  if (!binary) {
    return failResult(Math.max(0, now() - startedAt), "unavailable", "agy_binary_missing", AGY_INSTALL_HINT, { executionMode: effectiveMode });
  }
  const execInfo = readAgyExecutable(binary);
  if (!execInfo) {
    return failResult(Math.max(0, now() - startedAt), "unavailable", "agy_binary_unreadable", AGY_INSTALL_HINT, { executionMode: effectiveMode });
  }
  const makeTempWorkspace = activeDeps.createTempWorkspace ?? (() => createTurnWorkspace(configDir));
  const spawnChild: AgyAcpSpawn = (bin, args, spawnOpts) =>
    (activeDeps.spawn ?? defaultAgyAcpSpawn)(bin, args, spawnOpts);
  const reapChild = async (child: AgyAcpChild, immediate: boolean): Promise<void> => {
    if (activeDeps.reap) await activeDeps.reap(child, immediate);
    else await defaultReap(child, immediate, platform);
  };
  const probe = await probeDelegationVersion(
    execInfo.path, turnSignal, remainingBudget(), activeDeps.probeVersion, makeTempWorkspace, spawnChild, reapChild, platform,
  );
  if (turnSignal.aborted) return failResult(Math.max(0, now() - startedAt), "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled during CLI verification.", { executionMode: effectiveMode });
  if (remainingBudget() <= 0) return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget during CLI verification.", { executionMode: effectiveMode });
  if (!probe.ok) {
    const detail = probe.reason === "too_old"
      ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required; found ${probe.version}.`
      : "The Antigravity CLI version could not be verified.";
    return failResult(Math.max(0, now() - startedAt), "unavailable", "agy_version_unsupported", detail, { executionMode: effectiveMode });
  }
  return { execInfo, cliVersion: probe.version };
}

export async function launchPoolChild(ctx: ReservedTurn, owner: TurnOwnership, remainingBudget: () => number) {
  const { activeDeps, deps, platform, configDir, request, mergedAllowed, ws, turnSignal, startedAt, effectiveMode,
    cleanupBlock, slot, childLaunchFailure, pool: { now, recordUnconfirmedWorkspace } } = ctx;
  const verified = await verifyCli(ctx, remainingBudget);
  if ("status" in verified) return verified;
  const { execInfo, cliVersion } = verified;
  const tempWorkspace = await (activeDeps.createTempWorkspace ?? (() => createTurnWorkspace(configDir)))();
  let childEnv: Record<string, string>;
  try {
    childEnv = agyAcpNetworkEnv(tempWorkspace, undefined, activeDeps.env);
    applyRecursiveDelegationMarkerEnv(childEnv, activeDeps.env);
  } catch (error) {
    await tempWorkspace.remove().catch(() => { /* best effort */ });
    if (error instanceof InvalidProviderEgressError) {
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "agy_invalid_proxy", "The Antigravity proxy configuration is invalid.", {
        executionMode: effectiveMode,
      });
    }
    throw error;
  }
  const revalidated = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
    configDir,
    platform,
    fs: activeDeps.workspaceFs,
  });
  if (!revalidated.ok || revalidated.workspacePath !== ws.workspacePath) {
    await tempWorkspace.remove().catch(() => { /* best effort */ });
    return failResult(
      Math.max(0, now() - startedAt),
      "invalid_request",
      revalidated.ok ? "invalid_workspace" : revalidated.code,
      revalidated.ok ? "Workspace target changed during startup validation." : revalidated.message,
      { executionMode: effectiveMode },
    );
  }
  if (!activeDeps.workspaceFs && !activeDeps.spawn) {
    const pin = await pinWorkspaceBeforeSpawn(ws.workspacePath, platform);
    if (!pin.ok) {
      await tempWorkspace.remove().catch(() => { /* best effort */ });
      return failResult(Math.max(0, now() - startedAt), "invalid_request", "invalid_workspace", pin.message, {
        executionMode: effectiveMode,
      });
    }
    owner.pinnedWorkspaceHandle = pin.pinned;
  }
  if (turnSignal.aborted) {
    await tempWorkspace.remove().catch(() => {});
    return failResult(Math.max(0, now() - startedAt), "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.", { executionMode: effectiveMode });
  }
  if (remainingBudget() <= 0) {
    await tempWorkspace.remove().catch(() => {});
    return failResult(Math.max(0, now() - startedAt), "timed_out", "agy_delegation_timeout", "The delegated task exceeded its timeout budget before launch.", { executionMode: effectiveMode });
  }
  const launchBlock = cleanupBlock();
  if (launchBlock || (slot.markChildLaunched && !slot.markChildLaunched())) {
    await owner.pinnedWorkspaceHandle?.close().catch(() => { /* ignore */ });
    owner.pinnedWorkspaceHandle = undefined;
    await tempWorkspace.remove().catch(() => { /* best effort */ });
    if (launchBlock) return launchBlock;
    return childLaunchFailure();
  }
  let child: AgyAcpChild;
  try {
    child = (activeDeps.spawn ?? defaultAgyAcpSpawn)(execInfo.path, [...AGY_DELEGATION_ARGS], {
      cwd: ws.workspacePath,
      env: childEnv,
    });
  } catch (error) {
    await tempWorkspace.remove().catch(() => {});
    throw error;
  }
  const onEarlyError = (error: NodeJS.ErrnoException) => {
    owner.earlyChildError = error;
    owner.spawnFailed = agySpawnCreatedNoProcess(child, error);
  };
  child.on("error", onEarlyError);
  owner.detachEarlyChild = () => { child.off("error", onEarlyError); };
  const untrack = !activeDeps.spawn && child.pid !== undefined ? trackAgyChild(child) : undefined;
  const live: LivePoolChild = {
    child,
    tempWorkspace,
    state: [],
    nextId: 1,
    detachIdle: () => "",
    untrack,
    retainTempOnClose: false,
    stdinWriteFailed: false,
  };
  owner.spawnedChild = live;
  owner.activeLive = live;
  // A write callback may settle the turn before the stream emits its error.
  // Keep a listener across turn/idle transitions and through child cleanup.
  const owned = live;
  child.stdin?.on("error", () => { owned.stdinWriteFailed = true; });
  if (owner.pinnedWorkspaceHandle) {
    const identityMatches = await verifyPinnedWorkspaceAfterSpawn(ws.workspacePath, owner.pinnedWorkspaceHandle.identity);
    if (!identityMatches) {
      const confirmed = owner.spawnFailed || await reapLiveChild(live, activeDeps, platform, true);
      if (owner.spawnFailed) await tempWorkspace.remove().catch(() => {});
      if (!confirmed) {
        slot.markCleanupUnconfirmed?.();
        if (deps.limiter) recordUnconfirmedWorkspace(ws.workspacePath, platform);
      }
      return failResult(
        Math.max(0, now() - startedAt),
        "invalid_request",
        "invalid_workspace",
        "Workspace target changed during child launch.",
        { executionMode: effectiveMode, ...(confirmed ? {} : { cleanupUnconfirmed: true }) },
      );
    }
  }
  return { live, cliVersion };
}
