import { lstatSync, readlinkSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";

const PACKAGE_SEGMENTS = ["node_modules", "@bitkyc08", "opencodex"];
/** The executables an update looks up through PATH in an appended directory. */
const LOOKED_UP_TOOLS = ["npm", "node", "bun"];
const MAX_LINK_HOPS = 40;
/** A link target written with a trailing separator names a directory, as the kernel requires. */
const MUST_BE_DIRECTORY = Symbol("must be a directory");

function isSinglePathEntry(dir) {
  return dir.length > 0 && !dir.includes(delimiter);
}

/** The directory above `segments` when the path ends with exactly those segments. */
function prefixBefore(path, segments) {
  const parts = resolve(path).split(sep);
  if (parts.length <= segments.length) return null;
  const tail = parts.slice(parts.length - segments.length);
  return tail.every((part, index) => part === segments[index]) ? parts.slice(0, parts.length - segments.length).join(sep) || sep : null;
}

/**
 * The canonical path that `path` names, when no principal other than the user or root can change
 * what it names; otherwise null. Every lexical component and every symlink hop is checked, not
 * only the final target: each entry must be owned by the user or root, and every directory passed
 * through must be writable by neither group nor others unless it is root-owned and sticky (then
 * only an entry's owner, already the user or root, can replace that entry). The final entry is a
 * directory no one else can write to, or a regular file no one else can write to.
 */
export function trustedCanonicalPath(path, { kind, uid = process.getuid?.(), lstat = lstatSync, readlink = readlinkSync } = {}) {
  if (typeof uid !== "number" || typeof path !== "string" || !isAbsolute(path)) return null;
  const owned = info => info.uid === uid || info.uid === 0;
  const traversable = info => (info.mode & 0o022) === 0 || (info.uid === 0 && (info.mode & 0o1000) !== 0);
  let hops = 0;
  // Components are consumed in the kernel's order: a link is followed before any ".." after it is
  // applied, so ".." always steps up from a real, already-checked directory.
  const walk = start => {
    const root = lstat(sep);
    if (!owned(root) || !root.isDirectory() || !traversable(root)) return null;
    let current = sep;
    const pending = start.split(sep).filter(Boolean);
    while (pending.length > 0) {
      const part = pending.shift();
      if (part === MUST_BE_DIRECTORY) {
        if (!lstat(current).isDirectory()) return null;
        continue;
      }
      if (part === ".") continue;
      if (part === "..") { current = dirname(current); continue; }
      const next = join(current, part);
      const info = lstat(next);
      if (!owned(info)) return null;
      if (info.isSymbolicLink()) {
        if (++hops > MAX_LINK_HOPS) return null;
        const target = readlink(next);
        if (isAbsolute(target)) current = sep;
        pending.unshift(...target.split(sep).filter(Boolean), ...(target.endsWith(sep) ? [MUST_BE_DIRECTORY] : []));
        continue;
      }
      if (pending.length > 0 && (!info.isDirectory() || !traversable(info))) return null;
      current = next;
    }
    // The walk can end on a directory reached through "..": check whatever it ended on.
    const final = lstat(current);
    if (!owned(final) || (final.mode & 0o022) !== 0) return null;
    return (kind === "directory" ? final.isDirectory() : final.isFile()) ? current : null;
  };
  try { return walk(path); } catch { return null; }
}

/**
 * A directory worth appending: its canonical form passes {@link trustedCanonicalPath}, and every
 * tool an update may look up there (npm, node, bun), when present, resolves through trusted hops to
 * a regular file no one else can write. Returns the canonical directory, which is what PATH gets,
 * so a later change to a link along the original spelling cannot redirect the lookup.
 */
function trustedToolDirectory(path, deps) {
  const dir = trustedCanonicalPath(path, { ...deps, kind: "directory" });
  if (dir === null || !isSinglePathEntry(dir)) return null;
  const lstat = deps.lstat ?? lstatSync;
  for (const tool of LOOKED_UP_TOOLS) {
    const candidate = join(dir, tool);
    try { lstat(candidate); } catch (error) {
      if (error?.code === "ENOENT") continue;
      return null;
    }
    if (!trustedCanonicalPath(candidate, { ...deps, kind: "file" })) return null;
  }
  return dir;
}

/**
 * Directories that hold the package manager owning this installation, for an orchestrator or SSH
 * command that starts ocx by absolute path in a shell whose PATH has no npm or bun.
 *
 * Only the installation's own layout is evidence: `<prefix>/bin` for npm
 * (`<prefix>/lib/node_modules/@bitkyc08/opencodex`) and `<BUN_INSTALL>/bin` for a Bun global
 * install. When one of those qualifies, the running Node's directory follows, because npm starts
 * through `#!/usr/bin/env node` and a custom prefix holds no Node. Each directory must pass
 * {@link trustedToolDirectory}. pnpm keeps its own owner resolution.
 *
 * Linux only: there the permission bits are the whole story (an ACL's mask shows in the group bits).
 * macOS ACLs can grant other users write access that stat does not show, and Windows keeps its
 * trusted npm resolution, so both keep using the caller's PATH.
 */
export function ownPackageManagerDirs({ packageRoot, execPath, platform = process.platform, trust = {} }) {
  if (platform !== "linux") return [];
  const owned = [];
  const npmPrefix = prefixBefore(packageRoot, ["lib", ...PACKAGE_SEGMENTS]);
  if (npmPrefix) owned.push(join(npmPrefix, "bin"));
  const bunInstall = prefixBefore(packageRoot, ["install", "global", ...PACKAGE_SEGMENTS]);
  if (bunInstall) owned.push(join(bunInstall, "bin"));
  const dirs = [];
  for (const candidate of owned) {
    const dir = trustedToolDirectory(candidate, trust);
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  if (dirs.length === 0) return [];
  if (typeof execPath === "string" && isAbsolute(execPath)) {
    const node = trustedToolDirectory(dirname(execPath), trust);
    if (node && !dirs.includes(node)) dirs.push(node);
  }
  return dirs;
}

/**
 * Append the owning directories after the caller's PATH. An entry the caller already chose keeps
 * its position and therefore its precedence; nothing is prepended.
 */
export function appendOwnPackageManagerPath(currentPath, dirs) {
  // A defined PATH keeps every entry, including an empty one, which searches the current directory.
  const entries = typeof currentPath === "string" ? currentPath.split(delimiter) : [];
  const present = new Set(entries.filter(Boolean).map(entry => resolve(entry)));
  const added = dirs.filter(dir => isSinglePathEntry(dir) && !present.has(resolve(dir)));
  return added.length === 0 ? currentPath : [...entries, ...added].join(delimiter);
}
