/**
 * Starts one process, watches everything it spawns and ends all of it. launch.ts runs one for each engine
 * or fixture, below a guard. On Linux it adopts orphans, so a grandchild stays visible after it changes
 * its group, session or environment.
 */
import { adoptOrphans, collectEndedOrphans } from "./linux";
import { ignoresSigterm, presenceOf, readProcess, signalProcess } from "./process-table";
import {
  LEFTOVER_LIMIT_MS,
  ORPHAN_POLL_MS,
  SETTLE_MS,
  type ProcessExit,
  type ProcessNote,
  type SupervisorCommand,
  type SupervisorEvent,
  type TeardownReport,
} from "./protocol";
import { killTree, LINUX, noteOf, processKey, runningTree, treeIsGone, waitUntil, watchGroup } from "./tree";

if (LINUX) adoptOrphans();

let main: { proc: Bun.Subprocess; note: ProcessNote; graceMs: number } | null = null;
let exit: ProcessExit | null = null;
let stopping: Promise<TeardownReport> | null = null;

function send(event: SupervisorEvent): void {
  // The guard may be gone. Its channel closing already started the teardown.
  if (process.connected) process.send!(event);
}

/** Bun has to collect the main process first, or its exit status would be lost. */
const allGone = () => exit !== null && treeIsGone();

async function tearDown({ proc, note, graceMs }: NonNullable<typeof main>): Promise<TeardownReport> {
  // The exit may be too recent for Bun to have reported it.
  const exitedBeforeStop = exit !== null || presenceOf(note, readProcess(note.pid)) !== "running";
  const ignored: ProcessNote[] = [];
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  let exitMs: number | null = null;
  if (!exitedBeforeStop) {
    void proc.exited.then(() => { exitMs = elapsed(); });
    if (ignoresSigterm(note.pid)) ignored.push(note);
    // Only the main process gets the first signal, as from a service manager. It must stop its own children.
    proc.kill("SIGTERM");
  }
  await waitUntil(() => exit !== null, graceMs);
  await waitUntil(allGone, SETTLE_MS);

  const leftovers = new Map<string, ProcessNote>();
  const others = () => runningTree().filter((entry) => entry.pid !== note.pid);
  await waitUntil(() => {
    if (allGone()) return true;
    const running = others();
    for (const entry of running) {
      const key = processKey(entry);
      if (leftovers.has(key)) continue;
      leftovers.set(key, noteOf(entry));
      if (ignoresSigterm(entry.pid)) ignored.push(noteOf(entry));
      signalProcess(entry, "SIGTERM");
    }
    return exit === null && running.length === 0;
  }, Math.min(graceMs, LEFTOVER_LIMIT_MS));

  const killed = await killTree(allGone);
  const treeGone = allGone();
  return {
    exit: exit ?? { code: null, signal: null },
    exitedBeforeStop,
    graceMs,
    exitMs,
    totalMs: elapsed(),
    orphanTracking: LINUX ? "subreaper" : "parent_links",
    ignored,
    leftovers: [...leftovers.values()],
    killed,
    survivors: treeGone ? [] : runningTree().map(noteOf),
    treeGone,
  };
}

function start(command: Extract<SupervisorCommand, { type: "start" }>): void {
  try {
    // The process writes straight into the harness's pipes, so its output is not copied here.
    // Its own process group keeps a signal that it sends to its group away from the supervisor and the guard.
    const proc = Bun.spawn(command.argv, { cwd: command.cwd, env: command.env, stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true });
    watchGroup(proc.pid);
    const entry = readProcess(proc.pid);
    const note = entry ? noteOf(entry) : { pid: proc.pid, startTime: "", executable: null, ppid: process.pid };
    main = { proc, note, graceMs: command.graceMs };
    if (LINUX) setInterval(() => collectEndedOrphans(proc.pid), ORPHAN_POLL_MS);
    void proc.exited.then(() => {
      const signal = proc.signalCode === null ? null : String(proc.signalCode);
      const ended = { code: signal === null ? proc.exitCode : null, signal };
      exit = ended;
      send({ type: "exited", exit: ended });
    });
    send({ type: "started", process: note });
  } catch (error) {
    send({ type: "start_failed", message: error instanceof Error ? error.message : String(error) });
  }
}

function stop(): Promise<TeardownReport> | null {
  if (main) stopping ??= tearDown(main);
  return stopping;
}

async function stopAndExit(): Promise<never> {
  try {
    await stop();
  } finally {
    process.exit(0);
  }
}

process.on("message", (command: SupervisorCommand) => {
  if (command.type === "start") return start(command);
  Promise.resolve(stop()).then(
    (report) => send(report ? { type: "stopped", report } : { type: "stop_failed", message: "nothing was started" }),
    (error: unknown) => send({ type: "stop_failed", message: error instanceof Error ? error.message : String(error) }),
  );
});
process.on("disconnect", () => void stopAndExit());
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void stopAndExit());
const self = readProcess(process.pid);
send({ type: "ready", supervisor: self ? noteOf(self) : { pid: process.pid, startTime: "", executable: null, ppid: process.ppid } });
