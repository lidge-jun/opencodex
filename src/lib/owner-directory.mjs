/**
 * Lock directories that appear whole or not at all.
 *
 * A lock directory holds exactly one owner file naming its holder. Created in place (mkdir, then the
 * file), it is briefly empty or half written, and a crash there leaves a lock no reader can attribute.
 * This writes the owner file into a private staging directory first and renames the directory into place,
 * so a reader sees either no lock or a complete one. A Windows home that keeps refusing directory renames
 * (#9840) gets the lock directory created in place instead, and the finished owner file moved into it by
 * one file rename: a reader can then also see that writer's lock empty for a moment, which it already
 * treats as held (and reclaims once stale, as for an older writer that died there), but never a partly
 * written owner file. An incomplete owner file can therefore still only come from an older writer.
 *
 * Plain ESM: the ownership mutation lease also runs under Node during an npm update.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** A staging directory older than this was left by a writer that died before publishing; nobody reads it. */
const STAGING_ABANDONED_MS = 60 * 60 * 1000;
const STAGING_NAME = /^\.?[^/]*\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.staging$/;
/**
 * Windows refuses to move a directory while another process has a handle open inside it, as an antivirus or
 * indexer does for a moment after the owner file is written; that clears by itself. Total about 2.3 s.
 */
const WINDOWS_RENAME_RETRY_MS = [20, 40, 80, 160, 320, 640, 1000];
const WINDOWS_TRANSIENT_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Publish by creating the lock directory in place and moving the finished owner file into it, for a Windows
 * home whose directory renames stay refused (#9840: a profile ACL left only the user's entry and the move
 * failed with Access Denied on every attempt). Creating the directory is the exclusive step, as it was before
 * staging existed. True when published; false when a lock directory is already there. When the file cannot
 * be moved either, the directory is removed and `refused`, the directory rename's error, is thrown.
 */
function publishInPlace(path, stagedOwner, ownerName, rename, refused) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw refused;
  }
  try {
    rename(stagedOwner, join(path, ownerName));
    return true;
  } catch {
    // Ours and still empty: rmdir removes nothing else, and leaves a directory another writer entered.
    try { rmdirSync(path); } catch { /* not empty, or not removable: a stale empty lock is reclaimed later */ }
    throw refused;
  }
}

/**
 * Remove `path`'s abandoned staging directories. A staging directory is private to its writer and never a
 * lock: removing a live writer's (one stalled for an hour) only makes its rename fail, so it publishes
 * nothing. Best effort; anything unexpected (a symlink, a nested directory) is left alone.
 */
function sweepAbandonedStaging(path, now) {
  const prefix = `${basename(path)}.`;
  let names;
  try { names = readdirSync(dirname(path)); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !STAGING_NAME.test(name)) continue;
    const staging = join(dirname(path), name);
    try {
      const stat = lstatSync(staging);
      if (!stat.isDirectory() || now - stat.mtimeMs < STAGING_ABANDONED_MS) continue;
      for (const entry of readdirSync(staging)) {
        const file = join(staging, entry);
        if (lstatSync(file).isFile()) unlinkSync(file);
      }
      rmdirSync(staging);
    } catch { /* another sweeper, or not ours to remove */ }
  }
}

/**
 * Publish `path` holding the single file `ownerName` with `content`. True when published; false when a lock
 * directory is already there. Other failures throw and leave nothing behind at `path`, except that an in-place
 * publication whose cleanup is also refused can leave its empty directory, which is reclaimed once stale.
 * `io` is a test seam for the platform, the rename and the wait between Windows retries.
 */
export function publishOwnerDirectory(path, ownerName, content, now = Date.now(), io = {}) {
  const platform = io.platform ?? process.platform;
  const rename = io.rename ?? renameSync;
  const sleep = io.sleep ?? sleepSync;
  sweepAbandonedStaging(path, now);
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
    for (let attempt = 0; ; attempt += 1) {
      // rename(2) would replace an existing empty directory, which may be an older writer's lock between
      // its mkdir and its owner file: never take it, including one that appeared during a retry.
      if (existsSync(path)) return false;
      try {
        rename(staging, path);
        return true;
      } catch (error) {
        if (existsSync(path)) return false;
        if (platform !== "win32" || !WINDOWS_TRANSIENT_RENAME.has(error?.code)) throw error;
        if (attempt >= WINDOWS_RENAME_RETRY_MS.length) return publishInPlace(path, join(staging, ownerName), ownerName, rename, error);
        sleep(WINDOWS_RENAME_RETRY_MS[attempt]);
      }
    }
  } finally {
    // After a successful rename the staging name (or, published in place, its owner file) no longer exists
    // and the call naming it fails harmlessly.
    try { unlinkSync(join(staging, ownerName)); } catch { /* published or never written */ }
    try { rmdirSync(staging); } catch { /* published */ }
  }
}
