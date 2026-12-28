import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { readFullCodexCliUpdateJobList } from "../codex/cli-update-job";
import { codexCliUpdateRecoveryBlocksAdmission, validRecord, type RecoveryRecord } from "../codex/cli-update-recovery";
import { windowsCodexCliChildGone } from "../codex/windows-cli-recovery";
import { quotePowerShell } from "../lib/powershell-quote.mjs";
import { windowsOwnerAclTimedOut, withWindowsOwnerAclTimeouts } from "../lib/windows-owner-acl";

const LOCK = ".ocx-codex-cli-apply.lock", RECORDS = "codex-cli-update-recovery";
const MAX_FILES = 16_384, MAX_RECORDS = 256;

export interface CodexUpdateLeftovers {
  readonly lines: string[];
  /** True when something of an unfinished update can refuse the next update or a settings change. */
  readonly failed: boolean;
  /** True when an update may still be open, so nothing may go around it. */
  readonly open?: boolean;
  /** True when the records refuse the next update. A leftover lock refuses it too, but only after its job was accepted. */
  readonly recordsRefuse?: boolean;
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
  /** Whether the records refuse an update or a setting. Null when Windows took too long to check their permissions. */
  readonly blocks: (configDir: string) => boolean | null;
}
const defaults: Probes = {
  platform: process.platform,
  blocks(configDir) {
    return withWindowsOwnerAclTimeouts(() => {
      const blocks = codexCliUpdateRecoveryBlocksAdmission(configDir, true);
      return blocks && windowsOwnerAclTimedOut() ? null : blocks;
    });
  },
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

function readRecordFile(path: string): StoredRecord | null {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024) throw new Error("record");
  return JSON.parse(readFileSync(path, "utf8")) as StoredRecord | null;
}
const provenFinished = (record: StoredRecord | null, token: string): boolean =>
  validRecord(record as RecoveryRecord, token) && record?.phase === "terminal";

/** Reads only, and only describes: whether a record is open is decided by the check that an update and a setting use. */
function describeRecords(folder: string, probes: Probes): { records: OpenRecord[]; unclear: boolean; total: number } {
  let names: string[];
  try { names = readdirSync(folder).slice(0, MAX_FILES); } catch { return { records: [], unclear: true, total: 0 }; }
  const records: OpenRecord[] = [], closed = new Set<string>();
  let unclear = names.length === MAX_FILES;
  for (const name of names.filter(name => name.endsWith(".terminal"))) {
    // Only its content says that a record is finished, not its name.
    try { if (!provenFinished(readRecordFile(join(folder, name)), name.slice(0, -9))) throw new Error("record"); closed.add(name.slice(0, -9)); }
    catch { unclear = true; }
  }
  for (const name of names.filter(name => name.endsWith(".json"))) {
    const token = name.slice(0, -5);
    if (closed.has(token)) continue;
    try {
      const record = readRecordFile(join(folder, name)), pid = record?.pgid ?? 0;
      if (!record || !Number.isSafeInteger(record.parentPid) || record.parentPid <= 0) throw new Error("record");
      if (record.phase === "terminal") { if (!provenFinished(record, token)) throw new Error("record"); closed.add(token); continue; }
      // Only Windows names a child before it is created. Elsewhere a child may run although the record does not say so.
      records.push({ parentPid: record.parentPid, child: record.phase === "armed" && record.windows?.jobName === null ? "none"
        : Number.isSafeInteger(pid) && pid > 0 && probes.childGone(pid, record.windows?.creationTime ?? null, record.windows?.jobName ?? null) ? "gone" : "unknown" });
    } catch { unclear = true; }
  }
  // A write that was interrupted, or a file that no update writes.
  const listed = new Set(names);
  if (names.some(name => !/\.(?:json|terminal)$/.test(name) && !closed.has(name.slice(0, 36))
    && !(name.endsWith(".proof") && listed.has(name.slice(0, -6) + ".json")))) unclear = true;
  return { records, unclear, total: new Set(names.map(name => name.slice(0, 36))).size };
}

/** Leftover locks with the command they were found for: next to it on Windows, one level up elsewhere. */
function findLocks(commands: readonly string[], platform: NodeJS.Platform): { lock: string; command: string }[] {
  const found = new Map<string, { lock: string; command: string }>();
  for (const command of commands) {
    for (const folder of [dirname(command), dirname(dirname(command))]) {
      const lock = join(folder, LOCK);
      const key = platform === "win32" ? lock.toLowerCase() : lock;
      if (!found.has(key) && isFolder(lock)) found.set(key, { lock, command });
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

const quoted = (path: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? quotePowerShell(path) : "'" + path.replaceAll("'", "'\\''") + "'";

/**
 * Reports what an unfinished Codex CLI update left behind, and how to clear it. Never removes anything:
 * a lock without a record can belong to an update that is still preparing. Null when there is nothing.
 */
export function checkCodexUpdateLeftovers(configDir: string, commands: readonly (string | null | undefined)[], probes: Probes = defaults): CodexUpdateLeftovers | null {
  const windows = probes.platform === "win32", folder = join(configDir, RECORDS);
  const known = [...commands, storedCommand(configDir)].filter((command): command is string => !!command && isAbsolute(command));
  const locks = findLocks(known, probes.platform);
  const blocks = probes.blocks(configDir);
  const { records, unclear, total } = blocks === false ? { records: [], unclear: false, total: 0 } : describeRecords(folder, probes);
  // Too many records are refused before one of them is read. If all of them are finished, no update is open.
  const onlyFinished = blocks === true && records.length === 0 && !unclear && total > MAX_RECORDS;
  const open = !onlyFinished && (blocks ?? (records.length > 0 || unclear));
  const lines: string[] = [];
  if (onlyFinished) {
    lines.push("  !!  There are " + total + " records of finished Codex updates. Codex settings and updates are refused above " + MAX_RECORDS + ". None of these records is open.",
      "      OpenCodex removes the old ones shortly after it starts. Restart it with 'ocx stop' and 'ocx start', wait a minute and run 'ocx doctor' again.");
  }
  if (blocks === null && !open) {
    lines.push("  !!  Windows took too long to check the permissions of the Codex update records, so it is not known whether one is open.",
      "      Codex settings and updates can be refused for the same reason. Run 'ocx doctor' again when the PC is less busy.");
  }
  if (locks.length === 0 && !open) return lines.length > 0 ? { lines, failed: true, open: !onlyFinished, recordsRefuse: blocks === true } : null;
  for (const { lock } of locks) lines.push("  !!  A Codex update left its lock, so the next update is refused: " + lock);
  if (open) lines.push("  !!  A Codex update has an open record, so Codex settings and updates can be refused: " + folder);
  const parents = [...new Set(records.map(record => record.parentPid))].filter(pid => probes.processAlive(pid));
  const child = open && (records.length === 0 || unclear || records.some(record => record.child === "unknown"));
  lines.push(child ? "      A process of that update may still be running."
    : records.length > 0 ? "      No process of that update is running."
      : "      It is not recorded whether that update is still running.");
  if (parents.length > 0) lines.push("      The program that started it is still running (process " + parents.join(", ") + ").");
  lines.push("      1. Wait if the dashboard shows an update that is running now.",
    "      2. Stop OpenCodex with 'ocx stop', and close the OpenCodex app if you use it.");
  if (child) lines.push("         Then restart the computer, so that no process of the update is left. Stop OpenCodex again if it starts by itself.");
  lines.push("      3. Check the installed version. It shows whether the update worked" + (windows ? ". In PowerShell:" : ":"));
  // Without a lock, the updated installation is not known for sure. The selected one is the best guess.
  const installed = locks.length > 0 ? [...new Set(locks.map(({ command }) => command))] : known.slice(0, 1);
  if (installed.length === 0) lines.push("         codex --version");
  for (const command of installed) lines.push("         " + (windows ? "& " : "") + quoted(command, probes.platform) + " --version");
  lines.push("      4. Remove what is left" + (windows ? ", in PowerShell:" : ":"));
  for (const path of [...locks.map(({ lock }) => lock), ...(open ? [folder] : [])]) {
    lines.push("         " + (windows ? "Remove-Item -Recurse -Force -LiteralPath " : "rm -r ") + quoted(path, probes.platform));
  }
  lines.push("      5. Start OpenCodex again with 'ocx start'.");
  return { lines, failed: true, open: true, recordsRefuse: blocks === true };
}

/**
 * Says why a full list of update jobs refuses the next update, and what helps. Null while there is room.
 * While an update may still be open, its steps come first and no command is shown.
 */
export async function checkCodexUpdateJobList(configDir: string, leftovers: CodexUpdateLeftovers | null, read = readFullCodexCliUpdateJobList): Promise<CodexUpdateLeftovers | null> {
  let full: Awaited<ReturnType<typeof read>>;
  // A list that cannot be read is no full list. The update itself names that reason.
  try { full = await read(configDir, leftovers?.recordsRefuse === true); } catch { return null; }
  if (!full) return null;
  const { finished, unclear, freeAt, waiting } = full;
  const lines = [
    "  !!  The list of Codex CLI updates is full (" + (finished + unclear) + "), so the next update is refused with store_full.",
    "      " + finished + " finished, " + unclear + " still running or without a clear result.",
    waiting ? "      Old finished ones make room for the next update once the steps above are done."
      : freeAt ? "      Finished ones make room a day after they ended. The first one does so after " + new Date(freeAt).toLocaleString() + "."
      : "      None of them makes room by itself, because OpenCodex does not know for sure how they ended.",
  ];
  if (leftovers?.open) lines.push("      Follow the steps above first, because an update may still be open. Then run 'ocx doctor' again.");
  else if (waiting) return { failed: true, lines };
  // Only the check shows a command, because it knows when the Node.js or the new version must not be used.
  else lines.push((leftovers ? "      " : "      Codex settings still work. ") + (freeAt ? "To update before that" : "To update") + ", run 'ocx system codex-cli-update plan'. It shows the npm command, unless that is not safe here.",
    "      Before you run that command, make sure that no update is running, and close Codex. It updates the Codex of the npm in your terminal.");
  return { failed: true, lines };
}
