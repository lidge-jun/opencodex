/**
 * Lock directories that appear whole or not at all.
 *
 * A lock directory holds exactly one owner file naming its holder. Created in place (mkdir, then the
 * file), it is briefly empty or half written, and a crash there leaves a lock no reader can attribute.
 * This writes the owner file into a private staging directory first and renames the directory into place,
 * so a reader sees either no lock or a complete one. An empty or incomplete lock directory can then only
 * come from an older writer.
 *
 * Plain ESM: the ownership mutation lease also runs under Node during an npm update.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Publish `path` holding the single file `ownerName` with `content`. True when published; false when a lock
 * directory is already there. Other failures throw, leaving nothing behind at `path`.
 */
export function publishOwnerDirectory(path, ownerName, content) {
  const staging = `${path}.${randomUUID()}.staging`;
  mkdirSync(staging, { mode: 0o700 });
  try {
    const descriptor = openSync(join(staging, ownerName), "wx", 0o600);
    try {
      writeFileSync(descriptor, content, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    // rename(2) would replace an existing empty directory, which may be an older writer's lock between
    // its mkdir and its owner file: never take it.
    if (existsSync(path)) return false;
    try {
      renameSync(staging, path);
      return true;
    } catch (error) {
      if (existsSync(path)) return false;
      throw error;
    }
  } finally {
    // After a successful rename the staging name no longer exists and both calls fail harmlessly.
    try { unlinkSync(join(staging, ownerName)); } catch { /* published or never written */ }
    try { rmdirSync(staging); } catch { /* published */ }
  }
}
