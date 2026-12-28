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

export function rollbackUnhealthyUpdate(options: {
  packageDir: string;
  backup: string;
  previousVersion?: string;
  /** Synchronous authorization, asked immediately before the live tree moves. */
  mayReplacePackage: () => boolean;
  deps?: {
    rename?: (from: string, to: string) => void;
    sleep?: (ms: number) => void;
    /** Puts the user state back before the live package moves. Anything but `ok: true` leaves both packages in place. */
    restoreState?: () => { ok: boolean; error?: string };
  };
}): { ok: boolean; phase: "backup" | "authorize" | "swap" | "state-restore" | "double-fault" | "done"; stateRestore?: { ok: boolean; error?: string }; error?: string };
