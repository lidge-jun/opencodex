/**
 * Use counts for named profile directories.
 *
 * A turn or probe resolves a profile, does asynchronous work, and only then hands the directory to
 * a child process. Without a lease, a removal in between lets that child start on a deleted path, or
 * on the directory of a new profile with the same name. A lease keeps the directory in place until
 * its holder is done, and a directory being created or removed grants no new leases.
 */
import type { ChildProcess } from "node:child_process";
import { isClaudeProfileCurrent, type ClaudeProfileInstance } from "./profile-identity";

/** How long a removal waits for running turns, probes and CLI processes before it gives up. */
export const PROFILE_RETIRE_TIMEOUT_MS = 10_000;

export class ClaudeProfileInUseError extends Error {
  constructor(name: string) {
    super(`Claude Code profile "${name}" is still in use. Wait for its running turns to finish, then remove it again.`);
    this.name = "ClaudeProfileInUseError";
  }
}

const activeLeases = new Map<string, number>();
const blockedDirectories = new Set<string>();
const drainWaiters = new Map<string, Set<() => void>>();
/** CLI processes started in a directory that have not exited yet. */
const runningProcesses = new Map<string, Set<Promise<void>>>();

function releaseLease(dir: string): void {
  const remaining = (activeLeases.get(dir) ?? 1) - 1;
  if (remaining > 0) {
    activeLeases.set(dir, remaining);
    return;
  }
  activeLeases.delete(dir);
  const waiters = drainWaiters.get(dir);
  drainWaiters.delete(dir);
  for (const wake of waiters ?? []) wake();
}

/**
 * Hold a profile's directory for the duration of a turn or probe. Returns undefined when the
 * directory is being created or removed, or is no longer the one the profile was resolved from.
 */
export function acquireClaudeProfileLease(profile: ClaudeProfileInstance): Disposable | undefined {
  if (profile.isDefault) return { [Symbol.dispose]() {} };
  const dir = profile.configDir;
  if (!dir || blockedDirectories.has(dir) || !isClaudeProfileCurrent(profile)) return undefined;
  activeLeases.set(dir, (activeLeases.get(dir) ?? 0) + 1);
  let held = true;
  return {
    [Symbol.dispose]() {
      if (!held) return;
      held = false;
      releaseLease(dir);
    },
  };
}

/**
 * Record a CLI process started for this profile until it exits. A turn can end while its killed
 * process is still closing, and a kept session outlives its turn, so a lease does not cover either.
 */
export function trackClaudeProfileProcess(
  profile: ClaudeProfileInstance,
  child: Pick<ChildProcess, "once" | "pid">,
): void {
  const dir = profile.configDir;
  if (profile.isDefault || !dir) return;
  const running = runningProcesses.get(dir) ?? new Set();
  runningProcesses.set(dir, running);
  const exited = new Promise<void>(resolve => {
    child.once("close", () => resolve());
    // A failed launch has no process to wait for and may never emit close.
    child.once("error", () => { if (child.pid === undefined) resolve(); });
  }).then(() => {
    running.delete(exited);
    if (running.size === 0 && runningProcesses.get(dir) === running) runningProcesses.delete(dir);
  });
  running.add(exited);
}

async function processesExited(dir: string): Promise<void> {
  await Promise.all(runningProcesses.get(dir) ?? []);
}

export function isClaudeProfileDirectoryBlocked(dir: string): boolean {
  return blockedDirectories.has(dir);
}

/** Refuse new leases on a directory until disposed. Undefined when it is already blocked. */
export function blockClaudeProfileDirectory(dir: string): Disposable | undefined {
  if (blockedDirectories.has(dir)) return undefined;
  blockedDirectories.add(dir);
  return { [Symbol.dispose]() { blockedDirectories.delete(dir); } };
}

function drained(dir: string): Promise<void> {
  if (!activeLeases.has(dir)) return Promise.resolve();
  return new Promise(resolve => {
    const waiters = drainWaiters.get(dir) ?? new Set();
    waiters.add(resolve);
    drainWaiters.set(dir, waiters);
  });
}

/**
 * Block a profile directory, wait for its leases and then its processes to end, and run
 * `remove` while it is still blocked. Throws {@link ClaudeProfileInUseError} on timeout, before
 * `remove` has touched anything.
 */
export async function retireClaudeProfileDirectory(
  name: string,
  dir: string,
  steps: { closeSessions: () => Promise<void>; remove: () => Promise<void> },
  timeoutMs = PROFILE_RETIRE_TIMEOUT_MS,
): Promise<void> {
  using blocked = blockClaudeProfileDirectory(dir);
  if (!blocked) throw new ClaudeProfileInUseError(name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">(resolve => {
    timer = setTimeout(() => resolve("expired"), timeoutMs);
  });
  try {
    // Leases first: a kept session is only worth ending once the removal can go ahead.
    for (const step of [() => drained(dir), steps.closeSessions, () => processesExited(dir)]) {
      if (await Promise.race([step(), expired]) === "expired") throw new ClaudeProfileInUseError(name);
    }
  } finally {
    clearTimeout(timer);
  }
  await steps.remove();
}
