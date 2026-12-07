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
 * directory is already there. Other failures throw, leaving nothing behind at `path`.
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
        if (platform !== "win32" || !WINDOWS_TRANSIENT_RENAME.has(error?.code)
          || attempt >= WINDOWS_RENAME_RETRY_MS.length) throw error;
        sleep(WINDOWS_RENAME_RETRY_MS[attempt]);
      }
    }
  } finally {
    // After a successful rename the staging name no longer exists and both calls fail harmlessly.
    try { unlinkSync(join(staging, ownerName)); } catch { /* published or never written */ }
    try { rmdirSync(staging); } catch { /* published */ }
  }
}
