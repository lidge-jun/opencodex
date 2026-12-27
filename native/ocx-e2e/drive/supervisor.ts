/**
 * Starts one process, watches everything it spawns and ends all of it. launch.ts runs this file as a
 * separate process for each engine or fixture, for two reasons. On Linux it can adopt orphans, so a
 * grandchild stays visible after it changes its group, session or environment. And when the harness
 * itself dies, the closed channel makes the supervisor end the tree.
 */
import { rmSync } from "node:fs";
import { adoptOrphans, collectEndedChildren } from "./linux";
import { descendantsOf, hasEnded, ignoresSigterm, presenceOf, readProcess, readProcessTable, signalProcess, type ProcessEntry } from "./process-table";
import {
  KILL_WAIT_MS,
  LEFTOVER_LIMIT_MS,
  SETTLE_MS,
  type ProcessExit,
  type ProcessNote,
  type SupervisorCommand,
  type SupervisorEvent,
  type TeardownReport,
} from "./protocol";

const LINUX = process.platform === "linux";
if (LINUX) adoptOrphans();

let main: { proc: Bun.Subprocess; note: ProcessNote; graceMs: number; root: string } | null = null;
let exit: ProcessExit | null = null;
let stopping: Promise<TeardownReport> | null = null;

function send(event: SupervisorEvent): void {
  // The harness may be gone. Its channel closing already started the teardown.
  if (process.connected) process.send!(event);
}

function noteOf(entry: ProcessEntry): ProcessNote {
  return { pid: entry.pid, startTime: entry.startTime, command: entry.command };
}

function runningTree(): ProcessEntry[] {
  const table = readProcessTable();
  const found = descendantsOf(process.pid, table);
  if (LINUX) return found;
  // Without a subreaper an orphan leaves the tree, but it usually keeps the supervisor's process group.
  const known = new Set(found.map((entry) => entry.pid));
  const group = [...table.values()].filter((entry) => entry.groupId === process.pid && entry.pid !== process.pid && !known.has(entry.pid));
  return [...found, ...group.filter((entry) => !hasEnded(entry))];
}

/**
 * True once no process is left. On Linux the kernel answers this: every descendant ends up as a child of
 * the supervisor, so waitpid finds none only when all are gone. Reading /proc could miss a process that
 * forks during the read. Bun has to collect the main process first, or its exit status would be lost.
 */
function treeIsGone(): boolean {
  if (exit === null) return false;
  return LINUX ? !collectEndedChildren() : runningTree().length === 0;
}

async function waitUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!done()) {
    if (performance.now() >= deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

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
  await waitUntil(treeIsGone, SETTLE_MS);

  const leftovers = new Map<string, ProcessNote>();
  const others = () => runningTree().filter((entry) => entry.pid !== note.pid);
  await waitUntil(() => {
    if (treeIsGone()) return true;
    const running = others();
    for (const entry of running) {
      const key = entry.pid + "@" + entry.startTime;
      if (leftovers.has(key)) continue;
      leftovers.set(key, noteOf(entry));
      if (ignoresSigterm(entry.pid)) ignored.push(noteOf(entry));
      signalProcess(entry, "SIGTERM");
    }
    return exit === null && running.length === 0;
  }, Math.min(graceMs, LEFTOVER_LIMIT_MS));

  const killed = new Map<string, ProcessNote>();
  await waitUntil(() => {
    if (treeIsGone()) return true;
    for (const entry of runningTree()) {
      if (signalProcess(entry, "SIGKILL") === "running") killed.set(entry.pid + "@" + entry.startTime, noteOf(entry));
    }
    return false;
  }, KILL_WAIT_MS);

  const treeGone = treeIsGone();
  return {
    exit: exit ?? { code: null, signal: null },
    exitedBeforeStop,
    graceMs,
    exitMs,
    totalMs: elapsed(),
    orphanTracking: LINUX ? "subreaper" : "parent_links",
    ignored,
    leftovers: [...leftovers.values()],
    killed: [...killed.values()],
    survivors: treeGone ? [] : runningTree().map(noteOf),
    treeGone,
  };
}

function start(command: Extract<SupervisorCommand, { type: "start" }>): void {
  try {
    // The process writes straight into the harness's pipes, so its output is not copied here.
    const proc = Bun.spawn(command.argv, { cwd: command.cwd, env: command.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const entry = readProcess(proc.pid);
    const note = entry ? noteOf(entry) : { pid: proc.pid, startTime: "", command: "" };
    main = { proc, note, graceMs: command.graceMs, root: command.root };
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

/** The harness is gone or has its report. Without a report nobody else removes the temporary homes. */
async function stopAndExit(): Promise<never> {
  try {
    const reported = stopping !== null;
    await stop();
    if (main && !reported) rmSync(main.root, { recursive: true, force: true });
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
send({ type: "ready" });
