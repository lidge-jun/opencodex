import { killTrackedAgyProcesses } from "../adapters/agy-acp/shutdown";
import { taintWorkspaceCleanupUnconfirmed } from "../agy-delegation/lock";
import { type AgyDelegationDeps } from "../agy-delegation/runner";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { isPathWithinRoot } from "../agy-delegation/workspace";
import { registerAsyncOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { createAgyDelegationGuards, type AgyDelegationGuards, type AgyGuardAdmission } from "./agy-guards";
import { DEFAULT_SESSION_IDLE_TTL_MS } from "./config";
import {
  type AgySessionTurnRequest, type AgySessionTurnOptions, type LivePoolChild, type PoolSessionEntry,
  POOL_MAX_CONCURRENT_PROMPTS, pendingIdleReaps, reapLiveChild,
} from "./agy-pool-state";
import { runPoolTurn } from "./agy-pool-admission";

const DEFAULT_MAX_SESSIONS = 4;
const poolShutdownDrains = new Set<() => Promise<void>>();
const drainAgySessionPools = async (): Promise<void> => { await Promise.all([...poolShutdownDrains].map(drain => drain())); };

export interface AgyDelegationSessionPool {
  hasSession(sessionId: string): boolean;
  size(): number;
  checkAdmission(now?: number): AgyGuardAdmission;
  getExcludedModels(now?: number): ReadonlySet<string>;
  isModelExcluded(model: string, now?: number): boolean;
  readonly guards: AgyDelegationGuards;
  runTurn(
    request: AgySessionTurnRequest,
    options: AgySessionTurnOptions,
    deps?: AgyDelegationDeps,
  ): Promise<AgyDelegationTaskResult>;
  reclaimIdle(sessionId: string): Promise<boolean>;
  reclaimIdleOverlapping(workspacePath: string, platform?: NodeJS.Platform): Promise<boolean>;
  closeSession(sessionId: string, idleOnly?: boolean): Promise<boolean>;
  closeAll(): Promise<void>;
}

interface PoolOptions {
  maxSessions?: number;
  defaultIdleTtlMs?: number;
  guards?: AgyDelegationGuards;
  now?: () => number;
}

function createPoolRuntime(poolOptions: PoolOptions) {
  const maxSessions = Math.max(1, poolOptions.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const defaultIdleTtlMs = poolOptions.defaultIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
  const guards = poolOptions.guards ?? createAgyDelegationGuards();
  const now = poolOptions.now ?? Date.now;
  const sessions = new Map<string, PoolSessionEntry>();
  const unconfirmedWorkspaces: Array<{ workspacePath: string; platform: NodeJS.Platform }> = [];
  const activeTurns = new Set<{ controller: AbortController; done: Promise<void>; finish: () => void }>();
  let retentionReservations = 0;
  let shuttingDown = false;
  let shutdownDrain: Promise<void> | undefined;

  const overlapsWorkspace = (workspacePath: string, held: string, platform: NodeJS.Platform): boolean =>
    isPathWithinRoot(workspacePath, held, platform) || isPathWithinRoot(held, workspacePath, platform);

  const isWorkspaceUnconfirmed = (workspacePath: string, platform: NodeJS.Platform): boolean =>
    unconfirmedWorkspaces.some(held => overlapsWorkspace(workspacePath, held.workspacePath, platform));

  const recordUnconfirmedWorkspace = (workspacePath: string, platform: NodeJS.Platform): void => {
    if (!isWorkspaceUnconfirmed(workspacePath, platform)) {
      unconfirmedWorkspaces.push({ workspacePath, platform });
    }
  };

  const taintWorkspaceForEntry = (entry: PoolSessionEntry): void => {
    if (entry.deps.limiter) {
      recordUnconfirmedWorkspace(entry.workspacePath, entry.platform);
      const s = entry.deps.limiter.tryAcquire(POOL_MAX_CONCURRENT_PROMPTS, entry.workspacePath, entry.platform);
      if (s.ok) {
        s.markCleanupUnconfirmed?.();
        s.release();
        return;
      }
    }
    taintWorkspaceCleanupUnconfirmed(entry.configDir, entry.workspacePath, entry.deps.lockHooks);
  };

  const reaping = new Set<PoolSessionEntry>();
  const reapIdleChild = (entry: PoolSessionEntry, live: LivePoolChild, immediate: boolean): Promise<boolean> => {
    reaping.add(entry);
    const pending = reapLiveChild(live, entry.deps, entry.platform, immediate)
      .catch(() => false)
      .then(confirmed => {
        if (live.slot) {
          if (!confirmed) {
            if (entry.deps.limiter) recordUnconfirmedWorkspace(entry.workspacePath, entry.platform);
            live.slot.markCleanupUnconfirmed?.();
          }
          live.slot.release();
        } else if (!confirmed) taintWorkspaceForEntry(entry);
        return confirmed;
      })
      .finally(() => {
        pendingIdleReaps.delete(entry);
        reaping.delete(entry);
        unregisterIfIdle();
      });
    pendingIdleReaps.set(entry, pending);
    return pending;
  };

  const clearIdleTimer = (entry: PoolSessionEntry): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  };

  const scheduleIdleReclaim = (entry: PoolSessionEntry): void => {
    clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      void reclaimIdle(entry.delegationSessionId);
    }, entry.idleTtlMs);
    entry.idleTimer.unref?.();
  };

  const evictIfFull = async (): Promise<boolean> => {
    retentionReservations++;
    while (sessions.size + retentionReservations > maxSessions) {
      const candidateId = [...sessions].find(([, entry]) => !entry.inFlight)?.[0];
      if (!candidateId) { retentionReservations--; return false; }
      await closeSession(candidateId);
    }
    return true;
  };

  const reclaimIdle = async (sessionId: string): Promise<boolean> => {
    const entry = sessions.get(sessionId);
    if (!entry || entry.inFlight || !entry.live) return false;
    clearIdleTimer(entry);
    const live = entry.live;
    entry.live = undefined;
    entry.reclaimedIdle = true;
    return reapIdleChild(entry, live, false);
  };

  const reclaimIdleOverlapping = async (workspacePath: string, platform = process.platform): Promise<boolean> => {
    if (isWorkspaceUnconfirmed(workspacePath, platform)) return false;
    const overlapping = [...sessions.values()].filter(entry =>
      overlapsWorkspace(workspacePath, entry.workspacePath, platform));
    if (overlapping.some(entry => entry.inFlight) || [...pendingIdleReaps.keys()].some(entry =>
      overlapsWorkspace(workspacePath, entry.workspacePath, platform))) return false;
    for (const entry of overlapping) {
      if (entry.live && !await reclaimIdle(entry.delegationSessionId)) return false;
    }
    return !isWorkspaceUnconfirmed(workspacePath, platform);
  };

  let running = 0;
  const unregisterIfIdle = () => {
    if (!running && !sessions.size && !reaping.size) poolShutdownDrains.delete(drainForShutdown);
  };

  const closeSession = async (sessionId: string, idleOnly = false): Promise<boolean> => {
    const entry = sessions.get(sessionId);
    if (!entry || (idleOnly && entry.inFlight)) return false;
    if (entry.inFlight && entry.activeTurn) {
      entry.closeRequested = true;
      entry.activeTurn.controller.abort();
      await entry.activeTurn.done;
    }
    clearIdleTimer(entry);
    sessions.delete(sessionId);
    if (entry.live) {
      const live = entry.live;
      entry.live = undefined;
      await reapIdleChild(entry, live, false);
    } else {
      await pendingIdleReaps.get(entry);
    }
    unregisterIfIdle();
    return true;
  };

  const closeAll = async (): Promise<void> => {
    const ids = [...sessions.keys()];
    await Promise.all(ids.map(id => closeSession(id)));
    while (reaping.size > 0) {
      await Promise.all([...reaping].map(entry => pendingIdleReaps.get(entry)));
    }
    unregisterIfIdle();
  };

  const drainForShutdown = (): Promise<void> => {
    if (!shutdownDrain) {
      shutdownDrain = (async () => {
        shuttingDown = true;
        const active = [...activeTurns];
        for (const turn of active) turn.controller.abort();
        await Promise.all(active.map(turn => turn.done));
        await closeAll();
      })();
    }
    return shutdownDrain;
  };

  return {
    beginTurn() {
      running++;
      poolShutdownDrains.add(drainForShutdown);
      registerAsyncOptionalShutdownHook("agy-delegation-session-pool", drainAgySessionPools, killTrackedAgyProcesses);
    },
    endTurn() {
      running--;
      unregisterIfIdle();
    },
    sessions, now, guards, activeTurns, defaultIdleTtlMs, recordUnconfirmedWorkspace, isWorkspaceUnconfirmed,
    overlapsWorkspace, reapIdleChild, clearIdleTimer, scheduleIdleReclaim, evictIfFull,
    releaseReservation() { retentionReservations--; },
    get shuttingDown() { return shuttingDown; },
    reclaimIdle, reclaimIdleOverlapping, closeSession, closeAll,
  };
}

export type PoolRuntime = ReturnType<typeof createPoolRuntime>;

export function createAgyDelegationSessionPool(poolOptions: PoolOptions = {}): AgyDelegationSessionPool {
  const pool = createPoolRuntime(poolOptions);
  const { sessions, now, guards, reclaimIdle, reclaimIdleOverlapping, closeSession, closeAll } = pool;
  return {
    hasSession: sessionId => sessions.has(sessionId),
    size: () => sessions.size,
    checkAdmission: ts => guards.checkAdmission(ts ?? now()),
    getExcludedModels: ts => guards.getExcludedModels(ts ?? now()),
    isModelExcluded: (model, ts) => guards.isModelExcluded(model, ts ?? now()),
    guards,
    async runTurn(request, options, deps) {
      pool.beginTurn();
      try {
        return await runPoolTurn(pool, request, options, deps);
      } finally {
        pool.endTurn();
      }
    },
    reclaimIdle,
    reclaimIdleOverlapping,
    closeSession,
    closeAll,
  };
}
