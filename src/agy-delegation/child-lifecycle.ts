import {
  AgyAcpCleanupError,
  agySpawnCreatedNoProcess,
  createTurnWorkspace,
  defaultAgyAcpSpawn,
  reapProcessTree,
  type AgyAcpChild,
  type AgyAcpSpawn,
  type TurnWorkspace,
} from "../adapters/agy-acp/process";
import { trackAgyChild } from "../adapters/agy-acp/shutdown";
import type { AcquireSlotResult } from "./lock";

const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

export interface ChildDependencies {
  spawn?: AgyAcpSpawn;
  createTempWorkspace?: () => Promise<TurnWorkspace>;
  reap?: (child: AgyAcpChild, immediate: boolean) => Promise<void>;
}

export function createChildLifecycle(deps: ChildDependencies, configDir: string, platform: NodeJS.Platform) {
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
  return { spawnChild, reapChild, makeTempWorkspace, platform };
}

export type ChildLifecycle = ReturnType<typeof createChildLifecycle>;

export class LaunchedChild {
  spawnError?: NodeJS.ErrnoException;
  closeCode?: number | null;
  spawnFailed = false;
  cleanupFailure?: { message: string };

  constructor(
    readonly child: AgyAcpChild,
    private readonly lifecycle: ChildLifecycle,
    private readonly slot: Extract<AcquireSlotResult, { ok: true }>,
  ) {
    child.on("error", this.onEarlyError);
    child.on("close", this.onEarlyClose);
  }

  private readonly onEarlyError = (error: NodeJS.ErrnoException): void => {
    this.spawnError = error;
    this.spawnFailed = agySpawnCreatedNoProcess(this.child, error);
  };

  private readonly onEarlyClose = (code: number | null): void => {
    this.closeCode = code;
  };

  detachEarlyListeners(): void {
    this.child.off("error", this.onEarlyError);
    this.child.off("close", this.onEarlyClose);
  }

  async reap(immediate: boolean): Promise<void> {
    if (this.spawnFailed) return;
    try {
      await this.lifecycle.reapChild(this.child, immediate);
    } catch (error) {
      if (!(error instanceof AgyAcpCleanupError)) throw error;
      this.cleanupFailure = { message: error.message };
      if (this.slot.markCleanupUnconfirmed?.() === false) {
        this.cleanupFailure.message = `${error.message}; shared lock persistence failed, workspace remains blocked locally`;
      }
    }
  }
}
