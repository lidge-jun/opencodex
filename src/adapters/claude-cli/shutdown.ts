/**
 * Best-effort synchronous fallback for owned persistent Claude CLI process trees. On POSIX the leader
 * owns its process group (`detached: true`, so `-pid` reaches any capture MCP grandchildren); on
 * Windows `taskkill /T /F` terminates the tree.
 */
import { createChildShutdownHooks, createOwnedProcessShutdownRegistry, type OwnedProcessShutdownRegistry } from "../../runtime/owned-processes";

export type ClaudeProcessRegistry = Pick<OwnedProcessShutdownRegistry, "track" | "killAll" | "size">;

export function createClaudeProcessRegistry(kill: (pid: number) => void): ClaudeProcessRegistry {
  return createOwnedProcessShutdownRegistry(kill);
}

const hooks = createChildShutdownHooks();
export const killTrackedClaudeProcesses = hooks.killAll;
export const trackClaudeChild = hooks.track;
