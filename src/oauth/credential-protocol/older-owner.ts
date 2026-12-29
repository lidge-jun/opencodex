import { readProcessCommandLine } from "../../config/process-state";
import { isProcessAlive } from "../../lib/process-control";

const MAY_BE_OPENCODEX = /bun|node|ocx|opencodex/i;

export const ownerPid = ({ pid }: { pid?: unknown }): number | undefined =>
  typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;

/** The time in the lock is no evidence, because the clock can have been set since. */
export function isOlderOwnerGone(content: { pid?: unknown }): boolean {
  const pid = ownerPid(content);
  // Without a number it had not begun its work. It finds its lock changed and gives up. This process is no older one.
  if (pid === undefined || pid === process.pid || !isProcessAlive(pid)) return true;
  const command = readProcessCommandLine(pid);
  return command !== undefined && !MAY_BE_OPENCODEX.test(command);
}
