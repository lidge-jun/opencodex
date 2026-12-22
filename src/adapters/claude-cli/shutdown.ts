/**
 * Best-effort synchronous fallback for owned persistent Claude CLI process trees.
 *
 * Mirrors `src/adapters/agy-acp/shutdown.ts`: every spawned persistent Claude CLI tree is tracked
 * until its leader exits or its reap is confirmed. On POSIX the leader owns its process group
 * (`detached: true`, so `-pid` reaches any capture MCP grandchildren); on Windows `taskkill /T /F`
 * terminates the tree. Untracking immediately on `exit` prevents signalling a recycled PID.
 */
import { execFileSync } from "node:child_process";

export type ClaudeProcessRegistry = {
  track(pid: number): () => void;
  killAll(): void;
  size(): number;
};

export function createClaudeProcessRegistry(kill: (pid: number) => void): ClaudeProcessRegistry {
  const pids = new Set<number>();
  return {
    track(pid: number): () => void {
      pids.add(pid);
      return () => {
        pids.delete(pid);
      };
    },
    killAll(): void {
      for (const pid of [...pids]) {
        try {
          kill(pid);
        } catch {
          /* best effort at process exit */
        }
      }
    },
    size(): number {
      return pids.size;
    },
  };
}

const registry = createClaudeProcessRegistry(pid => {
  if (process.platform === "win32") {
    const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 1_000,
      stdio: "ignore",
    });
  } else {
    process.kill(-pid, "SIGKILL");
  }
});

let exitHookInstalled = false;

function trackClaudeProcess(pid: number): () => void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", registry.killAll);
  }
  return registry.track(pid);
}

/** Synchronously force-kill every still-tracked persistent Claude CLI tree. */
export function killTrackedClaudeProcesses(): void {
  registry.killAll();
}

type TrackedChild = { pid?: number; once(event: "exit", listener: () => void): unknown };

/** Track a spawned child's process group until leader exit or confirmed reap. */
export function trackClaudeChild(
  child: TrackedChild,
  registryOverride?: ClaudeProcessRegistry,
): () => void {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return () => {};
  const release = registryOverride ? registryOverride.track(pid) : trackClaudeProcess(pid);
  child.once("exit", release);
  return release;
}
