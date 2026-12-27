/** What the guard and the supervisor share: looking at the processes below them, and ending those. */
import { collectEndedChildren } from "./linux";
import { descendantsOf, hasEnded, readProcessTable, signalProcess, type ProcessEntry, type ProcessIdentity } from "./process-table";
import { KILL_WAIT_MS, type ProcessNote } from "./protocol";

export const LINUX = process.platform === "linux";

export function noteOf(entry: ProcessEntry): ProcessNote {
  return { pid: entry.pid, startTime: entry.startTime, executable: entry.command.trim() || null, ppid: entry.parentPid };
}

export function processKey(entry: ProcessIdentity): string {
  return entry.pid + "@" + entry.startTime;
}

const watchedGroups = new Set<number>();

/** Names the process group in which orphans are looked for on systems other than Linux. */
export function watchGroup(groupId: number): void {
  watchedGroups.add(groupId);
}

/** The processes below this one. Elsewhere than on Linux an orphan leaves the tree, but it usually keeps the process group. */
export function runningTree(): ProcessEntry[] {
  const table = readProcessTable();
  const found = descendantsOf(process.pid, table);
  if (LINUX) return found;
  const known = new Set(found.map((entry) => entry.pid));
  return [...found, ...[...table.values()].filter((entry) => watchedGroups.has(entry.groupId) && !known.has(entry.pid) && !hasEnded(entry))];
}

/**
 * True once no process is left. On Linux the kernel answers this: every orphan becomes a child of this
 * process, so waitpid finds none only when all are gone. Reading /proc could miss a process that forks
 * during the read. Ask only after Bun has reported the exits it waits for, or it would lose their status.
 */
export function treeIsGone(): boolean {
  return LINUX ? !collectEndedChildren() : runningTree().length === 0;
}

export async function waitUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!done()) {
    if (performance.now() >= deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

/** Kills until `gone` is true and returns every process that got the signal. */
export async function killTree(gone: () => boolean): Promise<ProcessNote[]> {
  const killed = new Map<string, ProcessNote>();
  await waitUntil(() => {
    if (gone()) return true;
    for (const entry of runningTree()) {
      if (signalProcess(entry, "SIGKILL") === "running") killed.set(processKey(entry), noteOf(entry));
    }
    return false;
  }, KILL_WAIT_MS);
  return [...killed.values()];
}
