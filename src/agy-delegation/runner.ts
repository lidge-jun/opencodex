import {
  AGY_ACP_MIN_VERSION,
  AGY_INSTALL_HINT,
  probeAgyVersion,
  readAgyExecutable,
  type AgyVersionProbe,
} from "../adapters/agy-acp/binary";
import { getConfigDir } from "../config/paths";
import { createChildLifecycle } from "./child-lifecycle";
import {
  DEFAULT_DELEGATION_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_TASKS,
  isExecutionModeAllowed,
  resolveDelegationBinary,
  type ResolvedAgyDelegationConfig,
} from "./config";
import {
  acquireCrossProcessSlot,
  clearUnconfirmedDelegationLocks,
  type AcquireSlotResult,
  type ClearDelegationLocksResult,
  type CrossProcessLockHooks,
  type CrossProcessLockStatus,
} from "./lock";
import { validateTaskRequest } from "./prompt";
import { makeFailureResult, timeoutMessage } from "./session-result";
import type { AgyDelegationStatus, AgyDelegationTaskRequest, AgyDelegationTaskResult } from "./types";
import { runDelegationVersionProbe } from "./version-probe";
import { isPathWithinRoot, validateAuthorizedWorkspace } from "./workspace";
import { launchInWorkspace, type LaunchDependencies, type LaunchOptions } from "./workspace-launch";

export {
  clearUnconfirmedDelegationLocks,
  type AcquireSlotResult,
  type ClearDelegationLocksResult,
  type CrossProcessLockHooks,
  type CrossProcessLockStatus,
};

export interface AgyDelegationLimiter {
  tryAcquire(limit: number, workspacePath?: string, platform?: NodeJS.Platform): AcquireSlotResult;
  activeCount(): number;
}

export function createAgyDelegationLimiter(): AgyDelegationLimiter {
  let active = 0;
  const activeWorkspaces = new Set<string>();
  const taintedWorkspaces = new Set<string>();
  return {
    tryAcquire(limit: number, workspacePath?: string, platform: NodeJS.Platform = process.platform): AcquireSlotResult {
      const cap = Math.max(1, limit);
      if (workspacePath) {
        for (const held of [...activeWorkspaces, ...taintedWorkspaces]) {
          if (isPathWithinRoot(workspacePath, held, platform) || isPathWithinRoot(held, workspacePath, platform)) {
            return { ok: false, reason: "workspace_busy" };
          }
        }
      }
      if (active >= cap) return { ok: false, reason: "concurrency_limit" };
      if (workspacePath) activeWorkspaces.add(workspacePath);
      active++;
      let released = false;
      let tainted = false;
      return {
        ok: true,
        markCleanupUnconfirmed: () => {
          tainted = true;
          if (workspacePath) taintedWorkspaces.add(workspacePath);
          return true;
        },
        release: () => {
          if (released) return true;
          released = true;
          active = Math.max(0, active - 1);
          if (workspacePath && !tainted) activeWorkspaces.delete(workspacePath);
          return true;
        },
      };
    },
    activeCount: () => active,
  };
}

export interface AgyDelegationRunOptions extends LaunchOptions {
  config: ResolvedAgyDelegationConfig;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
}

export interface AgyDelegationDeps extends LaunchDependencies {
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  platform?: NodeJS.Platform;
  limiter?: AgyDelegationLimiter;
  lockHooks?: CrossProcessLockHooks;
  which?: (name: string) => string | null;
}

export async function runAgyDelegatedTask(
  rawRequest: AgyDelegationTaskRequest,
  options: AgyDelegationRunOptions,
  deps: AgyDelegationDeps = {},
): Promise<AgyDelegationTaskResult> {
  const startedAt = Date.now();
  const platform = deps.platform ?? process.platform;
  const configDir = options.configDir ?? getConfigDir();

  if (!options.config.enabled) {
    return makeFailureResult(
      startedAt,
      "invalid_request",
      "delegation_disabled",
      "Antigravity task delegation is disabled. Enable it explicitly with `ocx agy-task enable --workspace <path>`.",
    );
  }
  if (options.config.invalidBinaryPath && !deps.resolveBinary && options.hostBinaryPath === undefined) {
    return makeFailureResult(
      startedAt,
      "invalid_request",
      "invalid_configuration",
      "Configured agyDelegation.binaryPath is invalid; automatic discovery is disabled.",
    );
  }

  const validatedTask = validateTaskRequest(rawRequest);
  if (!validatedTask.ok) {
    return makeFailureResult(startedAt, "invalid_request", "invalid_task_request", validatedTask.message);
  }
  const request = validatedTask.request;

  const effectiveMode = request.mode ?? options.config.executionMode;
  const fail = (status: AgyDelegationStatus, code: string, message: string): AgyDelegationTaskResult =>
    makeFailureResult(startedAt, status, code, message, effectiveMode);
  if (!isExecutionModeAllowed(effectiveMode, options.config.executionMode)) {
    return fail(
      "invalid_request",
      "mode_not_authorized",
      `Requested mode "${effectiveMode}" exceeds the configured executionMode ceiling ("${options.config.executionMode}").`,
    );
  }

  const mergedAllowed = [...options.config.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])];
  const workspaceResult = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
    configDir,
    platform,
    fs: deps.workspaceFs,
  });
  if (!workspaceResult.ok) {
    return fail("invalid_request", workspaceResult.code, workspaceResult.message);
  }

  const maxConcurrent = options.config.maxConcurrentTasks || DEFAULT_MAX_CONCURRENT_TASKS;
  const slot = deps.limiter
    ? deps.limiter.tryAcquire(maxConcurrent, workspaceResult.workspacePath, platform)
    : acquireCrossProcessSlot(configDir, maxConcurrent, workspaceResult.workspacePath, platform, deps.lockHooks);
  if (!slot.ok) {
    if (slot.reason === "lock_unavailable") {
      return fail(
        "unavailable",
        "delegation_lock_unavailable",
        "Could not acquire the shared Antigravity delegation lock; refusing to admit overlapping work.",
      );
    }
    return fail(
      "busy",
      slot.reason === "workspace_busy" ? "workspace_busy" : "delegation_busy",
      slot.reason === "workspace_busy"
        ? "Another Antigravity task is already running in this or an overlapping workspace."
        : `Antigravity task delegation concurrency limit (${maxConcurrent}) reached. Retry after an active task finishes.`,
    );
  }

  const executeWithSlot = async (): Promise<AgyDelegationTaskResult> => {
    if (options.signal?.aborted) {
      return fail("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before starting.");
    }

    const lifecycle = createChildLifecycle(deps, configDir, platform);
    const binary = deps.resolveBinary
      ? deps.resolveBinary()
      : resolveDelegationBinary({
        hostBinaryPath: options.hostBinaryPath,
        configBinaryPath: options.config.binaryPath,
        env: deps.env,
        which: deps.which,
      });
    if (!binary) {
      return fail("unavailable", "agy_binary_missing", AGY_INSTALL_HINT);
    }
    const initialExec = readAgyExecutable(binary);
    if (!initialExec) {
      return fail("unavailable", "agy_binary_unreadable", AGY_INSTALL_HINT);
    }

    const timeoutMs = request.timeoutMs ?? options.config.defaultTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS;
    const deadlineMs = startedAt + timeoutMs;
    const remainingMs = (): number => Math.max(0, deadlineMs - Date.now());

    const probeController = new AbortController();
    const onParentAbortForProbe = (): void => probeController.abort();
    options.signal?.addEventListener("abort", onParentAbortForProbe, { once: true });
    const probeBudgetMs = remainingMs();
    const probeTimer = setTimeout(() => probeController.abort(), probeBudgetMs);
    if (options.signal?.aborted || probeBudgetMs <= 0) probeController.abort();
    const probeVersion = deps.probeVersion ?? ((target, signal) =>
      probeAgyVersion(target, bin => runDelegationVersionProbe(bin, lifecycle, signal)));
    let version: AgyVersionProbe;
    try {
      version = await probeVersion(initialExec.path, probeController.signal);
    } finally {
      clearTimeout(probeTimer);
      options.signal?.removeEventListener("abort", onParentAbortForProbe);
    }
    if (options.signal?.aborted) {
      return fail("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled during CLI verification.");
    }
    if (remainingMs() <= 0) {
      return fail("timed_out", "agy_delegation_timeout", timeoutMessage(timeoutMs));
    }
    if (!version.ok) {
      const detail = version.reason === "too_old"
        ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required; found ${version.version}.`
        : "The Antigravity CLI version could not be verified.";
      return fail("unavailable", "agy_version_unsupported", detail);
    }

    return launchInWorkspace({
      startedAt,
      request,
      effectiveMode,
      options,
      deps,
      lifecycle,
      slot,
      configDir,
      mergedAllowed,
      workspace: workspaceResult,
      binary,
      initialExec,
      version,
      timeoutMs,
      remainingMs,
    });
  };

  let result: AgyDelegationTaskResult;
  try {
    result = await executeWithSlot();
  } finally {
    slot.release();
  }
  const released = slot.release();
  if (!released && !result.diagnostics.cleanupUnconfirmed) {
    return {
      ...result,
      diagnostics: {
        ...result.diagnostics,
        lockReleaseFailed: true,
        message: `${result.diagnostics.message} (Shared delegation lock release failed after confirmed cleanup; for MCP hosts the owning host retries release on its next lock operation, while one-shot CLI runs require a verified \`ocx agy-task disable\` or \`ocx agy-task enable\` reset.)`,
      },
    };
  }
  return result;
}
