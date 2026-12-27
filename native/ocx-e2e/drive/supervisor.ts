/**
 * Starts one process, watches everything it spawns and ends all of it. launch.ts runs this file as a
 * separate process for each engine or fixture, for two reasons. On Linux it can adopt orphans, so a
 * grandchild stays visible after it changes its group, session or environment. And when the harness
 * itself dies, the closed channel makes the supervisor end the tree.
 */
import { dlopen, ptr } from "bun:ffi";
import { descendantsOf, readProcess, readProcessTable, signalProcess, type ProcessEntry } from "./process-table";
import {
  KILL_WAIT_MS,
  SETTLE_MS,
  type ProcessExit,
  type ProcessNote,
  type SupervisorCommand,
  type SupervisorEvent,
  type TeardownReport,
} from "./protocol";

const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;

function openLibc() {
  const symbols = {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    waitpid: { args: ["i32", "ptr", "i32"], returns: "i32" },
  } as const;
  try {
    return dlopen("libc.so.6", symbols).symbols;
  } catch {
    return dlopen("libc.so", symbols).symbols;
  }
}

/** null on systems that cannot hand orphans to the supervisor. */
const libc = process.platform === "linux" ? openLibc() : null;
if (libc && libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) throw new Error("prctl(PR_SET_CHILD_SUBREAPER) failed");
const orphanTracking: TeardownReport["orphanTracking"] = libc ? "subreaper" : "parent_links";

let main: { proc: Bun.Subprocess; note: ProcessNote; graceMs: number } | null = null;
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
  if (libc) return found;
  // Without a subreaper an orphan leaves the tree, but it usually keeps the supervisor's process group.
  const known = new Set(found.map((entry) => entry.pid));
  const group = [...table.values()].filter((entry) => entry.groupId === process.pid && entry.pid !== process.pid && !known.has(entry.pid));
  return [...found, ...group.filter((entry) => !entry.state.startsWith("Z"))];
}

/**
 * True once no process is left. On Linux the kernel answers this: every descendant ends up as a child of
 * the supervisor, so waitpid finds none only when all are gone. Reading /proc could miss a process that
 * forks during the read. Bun has to collect the main process first, or its exit status would be lost.
 */
function treeIsGone(): boolean {
  if (exit === null) return false;
  if (!libc) return runningTree().length === 0;
  const status = new Int32Array(1);
  let result = libc.waitpid(-1, ptr(status), WNOHANG);
  while (result > 0) result = libc.waitpid(-1, ptr(status), WNOHANG);
  return result < 0;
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
  const exitedBeforeStop = exit !== null;
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  let exitMs: number | null = null;
  if (!exitedBeforeStop) {
    void proc.exited.then(() => { exitMs = elapsed(); });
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
      signalProcess(entry, "SIGTERM");
    }
    return exit === null && running.length === 0;
  }, graceMs);

  const killed = new Map<string, ProcessNote>();
  await waitUntil(() => {
    if (treeIsGone()) return true;
    for (const entry of runningTree()) {
      if (signalProcess(entry, "SIGKILL") === "running") killed.set(entry.pid + "@" + entry.startTime, noteOf(entry));
    }
    return false;
  }, KILL_WAIT_MS);

  return {
    exit: exit ?? { code: null, signal: null },
    exitedBeforeStop,
    graceMs,
    exitMs,
    totalMs: elapsed(),
    orphanTracking,
    leftovers: [...leftovers.values()],
    killed: [...killed.values()],
    survivors: treeIsGone() ? [] : runningTree().map(noteOf),
  };
}

function start(command: Extract<SupervisorCommand, { type: "start" }>): void {
  try {
    // The process writes straight into the harness's pipes, so its output is not copied here.
    const proc = Bun.spawn(command.argv, { cwd: command.cwd, env: command.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const entry = readProcess(proc.pid);
    const note = entry ? noteOf(entry) : { pid: proc.pid, startTime: "", command: "" };
    main = { proc, note, graceMs: command.graceMs };
    void proc.exited.then(() => {
      const signal = proc.signalCode === null ? null : String(proc.signalCode);
      const ended = { code: signal === null ? proc.exitCode : null, signal };
      exit = ended;
      send({ type: "exited", exit: ended });
    });
    send({ type: "started", process: note, orphanTracking });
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
send({ type: "ready" });
