import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

async function trustedAncestry(directory: string): Promise<boolean> {
  const ancestors: string[] = [];
  for (let path = directory; ; path = dirname(path)) {
    ancestors.push(path);
    if (dirname(path) === path) break;
  }
  if (process.platform === "win32") {
    const { verifyWindowsEntriesAcl, WINDOWS_OWNER_ACL_TIMEOUT_MS } = await import("../lib/windows-owner-acl");
    return verifyWindowsEntriesAcl(ancestors.map(path => ({ path, directory: true, policy: "trusted-ancestry" })), WINDOWS_OWNER_ACL_TIMEOUT_MS);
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
export async function batchStageParent(destinationDir: string): Promise<string> {
  const destination = realpathSync(destinationDir);
  if (await trustedAncestry(destination)) return destination;
  const device = statSync(destination, { bigint: true }).dev;
  for (const fallback of new Set([homedir(), process.cwd()])) {
    let path: string;
    try { path = realpathSync(fallback); } catch { continue; }
    if (path !== destination && statSync(path, { bigint: true }).dev === device && await trustedAncestry(path)) return path;
  }
  throw new Error("No trusted staging directory on this filesystem. Choose a directory controlled by your account.");
}
