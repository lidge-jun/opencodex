import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { windowsCodexCliChildGone } from "../codex/windows-cli-recovery";

const LOCK = ".ocx-codex-cli-apply.lock", RECORDS = "codex-cli-update-recovery";
const MAX_RECORDS = 256;

export interface CodexUpdateLeftovers {
  readonly lines: string[];
  /** True when something of an unfinished update can refuse the next update or a settings change. */
  readonly failed: boolean;
}
interface StoredRecord {
  readonly parentPid: number; readonly phase?: string; readonly pgid?: number | null;
  readonly windows?: { readonly jobName: string | null; readonly creationTime: string | null } | null;
}
interface OpenRecord { readonly parentPid: number; readonly child: "none" | "gone" | "unknown" }
interface Probes {
  readonly platform: NodeJS.Platform;
  readonly processAlive: (pid: number) => boolean;
  readonly childGone: (pid: number, creationTime: string | null, jobName: string | null) => boolean;
}
const defaults: Probes = {
  platform: process.platform,
  processAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  },
  childGone(pid, creationTime, jobName) {
    if (process.platform === "win32") return !!creationTime && !!jobName && windowsCodexCliChildGone(pid, creationTime, jobName);
    try { process.kill(-pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  },
};

const isFolder = (path: string): boolean => { try { return lstatSync(path).isDirectory(); } catch { return false; } };

/** Reads only. What an update or a setting would not accept as finished counts as open, also a write that was interrupted. */
function openRecords(folder: string, probes: Probes): { records: OpenRecord[]; unreadable: boolean } {
  let names: string[];
  try { names = readdirSync(folder); }
  catch (error) { return { records: [], unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" }; }
  const records: OpenRecord[] = [], active = new Set<string>();
  const closed = new Set(names.filter(name => name.endsWith(".terminal")).map(name => name.slice(0, -9)));
  let unreadable = names.length > 4 * MAX_RECORDS;
  names = names.slice(0, 4 * MAX_RECORDS);
  const read = (name: string): StoredRecord => {
    const path = join(folder, name), stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024) throw new Error("record");
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (!Number.isSafeInteger(record?.parentPid) || record.parentPid <= 0) throw new Error("record");
    return record;
  };
  const add = (record: StoredRecord) => {
    const pid = record.pgid ?? 0;
    // Only Windows names a child before it is created. Elsewhere a child may run although the record does not say so.
    records.push({ parentPid: record.parentPid, child: record.phase === "armed" && record.windows?.jobName === null ? "none"
      : Number.isSafeInteger(pid) && pid > 0 && probes.childGone(pid, record.windows?.creationTime ?? null, record.windows?.jobName ?? null) ? "gone" : "unknown" });
  };
  for (const name of names.filter(name => name.endsWith(".json"))) {
    const token = name.slice(0, -5);
    if (closed.has(token)) continue;
    try {
      const record = read(name);
      if (record.phase === "terminal") closed.add(token); else { active.add(token); add(record); }
    } catch { unreadable = true; }
  }
  for (const name of names.filter(name => !name.endsWith(".json") && !name.endsWith(".terminal"))) {
    const token = name.slice(0, 36), suffix = name.slice(36);
    if (closed.has(token) || (suffix === ".proof" && active.has(token))) continue;
    try {
      if (suffix !== ".pending" && suffix !== ".terminal.pending") throw new Error("record");
      const record = read(name);
      // The finished state was written, only not published, and its writer has ended: that is accepted as finished.
      if (record.phase === "terminal" && !probes.processAlive(record.parentPid)) continue;
      add(record);
    } catch { unreadable = true; }
  }
  return { records, unreadable };
}

/** The npm folders a selected Codex command can belong to: next to it on Windows, one level up elsewhere. */
function lockFolders(commands: readonly (string | null | undefined)[], platform: NodeJS.Platform): string[] {
  const found = new Map<string, string>();
  for (const command of commands) {
    if (!command || !isAbsolute(command)) continue;
    for (const folder of [dirname(command), dirname(dirname(command))]) {
      const lock = join(folder, LOCK);
      if (isFolder(lock)) found.set(platform === "win32" ? lock.toLowerCase() : lock, lock);
    }
  }
  return [...found.values()];
}

/** The command OpenCodex has stored, which can differ from the first one on PATH. */
function storedCommand(configDir: string): string | null {
  try {
    const command = JSON.parse(readFileSync(join(configDir, "codex-runtime.json"), "utf8"))?.command;
    return typeof command === "string" ? command : null;
  } catch { return null; }
}

/** PowerShell also ends a quoted text at a typographic quote, as in a user folder named O’Brien. Doubled, it stands for itself. */
function removal(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? "Remove-Item -Recurse -Force -LiteralPath '" + path.replace(/['\u2018-\u201b]/g, "$&$&") + "'"
    : "rm -r '" + path.replaceAll("'", "'\\''") + "'";
}

/**
 * Reports what an unfinished Codex CLI update left behind, and how to clear it. Never removes anything:
 * a lock without a record can belong to an update that is still preparing. Null when there is nothing.
 */
export function checkCodexUpdateLeftovers(configDir: string, commands: readonly (string | null | undefined)[], probes: Probes = defaults): CodexUpdateLeftovers | null {
  const folder = join(configDir, RECORDS), locks = lockFolders([...commands, storedCommand(configDir)], probes.platform);
  const { records, unreadable } = openRecords(folder, probes);
  const open = records.length > 0 || unreadable;
  if (locks.length === 0 && !open) return null;
  const lines: string[] = [];
  for (const lock of locks) lines.push("  !!  A Codex update left its lock, so the next update is refused: " + lock);
  if (open) lines.push("  !!  A Codex update has an open record, so Codex settings and updates can be refused: " + folder);
  const parents = [...new Set(records.map(record => record.parentPid))].filter(pid => probes.processAlive(pid));
  const child = records.some(record => record.child === "unknown") || unreadable;
  lines.push(child ? "      A process of that update may still be running."
    : records.length > 0 ? "      No process of that update is running."
      : "      It is not recorded whether that update is still running.");
  if (parents.length > 0) lines.push("      The program that started it is still running (process " + parents.join(", ") + ").");
  lines.push("      1. Wait if the dashboard shows an update that is running now.",
    "      2. Run 'codex --version'. The installed version shows whether the update worked.",
    "      3. Stop OpenCodex with 'ocx stop', and close the OpenCodex app if you use it.");
  if (child) lines.push("         Then restart the computer, so that no process of the update is left. Stop OpenCodex again if it starts by itself.");
  lines.push("      4. Remove what is left" + (probes.platform === "win32" ? ", in PowerShell:" : ":"));
  for (const path of [...locks, ...(open ? [folder] : [])]) lines.push("         " + removal(path, probes.platform));
  lines.push("      5. Start OpenCodex again with 'ocx start'.");
  return { lines, failed: true };
}
