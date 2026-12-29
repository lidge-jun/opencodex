import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import { isPathWithinRoot } from "./workspace";

export type AcquireSlotResult =
  | {
    ok: true;
    release: () => boolean;
    markChildLaunched?: (currentLimit?: number) => boolean;
    getLaunchFailureReason?: () => "concurrency_limit" | "unavailable" | undefined;
    markChildIdle?: () => boolean;
    markCleanupUnconfirmed?: () => boolean;
  }
  | { ok: false; reason: "concurrency_limit" | "workspace_busy" | "lock_unavailable"; cleanupUnconfirmed?: true };

export type CrossProcessLockStatus = "admitted" | "child_launched" | "unconfirmed_cleanup";

export interface ClearDelegationLocksResult {
  clearedCount: number;
  retainedActiveCount: number;
  retainedActiveWorkspaces: string[];
  resetEpoch: number;
}

export interface CrossProcessLockHooks {
  beforeWrite?: (op: "acquire" | "launch" | "taint" | "release") => void;
}

interface CrossProcessLockEntry {
  id: string;
  pid: number;
  startedAt: number;
  workspacePath: string;
  status: CrossProcessLockStatus;
  idle?: true;
}

interface CrossProcessLockState {
  resetEpoch: number;
  entries: CrossProcessLockEntry[];
}

interface LocalTaintRecord {
  id: string;
  workspacePath: string;
  startedAt: number;
  /** Reset epoch observed at or after cleanup failure, or null when lock storage could not be read. */
  resetEpoch: number | null;
  /** True once status "unconfirmed_cleanup" has been durably written to active.json. */
  persisted: boolean;
}

interface LockReconciliationPlan {
  entries: CrossProcessLockEntry[];
  clearedTaintIds: Set<string>;
  publishedTaintIds: Set<string>;
  flushedReleaseIds: Set<string>;
  dirty: boolean;
}

const liveProcessSlotIds = new Set<string>();
const localTaintedSlots = new Map<string, Map<string, LocalTaintRecord>>();
const localPendingReleases = new Map<string, Set<string>>();

function addLocalTaintedSlot(configDir: string, record: LocalTaintRecord): void {
  let map = localTaintedSlots.get(configDir);
  if (!map) {
    map = new Map();
    localTaintedSlots.set(configDir, map);
  }
  map.set(record.id, record);
}

function addLocalPendingRelease(configDir: string, id: string): void {
  let set = localPendingReleases.get(configDir);
  if (!set) {
    set = new Set();
    localPendingReleases.set(configDir, set);
  }
  set.add(id);
}

function removeLocalPendingRelease(configDir: string, id: string): void {
  const set = localPendingReleases.get(configDir);
  if (!set) return;
  set.delete(id);
  if (set.size === 0) localPendingReleases.delete(configDir);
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
  const mutexDbPath = join(lockDir, "lock.sqlite");
  const statePath = join(lockDir, "active.json");
  const db = new Database(mutexDbPath, { create: true });
  let txOpen = false;
  try {
    db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE");
    txOpen = true;
    return fn(statePath);
  } finally {
    if (txOpen) {
      try { db.exec("ROLLBACK"); } catch { /* close below releases the OS lock */ }
      txOpen = false;
    }
    try { db.close(); } catch { /* ignore */ }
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
    idle?: unknown;
    unconfirmedCleanup?: boolean;
  };
  return {
    id: raw.id,
    pid: raw.pid,
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    workspacePath: raw.workspacePath,
    status: raw.status ?? (raw.unconfirmedCleanup === true ? "unconfirmed_cleanup" : "admitted"),
    ...(raw.status === "child_launched" && raw.idle === true ? { idle: true as const } : {}),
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

function prepareLockReconciliation(
  configDir: string,
  state: CrossProcessLockState,
  options: { excludeTaintId?: string } = {},
): LockReconciliationPlan {
  const taints = localTaintedSlots.get(configDir);
  const pendingReleases = localPendingReleases.get(configDir);
  const clearedTaintIds = new Set<string>();
  if (taints) {
    const stateEntryIds = new Set(state.entries.map(e => e.id));
    for (const [id, info] of taints) {
      // Only a taint durably published as unconfirmed_cleanup and no longer present in state.entries
      // (i.e. actually removed by a reset, not spared by a targeted expectedEntries reset) can be cleared.
      if (
        id !== options.excludeTaintId
        && info.persisted
        && info.resetEpoch !== null
        && info.resetEpoch < state.resetEpoch
        && !stateEntryIds.has(id)
      ) {
        clearedTaintIds.add(id);
      }
    }
  }

  const nextEntries: CrossProcessLockEntry[] = [];
  const seenIds = new Set<string>();
  const publishedTaintIds = new Set<string>();
  const flushedReleaseIds = new Set<string>();
  let dirty = false;

  for (const entry of state.entries) {
    if (clearedTaintIds.has(entry.id)) {
      dirty = true;
      continue;
    }
    if (entry.pid === process.pid && pendingReleases?.has(entry.id)) {
      flushedReleaseIds.add(entry.id);
      dirty = true;
      continue;
    }
    const localTaint = entry.pid === process.pid && !clearedTaintIds.has(entry.id) ? taints?.get(entry.id) : undefined;
    if (localTaint) {
      seenIds.add(entry.id);
      if (entry.status !== "unconfirmed_cleanup") {
        nextEntries.push({ ...entry, status: "unconfirmed_cleanup" });
        dirty = true;
      } else {
        nextEntries.push(entry);
      }
      if (!localTaint.persisted || localTaint.resetEpoch === null) {
        publishedTaintIds.add(entry.id);
      }
      continue;
    }
    if (entry.status === "unconfirmed_cleanup" || entry.status === "child_launched") {
      seenIds.add(entry.id);
      nextEntries.push(entry);
      continue;
    }
    if (isEntryOwnerAlive(entry)) {
      seenIds.add(entry.id);
      nextEntries.push(entry);
    } else {
      dirty = true;
    }
  }

  if (taints) {
    for (const [id, info] of taints) {
      if (id === options.excludeTaintId || clearedTaintIds.has(id) || seenIds.has(id)) continue;
      nextEntries.push({
        id,
        pid: process.pid,
        startedAt: info.startedAt,
        workspacePath: info.workspacePath,
        status: "unconfirmed_cleanup",
      });
      publishedTaintIds.add(id);
      dirty = true;
    }
  }

  if (pendingReleases) {
    const rawIds = new Set(state.entries.map(e => e.id));
    for (const id of pendingReleases) {
      if (!rawIds.has(id)) {
        flushedReleaseIds.add(id);
      }
    }
  }

  return {
    entries: nextEntries,
    clearedTaintIds,
    publishedTaintIds,
    flushedReleaseIds,
    dirty,
  };
}

function commitLockReconciliation(
  configDir: string,
  plan: LockReconciliationPlan,
  currentResetEpoch: number,
): void {
  const taints = localTaintedSlots.get(configDir);
  if (taints) {
    for (const id of plan.clearedTaintIds) {
      taints.delete(id);
    }
    for (const id of plan.publishedTaintIds) {
      const existing = taints.get(id);
      if (existing) {
        taints.set(id, {
          ...existing,
          resetEpoch: currentResetEpoch,
          persisted: true,
        });
      }
    }
    if (taints.size === 0) localTaintedSlots.delete(configDir);
  }
  const pendingReleases = localPendingReleases.get(configDir);
  if (pendingReleases) {
    for (const id of plan.flushedReleaseIds) {
      pendingReleases.delete(id);
    }
    if (pendingReleases.size === 0) localPendingReleases.delete(configDir);
  }
}

export function acquireCrossProcessSlot(
  configDir: string,
  limit: number,
  workspacePath: string,
  platform: NodeJS.Platform,
  lockHooks?: CrossProcessLockHooks,
): AcquireSlotResult {
  try {
    return withLockMutex(configDir, statePath => {
      const state = readLockStateStrict(statePath);
      const plan = prepareLockReconciliation(configDir, state);
      const localTainted = localTaintedSlots.get(configDir);

      for (const held of plan.entries) {
        if (isPathWithinRoot(workspacePath, held.workspacePath, platform) || isPathWithinRoot(held.workspacePath, workspacePath, platform)) {
          if (plan.dirty) {
            lockHooks?.beforeWrite?.("acquire");
            writeLockStateAtomic(statePath, { resetEpoch: state.resetEpoch, entries: plan.entries });
          }
          commitLockReconciliation(configDir, plan, state.resetEpoch);
          return { ok: false, reason: "workspace_busy" as const, ...(held.status === "unconfirmed_cleanup" ? { cleanupUnconfirmed: true as const } : {}) };
        }
      }
      const activeCount = plan.entries.filter(
        e => e.status !== "unconfirmed_cleanup" && !e.idle
          && !(e.pid === process.pid && localTainted?.has(e.id) && !plan.clearedTaintIds.has(e.id))
          && isEntryOwnerAlive(e),
      ).length;
      if (activeCount >= Math.max(1, limit)) {
        if (plan.dirty) {
          lockHooks?.beforeWrite?.("acquire");
          writeLockStateAtomic(statePath, { resetEpoch: state.resetEpoch, entries: plan.entries });
        }
        commitLockReconciliation(configDir, plan, state.resetEpoch);
        return { ok: false, reason: "concurrency_limit" as const };
      }

      const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const entryStartedAt = Date.now();
      const nextEntries = [...plan.entries, { id, pid: process.pid, startedAt: entryStartedAt, workspacePath, status: "admitted" as const }];
      lockHooks?.beforeWrite?.("acquire");
      writeLockStateAtomic(statePath, { resetEpoch: state.resetEpoch, entries: nextEntries });
      commitLockReconciliation(configDir, plan, state.resetEpoch);
      liveProcessSlotIds.add(id);

      let released = false;
      let releaseSucceeded = false;
      let tainted = false;
      let launchFailureReason: "concurrency_limit" | "unavailable" | undefined;
      return {
        ok: true,
        markChildLaunched: (currentLimit = limit) => {
          launchFailureReason = undefined;
          try {
            return withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              const curPlan = prepareLockReconciliation(configDir, curState);
              const idx = curPlan.entries.findIndex(e => e.id === id);
              if (idx < 0) {
                if (curPlan.dirty) {
                  lockHooks?.beforeWrite?.("launch");
                  writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curPlan.entries });
                }
                commitLockReconciliation(configDir, curPlan, curState.resetEpoch);
                launchFailureReason = "unavailable";
                return false;
              }
              const entry = curPlan.entries[idx]!;
              if (entry.status === "unconfirmed_cleanup") {
                launchFailureReason = "unavailable";
                return false;
              }
              if (entry.idle && curPlan.entries.filter(
                e => e.id !== id && e.status !== "unconfirmed_cleanup" && !e.idle && isEntryOwnerAlive(e),
              ).length >= Math.max(1, currentLimit)) {
                launchFailureReason = "concurrency_limit";
                return false;
              }
              delete entry.idle;
              curPlan.entries[idx] = { ...entry, status: "child_launched" };
              lockHooks?.beforeWrite?.("launch");
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curPlan.entries });
              commitLockReconciliation(configDir, curPlan, curState.resetEpoch);
              return true;
            });
          } catch {
            launchFailureReason = "unavailable";
            return false;
          }
        },
        getLaunchFailureReason: () => launchFailureReason,
        markChildIdle: () => {
          try {
            return withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              const curPlan = prepareLockReconciliation(configDir, curState);
              const entry = curPlan.entries.find(e => e.id === id);
              if (entry?.status !== "child_launched") return false;
              entry.idle = true;
              lockHooks?.beforeWrite?.("launch");
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curPlan.entries });
              commitLockReconciliation(configDir, curPlan, curState.resetEpoch);
              return true;
            });
          } catch {
            return false;
          }
        },
        markCleanupUnconfirmed: () => {
          tainted = true;
          liveProcessSlotIds.delete(id);
          removeLocalPendingRelease(configDir, id);
          let observedEpoch: number | null = null;
          try {
            return withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              observedEpoch = curState.resetEpoch;
              const curPlan = prepareLockReconciliation(configDir, curState, { excludeTaintId: id });
              const idx = curPlan.entries.findIndex(e => e.id === id);
              if (idx >= 0) {
                curPlan.entries[idx] = { ...curPlan.entries[idx]!, status: "unconfirmed_cleanup" };
              } else {
                curPlan.entries.push({
                  id,
                  pid: process.pid,
                  startedAt: entryStartedAt,
                  workspacePath,
                  status: "unconfirmed_cleanup",
                });
              }
              lockHooks?.beforeWrite?.("taint");
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curPlan.entries });
              commitLockReconciliation(configDir, curPlan, curState.resetEpoch);
              addLocalTaintedSlot(configDir, {
                id,
                workspacePath,
                startedAt: entryStartedAt,
                resetEpoch: curState.resetEpoch,
                persisted: true,
              });
              return true;
            });
          } catch {
            addLocalTaintedSlot(configDir, {
              id,
              workspacePath,
              startedAt: entryStartedAt,
              resetEpoch: observedEpoch,
              persisted: false,
            });
            return false;
          }
        },
        release: () => {
          if (released) return releaseSucceeded;
          released = true;
          liveProcessSlotIds.delete(id);
          if (tainted) {
            releaseSucceeded = true;
            return true;
          }
          try {
            withLockMutex(configDir, p => {
              const curState = readLockStateStrict(p);
              const curPlan = prepareLockReconciliation(configDir, curState);
              const nextEntries = curPlan.entries.filter(e => e.id !== id);
              lockHooks?.beforeWrite?.("release");
              writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: nextEntries });
              commitLockReconciliation(configDir, curPlan, curState.resetEpoch);
            });
            removeLocalPendingRelease(configDir, id);
            releaseSucceeded = true;
            return true;
          } catch {
            addLocalPendingRelease(configDir, id);
            releaseSucceeded = false;
            return false;
          }
        },
      };
    });
  } catch {
    return { ok: false, reason: "lock_unavailable" };
  }
}

/**
 * Durably taint a workspace as `unconfirmed_cleanup` outside an active turn slot
 * (e.g. idle session reclaim, eviction, closeSession, or unexpected idle exit).
 * Falls back to a local in-process taint record when lock storage cannot be written.
 */
export function taintWorkspaceCleanupUnconfirmed(
  configDir: string,
  workspacePath: string,
  lockHooks?: CrossProcessLockHooks,
): boolean {
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-unconfirmed`;
  const entryStartedAt = Date.now();
  let observedEpoch: number | null = null;
  try {
    return withLockMutex(configDir, p => {
      const curState = readLockStateStrict(p);
      observedEpoch = curState.resetEpoch;
      const curPlan = prepareLockReconciliation(configDir, curState, { excludeTaintId: id });
      curPlan.entries.push({
        id,
        pid: process.pid,
        startedAt: entryStartedAt,
        workspacePath,
        status: "unconfirmed_cleanup",
      });
      lockHooks?.beforeWrite?.("taint");
      writeLockStateAtomic(p, { resetEpoch: curState.resetEpoch, entries: curPlan.entries });
      commitLockReconciliation(configDir, curPlan, curState.resetEpoch);
      addLocalTaintedSlot(configDir, {
        id,
        workspacePath,
        startedAt: entryStartedAt,
        resetEpoch: curState.resetEpoch,
        persisted: true,
      });
      return true;
    });
  } catch {
    addLocalTaintedSlot(configDir, {
      id,
      workspacePath,
      startedAt: entryStartedAt,
      resetEpoch: observedEpoch,
      persisted: false,
    });
    return false;
  }
}

/** Clear tainted unconfirmed-cleanup workspace locks after human operator verification/reset. */
export function clearUnconfirmedDelegationLocks(
  configDir = getConfigDir(),
  options: { expectedEntries?: ReadonlyArray<{ id: string; status: CrossProcessLockStatus }> } = {},
): ClearDelegationLocksResult {
  const expectedMap = options.expectedEntries
    ? new Map(options.expectedEntries.map(item => [item.id, item.status]))
    : undefined;
  return withLockMutex(configDir, statePath => {
    const state = readLockStateStrict(statePath);
    const plan = prepareLockReconciliation(configDir, state);
    const nextEpoch = state.resetEpoch + 1;
    let clearedFromEntries = 0;
    const clearedIds = new Set<string>(plan.clearedTaintIds);
    const retained: CrossProcessLockEntry[] = [];
    for (const entry of plan.entries) {
      const eligible = entry.status === "unconfirmed_cleanup" || (entry.status === "child_launched" && !isEntryOwnerAlive(entry));
      const matchesTarget = !expectedMap || expectedMap.get(entry.id) === entry.status;
      if (eligible && matchesTarget) {
        clearedFromEntries++;
        clearedIds.add(entry.id);
      } else {
        retained.push(entry);
      }
    }
    const clearedCount = clearedFromEntries + plan.clearedTaintIds.size + plan.flushedReleaseIds.size;
    writeLockStateAtomic(statePath, { resetEpoch: nextEpoch, entries: retained });
    commitLockReconciliation(configDir, plan, nextEpoch);
    if (!expectedMap) {
      localTaintedSlots.delete(configDir);
    } else {
      const taints = localTaintedSlots.get(configDir);
      if (taints) {
        for (const id of clearedIds) taints.delete(id);
        if (taints.size === 0) localTaintedSlots.delete(configDir);
      }
    }
    return {
      clearedCount,
      retainedActiveCount: retained.length,
      retainedActiveWorkspaces: retained.map(e => e.workspacePath),
      resetEpoch: nextEpoch,
    };
  });
}
