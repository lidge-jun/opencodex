/**
 * Best-effort synchronous fallback registry for owned `cursor-agent acp` process trees.
 *
 * Every spawned child is tracked until its leader exits or its tree reap is confirmed. Used both as
 * the `onIncomplete` fallback for `registerAsyncOptionalShutdownHook` and on `process.once("exit")`.
 */
import { execFileSync } from "node:child_process";

export type CursorProcessRegistry = {
  track(pid: number): () => void;
  killAll(): void;
  size(): number;
};

export function createCursorProcessRegistry(kill: (pid: number) => void): CursorProcessRegistry {
  const pids = new Set<number>();
  return {
    track(pid: number): () => void {
      pids.add(pid);
      return () => { pids.delete(pid); };
    },
    killAll(): void {
      for (const pid of pids) {
        try { kill(pid); } catch { /* best effort at process exit */ }
      }
    },
    size(): number {
      return pids.size;
    },
  };
}

const registry = createCursorProcessRegistry(pid => {
  if (process.platform === "win32") {
    const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" });
  } else {
    process.kill(-pid, "SIGKILL");
  }
});

let exitHookInstalled = false;

function trackCursorProcess(pid: number): () => void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", registry.killAll);
  }
  return registry.track(pid);
}

/** Synchronously force-kill every still-tracked Cursor ACP process tree. */
export function killTrackedCursorProcesses(): void {
  registry.killAll();
}

type TrackedChild = { pid?: number; once(event: "exit", listener: () => void): unknown };

/**
 * Track a spawned child's tree until its leader exits; returns the release callback for confirmed reaps.
 *
 * Note: An entry is intentionally released when the leader exits (matching `agy-acp/shutdown.ts`)
 * because synchronously signalling `-pid` at host exit after the leader has already been reaped
 * could hit a recycled PGID. Normal asynchronous cleanup (`reapCursorProcessTree`) still reaps
 * remaining group descendants safely.
 */
export function trackCursorChild(
  child: TrackedChild,
  registryOverride?: CursorProcessRegistry,
): () => void {
  const pid = child.pid;
  if (pid === undefined) return () => {};
  const release = registryOverride ? registryOverride.track(pid) : trackCursorProcess(pid);
  child.once("exit", release);
  return release;
}
