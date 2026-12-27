import { dirname, join } from "node:path";
import { assertIsolatedEnv, assertSafePort } from "./guards";
import { descendantsOf, readProcessTable, signalProcess, type ProcessIdentity } from "./process-table";
import { KILL_WAIT_MS, SETTLE_MS, teardownProblems, type ProcessExit, type SupervisorCommand, type SupervisorEvent, type TeardownReport } from "./protocol";

const HERE = dirname(import.meta.path);
const SUPERVISOR = join(HERE, "supervisor.ts");
const SUPERVISOR_START_MS = 10_000;

/** The TypeScript engine drains for up to 5 seconds after SIGTERM, so a shorter limit would fail a correct shutdown. */
export const DEFAULT_GRACE_MS = 8_000;

export interface IsolatedProcessOptions {
  argv: string[];
  cwd: string;
  /** The complete environment, from buildIsolatedEnv(). */
  env: Record<string, string>;
  /** The port the process is told to listen on. null when it has none or picks its own. */
  listenPort: number | null;
  graceMs?: number;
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

/** Ends what a lost supervisor left behind. Its process group and the links below the main process are all that remains. */
async function killWithoutSupervisor(supervisorPid: number, main: ProcessIdentity): Promise<number> {
  const deadline = performance.now() + KILL_WAIT_MS;
  while (true) {
    const table = readProcessTable();
    const mainEntry = table.get(main.pid);
    const below = mainEntry?.startTime === main.startTime ? [mainEntry, ...descendantsOf(main.pid, table)] : [];
    const group = [...table.values()].filter((entry) => entry.groupId === supervisorPid);
    const running = [...below, ...group].filter((entry) => signalProcess(entry, "SIGKILL") === "running");
    if (running.length === 0 || performance.now() >= deadline) return running.length;
    await Bun.sleep(20);
  }
}

export async function launchIsolated(options: IsolatedProcessOptions): Promise<IsolatedProcess> {
  if (options.listenPort !== null) assertSafePort(options.listenPort);
  assertIsolatedEnv(options.env);
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

  const ready = Promise.withResolvers<void>();
  const started = Promise.withResolvers<Extract<SupervisorEvent, { type: "started" }>>();
  const exited = Promise.withResolvers<ProcessExit>();
  const stopped = Promise.withResolvers<TeardownReport>();
  // Each is awaited later or not at all, so an early rejection must not count as unhandled.
  for (const pending of [ready, started, exited, stopped]) pending.promise.catch(() => undefined);

  // Bun loads .env files from the working folder by itself. Those can hold the developer's keys.
  const supervisor = Bun.spawn([process.execPath, "--no-env-file", SUPERVISOR], {
    cwd: HERE,
    env: { HOME: options.env.HOME!, TMPDIR: options.env.TMPDIR ?? options.env.HOME!, PATH: "/usr/bin:/bin" },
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
  void supervisor.exited.then((code) => {
    const lost = new Error("The supervisor of " + options.argv[0] + " ended unexpectedly (code " + code + ")");
    for (const pending of [ready, started, exited, stopped]) pending.reject(lost);
  });

  const release = async () => {
    supervisor.disconnect();
    await supervisor.exited;
  };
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

  let main: ProcessIdentity;
  try {
    await within(ready.promise, SUPERVISOR_START_MS, "Starting the supervisor");
    supervisor.send({ type: "start", argv: options.argv, cwd: options.cwd, env: options.env, graceMs } satisfies SupervisorCommand);
    main = (await within(started.promise, SUPERVISOR_START_MS, "Starting " + options.argv[0])).process;
  } catch (error) {
    // Once its channel closes, the supervisor ends anything it did start.
    await release();
    throw error;
  }

  let stopping: Promise<TeardownReport> | null = null;
  const stop = async (): Promise<TeardownReport> => {
    try {
      if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.send({ type: "stop" } satisfies SupervisorCommand);
      const limitMs = 2 * graceMs + SETTLE_MS + KILL_WAIT_MS + 5_000;
      const report = await within(stopped.promise, limitMs, "Stopping the process tree");
      await release();
      return report;
    } catch (error) {
      supervisor.kill("SIGKILL");
      await supervisor.exited;
      const remaining = await killWithoutSupervisor(supervisor.pid, main);
      throw new Error(errorText(error) + ". The processes that could still be found were killed, " + remaining + " are still running");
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

export function assertCleanTeardown(label: string, report: TeardownReport): void {
  const problems = teardownProblems(report);
  if (problems.length > 0) throw new Error(label + " did not shut down cleanly: " + problems.join(". ") + ".");
}

/** Runs `stop` after a failure without hiding that failure when stopping fails too. */
export async function stopAfter<T>(stop: () => Promise<T>, failure: unknown): Promise<T> {
  try {
    return await stop();
  } catch (error) {
    if (failure === undefined) throw error;
    throw new Error(errorText(failure) + "\nStopping failed as well. " + errorText(error), { cause: failure });
  }
}
