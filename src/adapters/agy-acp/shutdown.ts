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
import { createChildShutdownHooks, createOwnedProcessShutdownRegistry, type OwnedProcessShutdownRegistry } from "../../runtime/owned-processes";

export type AgyProcessRegistry = Pick<OwnedProcessShutdownRegistry, "track" | "killAll">;

export function createAgyProcessRegistry(kill: (pid: number) => void): AgyProcessRegistry {
  return createOwnedProcessShutdownRegistry(kill);
}

const hooks = createChildShutdownHooks();
export const killTrackedAgyProcesses = hooks.killAll;
export const trackAgyChild = hooks.track;
