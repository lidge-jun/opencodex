import { readdirSync, readFileSync } from "node:fs";

/** A PID can be given to a new process after the old one ends. The start time tells the two apart. */
export interface ProcessIdentity {
  pid: number;
  /** Clock ticks since boot on Linux, a date with whole seconds elsewhere. Only compared for equality. */
  startTime: string;
}

export interface ProcessEntry extends ProcessIdentity {
  parentPid: number;
  groupId: number;
  /** null where ps cannot tell. */
  sessionId: number | null;
  state: string;
  /** null where ps cannot tell. */
  threads: number | null;
  /** The program name. Arguments are left out because they can contain credentials. */
  command: string;
}

export type ProcessTable = ReadonlyMap<number, ProcessEntry>;

/** The program name sits in parentheses and may itself contain spaces and parentheses. */
export function parseProcStat(stat: string): ProcessEntry | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = stat.slice(close + 1).trim().split(/\s+/);
  // proc(5) counts from 1, and rest[0] is field 3.
  const [state, parentPid, groupId, sessionId] = rest;
  const threads = rest[17];
  const startTime = rest[19];
  const pid = Number(stat.slice(0, open));
  if (!state || !parentPid || !groupId || !sessionId || !threads || !startTime || !Number.isInteger(pid)) return null;
  return {
    pid,
    parentPid: Number(parentPid),
    groupId: Number(groupId),
    sessionId: Number(sessionId),
    state,
    threads: Number(threads),
    startTime,
    command: stat.slice(open + 1, close),
  };
}

const PS_COLUMNS = "pid=,ppid=,pgid=,stat=,lstart=,comm=";

export function parsePsLine(line: string): ProcessEntry | null {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(line);
  if (!match) return null;
  const [, pid, parentPid, groupId, state, startTime, command] = match as unknown as string[];
  return {
    pid: Number(pid),
    parentPid: Number(parentPid),
    groupId: Number(groupId),
    sessionId: null,
    state: state!,
    threads: null,
    startTime: startTime!.replace(/\s+/g, " "),
    command: command!.split("/").pop()!.trim(),
  };
}

/** For systems without /proc. */
export function readPsTable(): ProcessTable {
  const result = Bun.spawnSync(["ps", "-axo", PS_COLUMNS], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  if (result.exitCode !== 0) throw new Error("ps failed: " + result.stderr.toString().trim());
  const entries = result.stdout.toString().split("\n").flatMap((line) => parsePsLine(line) ?? []);
  return new Map(entries.filter((entry) => entry.pid !== result.pid).map((entry) => [entry.pid, entry]));
}

function readProcEntry(pid: number): ProcessEntry | null {
  try {
    return parseProcStat(readFileSync("/proc/" + pid + "/stat", "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw error;
  }
}

export function readProcessTable(): ProcessTable {
  if (process.platform !== "linux") return readPsTable();
  const table = new Map<number, ProcessEntry>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const entry = readProcEntry(Number(name));
    if (entry) table.set(entry.pid, entry);
  }
  return table;
}

export function readProcess(pid: number): ProcessEntry | null {
  return process.platform === "linux" ? readProcEntry(pid) : (readPsTable().get(pid) ?? null);
}

/**
 * A zombie has ended and only waits for its parent to collect the exit status. A process whose first
 * thread has ended also shows as a zombie, but it keeps running as long as it has other threads.
 */
export function hasEnded(entry: ProcessEntry): boolean {
  return (entry.state.startsWith("Z") || entry.state.startsWith("X")) && (entry.threads ?? 1) <= 1;
}

const SIGTERM_BIT = 1n << 14n;

/** Whether the process has SIGTERM set to "ignore". false where the system does not tell. A handler that does nothing is not visible. */
export function ignoresSigterm(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/" + pid + "/status", "utf8"))?.[1];
    return mask !== undefined && (BigInt("0x" + mask) & SIGTERM_BIT) !== 0n;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}

export type ProcessPresence = "running" | "ended" | "pid_reused";

export function presenceOf(identity: ProcessIdentity, current: ProcessEntry | null | undefined): ProcessPresence {
  if (!current) return "ended";
  if (current.startTime !== identity.startTime) return "pid_reused";
  return hasEnded(current) ? "ended" : "running";
}

/** Sends the signal only while the PID still belongs to the same process. */
export function signalProcess(identity: ProcessIdentity, signal: NodeJS.Signals): ProcessPresence {
  const presence = presenceOf(identity, readProcess(identity.pid));
  if (presence !== "running") return presence;
  try {
    process.kill(identity.pid, signal);
    return "running";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "ended";
    throw error;
  }
}

/** Every running process below `rootPid`, whatever its process group or session. The root itself is left out. */
export function descendantsOf(rootPid: number, table: ProcessTable): ProcessEntry[] {
  const children = new Map<number, ProcessEntry[]>();
  for (const entry of table.values()) {
    const siblings = children.get(entry.parentPid);
    if (siblings) siblings.push(entry);
    else children.set(entry.parentPid, [entry]);
  }
  const found: ProcessEntry[] = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (!hasEnded(child)) found.push(child);
    }
  }
  return found;
}
