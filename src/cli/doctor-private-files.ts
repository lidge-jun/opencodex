import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nativeMainClaimPath } from "../codex/native-main-claim";
import { NATIVE_MAIN_OWNER_DB } from "../codex/native-main-owner";
import type { NativeProfileContext } from "../codex/native-profile-store";
import { listOwnedConfigPaths } from "../lib/config-ownership";
import { windowsSecretAclApplies } from "../lib/windows-secret-acl";
import { repairOwnedSecretPathSync, type SecretRepairOutcome } from "../lib/windows-secret-repair";

/** Written by OpenCodex in its own home. Checked even when an older home has no ownership list. */
const KNOWN_PRIVATE_FILES = [
  "config.json", "auth.json", "codex-accounts.json", "codex-installation-secret", "service-api-token",
] as const;

export interface PrivateFileReport {
  readonly lines: string[];
  /** True when a file is still unusable, so doctor must not end as healthy. */
  readonly failed: boolean;
}

/** Only an actual refusal counts; a missing, busy or linked file is not this check's business. */
function openIsRefused(path: string, mode: "r" | "r+" = "r"): boolean {
  try {
    if (!lstatSync(path).isFile()) return false;
    closeSync(openSync(path, mode));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES";
  }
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

/**
 * Repair private files Windows no longer lets their owner open, and explain the ones left over.
 * Null outside Windows. Names are relative to their home: the folders are listed under "Paths" in the same output.
 */
export function checkPrivateFiles(configDir: string, codexHome: string): PrivateFileReport | null {
  if (!windowsSecretAclApplies()) return null;
  const lines: string[] = [];
  let failed = false;
  for (const { folder, root, files } of uniqueCandidates(configDir, codexHome)) {
    for (const path of files) {
      const readable = !openIsRefused(path);
      const cannotWrite = () => openIsRefused(path, "r+") && !isReadOnly(path);
      if (readable && !openIsRefused(path, "r+")) continue;
      const name = relative(root, path);
      const outcome = repairOwnedSecretPathSync(path, { accessRefused: true, allowAdministratorsOwner: true });
      if (readable && (outcome === "not-needed" || outcome === "unknown-state")) {
        // Somebody may want it that way, and most files are replaced and not written, so this is no failure.
        if (cannotWrite()) lines.push(`  !!  ${name} (${folder}) can be read but not written. OpenCodex left its permissions alone.`);
        continue;
      }
      // "not-needed" too: another process may have repaired the file since the refusal.
      if ((outcome === "repaired" || outcome === "not-needed") && !openIsRefused(path) && (!readable || !cannotWrite())) {
        lines.push(outcome === "repaired"
          ? `  ok  ${name} (${folder}) had lost its permissions and was repaired. Its content is unchanged.`
          : `  ok  ${name} (${folder}) can be opened again.`);
        continue;
      }
      failed = true;
      lines.push(`  !!  ${name} (${folder}) cannot be ${readable ? "written" : "opened"} and was not repaired.`);
      for (const line of advice(name, outcome)) lines.push(`      ${line}`);
    }
  }
  return { lines: lines.length > 0 ? lines : ["  ok  Every private file can be opened."], failed };
}
