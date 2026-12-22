import { lstatSync, type BigIntStats } from "node:fs";
import { sameFileIdentity } from "./file-identity";
import {
  forgetHardenedSecretPath,
  hardenSecretPath,
  hardenSecretPathAsync,
  readWindowsSecretPermissions,
  readWindowsSecretPermissionsAsync,
  windowsSecretAclApplies,
  type HardenOptions,
} from "./windows-secret-acl";
import type { WindowsPermissionRead } from "./windows-file-permissions";
import { resolveCurrentWindowsPrincipal, resolveCurrentWindowsPrincipalAsync } from "./windows-user-principal";

/** Fixed words only, so a caller may log the outcome without revealing a path or an account. */
export type SecretRepairOutcome =
  | "repaired"
  | "not-needed"
  | "not-windows"
  | "missing"
  | "not-regular"
  | "other-owner"
  | "administrators-owner"
  | "unknown-state"
  | "failed";

export interface SecretRepairOptions {
  /**
   * The file was just refused with EPERM or EACCES. A host without a native permission read cannot
   * see the owner and needs this fact as well as an empty list before it tries the repair.
   */
  readonly accessRefused?: boolean;
  /**
   * Also try a file that belongs to the Administrators group, which only an elevated process may
   * change. For a command the user runs, never for the proxy. It does not elevate anything.
   */
  readonly allowAdministratorsOwner?: boolean;
}

const READ_TIMEOUT_MS = 5_000;
const ADMINISTRATORS_SID = "S-1-5-32-544";

/** A link, a second name or anything but a plain file is "not-regular" and never repaired. */
function inspect(path: string): BigIntStats | "missing" | "not-regular" {
  let stat: BigIntStats;
  try { stat = lstatSync(path, { bigint: true }); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "not-regular"; }
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n ? stat : "not-regular";
}

/** Only a list without any entry is damage. Entries that shut the user out may be deliberate. */
function refusal(read: WindowsPermissionRead, userSid: string, options: SecretRepairOptions): SecretRepairOutcome | undefined {
  if (typeof read === "string") return "unknown-state";
  if (read.list !== "present" || read.entries.length > 0) return "not-needed";
  // Without entries only the owner may set permissions, so the commands prove an unread owner.
  if (read.ownerSid === null) return options.accessRefused ? undefined : "unknown-state";
  if (read.ownerSid.toUpperCase() === userSid.replace(/^\*/, "").toUpperCase()) return undefined;
  if (read.ownerSid.toUpperCase() !== ADMINISTRATORS_SID) return "other-owner";
  return options.allowAdministratorsOwner ? undefined : "administrators-owner";
}

/** Without the rights the commands change nothing, so for such a file the reason is still its owner. */
function failure(read: WindowsPermissionRead | undefined, options: SecretRepairOptions): SecretRepairOutcome {
  return options.allowAdministratorsOwner && read && typeof read !== "string"
    && read.ownerSid?.toUpperCase() === ADMINISTRATORS_SID ? "administrators-owner" : "failed";
}

function repairOptions(before: BigIntStats): HardenOptions {
  return { required: true, retryTimedOutOnce: true, expectedObject: before.dev + ":" + before.ino };
}

function finished(path: string, before: BigIntStats): SecretRepairOutcome {
  const after = inspect(path);
  return typeof after !== "string" && sameFileIdentity(before, after) ? "repaired" : "failed";
}

/**
 * Give the current user access again to a private file that has lost every permission entry.
 *
 * Without entries the owner can neither open nor delete the file, but may still set its
 * permissions, so this needs no administrator rights. It runs the normal permission steps with
 * their check and nothing else: it never changes the owner, reads or writes content, or deletes.
 * Call it only for files OpenCodex writes itself.
 */
export function repairOwnedSecretPathSync(path: string, options: SecretRepairOptions = {}): SecretRepairOutcome {
  if (!windowsSecretAclApplies()) return "not-windows";
  const before = inspect(path);
  if (typeof before === "string") return before;
  let read: WindowsPermissionRead | undefined;
  try {
    const user = resolveCurrentWindowsPrincipal(READ_TIMEOUT_MS);
    read = readWindowsSecretPermissions(path, user, READ_TIMEOUT_MS);
    const refused = refusal(read, user, options);
    if (refused) return refused;
    forgetHardenedSecretPath(path);
    return hardenSecretPath(path, repairOptions(before)).ok ? finished(path, before) : "failed";
  } catch { return failure(read, options); }
}

/** Async counterpart. Repairs of one file that overlap run its permission steps only once. */
export async function repairOwnedSecretPath(path: string, options: SecretRepairOptions = {}): Promise<SecretRepairOutcome> {
  if (!windowsSecretAclApplies()) return "not-windows";
  const before = inspect(path);
  if (typeof before === "string") return before;
  let read: WindowsPermissionRead | undefined;
  try {
    const user = await resolveCurrentWindowsPrincipalAsync(READ_TIMEOUT_MS);
    read = await readWindowsSecretPermissionsAsync(path, user, READ_TIMEOUT_MS);
    const refused = refusal(read, user, options);
    if (refused) return refused;
    forgetHardenedSecretPath(path);
    // Earlier steps may have taken a while, so the list is checked again when this one may run.
    const result = await hardenSecretPathAsync(path, { ...repairOptions(before), onlyWithoutEntries: true });
    if (result.hadEntries) return "not-needed";
    return result.ok ? finished(path, before) : "failed";
  } catch { return failure(read, options); }
}

function codeOf(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
}

/** SQLite reports a refused open without its cause, so only the permission read can decide there. */
function refusedOpen(code: unknown): SecretRepairOptions | undefined {
  if (code === "EPERM" || code === "EACCES") return { accessRefused: true };
  return typeof code === "string" && code.startsWith("SQLITE_CANTOPEN") ? {} : undefined;
}

/** "not-needed" too: another request or process may have repaired the file since the refusal. */
function mayOpenAgain(outcome: SecretRepairOutcome): boolean {
  return outcome === "repaired" || outcome === "not-needed";
}

/**
 * Open a private file; when that is refused, repair it once and open it once more.
 * A caller that decides on the error's code afterwards passes its own reader, so both see one value.
 */
export async function openWithSecretRepair<T>(
  path: string,
  open: () => T,
  onOutcome?: (outcome: SecretRepairOutcome) => void,
  readCode: (error: unknown) => unknown = codeOf,
): Promise<T> {
  try { return open(); }
  catch (error) {
    const refused = windowsSecretAclApplies() ? refusedOpen(readCode(error)) : undefined;
    if (!refused) throw error;
    const outcome = await repairOwnedSecretPath(path, refused);
    onOutcome?.(outcome);
    if (!mayOpenAgain(outcome)) throw error;
    return open();
  }
}

/** Synchronous counterpart of openWithSecretRepair. */
export function openWithSecretRepairSync<T>(path: string, open: () => T): T {
  try { return open(); }
  catch (error) {
    const refused = windowsSecretAclApplies() ? refusedOpen(codeOf(error)) : undefined;
    if (!refused || !mayOpenAgain(repairOwnedSecretPathSync(path, refused))) throw error;
    return open();
  }
}
