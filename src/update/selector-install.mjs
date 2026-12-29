/** Keeps the startup selector in the home, outside the package folder that it may have to put back. */
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { quotePowerShell } from "../lib/powershell-quote.mjs";
import { activationHome, assertNoLinkPath } from "./activation-journal.mjs";
import { syncDirectories } from "./lkg.mjs";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "selector.mjs");

/** The path of the copy. A service may read the old one at this moment, so the file is replaced as a whole. */
export function installSelector({ home, source = SOURCE }) {
  const target = join(activationHome(home), "update", "selector.mjs");
  const bytes = readFileSync(source);
  if (bytes.length === 0) throw new Error("the startup selector in this package is empty");
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  assertNoLinkPath(target);
  try { if (readFileSync(target).equals(bytes)) return target; } catch (error) { if (error?.code !== "ENOENT") throw error; }
  const temporary = target + "." + randomUUID() + ".tmp";
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, target);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* nothing starts a file with this name */ }
    throw error;
  }
  syncDirectories([dirname(target)]);
  return target;
}

/**
 * What an updater says before it moves any folder. Without a service nothing starts the selector by itself, and a service
 * from before the selector does not call it either.
 */
export function selectorRepairHint({ home, source, platform = process.platform }) {
  const windows = platform === "win32";
  const quote = value => windows ? quotePowerShell(value) : "'" + value.replaceAll("'", "'\\''") + "'";
  try { return "If this update is interrupted and ocx no longer starts, run" + (windows ? " in PowerShell" : "") + ": node " + quote(installSelector({ home, source })) + " repair"; }
  catch (error) { return "opencodex: the program that repairs an interrupted update could not be written to your OpenCodex home: " + error.message; }
}
