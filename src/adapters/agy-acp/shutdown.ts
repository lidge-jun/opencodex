/**
 * Best-effort synchronous fallback for owned ACP process trees.
 *
 * Every spawned `agy acp` tree is tracked until its reap is confirmed. The fallback force-kills
 * what is still tracked when the async session cleanup is cut short (its onIncomplete) and on
 * process exit; it never runs ahead of that cleanup, which would make the reaper's own Windows
 * taskkill fail and retain workspaces.
 *
 * A tracked id is forgotten as soon as it may stop naming something this proxy owns: after a
 * confirmed reap; on Windows when the leader exits, because taskkill addresses a PID and a reused
 * PID would name an unrelated process; and on POSIX after an unconfirmed reap once a liveness poll
 * sees the group gone, since a group id can only be recycled after its group has disappeared.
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

const GROUP_WATCH_MS = 1_000;

export interface AgyChildTracking {
  /** The reap confirmed the tree gone. */
  confirmed(): void;
  /** The reap could not confirm it: keep the id only while the group still exists. */
  unconfirmed(): void;
}

type TrackedChild = { pid?: number; once(event: "exit", listener: () => void): unknown };
export interface TrackOptions {
  platform?: NodeJS.Platform;
  registry?: AgyProcessRegistry;
  probeGroup?: (pid: number) => void;
  watchMs?: number;
}

export function trackAgyChild(child: TrackedChild, options: TrackOptions = {}): AgyChildTracking {
  const pid = child.pid;
  if (pid === undefined) return { confirmed: () => {}, unconfirmed: () => {} };
  const platform = options.platform ?? process.platform;
  const release = options.registry ? options.registry.track(pid) : trackAgyProcess(pid);
  if (platform === "win32") child.once("exit", release);
  let watch: ReturnType<typeof setInterval> | undefined;
  const stop = (): void => {
    if (watch !== undefined) clearInterval(watch);
    watch = undefined;
    release();
  };
  return {
    confirmed: stop,
    unconfirmed: () => {
      if (platform === "win32" || watch !== undefined) return;
      const probe = options.probeGroup ?? ((target: number) => process.kill(-target, 0));
      const check = (): void => {
        try { probe(pid); } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH") stop();
        }
      };
      watch = setInterval(check, options.watchMs ?? GROUP_WATCH_MS);
      watch.unref?.();
      check();
    },
  };
}
