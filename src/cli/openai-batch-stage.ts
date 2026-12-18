import { lstatSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

async function trustedAncestry(directory: string): Promise<boolean> {
  const ancestors: string[] = [];
  for (let path = directory; ; path = dirname(path)) {
    ancestors.push(path);
    if (dirname(path) === path) break;
  }
  if (process.platform === "win32") {
    const { verifyWindowsEntriesAcl, WINDOWS_OWNER_ACL_TIMEOUT_MS } = await import("../lib/windows-owner-acl");
    return verifyWindowsEntriesAcl(ancestors.map((path, index) => ({
      path, directory: true, policy: index === 0 ? "write-private" : "trusted-ancestry",
    })), WINDOWS_OWNER_ACL_TIMEOUT_MS);
  }
  const uid = process.geteuid?.();
  if (uid === undefined || !ancestors.every(path => {
    const st = lstatSync(path);
    return st.isDirectory() && (st.uid === uid || st.uid === 0) && ((st.mode & 0o022) === 0 || (st.mode & 0o1000) !== 0);
  })) return false;
  if (process.platform === "darwin") {
    const { darwinAclsDenyOnly } = await import("../lib/config-ownership-removal");
    return darwinAclsDenyOnly(ancestors);
  }
  return true;
}

/** Keep the link source in a namespace other users cannot rename, even for a shared output directory. */
export async function createBatchStage(destinationDir: string, fallbacks: readonly string[] = [homedir(), process.cwd()]): Promise<string> {
  const destination = realpathSync(destinationDir);
  const device = statSync(destination, { bigint: true }).dev;
  const seen = new Set<string>();
  let unverified = false;
  for (const candidate of [destination, ...fallbacks]) {
    try {
      const path = realpathSync(candidate);
      if (seen.has(path)) continue;
      seen.add(path);
      if (statSync(path, { bigint: true }).dev !== device) continue;
      if (!await trustedAncestry(path)) {
        unverified = true;
        continue;
      }
      return mkdtempSync(join(path, ".ocx-batch-"));
    } catch (error) {
      if (!["EACCES", "EPERM", "EROFS", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  const hint = unverified
    ? "Check permissions on the directory and its parents up to the volume root, or choose another trusted volume."
    : "Choose a writable directory controlled by your account.";
  throw new Error(`No writable trusted staging directory on this filesystem. ${hint} To preview without saving, keep --dry-run and omit --output FILE.`);
}
