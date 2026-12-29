import { readProcessCommandLine } from "../../config/process-state";
import { isProcessAlive } from "../../lib/process-control";

/** Every way to start a release: with Bun, through the Node launcher, or as a packaged program. */
const MAY_BE_OPENCODEX = /bun|node|ocx|opencodex/i;

/** The number in the lock of an older process, unless it stopped before it wrote one. */
export const ownerPid = ({ pid }: { pid?: unknown }): number | undefined =>
  typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;

/**
 * Whether the process of a release before OCP1 that wrote this lock is gone. A suspended one goes on where it
 * stopped. The time in the lock is no evidence, because the clock can have been set since. drain.mjs has the same rule.
 */
export function isOlderOwnerGone(content: { pid?: unknown }): boolean {
  const pid = ownerPid(content);
  // Without a number it had not begun its work. It finds its lock changed and gives up. This process is no older one.
  if (pid === undefined || pid === process.pid || !isProcessAlive(pid)) return true;
  // The number can belong to another program by now.
  const command = readProcessCommandLine(pid);
  return command !== undefined && !MAY_BE_OPENCODEX.test(command);
}
