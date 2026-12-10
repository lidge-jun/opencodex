import { closeSync, fsyncSync, linkSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Publish the complete reviewed bytes to a new name on the destination volume. */
export async function exportBatchFile(destination: string, jsonl: string): Promise<string> {
  const target = resolve(destination);
  const windows = process.platform === "win32";
  const acl = windows ? await import("../lib/windows-secret-acl") : undefined;
  const owner = windows ? await import("../lib/windows-owner-acl") : undefined;
  const stage = mkdtempSync(join(dirname(target), ".ocx-batch-"));
  const file = join(stage, "requests.jsonl");
  let created = false;
  try {
    if (acl && owner) {
      acl.hardenSecretDir(stage, { required: true });
      if (!owner.verifyWindowsPrivateEntries([{ path: stage, directory: true }], owner.WINDOWS_OWNER_ACL_TIMEOUT_MS))
        throw new Error("Could not verify the private Batch export directory.");
    }
    const fd = openSync(file, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, jsonl, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (acl && owner) {
      acl.hardenSecretPath(file, { required: true });
      if (!owner.verifyWindowsPrivateEntries([{ path: file, directory: false }], owner.WINDOWS_OWNER_ACL_TIMEOUT_MS))
        throw new Error("Could not verify the private Batch export file.");
    }
    try {
      linkSync(file, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error("Batch output already exists. Choose a new --output path.");
      throw new Error("Could not publish the Batch output. Choose a writable directory on a filesystem that supports hard links.");
    }
    return target;
  } finally {
    try {
      if (created) {
        unlinkSync(file);
        acl?.forgetEphemeralSecretPath(file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error("Warning: a temporary Batch export file could not be removed.");
    }
    try {
      rmdirSync(stage);
      acl?.forgetEphemeralSecretDir(stage);
    } catch {
      console.error("Warning: a temporary Batch directory remains beside the requested destination.");
    }
  }
}
