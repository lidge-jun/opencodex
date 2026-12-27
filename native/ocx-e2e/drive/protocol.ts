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
  /** Processes that outlived the main process or its grace period. Each then got its own SIGTERM. */
  leftovers: { pid: number; startTime: string; command: string }[];
  /** Processes that only SIGKILL ended, the main process included. */
  killed: { pid: number; startTime: string; command: string }[];
  /** Processes that are still there after SIGKILL. */
  survivors: { pid: number; startTime: string; command: string }[];
};

export type SupervisorCommand =
  | { type: "start"; argv: string[]; cwd: string; env: Record<string, string>; graceMs: number }
  | { type: "stop" };

export type SupervisorEvent =
  | { type: "ready" }
  | { type: "started"; process: ProcessNote; orphanTracking: TeardownReport["orphanTracking"] }
  | { type: "start_failed"; message: string }
  | { type: "exited"; exit: ProcessExit }
  | { type: "stopped"; report: TeardownReport }
  | { type: "stop_failed"; message: string };

/** After the main process ends, its children get this long to end by themselves before they count as left over. */
export const SETTLE_MS = 250;
/** How long the kernel may take to remove killed processes. */
export const KILL_WAIT_MS = 5_000;

function names(notes: readonly ProcessNote[]): string {
  return notes.map((note) => note.command + " (pid " + note.pid + ")").join(", ");
}

/** Everything in the report that makes the run fail. Leftovers that ended on their own SIGTERM are only recorded. */
export function teardownProblems(report: TeardownReport): string[] {
  const problems: string[] = [];
  if (report.exitedBeforeStop) {
    problems.push("it ended before it was stopped (code " + report.exit.code + ", signal " + report.exit.signal + ")");
  }
  if (report.killed.length > 0) {
    problems.push("these processes did not end within " + report.graceMs + " ms of SIGTERM and were killed: " + names(report.killed));
  } else if (report.exitMs !== null && report.exitMs > report.graceMs) {
    problems.push("it needed " + report.exitMs + " ms to end after SIGTERM, the limit is " + report.graceMs + " ms");
  }
  if (report.survivors.length > 0) problems.push("these processes are still running after SIGKILL: " + names(report.survivors));
  return problems;
}
