import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWindowsCurrentSid } from "../../src/codex/windows-current-sid";
import { judgeWindowsFilePermissions, readWindowsFilePermissions } from "../../src/lib/windows-file-permissions";
import type { IcaclsResult } from "../../src/lib/windows-secret-acl";

export const SYSTEM = "S-1-5-18", ADMINISTRATORS = "S-1-5-32-544", USERS = "S-1-5-32-545";

export const currentSid = () => resolveWindowsCurrentSid(() => { throw new Error("native SID unavailable"); });

export function icacls(args: string[]): IcaclsResult {
  const run = spawnSync("icacls.exe", args, { encoding: "utf8" });
  return { success: run.status === 0, exitCode: run.status, timedOut: false, stdout: run.stdout };
}
export function mustIcacls(...args: string[]): void {
  const run = icacls(args);
  if (!run.success) throw new Error("icacls " + args.slice(1).join(" ").replaceAll(currentSid(), "<user>") + " ended with " + run.exitCode);
}

/** The entries for a CI log: well-known accounts by identifier, every other account without it. */
export function listedPermissions(path: string): string {
  const read = readWindowsFilePermissions(path);
  if (typeof read === "string") return read;
  const who = (sid: string | null) => sid === null ? "unread" : sid === currentSid() ? "<user>"
    : /^S-1-5-(?:21|5)-/.test(sid) ? "<another account>" : sid;
  return JSON.stringify({ owner: who(read.ownerSid), protected: read.protected, list: read.list, entries: read.entries
    .map(entry => (entry.type === 0 ? "allow " : "deny ") + who(entry.sid) + " flags=" + entry.flags + " mask=0x" + (entry.mask >>> 0).toString(16)) });
}
export function expectPermissionState(path: string, kind: "file" | "folder", wanted: string): void {
  const judged = judgeWindowsFilePermissions(readWindowsFilePermissions(path), currentSid(), kind);
  if (judged.state !== wanted || !judged.ownerIsUser) {
    throw new Error("expected " + wanted + ", got " + judged.state + ": " + listedPermissions(path));
  }
}

/**
 * Whether Windows applies a permission list to this process at all. An elevated one, such as the
 * built-in Administrator on hosted CI runners, may open a file although the list gives it nothing.
 */
export function boundByPermissions(folder: string): boolean {
  const probe = join(folder, "permission-probe.txt");
  writeFileSync(probe, "probe");
  startWithPermissions(probe, []);
  try { readFileSync(probe); return false; }
  catch (error) {
    if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return true;
  } finally {
    mustIcacls(probe, "/grant:r", "*" + currentSid() + ":(F)");
    rmSync(probe);
  }
}

/**
 * Give a new file or folder exactly these entries. What Windows puts on a new file depends on the
 * folder and the account: some CI runners add explicit entries for SYSTEM and Administrators. No
 * test may start from it.
 */
export function startWithPermissions(path: string, entries: readonly (readonly [sid: string, rights: string])[]): void {
  const sid = currentSid();
  mustIcacls(path, "/grant:r", "*" + sid + ":(F)");
  mustIcacls(path, "/inheritance:r");
  const read = readWindowsFilePermissions(path);
  if (typeof read === "string") throw new Error("starting permissions are " + read);
  for (const other of new Set(read.entries.map(entry => entry.sid))) if (other !== sid) mustIcacls(path, "/remove", "*" + other);
  for (const [account, rights] of entries) if (account !== sid) mustIcacls(path, "/grant:r", "*" + account + ":" + rights);
  // Removed first: icacls keeps a folder's own entry next to one that new files inherit.
  mustIcacls(path, "/remove", "*" + sid);
  const own = entries.find(([account]) => account === sid);
  if (own) mustIcacls(path, "/grant:r", "*" + sid + ":" + own[1]);
  const after = readWindowsFilePermissions(path);
  const accounts = typeof after === "string" ? after : after.entries.map(entry => entry.sid).sort().join();
  if (accounts !== entries.map(([account]) => account).sort().join()) {
    throw new Error("unexpected starting permissions: " + listedPermissions(path));
  }
}
