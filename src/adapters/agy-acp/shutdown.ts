/**
 * Best-effort synchronous fallback for owned ACP process trees.
 *
 * A tracked id is forgotten as soon as it stops naming something this proxy owns: after a
 * confirmed reap, and on Windows as soon as the leader exits, because taskkill addresses a PID
 * (not a group) and a reused PID would name an unrelated process. On POSIX an unconfirmed reap
 * keeps the group id, since the group outlives its leader and is what this fallback exists for.
 */
import { execFileSync } from "node:child_process";
import { registerOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";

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
let registered = false;
function trackAgyProcess(pid: number): () => void {
  if (!registered) {
    registered = true;
    process.once("exit", registry.killAll);
  }
  registerOptionalShutdownHook("agy-acp-processes", registry.killAll);
  return registry.track(pid);
}

type TrackedChild = { pid?: number; once(event: "exit", listener: () => void): unknown };

/** Track a spawned child's tree; returns the release to call once its reap is confirmed. */
export function trackAgyChild(
  child: TrackedChild,
  platform: NodeJS.Platform = process.platform,
  target?: AgyProcessRegistry,
): () => void {
  if (child.pid === undefined) return () => {};
  const release = target ? target.track(child.pid) : trackAgyProcess(child.pid);
  if (platform === "win32") child.once("exit", release);
  return release;
}
