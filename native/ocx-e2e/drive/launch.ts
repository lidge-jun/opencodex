import { dirname, join } from "node:path";
import { assertSafePort, assertTemporaryHomes, buildIsolatedEnv, type IsolatedHomes } from "./guards";
import { adoptOrphans } from "./linux";
import { hasOnlyLoopback } from "./loopback";
import { descendantsOf, readProcessTable, signalProcess, type ProcessEntry, type ProcessIdentity } from "./process-table";
import { KILL_WAIT_MS, LEFTOVER_LIMIT_MS, SETTLE_MS, teardownProblems, type ProcessExit, type SupervisorCommand, type SupervisorEvent, type TeardownReport } from "./protocol";

const HERE = dirname(import.meta.path);
const SUPERVISOR = join(HERE, "supervisor.ts");
const SUPERVISOR_START_MS = 10_000;
const SUPERVISOR_EXIT_MS = 2_000;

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
   * Ends the whole process tree and reports how that went. It rejects only when the supervisor is lost.
   * Pass the report to assertCleanTeardown() to fail on processes that ignored SIGTERM.
   */
  stop: () => Promise<TeardownReport>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Supervisors that are running or being started by this harness process. */
const supervisors = new Set<number>();

/**
 * What a lost supervisor left behind. On Linux the kernel hands its orphans to this process. They are
 * told apart from this process's other children by their session, because every supervisor has its own.
 */
function strayProcesses(supervisorPid: number, main: ProcessIdentity | null): ProcessEntry[] {
  const table = readProcessTable();
  const ownSession = table.get(process.pid)?.sessionId;
  const roots = [...table.values()].filter((entry) =>
    entry.groupId === supervisorPid
    || entry.sessionId === supervisorPid
    || (main !== null && entry.pid === main.pid && entry.startTime === main.startTime)
    || (entry.sessionId !== null && entry.parentPid === process.pid && entry.sessionId !== ownSession && !supervisors.has(entry.pid)));
  const found = new Map(roots.flatMap((root) => [root, ...descendantsOf(root.pid, table)]).map((entry) => [entry.pid, entry]));
  return [...found.values()];
}

async function killWithoutSupervisor(supervisorPid: number, main: ProcessIdentity | null): Promise<string> {
  const deadline = performance.now() + KILL_WAIT_MS;
  let emptyReads = 0;
  let running: ProcessEntry[] = [];
  // A process can fork while the table is read, so one empty result is not enough.
  while (emptyReads < 3 && performance.now() < deadline) {
    running = strayProcesses(supervisorPid, main).filter((entry) => signalProcess(entry, "SIGKILL") === "running");
    emptyReads = running.length === 0 ? emptyReads + 1 : 0;
    await Bun.sleep(20);
  }
  if (running.length > 0) return "Still running after SIGKILL: " + running.map((entry) => entry.command + " (pid " + entry.pid + ")").join(", ");
  if (process.platform === "linux") return "Its processes were killed";
  return "Its processes were killed, except for any that had left its process group, which cannot be found on this system";
}

export async function launchIsolated(options: IsolatedProcessOptions): Promise<IsolatedProcess> {
  if (options.listenPort !== null) assertSafePort(options.listenPort);
  assertTemporaryHomes(options.homes);
  if (!options.allowOpenEgress && !hasOnlyLoopback()) {
    throw new Error("Refusing to start " + options.argv[0] + ": it could reach the public network");
  }
  const env = buildIsolatedEnv(options.homes, options.env);
  const cwd = options.cwd ?? options.homes.root;
  if (process.platform === "linux") adoptOrphans();
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

  const ready = Promise.withResolvers<void>();
  const started = Promise.withResolvers<Extract<SupervisorEvent, { type: "started" }>>();
  const exited = Promise.withResolvers<ProcessExit>();
  const stopped = Promise.withResolvers<TeardownReport>();
  // Each is awaited later or not at all, so an early rejection must not count as unhandled.
  for (const pending of [ready, started, exited, stopped]) pending.promise.catch(() => undefined);

  const supervisor = Bun.spawn([process.execPath, SUPERVISOR], {
    cwd: options.homes.root,
    env: buildIsolatedEnv(options.homes),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    serialization: "json",
    // A terminal's Ctrl-C must reach only the harness, so that the tree still gets one orderly SIGTERM.
    detached: true,
    ipc(event: SupervisorEvent) {
      if (event.type === "ready") ready.resolve();
      else if (event.type === "started") started.resolve(event);
      else if (event.type === "start_failed") started.reject(new Error("Could not start " + options.argv[0] + ": " + event.message));
      else if (event.type === "exited") exited.resolve(event.exit);
      else if (event.type === "stopped") stopped.resolve(event.report);
      else stopped.reject(new Error("The supervisor could not stop the process tree: " + event.message));
    },
  });
  supervisors.add(supervisor.pid);
  void supervisor.exited.then((code) => {
    supervisors.delete(supervisor.pid);
    const lost = new Error("The supervisor of " + options.argv[0] + " ended unexpectedly (code " + code + ")");
    for (const pending of [ready, started, exited, stopped]) pending.reject(lost);
  });

  const within = async <T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(what + " took longer than " + timeoutMs + " ms")), timeoutMs);
    });
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  const release = async () => {
    supervisor.disconnect();
    await within(supervisor.exited, SUPERVISOR_EXIT_MS, "Ending the supervisor");
  };
  const abandon = async (): Promise<string> => {
    supervisor.kill("SIGKILL");
    await supervisor.exited;
    return await killWithoutSupervisor(supervisor.pid, main);
  };

  let main: ProcessIdentity | null = null;
  try {
    await within(ready.promise, SUPERVISOR_START_MS, "Starting the supervisor");
    supervisor.send({ type: "start", argv: options.argv, cwd, env, graceMs, root: options.homes.root } satisfies SupervisorCommand);
    main = (await within(started.promise, SUPERVISOR_START_MS, "Starting " + options.argv[0])).process;
  } catch (error) {
    await abandon();
    throw error;
  }

  let stopping: Promise<TeardownReport> | null = null;
  const stop = async (): Promise<TeardownReport> => {
    try {
      if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.send({ type: "stop" } satisfies SupervisorCommand);
      const limitMs = graceMs + LEFTOVER_LIMIT_MS + SETTLE_MS + KILL_WAIT_MS + (options.supervisorMarginMs ?? 5_000);
      const report = await within(stopped.promise, limitMs, "Stopping the process tree");
      await release();
      return report;
    } catch (error) {
      throw new Error(errorText(error) + ". " + (await abandon()));
    }
  };

  return {
    pid: main.pid,
    stdout: supervisor.stdout,
    stderr: supervisor.stderr,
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

export function assertCleanTeardown(label: string, report: TeardownReport): void {
  const problems = teardownProblems(report);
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
