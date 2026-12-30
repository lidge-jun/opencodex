/**
 * Best-effort synchronous fallback for owned ACP process trees. The fallback force-kills what is
 * still tracked when the async session cleanup is cut short (its onIncomplete) and on process exit;
 * it never runs ahead of that cleanup, which would make the reaper's own Windows taskkill fail and
 * retain workspaces.
 */
import { createChildShutdownHooks, createOwnedProcessShutdownRegistry, type OwnedProcessShutdownRegistry } from "../../runtime/owned-processes";

export type AgyProcessRegistry = Pick<OwnedProcessShutdownRegistry, "track" | "killAll">;

export function createAgyProcessRegistry(kill: (pid: number) => void): AgyProcessRegistry {
  return createOwnedProcessShutdownRegistry(kill);
}

const hooks = createChildShutdownHooks();
export const killTrackedAgyProcesses = hooks.killAll;
export const trackAgyChild = hooks.track;
