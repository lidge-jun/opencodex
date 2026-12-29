import { chmodSync, copyFileSync, existsSync, linkSync, readFileSync, rmSync } from "node:fs";
import { getConfigPath } from "../config";
import { hardenSecretPath } from "../lib/windows-secret-acl";

export interface AlibabaBackupIO {
  exists: (path: string) => boolean;
  read: (path: string) => Buffer;
  copy: (source: string, destination: string) => void;
  harden: (path: string) => void;
  /** Publish with no-replace semantics: fails with EEXIST if the destination exists. */
  publishNoReplace: (temp: string, destination: string) => void;
  remove: (path: string) => void;
}

const DEFAULT_IO: AlibabaBackupIO = {
  exists: existsSync,
  read: path => readFileSync(path),
  copy: (source, destination) => copyFileSync(source, destination),
  harden: path => {
    // POSIX: a failed chmod must not publish a credential-bearing backup with weak permissions.
    // Windows keeps its own control via hardenSecretPath below, which is the required check.
    if (process.platform === "win32") {
      try { chmodSync(path, 0o600); } catch { /* Windows may not support POSIX chmod */ }
    } else {
      chmodSync(path, 0o600);
    }
    if (process.platform === "win32") hardenSecretPath(path, { required: true });
  },
  publishNoReplace: linkSync,
  remove: path => rmSync(path, { force: true }),
};

export class AlibabaBackupIntegrityError extends Error {}

/** Immutable pre-migration snapshot of `config.json`. */
export function backupConfigBeforeAlibabaRegionMigration(
  configPath = getConfigPath(),
  io: AlibabaBackupIO = DEFAULT_IO,
): "absent" | "created" | "reused" {
  if (!io.exists(configPath)) return "absent";
  const backup = `${configPath}.pre-alibaba-region-v1.bak`;
  // The earliest snapshot is the most valuable one: it predates every migration
  // this config has been through.
  if (io.exists(backup)) return "reused";

  const source = io.read(configPath);
  const temp = `${backup}.${process.pid}.tmp`;
  try {
    io.copy(configPath, temp);
    // The snapshot contains credentials. Harden it before publication so the
    // stable backup path is never exposed with inherited permissions or ACLs.
    io.harden(temp);
    // Verify before publishing: a short copy must never become the snapshot.
    if (!io.read(temp).equals(source)) {
      throw new AlibabaBackupIntegrityError(`failed to write a complete backup to ${temp}`);
    }
    io.publishNoReplace(temp, backup);
    return "created";
  } catch (error) {
    // Another process published between our `exists` check and the link. It went
    // through the same copy-verify-link sequence, so it is complete by
    // construction — nothing else writes this filename.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "reused";
    throw error;
  } finally {
    io.remove(temp);
  }
}
