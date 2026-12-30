/** Best-effort synchronous fallback registry for owned `cursor-agent acp` process trees. */
import { createChildShutdownHooks, createOwnedProcessShutdownRegistry, type OwnedProcessShutdownRegistry } from "../../runtime/owned-processes";

export type CursorProcessRegistry = Pick<OwnedProcessShutdownRegistry, "track" | "killAll" | "size">;

export function createCursorProcessRegistry(kill: (pid: number) => void): CursorProcessRegistry {
  return createOwnedProcessShutdownRegistry(kill);
}

const hooks = createChildShutdownHooks();
export const killTrackedCursorProcesses = hooks.killAll;
export const trackCursorChild = hooks.track;
