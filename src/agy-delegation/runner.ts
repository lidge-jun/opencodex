import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  ACP_AUTH_REQUIRED,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  acpTerminal,
  agyDisabledTools,
  classifyFrame,
  initializeFrame,
  mapAcpUsage,
  mapAcpUsageUpdate,
  methodNotFoundFrame,
  permissionCancelledFrame,
  sessionCancelFrame,
  sessionNewFrame,
  sessionPromptFrame,
  setConfigOptionFrame,
  type JsonRpcId,
} from "../adapters/agy-acp/acp";
import {
  AGY_ACP_MIN_VERSION,
  AGY_INSTALL_HINT,
  MAX_AGY_VERSION_OUTPUT_LENGTH,
  probeAgyVersion,
  readAgyExecutable,
  type AgyVersionProbe,
} from "../adapters/agy-acp/binary";
import { agyAcpNetworkEnv, agyAcpProbeEnv, InvalidProviderEgressError } from "../adapters/agy-acp/env";
import { AcpInvalidArgumentGate } from "../adapters/agy-acp/error-envelope";
import {
  currentSelection,
  effortLabels,
  findSelector,
  matchValue,
  parseConfigOptions,
  type AcpConfigOption,
} from "../adapters/agy-acp/options";
import { AcpTurnOutput } from "../adapters/agy-acp/output-redaction";
import {
  AgyAcpCleanupError,
  AgyAcpTreeCleanupError,
  agySpawnCreatedNoProcess,
  createTurnWorkspace,
  defaultAgyAcpSpawn,
  reapProcessTree,
  type AgyAcpChild,
  type AgyAcpSpawn,
  type TurnWorkspace,
} from "../adapters/agy-acp/process";
import {
  AGY_ACP_QUOTA_EXHAUSTED_CODE,
  AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  AcpQuotaBannerGate,
} from "../adapters/agy-acp/quota-banner";
import { trackAgyChild } from "../adapters/agy-acp/shutdown";
import { createHarnessFailureScanner } from "../adapters/agy-acp/stderr";
import { getConfigDir } from "../config/paths";
import type { OcxProviderConfig } from "../types/provider";
import type { OcxUsage } from "../types/request";
import {
  DEFAULT_DELEGATION_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_TASKS,
  isExecutionModeAllowed,
  resolveDelegationBinary,
  type ResolvedAgyDelegationConfig,
} from "./config";
import {
  captureGitWorkspaceSnapshot,
  diffGitWorkspaceSnapshots,
  type GitDiffResult,
  type GitWorkspaceSnapshot,
  type RunGitCommand,
} from "./git-evidence";
import {
  buildDelegationPrompt,
  classifyAgentReportedOutcome,
  extractAgentReport,
  MAX_OUTPUT_CHARS,
  validateTaskRequest,
} from "./prompt";
import type {
  AgyDelegationCompletionSemantics,
  AgyDelegationExecutionMode,
  AgyDelegationStatus,
  AgyDelegationTaskRequest,
  AgyDelegationTaskResult,
} from "./types";
import { isPathWithinRoot, validateAuthorizedWorkspace, type WorkspaceFs } from "./workspace";

const AGY_DELEGATION_ARGS = ["acp", "--sandbox"] as const;
const VERSION_TIMEOUT_MS = 10_000;
const CANCEL_GRACE_MS = 1_500;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

export type AcquireSlotResult =
  | {
    ok: true;
    release: () => void;
    markChildLaunched?: () => boolean;
    markCleanupUnconfirmed?: () => boolean;
  }
  | { ok: false; reason: "concurrency_limit" | "workspace_busy" | "lock_unavailable" };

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
          if (released) return;
          released = true;
          active = Math.max(0, active - 1);
          if (workspacePath && !tainted) activeWorkspaces.delete(workspacePath);
        },
      };
    },
    activeCount: () => active,
  };
}

export type CrossProcessLockStatus = "admitted" | "child_launched" | "unconfirmed_cleanup";

interface CrossProcessLockEntry {
  id: string;
  pid: number;
  startedAt: number;
  workspacePath: string;
  status: CrossProcessLockStatus;
}

interface CrossProcessLockState {
  resetEpoch: number;
  entries: CrossProcessLockEntry[];
}

const liveProcessSlotIds = new Set<string>();
const localTaintedSlots = new Map<string, Map<string, { workspacePath: string; resetEpoch: number }>>();

function addLocalTaintedSlot(configDir: string, id: string, workspacePath: string, resetEpoch: number): void {
  let map = localTaintedSlots.get(configDir);
  if (!map) {
    map = new Map();
    localTaintedSlots.set(configDir, map);
  }
  map.set(id, { workspacePath, resetEpoch });
}

function reconcileLocalTaints(configDir: string, currentResetEpoch: number): Set<string> {
  const clearedIds = new Set<string>();
  const map = localTaintedSlots.get(configDir);
  if (!map) return clearedIds;
  for (const [id, info] of map) {
    if (info.resetEpoch < currentResetEpoch) {
      clearedIds.add(id);
      map.delete(id);
    }
  }
  if (map.size === 0) localTaintedSlots.delete(configDir);
  return clearedIds;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
  }
}

function isEntryOwnerAlive(entry: Pick<CrossProcessLockEntry, "id" | "pid">): boolean {
  return entry.pid === process.pid ? liveProcessSlotIds.has(entry.id) : isPidAlive(entry.pid);
}

function withLockMutex<T>(configDir: string, fn: (statePath: string) => T): T {
  const lockDir = join(configDir, "agy-delegation-locks");
  mkdirSync(lockDir, { recursive: true });
  const mutexPath = join(lockDir, "lock.mutex");
  const statePath = join(lockDir, "active.json");
  const deadline = Date.now() + 1_000;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(mutexPath, "wx");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") throw error;
      try {
        const st = statSync(mutexPath);
        if (Date.now() - st.mtimeMs > 10_000) unlinkSync(mutexPath);
      } catch {
        /* ignore race */
      }
      if (Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn(statePath);
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(mutexPath); } catch { /* ignore */ }
  }
}

function isValidLockStatus(value: unknown): value is CrossProcessLockStatus {
  return value === "admitted" || value === "child_launched" || value === "unconfirmed_cleanup";
}

function isValidRawLockEntry(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const candidate = item as {
    id?: unknown;
    pid?: unknown;
    workspacePath?: unknown;
    status?: unknown;
    unconfirmedCleanup?: unknown;
  };
  return (
    typeof candidate.id === "string"
    && typeof candidate.pid === "number"
    && typeof candidate.workspacePath === "string"
    && (candidate.status === undefined || isValidLockStatus(candidate.status))
    && (candidate.unconfirmedCleanup === undefined || typeof candidate.unconfirmedCleanup === "boolean")
  );
}

function normalizeLockEntry(item: unknown): CrossProcessLockEntry {
  const raw = item as {
    id: string;
    pid: number;
    startedAt?: unknown;
    workspacePath: string;
    status?: CrossProcessLockStatus;
    unconfirmedCleanup?: boolean;
  };
  return {
    id: raw.id,
    pid: raw.pid,
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    workspacePath: raw.workspacePath,
    status: raw.status ?? (raw.unconfirmedCleanup === true ? "unconfirmed_cleanup" : "admitted"),
  };
}

function readLockStateStrict(statePath: string): CrossProcessLockState {
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { resetEpoch: 0, entries: [] };
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) {
    if (!parsed.every(isValidRawLockEntry)) {
      throw new Error("Invalid lock state entries.");
    }
    return { resetEpoch: 0, entries: parsed.map(normalizeLockEntry) };
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid lock state object.");
  }
  const obj = parsed as { resetEpoch?: unknown; entries?: unknown };
  if (
    typeof obj.resetEpoch !== "number"
    || !Number.isSafeInteger(obj.resetEpoch)
    || obj.resetEpoch < 0
    || !Array.isArray(obj.entries)
    || !obj.entries.every(isValidRawLockEntry)
  ) {
    throw new Error("Invalid lock state schema.");
  }
  return { resetEpoch: obj.resetEpoch, entries: obj.entries.map(normalizeLockEntry) };
}

function writeLockStateAtomic(statePath: string, state: CrossProcessLockState): void {
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(state), "utf8");
    renameSync(tmpPath, statePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore temp cleanup failure */ }
    throw error;
  }
}

function pruneLiveEntries(
  configDir: string,
  entries: readonly CrossProcessLockEntry[],
  clearedIds: ReadonlySet<string> = new Set(),
): CrossProcessLockEntry[] {
  const localTainted = localTaintedSlots.get(configDir);
  return entries.filter(entry => {
    if (clearedIds.has(entry.id)) return false;
    if (entry.status === "unconfirmed_cleanup" || entry.status === "child_launched") {
      return true;
    }
    if (entry.pid === process.pid && localTainted?.has(entry.id)) {
      return true;
    }
    return isEntryOwnerAlive(entry);
  });
}

function acquireCrossProcessSlot(
  configDir: string,
  limit: number,
  workspacePath: string,
  platform: NodeJS.Platform,
): AcquireSlotResult {
  try {
    return withLockMutex(configDir, statePath => {
      const state = readLockStateStrict(statePath);
      const clearedIds = reconcileLocalTaints(configDir, state.resetEpoch);
      const entries = pruneLiveEntries(configDir, state.entries, clearedIds);
      const localTainted = localTaintedSlots.get(configDir);

      if (localTainted) {
        for (const held of localTainted.values()) {
          if (isPathWithinRoot(workspacePath, held.workspacePath, platform) || isPathWithinRoot(held.workspacePath, workspacePath, platform)) {
            writeLockStateAtomic(statePath, { resetEpoch: state.resetEpoch, entries });
            return { ok: false, reason: "workspace_busy" as const };
          }
        }
      }
      for (const held of entries) {
        if (isPathWithinRoot(workspacePath, held.workspacePath, platform) || isPathWithinRoot(held.workspacePath, workspacePath, platform)) {
          writeLockStateAtomic(statePath, { resetEpoch: state.resetEpoch, entries });
          return { ok: false, reason: "workspace_busy" as const };
        }
      }
      const activeCount = entries.filter(
        e => e.status !== "unconfirmed_cleanup" && !localTainted?.has(e.id) && isEntryOwnerAlive(e),
      ).length;
      if (activeCount >= Math.max(1, limit)) {
        writeLockStateAtomic(statePath, { resetEpoch: state.resetEpoch, entries });
        return { ok: false, reason: "concurrency_limit" as const };
      }

      const acquiredEpoch = state.resetEpoch;
      const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const entryStartedAt = Date.now();
      liveProcessSlotIds.add(id);
      entries.push({ id, pid: process.pid, startedAt: entryStartedAt, workspacePath, status: "admitted" });
      writeLockStateAtomic(statePath, { resetEpoch: acquiredEpoch, entries });

      let released = false;
      let tainted = false;
      return {
        ok: true,
        markChildLaunched: () => {
          try {
            return withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              const curCleared = reconcileLocalTaints(configDir, curState.resetEpoch);
              const curEntries = pruneLiveEntries(configDir, curState.entries, curCleared);
              const idx = curEntries.findIndex(e => e.id === id);
              if (idx < 0) return false;
              curEntries[idx] = { ...curEntries[idx]!, status: "child_launched" };
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curEntries });
              return true;
            });
          } catch {
            return false;
          }
        },
        markCleanupUnconfirmed: () => {
          tainted = true;
          let recordedEpoch = acquiredEpoch;
          try {
            return withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              const curCleared = reconcileLocalTaints(configDir, curState.resetEpoch);
              curCleared.delete(id);
              recordedEpoch = curState.resetEpoch;
              addLocalTaintedSlot(configDir, id, workspacePath, recordedEpoch);
              const curEntries = pruneLiveEntries(configDir, curState.entries, curCleared);
              const idx = curEntries.findIndex(e => e.id === id);
              if (idx >= 0) {
                curEntries[idx] = { ...curEntries[idx]!, status: "unconfirmed_cleanup" };
              } else {
                curEntries.push({
                  id,
                  pid: process.pid,
                  startedAt: entryStartedAt,
                  workspacePath,
                  status: "unconfirmed_cleanup",
                });
              }
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curEntries });
              return true;
            });
          } catch {
            addLocalTaintedSlot(configDir, id, workspacePath, recordedEpoch);
            return false;
          }
        },
        release: () => {
          if (released) return;
          released = true;
          liveProcessSlotIds.delete(id);
          if (tainted) return;
          try {
            withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              const curCleared = reconcileLocalTaints(configDir, curState.resetEpoch);
              const curEntries = pruneLiveEntries(configDir, curState.entries, curCleared).filter(e => e.id !== id);
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curEntries });
            });
          } catch {
            /* best-effort lock cleanup */
          }
        },
      };
    });
  } catch {
    return { ok: false, reason: "lock_unavailable" };
  }
}

/** Clear tainted unconfirmed-cleanup workspace locks after human operator verification/reset. */
export function clearUnconfirmedDelegationLocks(configDir = getConfigDir()): void {
  withLockMutex(configDir, statePath => {
    const state = readLockStateStrict(statePath);
    const nextEpoch = state.resetEpoch + 1;
    const curEntries = pruneLiveEntries(configDir, state.entries).filter(entry => {
      if (entry.status === "unconfirmed_cleanup") return false;
      if (entry.status === "child_launched" && !isEntryOwnerAlive(entry)) return false;
      return true;
    });
    writeLockStateAtomic(statePath, { resetEpoch: nextEpoch, entries: curEntries });
    localTaintedSlots.delete(configDir);
  });
}

export interface AgyDelegationRunOptions {
  config: ResolvedAgyDelegationConfig;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  providerEgress?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
}

export interface AgyDelegationDeps {
  spawn?: AgyAcpSpawn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  createTempWorkspace?: () => Promise<TurnWorkspace>;
  reap?: (child: AgyAcpChild, immediate: boolean) => Promise<void>;
  platform?: NodeJS.Platform;
  workspaceFs?: WorkspaceFs;
  runGit?: RunGitCommand;
  limiter?: AgyDelegationLimiter;
  clientVersion?: string;
  env?: NodeJS.ProcessEnv;
  which?: (name: string) => string | null;
}

function emptyGitDiff(): GitDiffResult {
  return {
    gitRepo: false,
    changedFiles: [],
    changedFilesStatus: "unavailable",
    headChanged: false,
    snapshotTruncated: false,
  };
}

function makeFailureResult(
  startedAt: number,
  status: AgyDelegationStatus,
  code: string,
  message: string,
  extra?: {
    summary?: string;
    gitDiff?: GitDiffResult;
    toolCallsObserved?: number;
    permissionRefusals?: number;
    outputTruncated?: boolean;
    cleanupUnconfirmed?: boolean;
    executionMode?: AgyDelegationExecutionMode;
    model?: string;
    cliVersion?: string;
    usage?: OcxUsage;
    completion?: AgyDelegationCompletionSemantics;
  },
): AgyDelegationTaskResult {
  const gitDiff = extra?.gitDiff ?? emptyGitDiff();
  const summary = extra?.summary ?? message;
  const permissionRefusals = extra?.permissionRefusals ?? 0;
  return {
    status,
    summary,
    changedFiles: gitDiff.changedFiles,
    observed: {
      gitRepo: gitDiff.gitRepo,
      changedFiles: gitDiff.changedFiles,
      changedFilesStatus: gitDiff.changedFilesStatus,
      headChanged: gitDiff.headChanged,
      snapshotTruncated: gitDiff.snapshotTruncated,
      attribution: "workspace_delta_not_process_isolated",
      toolCallsObserved: extra?.toolCallsObserved ?? 0,
      permissionRefusals,
      verificationExecutedByOpenCodex: false,
    },
    completion: extra?.completion ?? {
      protocolCompleted: false,
      agentReportedOutcome: classifyAgentReportedOutcome(extra?.summary ?? ""),
      permissionRefused: permissionRefusals > 0,
      partialExecution: status === "partial",
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(extra?.summary ?? ""),
    diagnostics: {
      code,
      message,
      outputTruncated: extra?.outputTruncated ?? false,
      ...(extra?.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      ...(extra?.executionMode ? { executionMode: extra.executionMode } : {}),
      ...(extra?.model ? { model: extra.model } : {}),
      ...(extra?.cliVersion ? { cliVersion: extra.cliVersion } : {}),
    },
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(extra?.usage ? { usage: extra.usage } : {}),
  };
}

function findModeSelector(state: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  const select = state.filter(option => option.type === "select");
  const byCategory = select.filter(option => option.category === "mode");
  if (byCategory.length === 1) return byCategory[0];
  if (byCategory.length > 1) return undefined;
  const byId = select.filter(option => option.id === "mode");
  return byId.length === 1 ? byId[0] : undefined;
}

async function runDelegationVersionProbe(
  binary: string,
  makeTempWorkspace: () => Promise<TurnWorkspace>,
  spawnChild: AgyAcpSpawn,
  reapChild: (child: AgyAcpChild, immediate: boolean) => Promise<void>,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const executable = readAgyExecutable(binary);
  if (!executable) return undefined;
  let tempWorkspace: TurnWorkspace | undefined;
  let child: AgyAcpChild | undefined;
  let spawnFailed = false;
  let closed = false;
  let version: string | undefined;
  try {
    tempWorkspace = await makeTempWorkspace();
    if (signal?.aborted || readAgyExecutable(binary)?.identity !== executable.identity) {
      throw new Error("Version probe cancelled before spawn");
    }
    const probe = spawnChild(executable.path, ["--version"], {
      cwd: tempWorkspace.dir,
      env: agyAcpProbeEnv(tempWorkspace),
    });
    child = probe;
    let out: string | undefined = "";
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(onAbort, VERSION_TIMEOUT_MS);
      probe.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = agySpawnCreatedNoProcess(probe, error);
        finish();
      });
      probe.once("close", (code: number | null) => {
        closed = true;
        finish(code);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      const { stdin, stdout, stderr } = probe;
      if (!stdin || !stdout || !stderr) {
        out = undefined;
        return;
      }
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (out !== undefined) {
          out = out.length + chunk.length <= MAX_AGY_VERSION_OUTPUT_LENGTH ? out + chunk : undefined;
        }
      });
      stderr.on("data", () => { /* discard raw stderr */ });
      stdin.on("error", () => { /* ignore pipe error */ });
      stdin.end();
    });
    if (exitCode === 0 && !signal?.aborted) version = out;
  } catch {
    /* probe failed */
  } finally {
    if (tempWorkspace) {
      let retainWorkspace = false;
      if (child && !spawnFailed && !(closed && platform === "win32")) {
        try {
          await reapChild(child, true);
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) {
            retainWorkspace = true;
            if (!(error instanceof AgyAcpTreeCleanupError) || error.platform !== "win32") {
              version = undefined;
            }
          }
        }
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (!retainWorkspace) {
        await tempWorkspace.remove().catch(() => { /* best-effort temp cleanup */ });
      }
    }
  }
  return signal?.aborted ? undefined : version;
}

/**
 * Execute one explicit, opt-in delegated task through the unmodified official Antigravity CLI (`agy acp --sandbox`).
 * Separate from OpenCodex's `antigravity-acp` model-routing adapter.
 */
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
  if (!isExecutionModeAllowed(effectiveMode, options.config.executionMode)) {
    return makeFailureResult(
      startedAt,
      "invalid_request",
      "mode_not_authorized",
      `Requested mode "${effectiveMode}" exceeds the configured executionMode ceiling ("${options.config.executionMode}").`,
      { executionMode: effectiveMode },
    );
  }

  const mergedAllowed = [...options.config.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])];
  const workspaceResult = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
    configDir,
    platform,
    fs: deps.workspaceFs,
  });
  if (!workspaceResult.ok) {
    return makeFailureResult(startedAt, "invalid_request", workspaceResult.code, workspaceResult.message, {
      executionMode: effectiveMode,
    });
  }

  const maxConcurrent = options.config.maxConcurrentTasks || DEFAULT_MAX_CONCURRENT_TASKS;
  const slot = deps.limiter
    ? deps.limiter.tryAcquire(maxConcurrent, workspaceResult.workspacePath, platform)
    : acquireCrossProcessSlot(configDir, maxConcurrent, workspaceResult.workspacePath, platform);
  if (!slot.ok) {
    if (slot.reason === "lock_unavailable") {
      return makeFailureResult(
        startedAt,
        "unavailable",
        "delegation_lock_unavailable",
        "Could not acquire the shared Antigravity delegation lock; refusing to admit overlapping work.",
        { executionMode: effectiveMode },
      );
    }
    return makeFailureResult(
      startedAt,
      "busy",
      slot.reason === "workspace_busy" ? "workspace_busy" : "delegation_busy",
      slot.reason === "workspace_busy"
        ? "Another Antigravity task is already running in this or an overlapping workspace."
        : `Antigravity task delegation concurrency limit (${maxConcurrent}) reached. Retry after an active task finishes.`,
      { executionMode: effectiveMode },
    );
  }

  try {
    if (options.signal?.aborted) {
      return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before starting.", {
        executionMode: effectiveMode,
      });
    }

    const tracked = new WeakMap<AgyAcpChild, () => void>();
    const spawnChild: AgyAcpSpawn = (binary, args, spawnOptions) => {
      const child = (deps.spawn ?? defaultAgyAcpSpawn)(binary, args, spawnOptions);
      if (!deps.spawn && child.pid !== undefined) tracked.set(child, trackAgyChild(child));
      return child;
    };
    const reapChild = async (child: AgyAcpChild, immediate: boolean): Promise<void> => {
      await (deps.reap
        ? deps.reap(child, immediate)
        : reapProcessTree(child, {
          graceMs: immediate ? 0 : KILL_GRACE_MS,
          reapTimeoutMs: REAP_TIMEOUT_MS,
          platform,
        }));
      tracked.get(child)?.();
      tracked.delete(child);
    };
    const makeTempWorkspace = deps.createTempWorkspace ?? (() => createTurnWorkspace(configDir));

    const binary = deps.resolveBinary
      ? deps.resolveBinary()
      : resolveDelegationBinary({
        hostBinaryPath: options.hostBinaryPath,
        configBinaryPath: options.config.binaryPath,
        env: deps.env,
        which: deps.which,
      });
    if (!binary) {
      return makeFailureResult(startedAt, "unavailable", "agy_binary_missing", AGY_INSTALL_HINT, { executionMode: effectiveMode });
    }
    const initialExec = readAgyExecutable(binary);
    if (!initialExec) {
      return makeFailureResult(startedAt, "unavailable", "agy_binary_unreadable", AGY_INSTALL_HINT, { executionMode: effectiveMode });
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
      probeAgyVersion(target, bin => runDelegationVersionProbe(bin, makeTempWorkspace, spawnChild, reapChild, platform, signal)));
    let version: AgyVersionProbe;
    try {
      version = await probeVersion(initialExec.path, probeController.signal);
    } finally {
      clearTimeout(probeTimer);
      options.signal?.removeEventListener("abort", onParentAbortForProbe);
    }
    if (options.signal?.aborted) {
      return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled during CLI verification.", {
        executionMode: effectiveMode,
      });
    }
    if (remainingMs() <= 0) {
      return makeFailureResult(startedAt, "timed_out", "agy_delegation_timeout", `The delegated task exceeded the ${timeoutMs} ms timeout.`, {
        executionMode: effectiveMode,
      });
    }
    if (!version.ok) {
      const detail = version.reason === "too_old"
        ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required; found ${version.version}.`
        : "The Antigravity CLI version could not be verified.";
      return makeFailureResult(startedAt, "unavailable", "agy_version_unsupported", detail, { executionMode: effectiveMode });
    }

    let tempWorkspace: TurnWorkspace;
    try {
      tempWorkspace = await makeTempWorkspace();
    } catch {
      return makeFailureResult(startedAt, "unavailable", "agy_temp_workspace_failed", "Could not create a private temporary directory for Antigravity CLI.", {
        executionMode: effectiveMode,
      });
    }

    let retainTempWorkspace = false;
    let cleanupUnconfirmed = false;
    let cleanupErrorMessage: string | undefined;
    let beforeGit: GitWorkspaceSnapshot | null = null;
    let child: AgyAcpChild | undefined;
    let spawnFailed = false;
    let childClosed = false;
    let pinnedWorkspaceHandle: FileHandle | undefined;

    try {
      const executable = readAgyExecutable(binary);
      if (options.signal?.aborted) {
        return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.", {
          executionMode: effectiveMode,
        });
      }
      if (remainingMs() <= 0) {
        return makeFailureResult(startedAt, "timed_out", "agy_delegation_timeout", `The delegated task exceeded the ${timeoutMs} ms timeout.`, {
          executionMode: effectiveMode,
        });
      }
      if (!executable || executable.identity !== initialExec.identity) {
        return makeFailureResult(startedAt, "unavailable", "agy_binary_changed", "The Antigravity CLI executable changed during startup.", {
          executionMode: effectiveMode,
        });
      }

      let childEnv: Record<string, string>;
      try {
        childEnv = agyAcpNetworkEnv(tempWorkspace, options.providerEgress, deps.env);
      } catch (error) {
        if (error instanceof InvalidProviderEgressError) {
          return makeFailureResult(startedAt, "invalid_request", "agy_invalid_proxy", "The Antigravity proxy configuration is invalid.", {
            executionMode: effectiveMode,
          });
        }
        throw error;
      }

      beforeGit = await captureGitWorkspaceSnapshot(workspaceResult.workspacePath, deps.runGit, {
        timeoutMs: remainingMs(),
        platform,
      });
      if (options.signal?.aborted) {
        return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.", {
          executionMode: effectiveMode,
        });
      }
      if (remainingMs() <= 0) {
        return makeFailureResult(startedAt, "timed_out", "agy_delegation_timeout", `The delegated task exceeded the ${timeoutMs} ms timeout.`, {
          executionMode: effectiveMode,
        });
      }

      // Final TOCTOU re-validation immediately before spawn, plus directory-identity binding.
      const revalidated = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
        configDir,
        platform,
        fs: deps.workspaceFs,
      });
      if (!revalidated.ok || revalidated.workspacePath !== workspaceResult.workspacePath) {
        return makeFailureResult(
          startedAt,
          "invalid_request",
          revalidated.ok ? "invalid_workspace" : revalidated.code,
          revalidated.ok ? "Workspace target changed during startup validation." : revalidated.message,
          { executionMode: effectiveMode },
        );
      }

      let pinnedIdentity: { dev: number; ino: number } | undefined;
      if (!deps.workspaceFs && !deps.spawn) {
        try {
          const preStat = await lstat(workspaceResult.workspacePath);
          if (!preStat.isDirectory() || preStat.isSymbolicLink()) {
            return makeFailureResult(startedAt, "invalid_request", "invalid_workspace", "Workspace target is no longer a real directory.", {
              executionMode: effectiveMode,
            });
          }
          pinnedIdentity = { dev: preStat.dev, ino: preStat.ino };
          if (platform !== "win32") {
            pinnedWorkspaceHandle = await open(workspaceResult.workspacePath, "r");
          }
        } catch {
          return makeFailureResult(startedAt, "invalid_request", "invalid_workspace", "Workspace target could not be pinned before launch.", {
            executionMode: effectiveMode,
          });
        }
      }

      if (remainingMs() <= 0) {
        return makeFailureResult(startedAt, "timed_out", "agy_delegation_timeout", `The delegated task exceeded the ${timeoutMs} ms timeout.`, {
          executionMode: effectiveMode,
        });
      }

      if (slot.markChildLaunched && !slot.markChildLaunched()) {
        return makeFailureResult(
          startedAt,
          "unavailable",
          "delegation_lock_unavailable",
          "Could not persist child-launch state in the shared Antigravity delegation lock; refusing to spawn child process.",
          { executionMode: effectiveMode },
        );
      }

      try {
        child = spawnChild(executable.path, [...AGY_DELEGATION_ARGS], {
          cwd: workspaceResult.workspacePath,
          env: childEnv,
        });
      } catch {
        return makeFailureResult(startedAt, "unavailable", "agy_spawn_failed", AGY_INSTALL_HINT, { executionMode: effectiveMode });
      }

      const activeChild = child;
      let earlySpawnError: NodeJS.ErrnoException | undefined;
      let earlyCloseCode: number | null | undefined;
      const onEarlyError = (error: NodeJS.ErrnoException): void => {
        earlySpawnError = error;
        spawnFailed = agySpawnCreatedNoProcess(activeChild, error);
      };
      const onEarlyClose = (code: number | null): void => {
        childClosed = true;
        earlyCloseCode = code;
      };
      activeChild.on("error", onEarlyError);
      activeChild.on("close", onEarlyClose);

      let postcheckFailed = false;
      try {
        if (pinnedIdentity) {
          let identityMatches = false;
          try {
            const [postStat, postReal] = await Promise.all([
              lstat(workspaceResult.workspacePath),
              realpath(workspaceResult.workspacePath),
            ]);
            identityMatches = postStat.isDirectory()
              && !postStat.isSymbolicLink()
              && postStat.dev === pinnedIdentity.dev
              && postStat.ino === pinnedIdentity.ino
              && postReal === workspaceResult.workspacePath;
          } catch {
            identityMatches = false;
          }
          if (!identityMatches) {
            postcheckFailed = true;
          }
        }
      } finally {
        activeChild.off("error", onEarlyError);
        activeChild.off("close", onEarlyClose);
      }

      const reapAndBuildCleanupSuffix = async (immediate: boolean): Promise<string> => {
        if (spawnFailed || (childClosed && platform === "win32")) return "";
        try {
          await reapChild(activeChild, immediate);
          return "";
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) {
            retainTempWorkspace = true;
            cleanupUnconfirmed = true;
            cleanupErrorMessage = error.message;
            const persisted = slot.markCleanupUnconfirmed?.() !== false;
            return persisted ? error.message : `${error.message}; shared lock persistence failed, workspace remains blocked locally`;
          }
          throw error;
        }
      };

      if (postcheckFailed) {
        const cleanupMsg = await reapAndBuildCleanupSuffix(true);
        return makeFailureResult(
          startedAt,
          "invalid_request",
          "invalid_workspace",
          cleanupMsg ? `Workspace target changed during child launch. (${cleanupMsg})` : "Workspace target changed during child launch.",
          { executionMode: effectiveMode, ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}) },
        );
      }

      if (earlySpawnError) {
        const cleanupMsg = await reapAndBuildCleanupSuffix(true);
        return makeFailureResult(
          startedAt,
          "unavailable",
          "agy_spawn_failed",
          cleanupMsg ? `${AGY_INSTALL_HINT} (${cleanupMsg})` : AGY_INSTALL_HINT,
          { executionMode: effectiveMode, ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}) },
        );
      }

      if (earlyCloseCode !== undefined) {
        const cleanupMsg = await reapAndBuildCleanupSuffix(true);
        const exitMsg = `Antigravity CLI exited before ACP startup (exit code ${earlyCloseCode ?? "null"}).`;
        return makeFailureResult(
          startedAt,
          "failed",
          "agy_acp_protocol",
          cleanupMsg ? `${exitMsg} (${cleanupMsg})` : exitMsg,
          { executionMode: effectiveMode, ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}) },
        );
      }

      const sessionBudgetMs = remainingMs();
      if (sessionBudgetMs <= 0) {
        const cleanupMsg = await reapAndBuildCleanupSuffix(true);
        const timeoutMsg = `The delegated task exceeded the ${timeoutMs} ms timeout.`;
        return makeFailureResult(
          startedAt,
          "timed_out",
          "agy_delegation_timeout",
          cleanupMsg ? `${timeoutMsg} (${cleanupMsg})` : timeoutMsg,
          { executionMode: effectiveMode, ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}) },
        );
      }

      const outcome = await driveDelegationSession({
        child: activeChild,
        workspacePath: workspaceResult.workspacePath,
        workspaceName: workspaceResult.workspaceName,
        request,
        effectiveMode,
        cliVersion: version.version,
        clientVersion: deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
        timeoutMs: sessionBudgetMs,
        signal: options.signal,
        onProgress: options.onProgress,
        onSpawnNoProcess: () => { spawnFailed = true; },
        onChildClosed: () => { childClosed = true; },
      });

      const leaderAlreadyExited = childClosed || activeChild.exitCode !== null || activeChild.signalCode !== null;
      const shouldReap = !spawnFailed && !(leaderAlreadyExited && platform === "win32");
      if (shouldReap) {
        try {
          const immediate = outcome.kind === "cancelled" || outcome.kind === "timed_out";
          await reapChild(activeChild, immediate);
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) {
            retainTempWorkspace = true;
            cleanupUnconfirmed = true;
            cleanupErrorMessage = error.message;
            const persisted = slot.markCleanupUnconfirmed?.() !== false;
            if (!persisted) {
              cleanupErrorMessage = `${error.message}; shared lock persistence failed, workspace remains blocked locally`;
            }
            if (outcome.kind === "acp_terminal" && outcome.stopReason === "end_turn") {
              const finalCleanupMsg = cleanupErrorMessage ?? error.message;
              const afterGit = await captureGitWorkspaceSnapshot(workspaceResult.workspacePath, deps.runGit, { platform });
              const gitDiff = await diffGitWorkspaceSnapshots(beforeGit, afterGit, deps.runGit, undefined, { platform });
              return makeFailureResult(
                startedAt,
                "failed",
                "agy_cleanup_unconfirmed",
                finalCleanupMsg,
                {
                  summary: outcome.outputText || finalCleanupMsg,
                  gitDiff,
                  toolCallsObserved: outcome.toolCallsObserved,
                  permissionRefusals: outcome.permissionRefusals,
                  outputTruncated: outcome.outputTruncated,
                  cleanupUnconfirmed: true,
                  executionMode: effectiveMode,
                  model: outcome.selectedModel,
                  cliVersion: version.version,
                  usage: outcome.usage,
                  completion: {
                    protocolCompleted: true,
                    stopReason: "end_turn",
                    agentReportedOutcome: classifyAgentReportedOutcome(outcome.outputText),
                    permissionRefused: outcome.permissionRefusals > 0,
                    partialExecution: false,
                    independentlyVerified: false,
                  },
                },
              );
            }
          } else {
            throw error;
          }
        }
      }

      const afterGit = await captureGitWorkspaceSnapshot(workspaceResult.workspacePath, deps.runGit, { platform });
      const gitDiff = await diffGitWorkspaceSnapshots(beforeGit, afterGit, deps.runGit, undefined, { platform });
      return classifySessionResult({
        startedAt,
        outcome,
        gitDiff,
        effectiveMode,
        cliVersion: version.version,
        cleanupUnconfirmed,
        cleanupErrorMessage,
      });
    } finally {
      await pinnedWorkspaceHandle?.close().catch(() => { /* ignore */ });
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (!retainTempWorkspace) {
        await tempWorkspace.remove().catch(() => { /* best-effort temp cleanup */ });
      }
    }
  } finally {
    slot.release();
  }
}

interface SessionOutcome {
  kind:
    | "acp_terminal"
    | "cancelled"
    | "timed_out"
    | "failed"
    | "unavailable"
    | "invalid_request"
    | "login_required"
    | "quota_exhausted";
  code: string;
  message: string;
  stopReason?: string;
  outputText: string;
  outputTruncated: boolean;
  toolCallsObserved: number;
  permissionRefusals: number;
  selectedModel?: string;
  usage?: OcxUsage;
}

function classifySessionResult(params: {
  startedAt: number;
  outcome: SessionOutcome;
  gitDiff: GitDiffResult;
  effectiveMode: AgyDelegationExecutionMode;
  cliVersion: string;
  cleanupUnconfirmed?: boolean;
  cleanupErrorMessage?: string;
}): AgyDelegationTaskResult {
  const { startedAt, outcome, gitDiff, effectiveMode, cliVersion, cleanupUnconfirmed, cleanupErrorMessage } = params;
  const agentReportedOutcome = classifyAgentReportedOutcome(outcome.outputText);
  const permissionRefused = outcome.permissionRefusals > 0;
  const hasEdits = gitDiff.changedFiles.length > 0;
  const hasOutput = outcome.outputText.trim().length > 0;
  const hasPartialWork = hasEdits || hasOutput;

  let status: AgyDelegationStatus;
  let code = outcome.code;
  let message = outcome.message;
  let protocolCompleted = false;
  let partialExecution = false;

  if (outcome.kind === "acp_terminal") {
    protocolCompleted = outcome.stopReason === "end_turn" || outcome.stopReason === "max_tokens";
    if (permissionRefused) {
      const blockedWithoutProgress = (!hasOutput && !hasEdits) || (agentReportedOutcome === "reported_blocked" && !hasEdits);
      if (blockedWithoutProgress) {
        status = "permission_refused";
        code = "agy_permission_refused";
        message = "Antigravity requested interactive permission that was refused under headless delegation.";
      } else {
        status = "partial";
        code = "agy_partial_permission_refused";
        message = "Antigravity finished with partial output or edits after a permission request was refused.";
        partialExecution = true;
      }
    } else if (outcome.stopReason === "max_tokens") {
      status = "partial";
      code = "agy_max_tokens_truncated";
      message = "Antigravity reached its max_tokens limit before completing the task.";
      partialExecution = true;
    } else {
      status = "completed";
      code = "acp_end_turn";
      message = "Antigravity ACP turn ended (end_turn). Independent verification is still required.";
    }
  } else if (outcome.kind === "failed" && permissionRefused && (outcome.code === "agy_acp_cancelled" || outcome.code === "agy_permission_refused")) {
    status = hasPartialWork ? "partial" : "permission_refused";
    partialExecution = hasPartialWork;
  } else {
    status = outcome.kind;
  }

  if (cleanupUnconfirmed && cleanupErrorMessage) {
    message = `${message} (${cleanupErrorMessage})`;
  }

  return {
    status,
    summary: outcome.outputText || message,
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
      agentReportedOutcome,
      permissionRefused,
      partialExecution,
      independentlyVerified: false,
    },
    agentReported: extractAgentReport(outcome.outputText),
    diagnostics: {
      code,
      message,
      outputTruncated: outcome.outputTruncated,
      ...(cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
      executionMode: effectiveMode,
      ...(outcome.selectedModel ? { model: outcome.selectedModel } : {}),
      cliVersion,
    },
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
  };
}

async function driveDelegationSession(params: {
  child: AgyAcpChild;
  workspacePath: string;
  workspaceName: string;
  request: AgyDelegationTaskRequest;
  effectiveMode: AgyDelegationExecutionMode;
  cliVersion: string;
  clientVersion: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onSpawnNoProcess: () => void;
  onChildClosed: () => void;
}): Promise<SessionOutcome> {
  const { child, workspacePath, workspaceName, request, effectiveMode, cliVersion, clientVersion, timeoutMs, signal, onProgress } = params;
  const { stdin, stdout, stderr } = child;

  type Pending = "initialize" | "session/new" | "set_mode" | "set_model" | "set_thought" | "prompt";
  const outstanding = new Map<JsonRpcId, Pending>();
  let nextId = 1;
  let sessionId: string | undefined;
  let state: AcpConfigOption[] = [];
  let selectedModel: string | undefined;
  let prompting = false;
  let settled = false;
  let sawFrame = false;
  let totalBytes = 0;
  let lineParts: string[] = [];
  let lineBytes = 0;
  let outputText = "";
  let outputTruncated = false;
  let toolCallsObserved = 0;
  let permissionRefusals = 0;
  let provisionalUsage: OcxUsage | undefined;
  let promptReplyUsage: OcxUsage | undefined;
  let harnessFailed = false;
  let cancelPending: { kind: "cancelled" | "timed_out"; code: string; message: string } | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;

  const appendOutput = (text: string): void => {
    if (!text || outputTruncated) return;
    if (outputText.length + text.length > MAX_OUTPUT_CHARS) {
      outputText += text.slice(0, MAX_OUTPUT_CHARS - outputText.length);
      outputTruncated = true;
      return;
    }
    outputText += text;
  };

  const output = new AcpTurnOutput((type, text) => {
    if (type === "text_delta") appendOutput(text);
  });
  const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
  const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));

  let resolveSession!: (outcome: SessionOutcome) => void;
  const done = new Promise<SessionOutcome>(resolve => { resolveSession = resolve; });

  const finish = (
    kind: SessionOutcome["kind"],
    code: string,
    message: string,
    flushGates = false,
    stopReason?: string,
  ): void => {
    if (settled) return;
    settled = true;
    clearTimeout(turnTimer);
    clearTimeout(cancelTimer);
    signal?.removeEventListener("abort", onCallerAbort);
    child.off("error", onChildError);
    child.off("close", onChildClose);
    stdout?.off("data", onStdoutData);
    stdout?.off("end", onStdoutEnd);
    if (flushGates) {
      invalidEnvelope.flush();
      quotaBanner.flush();
      output.flush();
    }
    const usage = promptReplyUsage ?? provisionalUsage;
    resolveSession({
      kind,
      code,
      message,
      ...(stopReason ? { stopReason } : {}),
      outputText,
      outputTruncated,
      toolCallsObserved,
      permissionRefusals,
      selectedModel,
      usage,
    });
  };

  const send = (frame: Record<string, unknown>): void => {
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      stdin.write(`${JSON.stringify(frame)}\n`);
    }
  };

  const sendRequest = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
    const id = nextId++;
    outstanding.set(id, kind);
    send(build(id));
  };

  const beginCancel = (kind: "cancelled" | "timed_out", code: string, message: string): void => {
    if (settled || cancelPending) return;
    if (!sessionId || !prompting) {
      finish(kind, code, message);
      return;
    }
    cancelPending = { kind, code, message };
    send(sessionCancelFrame(sessionId));
    cancelTimer = setTimeout(() => finish(kind, code, message), CANCEL_GRACE_MS);
  };

  const onCallerAbort = (): void => {
    beginCancel("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
  };

  const confirmModeBeforePrompt = (): boolean => {
    const modeSelector = findModeSelector(state);
    if (effectiveMode !== "default") {
      if (!modeSelector) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI dropped the authorized execution mode selector before prompting.");
        return false;
      }
      const matched = matchValue(modeSelector.values, [effectiveMode]);
      if (!matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI changed the authorized execution mode before prompting.");
        return false;
      }
      return true;
    }
    if (modeSelector) {
      const matched = matchValue(modeSelector.values, ["default"]);
      if (!matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI changed from default execution mode before prompting.");
        return false;
      }
    }
    return true;
  };

  const sendPrompt = (): void => {
    if (settled || !sessionId) return;
    if (!confirmModeBeforePrompt()) return;
    const prompt = buildDelegationPrompt(request, workspaceName);
    const frame = sessionPromptFrame(nextId, sessionId, prompt);
    const line = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP frame limit.");
      return;
    }
    prompting = true;
    onProgress?.({ phase: "running", toolCallsObserved });
    sendRequest("prompt", id => sessionPromptFrame(id, sessionId!, prompt));
  };

  const afterModelSelected = (): void => {
    if (request.reasoningEffort) {
      const labels = effortLabels(request.reasoningEffort);
      const found = findSelector(state, "thought_level");
      if (!found.ok || !labels) {
        finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
        return;
      }
      const match = matchValue(found.selector.values, labels);
      if (!match.ok) {
        finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
        return;
      }
      if (currentSelection(found.selector)?.value !== match.value.value) {
        sendRequest("set_thought", id => setConfigOptionFrame(id, sessionId!, found.selector.id, match.value.value));
        return;
      }
    }
    sendPrompt();
  };

  const afterModeSelected = (): void => {
    const modelSelector = findSelector(state, "model");
    if (modelSelector.ok) {
      selectedModel = currentSelection(modelSelector.selector)?.value;
    }
    if (request.model) {
      if (!modelSelector.ok) {
        finish("invalid_request", "agy_model_not_offered", "The Antigravity CLI did not expose a model selector.");
        return;
      }
      const matched = matchValue(modelSelector.selector.values, [request.model]);
      if (!matched.ok) {
        finish("invalid_request", "agy_model_not_offered", "The requested model is not offered by this Antigravity CLI.");
        return;
      }
      if (currentSelection(modelSelector.selector)?.value !== matched.value.value) {
        sendRequest("set_model", id => setConfigOptionFrame(id, sessionId!, modelSelector.selector.id, matched.value.value));
        return;
      }
    }
    afterModelSelected();
  };

  const onReply = (kind: Pending, result: unknown, error?: { code?: unknown; signInRequired?: boolean }): void => {
    if (error) {
      if (cancelPending) {
        finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
        return;
      }
      if (error.code === ACP_AUTH_REQUIRED || error.signInRequired) {
        finish("login_required", "agy_login_required", "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.");
        return;
      }
      const codeNum = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
      finish("failed", "agy_acp_protocol", `${kind} failed${codeNum !== undefined ? ` (code ${codeNum})` : ""}.`);
      return;
    }
    const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
    if (kind === "initialize") {
      if (r.protocolVersion !== 1) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned an unsupported ACP protocol version.");
        return;
      }
      onProgress?.({ phase: "initializing", toolCallsObserved });
      sendRequest("session/new", id => sessionNewFrame(id, workspacePath, undefined, [], "session", cliVersion));
      return;
    }
    if (kind === "session/new") {
      if (typeof r.sessionId !== "string" || !r.sessionId) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI did not return a session identifier.");
        return;
      }
      sessionId = r.sessionId;
      const parsedState = parseConfigOptions(r.configOptions);
      state = parsedState ?? [];
      const modeSelector = findModeSelector(state);
      if (effectiveMode !== "default") {
        if (!modeSelector) {
          finish("invalid_request", "agy_mode_not_offered", "The Antigravity CLI did not expose a mode selector.");
          return;
        }
        const matched = matchValue(modeSelector.values, [effectiveMode]);
        if (!matched.ok) {
          finish("invalid_request", "agy_mode_not_offered", `The requested mode "${effectiveMode}" is not offered by this Antigravity CLI.`);
          return;
        }
        if (currentSelection(modeSelector)?.value !== matched.value.value) {
          sendRequest("set_mode", id => setConfigOptionFrame(id, sessionId!, modeSelector.id, matched.value.value));
          return;
        }
      } else if (modeSelector) {
        const matched = matchValue(modeSelector.values, ["default"]);
        if (matched.ok && currentSelection(modeSelector)?.value !== matched.value.value) {
          sendRequest("set_mode", id => setConfigOptionFrame(id, sessionId!, modeSelector.id, matched.value.value));
          return;
        }
      }
      afterModeSelected();
      return;
    }
    if (kind === "set_mode") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting mode.");
        return;
      }
      state = parsedState;
      const modeSelector = findModeSelector(state);
      const matched = modeSelector ? matchValue(modeSelector.values, [effectiveMode]) : { ok: false as const };
      if (!modeSelector || !matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI did not confirm the requested execution mode.");
        return;
      }
      afterModeSelected();
      return;
    }
    if (kind === "set_model") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting model.");
        return;
      }
      state = parsedState;
      const modelSelector = findSelector(state, "model");
      if (modelSelector.ok) {
        selectedModel = currentSelection(modelSelector.selector)?.value;
      }
      if (request.model) {
        const matched = modelSelector.ok ? matchValue(modelSelector.selector.values, [request.model]) : { ok: false as const };
        if (!matched.ok || selectedModel !== matched.value.value) {
          finish("failed", "agy_model_unconfirmed", "Antigravity CLI did not confirm the requested model.");
          return;
        }
      }
      afterModelSelected();
      return;
    }
    if (kind === "set_thought") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting reasoning effort.");
        return;
      }
      state = parsedState;
      if (request.reasoningEffort) {
        const labels = effortLabels(request.reasoningEffort);
        const found = findSelector(state, "thought_level");
        const matched = found.ok && labels ? matchValue(found.selector.values, labels) : { ok: false as const };
        if (!found.ok || !matched.ok || currentSelection(found.selector)?.value !== matched.value.value) {
          finish("failed", "agy_effort_unconfirmed", "Antigravity CLI did not confirm the requested reasoning effort.");
          return;
        }
      }
      sendPrompt();
      return;
    }
    // prompt reply
    if (cancelPending) {
      finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
      return;
    }
    promptReplyUsage = mapAcpUsage(r.usage) ?? promptReplyUsage;
    const stopReason = typeof r.stopReason === "string" ? r.stopReason : undefined;
    const terminal = acpTerminal(r.stopReason, signal?.aborted === true);
    if (terminal.kind === "aborted") {
      finish("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
      return;
    }
    if (terminal.kind === "refusal") {
      finish("failed", "agy_acp_refusal", "Antigravity refused the delegated task.", true, stopReason);
      return;
    }
    if (terminal.kind === "error") {
      if (terminal.code === "agy_acp_cancelled" && permissionRefusals > 0) {
        finish(
          "failed",
          "agy_permission_refused",
          "Antigravity requested interactive permission that was refused under headless delegation.",
          true,
          stopReason,
        );
        return;
      }
      if (terminal.code === "agy_acp_turn_limit") {
        finish("failed", "agy_acp_turn_limit", "Antigravity reached its turn limit before completing the task.", true, stopReason);
        return;
      }
      finish("failed", terminal.code, "Antigravity failed or cancelled the delegated task.", true, stopReason);
      return;
    }
    if (!terminal.stopReason && invalidEnvelope.finish()) {
      finish("invalid_request", "agy_upstream_invalid_argument", "Antigravity CLI reported an invalid upstream request.");
      return;
    }
    if (!terminal.stopReason && quotaBanner.finishAsQuotaExhausted()) {
      finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE);
      return;
    }
    if (harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    finish("acp_terminal", "acp_end_turn", "Antigravity ACP turn ended.", true, stopReason);
  };

  const handleFrame = (raw: unknown): void => {
    const frame = classifyFrame(raw);
    if (frame.kind === "invalid") {
      finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      return;
    }
    if (frame.kind === "request") {
      if (frame.method === "session/request_permission") {
        permissionRefusals++;
        send(permissionCancelledFrame(frame.id));
        return;
      }
      send(methodNotFoundFrame(frame.id));
      return;
    }
    if (frame.kind === "response") {
      const kind = outstanding.get(frame.id);
      if (!kind) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted an unexpected JSON-RPC reply.");
        return;
      }
      outstanding.delete(frame.id);
      onReply(kind, frame.result, frame.error);
      return;
    }
    if (frame.method !== "session/update") return;
    const fParams = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
    if (!sessionId || fParams?.sessionId !== sessionId) return;
    const update = fParams.update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      const parsedState = parseConfigOptions(update.configOptions);
      if (parsedState) state = parsedState;
      return;
    }
    if (!prompting) return;
    if (kind === "usage_update") {
      const nextUsage = mapAcpUsageUpdate(update, provisionalUsage);
      if (nextUsage) provisionalUsage = nextUsage;
      onProgress?.({ phase: "running", toolCallsObserved });
      return;
    }
    if (kind === "tool_call") {
      toolCallsObserved++;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      onProgress?.({ phase: "tool_call", toolCallsObserved });
      return;
    }
    if (kind === "tool_call_update") {
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      onProgress?.({ phase: "tool_update", toolCallsObserved });
      return;
    }
    if (kind === "agent_message_chunk") {
      const content = update.content;
      const text = typeof content === "string"
        ? content
        : content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string"
          ? (content as { text: string }).text
          : "";
      if (text) invalidEnvelope.pushText(text);
      return;
    }
    if (kind === "agent_thought_chunk") {
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
    }
  };

  const flushLine = (rawLine: string): void => {
    if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
      return;
    }
    const line = rawLine.trim();
    if (!line || settled) return;
    let parsedFrame: unknown;
    try {
      parsedFrame = JSON.parse(line);
    } catch {
      if (sawFrame || line.startsWith("{")) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      }
      return;
    }
    sawFrame = true;
    try {
      handleFrame(parsedFrame);
    } catch {
      finish("failed", "agy_acp_protocol", "Antigravity CLI frame handling failed.");
    }
  };

  const onChildError = (error: NodeJS.ErrnoException): void => {
    if (agySpawnCreatedNoProcess(child, error)) params.onSpawnNoProcess();
    finish("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
  };

  const onChildClose = (code: number | null): void => {
    params.onChildClosed();
    if (settled) return;
    if (cancelPending) {
      finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
      return;
    }
    const tail = lineParts.join("");
    lineParts = [];
    lineBytes = 0;
    flushLine(tail);
    if (settled) return;
    if (harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    if (!stdin || !stdout || !stderr) {
      finish("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
      return;
    }
    if (permissionRefusals > 0) {
      finish(
        "failed",
        "agy_permission_refused",
        "Antigravity exited after a permission request was refused.",
        true,
      );
      return;
    }
    finish(
      "failed",
      "agy_acp_protocol",
      `Antigravity CLI exited before completing the task${typeof code === "number" ? ` (exit code ${code})` : ""}.`,
    );
  };

  const onStdoutData = (chunk: string): void => {
    if (settled) return;
    totalBytes += Buffer.byteLength(chunk, "utf8");
    if (totalBytes > MAX_ACP_TOTAL_BYTES) {
      finish("failed", "agy_acp_output_limit", "Antigravity CLI stdout exceeded the per-task byte limit.");
      return;
    }
    let start = 0;
    while (true) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) break;
      const segment = chunk.slice(start, nl);
      const segBytes = Buffer.byteLength(segment, "utf8");
      if (lineBytes + segBytes > MAX_ACP_LINE_BYTES) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
        return;
      }
      const line = lineParts.length ? `${lineParts.join("")}${segment}` : segment;
      lineParts = [];
      lineBytes = 0;
      start = nl + 1;
      flushLine(line);
      if (settled) return;
    }
    const rem = chunk.slice(start);
    if (rem.length > 0) {
      lineBytes += Buffer.byteLength(rem, "utf8");
      if (lineBytes > MAX_ACP_LINE_BYTES) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
        return;
      }
      lineParts.push(rem);
    }
  };

  const onStdoutEnd = (): void => {
    if (cancelPending) {
      finish(cancelPending.kind, cancelPending.code, cancelPending.message, true);
      return;
    }
    const tail = lineParts.join("");
    lineParts = [];
    lineBytes = 0;
    flushLine(tail);
    if (!settled) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI stdout closed before completing the task.");
    }
  };

  turnTimer = setTimeout(() => {
    beginCancel("timed_out", "agy_delegation_timeout", `The delegated task exceeded the ${timeoutMs} ms timeout.`);
  }, timeoutMs);

  signal?.addEventListener("abort", onCallerAbort, { once: true });
  child.on("error", onChildError);
  child.on("close", onChildClose);
  if (!stdin || !stdout || !stderr) {
    return done;
  }
  child.on("error", () => { /* prevent unhandled error after settle */ });
  stdin.on("error", () => { /* ignore broken pipe */ });
  const scanStderr = createHarnessFailureScanner(() => {
    harnessFailed = true;
    finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
  });
  stderr.on("data", scanStderr);
  stdout.setEncoding("utf8");
  stdout.on("data", onStdoutData);
  stdout.on("end", onStdoutEnd);

  if (signal?.aborted) {
    onCallerAbort();
  } else {
    sendRequest("initialize", id => initializeFrame(id, clientVersion));
  }

  return done;
}
