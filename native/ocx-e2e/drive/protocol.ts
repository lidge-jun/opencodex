import type { ProcessIdentity } from "./process-table";

export interface ProcessExit {
  /** null when a signal ended the process. */
  code: number | null;
  signal: string | null;
}

export interface ProcessNote extends ProcessIdentity {
  command: string;
}

/**
 * How a process tree ended. These are type aliases without optional fields, so a report can be stored
 * as the state of a record's checkpoint entry.
 */
export type TeardownReport = {
  exit: { code: number | null; signal: string | null };
  /** The main process was already gone when stop() was called. */
  exitedBeforeStop: boolean;
  graceMs: number;
  /** Whole milliseconds from SIGTERM to the exit of the main process. null when it ended before stop(). */
  exitMs: number | null;
  totalMs: number;
  /**
   * "subreaper": the kernel hands every orphan to the supervisor, so none can get lost (Linux).
   * "parent_links": an orphan that left the process group before stop() is not seen (other systems).
   */
  orphanTracking: "subreaper" | "parent_links";
  /** Processes that had SIGTERM set to "ignore" when it was sent to them. They may still have ended by themselves. */
  ignored: { pid: number; startTime: string; command: string }[];
  /** Processes that outlived the main process or its grace period. Each then got its own SIGTERM. */
  leftovers: { pid: number; startTime: string; command: string }[];
  /** Processes that only SIGKILL ended, the main process included. */
  killed: { pid: number; startTime: string; command: string }[];
  /** Processes that are still there after SIGKILL. */
  survivors: { pid: number; startTime: string; command: string }[];
  /** No process is left. On Linux this is the kernel's answer, so it can be false without a named survivor. */
  treeGone: boolean;
};

export type SupervisorCommand =
  | { type: "start"; argv: string[]; cwd: string; env: Record<string, string>; graceMs: number }
  | { type: "stop" };

export type SupervisorEvent =
  /** Names the supervisor, so that the harness can watch it when the guard is lost. */
  | { type: "ready"; supervisor: ProcessNote }
  | { type: "started"; process: ProcessNote }
  | { type: "start_failed"; message: string }
  | { type: "exited"; exit: ProcessExit }
  | { type: "stopped"; report: TeardownReport }
  | { type: "stop_failed"; message: string };

/** The guard passes everything on except "abandon", which makes it kill the supervisor and the tree. */
export type GuardCommand = (Extract<SupervisorCommand, { type: "start" }> & { root: string }) | { type: "stop" } | { type: "abandon" };

/** "lost": the supervisor is gone and the guard has killed what was left. treeGone is false when that did not work. */
export type GuardEvent = SupervisorEvent | { type: "lost"; treeGone: boolean };

/** After the main process ends, its children get this long to end by themselves before they count as left over. */
export const SETTLE_MS = 250;
/** A left over process has no requests to finish, so it must end soon after its own SIGTERM. */
export const LEFTOVER_LIMIT_MS = 2_000;
/** How long the kernel may take to remove killed processes. */
export const KILL_WAIT_MS = 5_000;

/** The longest time in which a working supervisor finishes a teardown. */
export function teardownLimitMs(graceMs: number): number {
  return graceMs + SETTLE_MS + LEFTOVER_LIMIT_MS + KILL_WAIT_MS;
}

function names(notes: readonly ProcessNote[]): string {
  return notes.map((note) => note.command + " (pid " + note.pid + ")").join(", ");
}

/**
 * Everything in the report that makes the run fail. Leftovers that ended on their own SIGTERM are only
 * recorded. With `anyExit` an exit before the stop is no problem, for a caller that already knows of it.
 */
export function teardownProblems(report: TeardownReport, anyExit = false): string[] {
  const problems: string[] = [];
  if (report.exitedBeforeStop) {
    if (!anyExit) problems.push("it ended before it was stopped (code " + report.exit.code + ", signal " + report.exit.signal + ")");
  } else if (report.exit.code !== 0 && report.exit.signal !== "SIGTERM" && report.exit.signal !== "SIGKILL") {
    problems.push("it ended with code " + report.exit.code + " and signal " + report.exit.signal + " after SIGTERM");
  } else if (report.exit.signal === "SIGKILL" && report.killed.length === 0) {
    problems.push("something else killed it");
  }
  if (report.ignored.length > 0) problems.push("these processes ignore SIGTERM: " + names(report.ignored));
  if (report.killed.length > 0) {
    problems.push("these processes did not end in time after SIGTERM and were killed: " + names(report.killed));
  } else if (report.exitMs !== null && report.exitMs > report.graceMs) {
    problems.push("it needed " + report.exitMs + " ms to end after SIGTERM, the limit is " + report.graceMs + " ms");
  }
  if (report.survivors.length > 0) problems.push("these processes are still running after SIGKILL: " + names(report.survivors));
  else if (!report.treeGone) problems.push("the kernel still counts a process that could not be identified");
  return problems;
}
