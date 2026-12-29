/**
 * Human wording for the explicit `ocx config repair-unowned` flow.
 *
 * Kept beside the older refusal text so both describe the same decision in the same words, and so
 * tests can compare the exact question without spawning a CLI.
 */

/** The exact list the user must see before they can confirm ownership of a directory. */
export function unownedRepairConfirmationText(
  configDir: string,
  files: readonly string[],
): string {
  const list = files.length === 0 ? "(no OpenCodex files)" : files.map(name => `  ${name}`).join("\n");
  return [
    `OpenCodex ownership metadata is missing in: ${configDir}`,
    "These OpenCodex files were found:",
    list,
    "",
    "Only these files will be recorded. Unknown files, directories, and links are not claimed:",
    "their contents are not listed here and stay in place, and `ocx uninstall` will report them.",
    "Repair only if this is the OpenCodex home you meant to use. It will not be removed now.",
  ].join("\n");
}

/**
 * What `ocx uninstall` says about a config directory it will not remove because no valid ownership
 * record vouches for it.
 *
 * Such a directory cannot be recognized as OpenCodex's own afterwards. A home whose first command took
 * a lock before ownership was claimed (possible through 2.100.30), a home older than the ownership
 * record, and a directory that already held someone's files when OpenCodex was pointed at it all look
 * the same: OpenCodex file names, no record. Names such as `config.json`, `auth.json` or `artifacts` are
 * common, and timestamps change with every rewrite, copy or restore. So nothing is adopted; the
 * message gives the one step that is safe in every case, moving it aside, which the user can undo.
 */
import { basename } from "node:path";

/** A paste-safe command that moves `configDir` aside, or null when no single command is safe to print. */
export function setAsideCommand(configDir: string, platform: NodeJS.Platform = process.platform): string | null {
  if (/[\x00-\x1f\x7f-\x9f]/.test(configDir)) return null;
  if (platform === "win32") {
    // cmd.exe and PowerShell quote differently, so only a path both read literally gets a command.
    if (!/^[\x20-\x7e]+$/.test(configDir) || /[$`%"![\]]/.test(configDir)) return null;
    return `ren "${configDir}" "${configDir.split(/[\\/]/).filter(Boolean).at(-1)}.removed"`;
  }
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const target = quote(`${configDir}.removed`);
  // mv puts a directory inside an existing one. mkdir fails if the name is taken, with no gap between
  // check and use, so the home only ever goes into a directory this command created.
  return `mkdir ${target} && mv -n ${quote(configDir)} ${target}/`;
}

export function unownedConfigRefusal(configDir: string, metadata: "missing" | "invalid", platform: NodeJS.Platform = process.platform): string {
  const command = setAsideCommand(configDir, platform);
  const why = metadata === "missing"
    ? "OpenCodex 2.100.30 and earlier could create a config directory without it, and a directory that already held files never gets it"
    : "The files are present but not valid for this directory, for example because it was moved or restored from a copy";
  return [
    `config ownership metadata is missing or invalid. ${why}. OpenCodex cannot tell its own files from yours here, so it removed nothing from this directory.`,
    "   Check that it holds nothing you want to keep in place, then move it aside:",
    `     ${command ?? `rename it by hand, for example to ${JSON.stringify(`${basename(configDir)}.removed`)}`}`,
    "   Delete it there once you no longer need it",
  ].join("\n");
}
