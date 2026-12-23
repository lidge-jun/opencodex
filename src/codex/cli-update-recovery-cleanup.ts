import { closeSync, fstatSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import { withWindowsCliRecoveryStoreAsync } from "./cli-update-job-store-windows";
import { codexCliUpdateProcessGone, codexCliUpdateRecoveryDirectory, openRecoveryFile, syncDirectory, validRecord,
  type RecoveryRecord } from "./cli-update-recovery";
import { codexCliSelectionGateState } from "./cli-update-selection-gate";

/** The newest records stay, whatever they say: they help to find the cause of a problem. */
export const KEPT_CODEX_CLI_UPDATE_RECORDS = 5;
const GROUP = 32;
/** The files that the check of an update knows. Only Windows writes a proof, so elsewhere it is of an unknown kind. */
const FILE = process.platform === "win32" ? /^([0-9a-f-]{36})(\.json|\.terminal|\.proof|\.pending|\.terminal\.pending|\.proof\.pending)$/
  : /^([0-9a-f-]{36})(\.json|\.terminal|\.pending|\.terminal\.pending)$/;

type Choose = (bodies: ReadonlyMap<string, string>) => readonly (readonly string[])[];
interface Store { names(): string[]; remove(names: readonly string[], choose: Choose): Promise<void> }
interface Deps { processGone(pid: number, changed: number): boolean; updateRuns(): boolean }
/** Some file systems and clocks are coarse. A record this close to the start waits for the next one. */
const START_MARGIN_MS = 5_000;
/**
 * In a container OpenCodex often gets the same process number at every start. A record with our own number that was
 * last changed before this process started is from an earlier one. Any other number that is in use keeps its record.
 */
export function codexCliUpdateRecordWriterGone(pid: number, changed: number, started = Date.now() - process.uptime() * 1000): boolean {
  return pid === process.pid ? changed > 0 && changed < started - START_MARGIN_MS : codexCliUpdateProcessGone(pid);
}
const defaults: Deps = { processGone: codexCliUpdateRecordWriterGone, updateRuns: () => codexCliSelectionGateState() === "worker_commit" };

/** The same contract as the Windows store: hold, check and read everything first, then remove what was read. */
function posixStore(dir: string): Store {
  return { names: () => readdirSync(dir),
    async remove(names, choose) {
      const files = new Map<string, { fd: number; body: string }>();
      try {
        for (const name of names) files.set(name, openRecoveryFile(join(dir, name)));
        for (const stage of choose(new Map([...files].map(([name, file]) => [name, file.body])))) {
          for (const name of stage) {
            const held = fstatSync(files.get(name)!.fd), listed = lstatSync(join(dir, name));
            if (listed.dev !== held.dev || listed.ino !== held.ino) throw new Error("unsafe_recovery_store");
            unlinkSync(join(dir, name));
          }
          if (stage.length) syncDirectory(dir);
        }
      } finally { for (const file of files.values()) closeSync(file.fd); }
    } };
}

/** The file that says a record is finished, or null when the record is open, unreadable or its program still exists. */
function decidingFile(token: string, bodies: ReadonlyMap<string, string>, changed: number, deps: Deps): string | null {
  let deciding: string | null = null;
  for (const name of [token + ".json", token + ".terminal"]) {
    const body = bodies.get(name);
    if (body === undefined) continue;
    let record: RecoveryRecord;
    try { record = JSON.parse(body) as RecoveryRecord; } catch { return null; }
    if (!validRecord(record, token) || !deps.processGone(record.parentPid, changed)) return null;
    if (record.phase === "terminal") deciding = name;
    else if (name.endsWith(".terminal")) return null;
  }
  return deciding;
}

/** An update of another OpenCodex process: its record is open and the process exists. */
function otherUpdateRuns(dir: string, names: ReadonlySet<string>, deps: Deps): boolean {
  const read = (name: string): { record: RecoveryRecord; changed: number } | null => {
    try {
      const path = join(dir, name), stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 1024) return null;
      const record = JSON.parse(readFileSync(path, "utf8")) as RecoveryRecord;
      return validRecord(record, name.slice(0, 36)) ? { record, changed: stat.mtimeMs } : null;
    } catch { return null; } // Unreadable or just removed. It stays in any case.
  };
  for (const name of names) {
    const token = name.slice(0, 36);
    if (name !== token + ".json") continue;
    const found = read(name);
    if (!found || found.record.phase === "terminal" || deps.processGone(found.record.parentPid, found.changed)) continue;
    // A separate end counts only with a valid text. Its name alone could hide an update that runs.
    if (!names.has(token + ".terminal") || read(token + ".terminal")?.record.phase !== "terminal") return true;
  }
  return false;
}

/**
 * Removes the records of finished Codex CLI updates except for the newest few. A record goes only when it was
 * read, says that it is finished and the program that wrote it is gone. Every other one stays and counts as before.
 * The deciding file goes last, so an interrupted removal leaves a finished record and never one that looks open.
 */
export async function removeFinishedCodexCliUpdateRecords(configDir = getConfigDir(), deps: Deps = defaults): Promise<{ removed: number; failed: number }> {
  const result = { removed: 0, failed: 0 };
  try { lstatSync(join(configDir, "codex-cli-update-recovery")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
  const canonical = realpathSync.native(configDir);
  const run = async (dir: string, store: Store) => {
    const records = new Map<string, { names: string[]; changed: number }>(), listed = store.names();
    // A file of an unknown kind is unclear evidence, so its whole record stays.
    const unclear = new Set(listed.filter(name => !FILE.test(name)).map(name => name.slice(0, 36)));
    for (const name of listed) {
      const token = FILE.exec(name)?.[1];
      if (!token || unclear.has(token)) continue;
      let changed = 0;
      try { changed = lstatSync(join(dir, name)).mtimeMs; } catch { /* Removed since it was listed. */ }
      const record = records.get(token) ?? { names: [], changed: 0 };
      record.names.push(name); record.changed = Math.max(record.changed, changed); records.set(token, record);
    }
    const newestFirst = [...records.keys()].sort((a, b) => records.get(b)!.changed - records.get(a)!.changed);
    const old = newestFirst.slice(KEPT_CODEX_CLI_UPDATE_RECORDS).reverse();
    if (old.length === 0 || otherUpdateRuns(dir, new Set(listed), deps)) return;
    const remove = (tokens: readonly string[]) => {
      let count = 0;
      return store.remove(tokens.flatMap(token => records.get(token)!.names), bodies => {
        const others: string[] = [], deciding: string[] = [];
        for (const token of tokens) {
          const last = decidingFile(token, bodies, records.get(token)!.changed, deps);
          if (!last) continue;
          others.push(...records.get(token)!.names.filter(name => name !== last)); deciding.push(last);
        }
        count = deciding.length;
        return [others, deciding];
      }).then(() => { result.removed += count; });
    };
    for (let at = 0; at < old.length; at += GROUP) {
      await new Promise<void>(resolve => { setImmediate(resolve); });
      if (deps.updateRuns()) return;
      const group = old.slice(at, at + GROUP);
      try { await remove(group); continue; } catch { /* One bad file refuses the group, so each record gets its own try. */ }
      for (const token of group) {
        if (deps.updateRuns()) return;
        const names = store.names().filter(name => name.startsWith(token));
        if (names.length === 0 || names.some(name => !FILE.test(name))) continue;
        records.get(token)!.names = names;
        try { await remove([token]); }
        catch { if (store.names().some(name => name.startsWith(token))) result.failed++; }
      }
    }
  };
  if (process.platform === "win32") await withWindowsCliRecoveryStoreAsync(canonical, false, io => run(io.dir, io), true);
  else { const dir = codexCliUpdateRecoveryDirectory(canonical, false); await run(dir, posixStore(dir)); }
  return result;
}

/** For the start of OpenCodex: never throws, and says at most one line. */
export async function cleanUpCodexCliUpdateRecords(configDir: string): Promise<void> {
  try {
    const { failed } = await removeFinishedCodexCliUpdateRecords(configDir);
    if (failed > 0) console.warn(`[opencodex] ${failed} old Codex CLI update record(s) could not be checked and stay. 'ocx doctor' says whether they block anything.`);
  } catch { console.warn("[opencodex] The records of finished Codex CLI updates could not be cleaned up. They stay as they are."); }
}
