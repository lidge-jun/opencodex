/**
 * Best-effort synchronous fallback for owned persistent Claude CLI process trees.
 *
 * Mirrors `src/adapters/agy-acp/shutdown.ts`: every spawned persistent Claude CLI tree is tracked
 * until its leader exits or its reap is confirmed. On POSIX the leader owns its process group
 * (`detached: true`, so `-pid` reaches any capture MCP grandchildren); on Windows `taskkill /T /F`
 * terminates the tree. Untracking immediately on `exit` prevents signalling a recycled PID.
 */
import { createChildShutdownHooks, createOwnedProcessShutdownRegistry, type OwnedProcessShutdownRegistry } from "../../runtime/owned-processes";

export type ClaudeProcessRegistry = Pick<OwnedProcessShutdownRegistry, "track" | "killAll" | "size">;

export function createClaudeProcessRegistry(kill: (pid: number) => void): ClaudeProcessRegistry {
  return createOwnedProcessShutdownRegistry(kill);
}

const hooks = createChildShutdownHooks();
export const killTrackedClaudeProcesses = hooks.killAll;
export const trackClaudeChild = hooks.track;
