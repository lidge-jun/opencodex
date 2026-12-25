import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalRootUnchanged, creationParentRefusal, rootIdentity, type CreationParentRefusal, type RootIdentity } from "../lib/config-ownership-removal";
import { sameFileIdentity } from "../lib/file-identity";
import { createBatchStage } from "./openai-batch-stage";

type BatchParent = { path: string; identity: RootIdentity };

/** Staging can fall back to a different directory. The requested publication parent cannot. */
export function checkBatchParent(directory: string, selected?: BatchParent): BatchParent {
  let refusal: CreationParentRefusal | null = null;
  try {
    const path = realpathSync.native(directory);
    const parent = selected ?? { path, identity: rootIdentity(path) };
    if (path === parent.path && parent.identity.ino !== 0n && (refusal = creationParentRefusal(directory)) === null
      && realpathSync.native(directory) === path && canonicalRootUnchanged(path, parent.identity)) return parent;
  } catch {
    // Filesystem errors may include private paths.
  }
  throw new Error(`Could not verify the Batch output directory. ${refusalAdvice(refusal)} To preview without saving, keep --dry-run and omit --output FILE.`);
}

/** Name the refused directory by its position: paths stay out of the message. */
function refusalAdvice(refusal: CreationParentRefusal | null): string {
  if (refusal === null || refusal === "unknown") return "Check permissions up to the volume root.";
  const { levelsUp } = refusal;
  const where = levelsUp === 0 ? "the output directory itself" : levelsUp === 1 ? "its parent directory" : `the directory ${levelsUp} levels above it`;
  return `OpenCodex could not confirm that only your account and system administrators can change ${where}. Check the permissions there and up to the volume root, or choose another directory.`;
}

/** Publish the complete reviewed bytes to a new name on the destination volume. */
export async function exportBatchFile(destination: string, jsonl: string): Promise<string> {
  const requested = resolve(destination);
  const directory = dirname(requested);
  const parent = checkBatchParent(directory);
  const target = join(parent.path, basename(requested));
  const windows = process.platform === "win32";
  const acl = windows ? await import("../lib/windows-secret-acl") : undefined;
  const owner = windows ? await import("../lib/windows-owner-acl") : undefined;
  const stage = await createBatchStage(parent.path);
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
      if (acl && owner) {
        acl.hardenSecretPath(file, { required: true });
        if (!owner.verifyWindowsPrivateEntries([{ path: file, directory: false }], owner.WINDOWS_OWNER_ACL_TIMEOUT_MS))
          throw new Error("Could not verify the private Batch export file.");
      }
      writeFileSync(fd, jsonl, "utf8");
      fsyncSync(fd);
      const written = fstatSync(fd, { bigint: true });
      if (written.ino === 0n) throw new Error("This filesystem cannot identify the prepared Batch file.");
      checkBatchParent(directory, parent);
      try {
        linkSync(file, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error("Batch output already exists. Choose a new --output path.");
        throw new Error("Could not publish the Batch output. Choose a writable directory on a filesystem that supports hard links.");
      }
      const matchesWrittenFile = () => sameFileIdentity(written, lstatSync(target, { bigint: true }));
      try {
        if (canonicalRootUnchanged(parent.path, parent.identity) && matchesWrittenFile()) return target;
      } catch {
        // A transient lookup failure must not expose the destination path.
      }
      // Keep the descriptor open until cleanup so its file ID cannot be reused.
      // The directory and file checks are best effort, not atomic with unlink.
      try {
        checkBatchParent(directory, parent);
        if (matchesWrittenFile()) unlinkSync(target);
      } catch {
        // The name may have disappeared, or we may no longer trust its parent.
      }
      throw new Error("The published Batch file could not be confirmed. Check the destination before retrying.");
    } finally {
      closeSync(fd);
    }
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
      console.error("Warning: the temporary Batch staging directory could not be removed.");
    }
  }
}
