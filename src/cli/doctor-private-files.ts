import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nativeMainClaimPath } from "../codex/native-main-claim";
import { NATIVE_MAIN_OWNER_DB } from "../codex/native-main-owner";
import type { NativeProfileContext } from "../codex/native-profile-store";
import { listOwnedConfigPaths } from "../lib/config-ownership";
import { isAlwaysElevatedWindowsUser, isCurrentWindowsProcessElevated } from "../lib/windows-elevation";
import { windowsFileLostItsUserEntry, windowsListRefusesUser } from "../lib/windows-file-permissions";
import { readWindowsSecretPermissions, windowsSecretAclApplies } from "../lib/windows-secret-acl";
import { repairOwnedSecretPathSync, type SecretRepairOutcome } from "../lib/windows-secret-repair";
import { resolveCurrentWindowsPrincipal } from "../lib/windows-user-principal";

const READ_TIMEOUT_MS = 5_000;

/** Written by OpenCodex in its own home. Checked even when an older home has no ownership list. */
const KNOWN_PRIVATE_FILES = [
  "config.json", "auth.json", "codex-accounts.json", "codex-installation-secret", "service-api-token", "colab.json",
] as const;

export interface PrivateFileReport {
  readonly lines: string[];
  /** True when a file is still unusable, so doctor must not end as healthy. */
  readonly failed: boolean;
}

type OpenPrivateFile = (path: string, mode: "r" | "r+") => void;
const openAndClose: OpenPrivateFile = (path, mode) => { closeSync(openSync(path, mode)); };

/** A missing or busy file is neither: that is not this check's business, and it proves nothing. */
function tryOpen(open: OpenPrivateFile, path: string, mode: "r" | "r+"): "opened" | "refused" | "neither" {
  try { open(path, mode); return "opened"; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES" ? "refused" : "neither";
  }
}

function isPlainFile(path: string): boolean {
  try { return lstatSync(path).isFile(); }
  catch { return false; }
}

function isGone(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** The read-only attribute refuses writing whatever the permissions say. It is the user's choice. */
function isReadOnly(path: string): boolean {
  try { return (lstatSync(path).mode & 0o200) === 0; }
  catch { return false; }
}

/** Why the file was not repaired, and the exact next step. Run in the folder named in the heading. */
function advice(name: string, outcome: SecretRepairOutcome): string[] {
  switch (outcome) {
    case "administrators-owner":
      return [
        "It belongs to the Administrators group, so only an administrator can repair it.",
        "Open a terminal with \"Run as administrator\" and run 'ocx doctor' there once.",
      ];
    case "other-owner":
      return [
        "It belongs to another Windows account.",
        `In that folder, in a terminal opened with "Run as administrator", run: takeown /F "${name}"`,
        "Then run 'ocx doctor' again.",
      ];
    case "not-regular":
      return ["It is a link or has a second name, so OpenCodex does not change its permissions. Remove the link and run 'ocx doctor' again."];
    case "not-needed":
      return [
        "Its permission list has entries, but none of them lets this account read it. OpenCodex leaves such a list alone.",
        `To give it the permissions of its folder, run in that folder: icacls "${name}" /reset`,
      ];
    default:
      return [
        "Setting its permissions did not work.",
        `Run in that folder: icacls "${name}" /reset`,
        "Then run 'ocx doctor' again.",
      ];
  }
}

/** The folder with links resolved, so two spellings of one home compare as equal. */
function located(path: string): string {
  try { return join(realpathSync.native(dirname(path)), basename(path)); }
  catch { return resolve(path); }
}

/** Really inside the home, also when a listed subfolder is a link to another place. */
function staysInside(root: string, path: string): boolean {
  const rel = relative(dirname(located(join(root, "home"))), located(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function uniqueCandidates(configDir: string, codexHome: string): { folder: string; root: string; files: string[] }[] {
  // Both homes may be one folder. Its auth.json is then the login of Codex and stays untouched.
  const codexLogin = located(join(codexHome, "auth.json"));
  const own = new Set([...KNOWN_PRIVATE_FILES.map(name => join(configDir, name)), ...listOwnedConfigPaths(configDir)]
    .filter(path => staysInside(configDir, path) && relative(codexLogin, located(path)) !== ""));
  // CODEX_HOME belongs to Codex. Only the two lock files OpenCodex creates there are touched.
  const context = { codexHome } as NativeProfileContext;
  const locks = [nativeMainClaimPath(context), join(codexHome, NATIVE_MAIN_OWNER_DB)].filter(path => !own.has(path));
  return [
    { folder: "OpenCodex home", root: configDir, files: [...own].sort() },
    { folder: "Codex home", root: codexHome, files: locks },
  ];
}

interface PrivateFileAccess {
  /** Refused to this process, or by the list to the user's account without administrator rights. */
  readonly read: boolean;
  readonly write: boolean;
  /** This process was refused itself, so only the owner could still set the permissions of an empty list. */
  readonly process: boolean;
  /** This process could open the file for reading and for writing. A read-only attribute refuses the latter. */
  readonly opened: boolean;
  /** The list is damaged, even if this account gets in another way. */
  readonly lost: boolean;
  /** Whether the list could be read. */
  readonly listed: boolean;
}

/**
 * The permission list decides. An elevated doctor can open files the same user cannot open later,
 * so opening only adds what the list does not show.
 */
function refusedAccess(path: string, open: OpenPrivateFile): PrivateFileAccess {
  const reading = tryOpen(open, path, "r"), writing = tryOpen(open, path, "r+");
  const read = reading === "refused", write = writing === "refused" && !isReadOnly(path);
  let list = { read: false, write: false }, lost = false, listed = false;
  try {
    const user = resolveCurrentWindowsPrincipal(READ_TIMEOUT_MS);
    const permissions = readWindowsSecretPermissions(path, user, READ_TIMEOUT_MS);
    if (typeof permissions !== "string") {
      list = windowsListRefusesUser(permissions, user, isAlwaysElevatedWindowsUser());
      lost = windowsFileLostItsUserEntry(permissions, user);
      listed = true;
    }
  } catch { /* the open attempts still count */ }
  return { read: read || list.read, write: write || list.write, process: read || write, opened: reading === "opened" && writing === "opened", lost, listed };
}

/** Without a readable list, opening a file only proves something for a process known to have no administrator rights. */
function isUndecided(access: PrivateFileAccess): boolean {
  return !access.read && !access.write && !access.listed && isCurrentWindowsProcessElevated() !== false;
}

/**
 * Repair private files their owner can no longer open, and explain the ones left over.
 * Null outside Windows. Names are relative to their home: the folders are listed under "Paths" in the same output.
 */
export function checkPrivateFiles(configDir: string, codexHome: string, open: OpenPrivateFile = openAndClose): PrivateFileReport | null {
  if (!windowsSecretAclApplies()) return null;
  const lines: string[] = [];
  let failed = false;
  // No failure: nothing is known to be wrong, and only a normal terminal can tell.
  const undecided = (name: string, folder: string) => lines.push(
    `  !!  ${name} (${folder}) was not checked, because its permission list could not be read.`,
    "      Run 'ocx doctor' in a terminal without administrator rights to see whether your account can open it.",
  );
  for (const { folder, root, files } of uniqueCandidates(configDir, codexHome)) {
    for (const path of files) {
      if (!isPlainFile(path)) continue;
      const before = refusedAccess(path, open);
      if (isGone(path)) continue;
      const name = relative(root, path);
      if (isUndecided(before)) { undecided(name, folder); continue; }
      if (!before.read && !before.write && !before.lost) continue;
      const outcome = repairOwnedSecretPathSync(path, { accessRefused: before.process, allowAdministratorsOwner: true });
      const seen = refusedAccess(path, open);
      if (isGone(path)) continue;
      // A repair has checked its result. Without administrator rights, opening the file for writing is proof
      // too: a leftover session entry only lets it be read. Otherwise the first look still counts.
      const proven = outcome === "repaired" || (seen.opened && isCurrentWindowsProcessElevated() === false);
      const after = seen.listed || !before.listed || proven ? seen
        : { ...seen, read: seen.read || before.read, write: seen.write || before.write, lost: before.lost };
      if (outcome !== "repaired" && !after.lost && isUndecided(after)) { undecided(name, folder); continue; }
      if (!after.read && !after.write && !after.lost) {
        lines.push(outcome === "repaired"
          ? `  ok  ${name} (${folder}) had lost its permissions and was repaired. Its content is unchanged.`
          // Another process may have repaired the file since the first look.
          : `  ok  ${name} (${folder}) can be opened again.`);
        continue;
      }
      if (!after.read && !after.lost && (outcome === "not-needed" || outcome === "unknown-state")) {
        // Somebody may want it that way, and most files are replaced and not written, so this is no failure.
        lines.push(`  !!  ${name} (${folder}) can be read but not written. OpenCodex left its permissions alone.`);
        continue;
      }
      failed = true;
      const problem = after.read ? "opened" : "written";
      const elevatedOnly = after.process ? "" : " without administrator rights";
      lines.push(`  !!  ${name} (${folder}) cannot be ${problem}${elevatedOnly} and was not repaired.`);
      for (const line of advice(name, outcome)) lines.push(`      ${line}`);
    }
  }
  return { lines: lines.length > 0 ? lines : ["  ok  Every private file can be opened."], failed };
}
