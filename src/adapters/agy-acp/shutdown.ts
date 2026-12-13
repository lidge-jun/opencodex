/**
 * Best-effort synchronous fallback for owned ACP process trees.
 *
 * Every spawned `agy acp` tree is tracked until its reap is confirmed. The fallback force-kills
 * what is still tracked when the async session cleanup is cut short (its onIncomplete) and on
 * process exit; it never runs ahead of that cleanup, which would make the reaper's own Windows
 * taskkill fail and retain workspaces.
 *
 * A tracked id is killed only while it provably names this proxy's tree: a group id equals its
 * leader's PID, and that number cannot be handed out again while the leader is alive or still an
 * uncollected zombie. The runtime collects the zombie and runs the exit listener below in the same
 * event-loop turn, so no exit-time kill can run between the two. An id is forgotten when its leader
 * exits or its reap is confirmed, whichever comes first, on every platform. A group whose leader
 * already exited is left to the ordinary reaper; killing it later by number could hit a recycled id.
 */
import { execFileSync } from "node:child_process";

export type AgyProcessRegistry = { track(pid: number): () => void; killAll(): void };

export function createAgyProcessRegistry(kill: (pid: number) => void): AgyProcessRegistry {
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
  };
}

const registry = createAgyProcessRegistry(pid => {
  if (process.platform === "win32") {
    const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" });
  } else process.kill(-pid, "SIGKILL");
});
let exitHookInstalled = false;
function trackAgyProcess(pid: number): () => void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", registry.killAll);
  }
  return registry.track(pid);
}

/** Synchronously force-kill every still-tracked tree (async-cleanup fallback). */
export function killTrackedAgyProcesses(): void {
  registry.killAll();
}

type TrackedChild = { pid?: number; once(event: "exit", listener: () => void): unknown };

/** Track a spawned child's tree until its leader exits; returns the release for a confirmed reap. */
export function trackAgyChild(child: TrackedChild, registryOverride?: AgyProcessRegistry): () => void {
  const pid = child.pid;
  if (pid === undefined) return () => {};
  const release = registryOverride ? registryOverride.track(pid) : trackAgyProcess(pid);
  child.once("exit", release);
  return release;
}
