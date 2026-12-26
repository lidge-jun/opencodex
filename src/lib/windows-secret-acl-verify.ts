import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  judgeWindowsFilePermissions,
  readWindowsFilePermissions,
  parseWindowsAclSddl,
  type WindowsPermissionEntry,
  type WindowsPermissionRead,
  type WindowsPermissionReader,
} from "./windows-file-permissions";
import { resolveCurrentWindowsPrincipal, resolveCurrentWindowsPrincipalAsync } from "./windows-user-principal";

export type WindowsAclVerificationState = "private" | "other" | "no-access" | "unknown" | "unavailable";

export interface WindowsAclCommandResult {
  readonly success: boolean;
  readonly timedOut: boolean;
  readonly stdout: string;
}

/** Everyone, Authenticated Users and Users, whose grants the permission steps remove. */
export const BROAD_SIDS = ["*S-1-1-0", "*S-1-5-11", "*S-1-5-32-545"] as const;

export function windowsAclVerificationError(retryable: boolean): NodeJS.ErrnoException & { aclVerificationRetryable: boolean } {
  return Object.assign(new Error("ACL hardening failed (EACLVERIFY) — the resulting permissions could not be verified"),
    { code: "EACLVERIFY", aclVerificationRetryable: retryable });
}

/** Whether the command sequence may run once more after this error. */
export function windowsAclVerificationMayRepeat(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "EACLVERIFY"
    && (error as { aclVerificationRetryable?: unknown }).aclVerificationRetryable === true;
}

let permissionReaderForTests: WindowsPermissionReader | null = null;

/** Test seam for permission read-back. Null restores the native production reader. */
export function setWindowsPermissionReaderForTests(reader: WindowsPermissionReader | null): void {
  permissionReaderForTests = reader;
}

/** Whether a test supplied a reader, including one that deliberately returns unknown. */
export function windowsPermissionReaderIsInjectedForTests(): boolean {
  return permissionReaderForTests !== null;
}

function normalizedSid(value: string): string {
  return value.replace(/^\*/, "").toUpperCase();
}

/** Reading or writing content, or any generic right. A deny of deletion alone does not matter here. */
const CONTENT_RIGHTS = 0xf0000003;
const READ_RIGHTS = 0x120089;
const GENERIC_ALL = 0x10000000, GENERIC_READ = 0x80000000, GENERIC_EXECUTE = 0x20000000;

/** What the read entries grant: "(R)" on a file, "(RX)" on a folder, which also has to be entered. */
function grantsReading(mask: number, directory: boolean): boolean {
  const has = (rights: number) => ((mask & rights) >>> 0) === rights;
  return has(GENERIC_ALL) || (directory ? has(READ_RIGHTS | 0x20) || has(GENERIC_READ + GENERIC_EXECUTE) : has(READ_RIGHTS) || has(GENERIC_READ));
}

/**
 * What the permission steps promise: inheritance is off, the user has full control that no deny
 * entry takes back, nothing is inherited, no broad group has a grant, and every read entry that was
 * asked for is there. An entry somebody else set explicitly, for example for a backup account, was
 * never removed by the steps and does not make their result wrong.
 */
export function judgeWindowsAclStepResult(
  read: WindowsPermissionRead, directory: boolean, userSid: string, extraReadAces: readonly string[] = [],
): WindowsAclVerificationState {
  if (typeof read === "string") return read;
  const user = normalizedSid(userSid);
  const relevantSids = new Set([user, ...BROAD_SIDS.map(normalizedSid)]);
  const inherited = 0x10, inheritOnly = 0x8, toChildren = 0x3;
  const applies = (entry: WindowsPermissionEntry) => (entry.flags & inheritOnly) === 0;
  const blocked = read.entries.some(entry => entry.type === 1 && applies(entry)
    && relevantSids.has(entry.sid.toUpperCase()) && (entry.mask & CONTENT_RIGHTS) !== 0);
  const readersPresent = extraReadAces.every(ace => read.entries.some(entry => entry.type === 0 && applies(entry)
    && entry.sid.toUpperCase() === normalizedSid(ace.slice(0, ace.indexOf(":")))
    && grantsReading(entry.mask, directory)
    && (!directory || (entry.flags & toChildren) === toChildren)));
  if (blocked || !readersPresent) return "other";
  const entries = read.entries.filter(entry => (entry.flags & inherited) !== 0
    || (entry.type === 0 && relevantSids.has(entry.sid.toUpperCase())));
  return judgeWindowsFilePermissions({ ...read, entries }, user, directory ? "folder" : "file").state;
}

/** The step result as far as the native read can tell; no process is started. */
export function readWindowsAclStepResult(targetPath: string, directory: boolean, userSid: string): WindowsAclVerificationState {
  return judgeWindowsAclStepResult(readNative(targetPath), directory, userSid);
}

/** Stricter than the step result: the commands may be skipped only when nobody else has an entry. */
function existingAclIsPrivate(targetPath: string, directory: boolean, userSid: string): boolean {
  return judgeWindowsFilePermissions(readNative(targetPath), normalizedSid(userSid), directory ? "folder" : "file").state === "private";
}

export function existingWindowsAclIsPrivate(targetPath: string, directory: boolean, remainingMs: number): boolean {
  try { return existingAclIsPrivate(targetPath, directory, resolveCurrentWindowsPrincipal(remainingMs)); }
  catch { return false; }
}

export async function existingWindowsAclIsPrivateAsync(targetPath: string, directory: boolean, remainingMs: number): Promise<boolean> {
  try { return existingAclIsPrivate(targetPath, directory, await resolveCurrentWindowsPrincipalAsync(remainingMs)); }
  catch { return false; }
}

/** Strict listing check behind OPENCODEX_ACL_VERIFY_EXISTING: exactly one entry, the named owner. */
export function windowsAclListingIsPrivate(targetPath: string, directory: boolean, stdout: string, ownerName: string): boolean {
  const lines = stdout.replaceAll("\r", "").split("\n");
  const first = lines.shift();
  if (!first || first.slice(0, targetPath.length).toLowerCase() !== targetPath.toLowerCase()) {
    return false;
  }
  const separator = first[targetPath.length];
  if (separator !== undefined && !/\s/.test(separator)) return false;

  const aceLines: string[] = [];
  const firstAce = first.slice(targetPath.length).trim();
  if (firstAce) aceLines.push(firstAce);
  for (const line of lines) {
    if (!line.trim()) break;
    // Localized summary text is not indented like a continuation ACE.
    if (!/^\s/.test(line)) break;
    aceLines.push(line.trim());
  }
  if (aceLines.length !== 1) return false;

  const match = /^([^:]+):((?:\([A-Z]+\))+)$/.exec(aceLines[0]!);
  if (!match || match[1]!.trim().toLowerCase() !== ownerName.toLowerCase()) return false;
  return match[2] === (directory ? "(OI)(CI)(F)" : "(F)");
}

function readTimeout(): NodeJS.ErrnoException {
  return Object.assign(new Error("ACL verification timed out"), { code: "ETIMEDOUT" });
}
function readNative(targetPath: string): WindowsPermissionRead {
  return readWindowsFilePermissions(targetPath, permissionReaderForTests ?? undefined);
}
function undecided(read: WindowsPermissionRead): boolean {
  return read === "unknown" || read === "unavailable";
}

/** One "icacls /save" into a private temporary file, for hosts and lists the native read cannot handle. */
function savedList(targetPath: string, userSid: string, timeoutMs: number) {
  if (timeoutMs <= 0) throw readTimeout();
  const file = join(tmpdir(), "ocx-acl-" + randomUUID() + ".txt");
  return {
    args: [targetPath, "/save", file],
    finish(result: WindowsAclCommandResult | undefined): WindowsPermissionRead {
      try {
        if (result?.timedOut) throw readTimeout();
        if (!result?.success) return "unknown";
        try { return parseWindowsAclSddl(readFileSync(file, "utf16le"), normalizedSid(userSid)); }
        catch { return "unknown"; }
      } finally { rmSync(file, { force: true }); }
    },
  };
}

/** The current permissions with exact account identifiers; "unknown" when nothing can prove them. */
export function readWindowsPermissions(
  targetPath: string, userSid: string, timeoutMs: number, run: (args: string[], timeoutMs: number) => WindowsAclCommandResult,
): WindowsPermissionRead {
  const native = readNative(targetPath);
  if (!undecided(native)) return native;
  const saved = savedList(targetPath, userSid, timeoutMs);
  let result: WindowsAclCommandResult | undefined;
  try { result = run(saved.args, timeoutMs); }
  catch { result = undefined; }
  return saved.finish(result);
}

/** Async counterpart: the native read stays synchronous, the process yields. */
export async function readWindowsPermissionsAsync(
  targetPath: string, userSid: string, timeoutMs: number, run: (args: string[], timeoutMs: number) => Promise<WindowsAclCommandResult>,
): Promise<WindowsPermissionRead> {
  const native = readNative(targetPath);
  if (!undecided(native)) return native;
  const saved = savedList(targetPath, userSid, timeoutMs);
  let result: WindowsAclCommandResult | undefined;
  try { result = await run(saved.args, timeoutMs); }
  catch { result = undefined; }
  return saved.finish(result);
}

/** Throw unless the completed steps left the promised state. */
export function requireWindowsAclStepResult(
  read: WindowsPermissionRead, directory: boolean, userSid: string, extraReadAces: readonly string[],
): void {
  const state = judgeWindowsAclStepResult(read, directory, userSid, extraReadAces);
  if (state !== "private") throw windowsAclVerificationError(state === "other" || state === "no-access");
}
