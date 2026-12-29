import type { ChildProcess } from "node:child_process";

export function settleFailedStart(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">,
  options: {
    isLive: () => boolean;
    platform?: NodeJS.Platform;
    /** How long to wait for an exit or an answer, and after each terminating signal. */
    graceMs?: number;
    killMs?: number;
  },
): Promise<"live" | "exited" | "running">;
