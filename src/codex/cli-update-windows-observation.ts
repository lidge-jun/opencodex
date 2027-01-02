import { lstatSync, readdirSync } from "node:fs";
import { win32 } from "node:path";
import { inspectWindowsInstallationFiles } from "./windows-installation-files";
import { verifyWindowsEntriesAclAsync, type WindowsAclEntry } from "../lib/windows-owner-acl";
import { measureWindowsUpdateStepAsync } from "./cli-update-windows-timing";
import { installedWindowsMemberLimit, MAX_CODEX_UNPACKED_BYTES } from "./cli-update-artifacts";
import { WINDOWS_CODEX_NATIVE_MEMBER, windowsArchivePathValidator } from "./cli-update-windows-paths";
import type { WindowsCodexExpectedFile } from "./cli-update-windows-layout";

export interface WindowsInstallSnapshot {
  readonly files: readonly (WindowsCodexExpectedFile & { readonly identity: string })[];
  readonly directories: readonly string[];
  readonly absent: readonly string[];
}
const MAX_INSTALL_ENTRIES = 4096;
const roots = ["codex", "codex.cmd", "codex.ps1", "node_modules/@openai/codex",
  "node_modules/@openai/codex-win32-x64", "node_modules/.package-lock.json"];
const key = (path: string) => path.replaceAll("\\", "/");
export const windowsCodexOwnedPath = (relative: string): boolean => roots.slice(0, -1).some(root =>
  relative === root || relative.startsWith(root + "/"));

export type WindowsInstallNamespaceCheck = "supported" | "installation_readback_limit" | "unsupported";

/**
 * Unrelated sibling package directories directly under `node_modules/` (or under a scope
 * `node_modules/@<scope>/`, excluding Codex's own packages) are observed at their package
 * boundary (directory identity, no-symlink check, write-private ACL, and direct `package.json`
 * when present) without recursing into their internal trees. This keeps large sibling packages
 * such as `@bitkyc08/opencodex` from exhausting the 4,096-entry Codex readback budget while
 * preserving symlink refusal and package-boundary mutation detection.
 */
function isUnrelatedNodeModulesPackage(relative: string): boolean {
  const parts = relative.split("/");
  if (parts[0]?.toLowerCase() !== "node_modules") return false;
  if (parts.length === 2) return !parts[1]!.startsWith("@");
  if (parts.length === 3 && parts[1]!.startsWith("@")) {
    const lower = relative.toLowerCase();
    return lower !== "node_modules/@openai/codex" && lower !== "node_modules/@openai/codex-win32-x64";
  }
  return false;
}

/** Bound the existing shared prefix, never follow links outside it. Only our separately
 * pinned mutex is excluded. Unrelated packages and shims are preservation obligations,
 * not installer targets. Oversized or unsupported namespaces refuse before npm starts.
 */
function inventory(prefix: string) {
  const paths: string[] = [], directories: string[] = [], acl: WindowsAclEntry[] = [];
  const validate = windowsArchivePathValidator();
  let entries = 0, total = 0n;
  const walk = (relative: string, recurse = true) => {
    if (++entries > MAX_INSTALL_ENTRIES) throw new Error("installation_readback_limit");
    const path = win32.join(prefix, relative), st = lstatSync(path, { bigint: true });
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) || (!st.isDirectory() && st.nlink !== 1n)) {
      throw new Error("installation_path_unverified");
    }
    validate(relative, st.isDirectory());
    // Descriptor readers need extended-length targets; inventory/native identity
    // paths retain their canonical DOS spelling.
    acl.push({ path: win32.toNamespacedPath(path), directory: st.isDirectory(), policy: "write-private" });
    if (st.isDirectory()) {
      directories.push(`${relative}:${st.dev}:${st.ino}`);
      if (!recurse) return;
      if (isUnrelatedNodeModulesPackage(relative)) {
        const manifestRelative = `${relative}/package.json`;
        let hasManifest = false;
        try {
          lstatSync(win32.join(prefix, manifestRelative));
          hasManifest = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        }
        if (hasManifest) walk(manifestRelative, false);
        return;
      }
      for (const name of readdirSync(path).sort()) walk(`${relative}/${name}`, true);
    } else {
      total += st.size;
      if (st.size > BigInt(installedWindowsMemberLimit(relative)) || total > BigInt(MAX_CODEX_UNPACKED_BYTES)) {
        throw new Error("installation_readback_limit");
      }
      paths.push(relative);
    }
  };
  for (const relative of readdirSync(prefix).sort()) if (relative !== ".ocx-codex-cli-apply.lock") walk(relative);
  const absent = roots.filter(root => !paths.includes(root) && !directories.some(dir => dir.startsWith(root + ":")));
  return { paths, directories, acl, absent };
}
// Both snapshots fit individually. Only the two package trees move into the live prefix.
export function desktopReadbackFits(original: WindowsInstallSnapshot, staged: WindowsInstallSnapshot): boolean {
  const moves = (path: string) => path.startsWith("node_modules/") && windowsCodexOwnedPath(path);
  let entries = 0, bytes = 0;
  for (const [snapshot, incoming] of [[original, false], [staged, true]] as const) {
    for (const file of snapshot.files) {
      if (moves(file.relativePath) !== incoming) continue;
      entries++;
      bytes += file.size;
    }
    for (const dir of snapshot.directories) if (moves(dir.split(":")[0]!) === incoming) entries++;
  }
  return entries <= MAX_INSTALL_ENTRIES && bytes <= MAX_CODEX_UNPACKED_BYTES;
}

export function checkWindowsInstallNamespace(prefix: string): WindowsInstallNamespaceCheck {
  try {
    inventory(prefix);
    return "supported";
  } catch (error) {
    return error instanceof Error && error.message === "installation_readback_limit"
      ? "installation_readback_limit"
      : "unsupported";
  }
}
export function windowsInstallNamespaceSupported(prefix: string): boolean {
  return checkWindowsInstallNamespace(prefix) === "supported";
}

/** Full bounded observation of both old/new package lanes, three shims and npm hidden lock.
 * Includes absence and empty directories. A positive match cannot be made by reading only
 * expected filenames. No POSIX executable-bit guesses substitute for Windows identity/ACL.
 */
export async function observeWindowsInstall(prefix: string,
  read: (files: Parameters<typeof inspectWindowsInstallationFiles>[0]) => ReturnType<typeof inspectWindowsInstallationFiles>
    = inspectWindowsInstallationFiles): Promise<WindowsInstallSnapshot> {
  return measureWindowsUpdateStepAsync("observe_prefix", async () => {
    const { paths, directories, absent, acl } = inventory(prefix);
    // Existing ancestors are guarded by the authority; each observed child must also
    // refuse writes from principals outside that same trust boundary.
    for (let i = 0; i < acl.length; i += 32) {
      if (!await verifyWindowsEntriesAclAsync(acl.slice(i, i + 32), 5000)) throw new Error("installation_acl_unverified");
    }
    const files: (WindowsCodexExpectedFile & { identity: string })[] = [];
    for (let i = 0; i < paths.length; i += 12) {
      const batch = paths.slice(i, i + 12);
      const observed = await read(batch.map(relative => ({
        path: win32.join(prefix, relative), maxBytes: lstatSync(win32.join(prefix, relative)).size, hashOnly: true, installationDigest: true,
      })));
      if (observed.kind !== "observed") throw new Error("installation_file_unverified");
      for (const file of observed.files) files.push({ relativePath: key(win32.relative(prefix, file.path)),
        size: file.identity.size, digest: file.digest, identity: JSON.stringify(file.identity) });
    }
    const again = inventory(prefix);
    if (JSON.stringify([...again.directories, ...again.paths].sort()) !== JSON.stringify([...directories, ...paths].sort())
      || JSON.stringify(absent) !== JSON.stringify(again.absent)) throw new Error("installation_changed");
    return { files: files.sort((a, b) => a.relativePath.localeCompare(b.relativePath)), directories: directories.sort(), absent: absent.sort() };
  });
}
export const sameWindowsInstall = (left: WindowsInstallSnapshot, right: WindowsInstallSnapshot): boolean =>
  JSON.stringify(left) === JSON.stringify(right);
/** npm metadata and every bounded unrelated entry must retain bytes and identity. */
export function sameWindowsPreservedEntries(left: WindowsInstallSnapshot, right: WindowsInstallSnapshot): boolean {
  const preserved = (snapshot: WindowsInstallSnapshot) => ({
    files: snapshot.files.filter(file => !windowsCodexOwnedPath(file.relativePath)),
    directories: snapshot.directories.filter(dir => !windowsCodexOwnedPath(dir.split(":")[0]!)),
  });
  return JSON.stringify(preserved(left)) === JSON.stringify(preserved(right));
}

/** A reason to recheck, never a successful readback. Retain the complete ordered inventory,
 * including unrelated identities, plus the native identity independently bound by inspection. */
export function onlyWindowsImageChangeTime(before: WindowsInstallSnapshot, after: WindowsInstallSnapshot,
  transition: { before: string; after: string }): boolean {
  const path = "node_modules/@openai/codex-win32-x64/" + WINDOWS_CODEX_NATIVE_MEMBER;
  const i = before.files.findIndex(file => file.relativePath === path);
  if (i < 0 || before.files[i]!.identity !== transition.before || after.files[i]?.identity !== transition.after) return false;
  try {
    const a = JSON.parse(transition.before), b = JSON.parse(transition.after);
    if (![a.changeTime, b.changeTime].every(value => typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value))
      || BigInt(b.changeTime) <= BigInt(a.changeTime)
      || JSON.stringify({ ...a, changeTime: b.changeTime }) !== transition.after) return false;
  } catch { return false; }
  const files = before.files.slice();
  files[i] = { ...files[i]!, identity: transition.after };
  return sameWindowsInstall({ ...before, files }, after);
}
