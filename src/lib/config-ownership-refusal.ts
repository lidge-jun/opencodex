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
