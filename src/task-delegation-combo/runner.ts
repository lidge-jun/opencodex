import { runAgyFallback } from "./agy-task-fallback";
import { runGptTargets } from "./gpt-target-runner";
import { emptyResultBase } from "./gpt-task-result";
import type { OcxConfig } from "../types";
import type { JevDecision } from "../combos/jev";
import type { ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import type { JevModelInvoke } from "../combos/jev-model-backend";
import { getConfigDir } from "../config/paths";
import { pinWorkspaceBeforeSpawn, validateAuthorizedWorkspace, type PinnedWorkspaceHandle } from "../agy-delegation/workspace";
import {
  isExecutionModeAllowed,
  MAX_DELEGATION_TIMEOUT_MS,
  MIN_DELEGATION_TIMEOUT_MS,
  resolveAgyDelegationConfig,
  type ResolvedAgyDelegationConfig,
} from "../agy-delegation/config";
import type { AgyDelegationDeps } from "../agy-delegation/runner";
import {
  type AgyDelegationStreamEvent,
} from "../agy-delegation/stream-events";
import { isRecursiveAgyDelegation } from "./agy-guards";
import { createAgyDelegationSessionPool, type AgyDelegationSessionPool } from "./agy-session-pool";
import { resolveTaskDelegationCombosConfig } from "./config";
import {
  loadExternalGptQuotaSnapshot,
  type GptTargetQuotaDeps,
} from "./gpt-quota";
import type {
  GptTaskExecutor,
  OcxTaskDelegationComboConfig,
  TaskDelegationComboRequest,
  TaskDelegationComboResult,
} from "./types";

export interface RunTaskDelegationComboOptions {
  config: OcxConfig;
  comboId?: string;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
}

export interface RunTaskDelegationComboDeps {
  sessionPool?: AgyDelegationSessionPool;
  runGptTask?: GptTaskExecutor;
  codexCommand?: readonly [string, ...string[]];
  resolveJevDecision?: (options: ResolveJevComboDecisionOptions) => Promise<JevDecision>;
  invokeJevModel?: JevModelInvoke;
  quotaDeps?: GptTargetQuotaDeps;
  agyRunnerDeps?: AgyDelegationDeps;
  now?: () => number;
}

function shouldLoadExternalQuota(effectiveQuotaDeps: GptTargetQuotaDeps): boolean {
  return !effectiveQuotaDeps.externalSnapshot
      && (
        Boolean(effectiveQuotaDeps.fetchProxyQuotaPool)
        || Boolean(effectiveQuotaDeps.readDiskFile)
        || (!effectiveQuotaDeps.readQuotaSignal && !effectiveQuotaDeps.isDestinationQuotaExhausted)
      );
}

function requestedComboId(request: TaskDelegationComboRequest, options: RunTaskDelegationComboOptions): string | undefined {
  return request.comboId ?? options.comboId;
}

function resolveComboEntry(
  config: OcxConfig,
  requestedId?: string,
): { comboId: string; combo: OcxTaskDelegationComboConfig } | null {
  const combos = resolveTaskDelegationCombosConfig(config.taskDelegationCombos);
  const ids = Object.keys(combos);
  if (ids.length === 0) return null;
  if (requestedId) {
    return Object.hasOwn(combos, requestedId) ? { comboId: requestedId, combo: combos[requestedId]! } : null;
  }
  const firstId = ids[0]!;
  return { comboId: firstId, combo: combos[firstId]! };
}

async function runExistingSession({ request, options, deps, combo, activeComboId, startedAt, sessionPool, agyConfig, remainingTimeoutMs }: {
  request: TaskDelegationComboRequest; options: RunTaskDelegationComboOptions; deps: RunTaskDelegationComboDeps;
  combo: OcxTaskDelegationComboConfig; activeComboId: string; startedAt: number; sessionPool: AgyDelegationSessionPool;
  agyConfig: ResolvedAgyDelegationConfig; remainingTimeoutMs: () => number | undefined;
}): Promise<TaskDelegationComboResult | null> {
    // Step 1: Explicit sessionId MUST exist in the pool; never silently start a new GPT/JEV task.
    if (request.sessionId !== undefined) {
      const requestedSessionId = request.sessionId.trim();
      if (!requestedSessionId || !sessionPool.hasSession(requestedSessionId)) {
        return {
          ...emptyResultBase(
            startedAt,
            "invalid_request",
            "session_not_found",
            `Antigravity delegation session not found: ${requestedSessionId || "(empty)"}.`,
            { retryable: false, doNotRetry: true },
          ),
          backend: "agy-acp",
          comboId: activeComboId,
          selectedModel: "",
          selectedProvider: "antigravity-acp",
          jevInvoked: false,
          sessionReused: false,
        };
      }
      const followupResult = await sessionPool.runTurn(
        {
          task: request.task,
          workspace: request.workspace,
          sessionId: requestedSessionId,
          ...(request.constraints?.length ? { constraints: request.constraints } : {}),
          ...(request.acceptanceCriteria?.length ? { acceptanceCriteria: request.acceptanceCriteria } : {}),
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          mode: request.mode,
          keepSession: true,
        },
        {
          config: agyConfig,
          configDir: options.configDir,
          hostBinaryPath: options.hostBinaryPath,
          extraAllowedWorkspaces: options.extraAllowedWorkspaces,
          idleTtlMs: combo.sessionIdleTtlMs,
          budgetMs: remainingTimeoutMs(),
          signal: options.signal,
          onProgress: options.onProgress,
          onEvent: options.onEvent,
        },
        deps.agyRunnerDeps,
      );
      return {
        ...followupResult,
        backend: "agy-acp",
        comboId: activeComboId,
        selectedModel: followupResult.diagnostics.model ?? "",
        selectedProvider: "antigravity-acp",
        jevInvoked: false,
        sessionReused: followupResult.sessionReused === true,
      };
    }

  return null;
}

/**
 * Execute one task through a task-level delegation combo.
 */
export async function runTaskDelegationCombo(
  request: TaskDelegationComboRequest,
  options: RunTaskDelegationComboOptions,
  deps: RunTaskDelegationComboDeps = {},
): Promise<TaskDelegationComboResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const comboId = requestedComboId(request, options);

  if (isRecursiveAgyDelegation(deps.agyRunnerDeps?.env)) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "agy_recursive_delegation_blocked",
        "Recursive Antigravity task delegation is blocked.",
        { retryable: false, doNotRetry: true },
      ),
      backend: "agy-acp",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "antigravity-acp",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  const agyConfig: ResolvedAgyDelegationConfig = resolveAgyDelegationConfig(options.config.agyDelegation);
  if (!agyConfig.enabled) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "delegation_disabled",
        "Antigravity task delegation is disabled. Enable it explicitly with `ocx agy-task enable --workspace <path>`.",
        { retryable: false },
      ),
      backend: "gpt",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  const resolvedEntry = resolveComboEntry(options.config, comboId);
  if (!resolvedEntry) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "task_combo_not_found",
        comboId
          ? `Unknown task delegation combo: ${comboId}`
          : "No taskDelegationCombos entries are configured.",
      ),
      backend: "gpt",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  if (
    request.timeoutMs !== undefined
    && (
      typeof request.timeoutMs !== "number"
      || !Number.isSafeInteger(request.timeoutMs)
      || request.timeoutMs < MIN_DELEGATION_TIMEOUT_MS
      || request.timeoutMs > MAX_DELEGATION_TIMEOUT_MS
    )
  ) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "invalid_task_request",
        `timeoutMs must be an integer between ${MIN_DELEGATION_TIMEOUT_MS} and ${MAX_DELEGATION_TIMEOUT_MS}.`,
        { retryable: false },
      ),
      backend: "gpt",
      comboId: comboId ?? "",
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }

  const { combo } = resolvedEntry;
  const activeComboId = resolvedEntry.comboId;
  // The operator's ceiling must not grant extra authority on fallback.
  if (!request.sessionId && !request.mode) {
    request = { ...request, mode: agyConfig.executionMode === "plan" ? "plan" : "default" };
  }
  if (request.mode !== undefined && !isExecutionModeAllowed(request.mode, agyConfig.executionMode)) {
    return {
      ...emptyResultBase(
        startedAt,
        "invalid_request",
        "mode_not_authorized",
        `Requested mode "${request.mode}" exceeds the configured executionMode ceiling ("${agyConfig.executionMode}").`,
        { retryable: false },
      ),
      backend: "gpt",
      comboId: activeComboId,
      selectedModel: "",
      selectedProvider: "",
      jevInvoked: false,
      sessionReused: false,
    };
  }
  const ownsPool = !deps.sessionPool;
  let workspacePin: PinnedWorkspaceHandle | undefined;
  const sessionPool = deps.sessionPool ?? createAgyDelegationSessionPool({
    defaultIdleTtlMs: combo.sessionIdleTtlMs,
  });
  const effectiveTimeoutMs = request.timeoutMs ?? agyConfig.defaultTimeoutMs;
  const deadlineMs = startedAt + effectiveTimeoutMs;
  const remainingTimeoutMs = (): number | undefined =>
    Math.max(0, deadlineMs - now());

  try {
    if (request.sessionId !== undefined) {
      const existingSession = await runExistingSession({ request, options, deps, combo, activeComboId, startedAt, sessionPool, agyConfig, remainingTimeoutMs });
      if (existingSession) return existingSession;
    }

    // Step 2: Passively load external quota snapshot when running standalone (or when injected).
    let effectiveQuotaDeps: GptTargetQuotaDeps = deps.quotaDeps ?? {};
    const shouldLoadExternal = shouldLoadExternalQuota(effectiveQuotaDeps);
    if (shouldLoadExternal) {
      const externalSnapshot = await loadExternalGptQuotaSnapshot(
        options.config,
        {
          configDir: options.configDir ?? getConfigDir(),
          now: now(),
          signal: options.signal,
          timeoutMs: remainingTimeoutMs(),
        },
        effectiveQuotaDeps,
      );
      if (externalSnapshot) {
        effectiveQuotaDeps = { ...effectiveQuotaDeps, externalSnapshot };
      }
    }

    const workspace = await validateAuthorizedWorkspace(
      request.workspace,
      [...agyConfig.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])],
      { configDir: options.configDir ?? getConfigDir() },
    );
    if (!workspace.ok) {
      return {
        ...emptyResultBase(startedAt, "invalid_request", workspace.code, workspace.message, { retryable: false }),
        backend: "gpt",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "",
        jevInvoked: false,
        sessionReused: false,
      };
    }
    const pin = await pinWorkspaceBeforeSpawn(workspace.workspacePath);
    if (!pin.ok) {
      return {
        ...emptyResultBase(startedAt, "invalid_request", "invalid_workspace", pin.message, { retryable: false }),
        backend: "gpt", comboId: activeComboId, selectedModel: "", selectedProvider: "",
        jevInvoked: false, sessionReused: false,
      };
    }
    workspacePin = pin.pinned;
    if (!await sessionPool.reclaimIdleOverlapping(workspace.workspacePath)) {
      return {
        ...emptyResultBase(startedAt, "busy", "workspace_busy", "An overlapping Antigravity session is active or its cleanup is unconfirmed.", { retryable: true }),
        backend: "gpt",
        comboId: activeComboId,
        selectedModel: "",
        selectedProvider: "",
        jevInvoked: false,
        sessionReused: false,
      };
    }
    const gptRequest = { ...request, workspace: workspace.workspacePath };

    const gptOutcome = await runGptTargets({ request, options, deps, combo, activeComboId, startedAt, now, effectiveQuotaDeps, workspace, workspacePin, gptRequest, agyConfig, effectiveTimeoutMs, remainingTimeoutMs });
    if (typeof gptOutcome !== "string") return gptOutcome;
    const fallbackReason = gptOutcome;

    return await runAgyFallback({ request, options, deps, combo, activeComboId, startedAt, now, effectiveQuotaDeps, agyConfig, effectiveTimeoutMs, remainingTimeoutMs, fallbackReason, sessionPool, ownsPool });
  } finally {
    await workspacePin?.close();
    if (ownsPool) {
      await sessionPool.closeAll().catch(() => { /* best effort */ });
    }
  }
}
