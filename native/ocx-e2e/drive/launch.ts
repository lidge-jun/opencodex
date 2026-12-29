import { dirname, join } from "node:path";
import { assertSafePort, assertTemporaryHomes, buildIsolatedEnv, type IsolatedHomes } from "./guards";
import { isInNamespace } from "./loopback";
import { presenceOf, readProcess, signalProcess } from "./process-table";
import {
  KILL_WAIT_MS,
  teardownLimitMs,
  teardownProblems,
  type GuardCommand,
  type GuardEvent,
  type ProcessExit,
  type ProcessNote,
  type TeardownReport,
} from "./protocol";
import { waitUntil } from "./tree";

const HERE = dirname(import.meta.path);
const GUARD = join(HERE, "guard.ts");
const START_LIMIT_MS = 10_000;
const EXIT_LIMIT_MS = 5_000;

/** The TypeScript engine drains for up to 5 seconds after SIGTERM, so a shorter limit would fail a correct shutdown. */
export const DEFAULT_GRACE_MS = 8_000;

export interface IsolatedProcessOptions {
  argv: string[];
  homes: IsolatedHomes;
  /** Defaults to homes.root. Bun loads .env files from the working folder, so it should hold nothing of the user's. */
  cwd?: string;
  /** Added to the isolated environment. */
  env?: Record<string, string>;
  /** The port the process is told to listen on. null when it has none or picks its own. */
  listenPort: number | null;
  /** Start it even though it could reach the public network. */
  allowOpenEgress: boolean;
  graceMs?: number;
  /** How much longer than its own limits the supervisor may take to report. */
  supervisorMarginMs?: number;
}

export interface IsolatedProcess {
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<ProcessExit>;
  /**
   * Ends the whole process tree and reports how that went. It rejects only when the supervisor or its guard is lost.
   * Pass the report to assertCleanTeardown() to fail on processes that ignored SIGTERM.
   */
  stop: () => Promise<TeardownReport>;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function within<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(what + " took longer than " + timeoutMs + " ms")), timeoutMs);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function launchIsolated(options: IsolatedProcessOptions): Promise<IsolatedProcess> {
  if (options.listenPort !== null) assertSafePort(options.listenPort);
  const homes = assertTemporaryHomes(options.homes);
  if (!options.allowOpenEgress && !isInNamespace()) {
    throw new Error("Refusing to start " + options.argv[0] + ": it could reach the public network");
  }
  const env = buildIsolatedEnv(homes, options.env);
  const cwd = options.cwd ?? homes.root;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

  const ready = Promise.withResolvers<ProcessNote>();
  const started = Promise.withResolvers<ProcessNote>();
  const exited = Promise.withResolvers<ProcessExit>();
  const stopped = Promise.withResolvers<TeardownReport>();
  const lost = Promise.withResolvers<{ treeGone: boolean }>();
  // Each is awaited later or not at all, so an early rejection must not count as unhandled.
  for (const pending of [ready, started, exited, stopped, lost]) pending.promise.catch(() => undefined);
  const [program] = options.argv;
  const rejectAll = (message: string) => {
    for (const pending of [ready, started, exited, stopped]) pending.reject(new Error(message));
  };

  const guard = Bun.spawn([process.execPath, GUARD, homes.root], {
    cwd: homes.root,
    env: buildIsolatedEnv(homes),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    serialization: "json",
    // A terminal's Ctrl-C must reach only the harness, so that the tree still gets one orderly SIGTERM.
    detached: true,
    ipc(event: GuardEvent) {
      if (event.type === "ready") ready.resolve(event.supervisor);
      else if (event.type === "started") started.resolve(event.process);
      else if (event.type === "start_failed") started.reject(new Error("Could not start " + program + ": " + event.message));
      else if (event.type === "exited") exited.resolve(event.exit);
      else if (event.type === "stopped") stopped.resolve(event.report);
      else if (event.type === "stop_failed") stopped.reject(new Error("The supervisor could not stop the process tree: " + event.message));
      else {
        rejectAll("The supervisor of " + program + " ended unexpectedly");
        lost.resolve(event);
      }
    },
  });
  void guard.exited.then(() => {
    rejectAll("The guard of " + program + " ended unexpectedly");
    lost.reject(new Error("The guard is gone"));
  });
  const send = (command: GuardCommand) => {
    if (guard.exitCode === null && guard.signalCode === null) guard.send(command);
  };

  const release = async () => {
    guard.disconnect();
    await within(guard.exited, EXIT_LIMIT_MS, "Ending the guard");
  };

  let supervisor: ProcessNote | null = null;
  /** Ends everything without the supervisor's help and tells how certain that is. */
  const abandon = async (): Promise<string> => {
    try {
      send({ type: "abandon" });
      const { treeGone } = await within(lost.promise, KILL_WAIT_MS + EXIT_LIMIT_MS, "Killing the process tree");
      await release();
      if (!treeGone) return "Some of its processes are still running";
      if (process.platform === "linux") return "Its processes were killed";
      return "Its processes were killed, except for any that had left the process group, which cannot be found on this system";
    } catch {
      guard.kill("SIGKILL");
      await guard.exited;
    }
    // Without its guard the supervisor ends the tree by itself. It gets the time for that, but nobody is left to confirm the result.
    const watched = supervisor;
    if (watched !== null) {
      const ended = await waitUntil(() => presenceOf(watched, readProcess(watched.pid)) !== "running", teardownLimitMs(graceMs) + EXIT_LIMIT_MS);
      if (!ended) signalProcess(watched, "SIGKILL");
    }
    return "Whether any of its processes are still running is not known";
  };

  let main: ProcessNote;
  try {
    supervisor = await within(ready.promise, START_LIMIT_MS, "Starting the supervisor");
    send({ type: "start", argv: options.argv, cwd, env, graceMs });
    main = await within(started.promise, START_LIMIT_MS, "Starting " + program);
  } catch (error) {
    await abandon();
    throw error;
  }

  let stopping: Promise<TeardownReport> | null = null;
  const stop = async (): Promise<TeardownReport> => {
    try {
      send({ type: "stop" });
      const limitMs = teardownLimitMs(graceMs) + (options.supervisorMarginMs ?? 5_000);
      const report = await within(stopped.promise, limitMs, "Stopping the process tree");
      await release();
      return report;
    } catch (error) {
      throw new Error(errorText(error) + ". " + (await abandon()));
    }
  };

  return {
    pid: main.pid,
    stdout: guard.stdout,
    stderr: guard.stderr,
    exited: exited.promise,
    stop: () => (stopping ??= stop()),
  };
}

/** Carries the report, so that a failed shutdown can be recorded too. */
export class TeardownError extends Error {
  constructor(message: string, readonly report: TeardownReport, options?: ErrorOptions) {
    super(message, options);
    this.name = "TeardownError";
  }
}

export function assertCleanTeardown(label: string, report: TeardownReport, anyExit = false): void {
  const problems = teardownProblems(report, anyExit);
  if (problems.length > 0) throw new TeardownError(label + " did not shut down cleanly: " + problems.join(". ") + ".", report);
}

/** Runs `stop` after a failure without hiding that failure when stopping fails too. */
export async function stopAfter<T>(stop: () => Promise<T>, failure: unknown): Promise<T> {
  try {
    return await stop();
  } catch (error) {
    if (failure === undefined) throw error;
    const message = errorText(failure) + "\nStopping failed as well. " + errorText(error);
    if (error instanceof TeardownError) throw new TeardownError(message, error.report, { cause: failure });
    throw new Error(message, { cause: failure });
  }
}

/**
 * Runs every step, also after a failure, and then fails with all that went wrong, the first failure first. An error
 * that comes up again is told once. Another one with the same text is a failure of its own.
 */
export async function runAll(steps: (() => unknown)[], failure?: unknown): Promise<void> {
  const told = new Set([failure]);
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      if (told.has(error)) continue;
      told.add(error);
      failure = await stopAfter(() => Promise.reject(error), failure).catch((combined: unknown) => combined);
    }
  }
  if (failure !== undefined) throw failure;
}
