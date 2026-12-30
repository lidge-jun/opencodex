import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { WindowsInstallationFileIdentity } from "../codex/windows-installation-files";

// desktop.py enforces the same input limit before decoding any pixels.
const MAX_IMAGE = 20 * 1024 * 1024;
type Image = { bytes: Uint8Array; modified: string };
type RootIdentity = { platform: "posix"; dev: bigint; ino: bigint }
  | { platform: "windows"; identity: WindowsInstallationFileIdentity };
export type AllowedRoot = { given: string; real: string } & RootIdentity;

export function localAbsolute(path: string): boolean {
  return !/\p{Cc}/u.test(path) && isAbsolute(path)
    && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path));
}

/** Resolve operator aliases once, before accepting agent input. A replacement
 * at the same path must never inherit the original directory's authority. */
export async function allowRoots(roots: string[]): Promise<AllowedRoot[] | null> {
  if (!roots.length || roots.length > 16) return null;
  const allowed: AllowedRoot[] = [];
  try {
    for (const given of roots) {
      if (!localAbsolute(given)) return null;
      const real = realpathSync.native(given);
      if (!localAbsolute(real) || parse(real).root === real) return null;
      if (process.platform === "win32") {
        const { inspectWindowsInstallationFiles } = await import("../codex/windows-installation-files");
        const result = await inspectWindowsInstallationFiles([
          { path: real, directory: true, metadataOnly: true, maxBytes: 0, requireCanonicalPath: true },
        ]);
        if (result.kind !== "observed") return null;
        allowed.push({ given, real, platform: "windows", identity: result.files[0]!.identity });
      } else {
        const dir = statSync(real, { bigint: true });
        if (!dir.isDirectory() || !dir.ino) return null;
        allowed.push({ given, real, platform: "posix", dev: dir.dev, ino: dir.ino });
      }
    }
    return allowed;
  } catch { return null; }
}

async function readPosix(root: AllowedRoot & { platform: "posix" }, parts: string[]): Promise<Image | string> {
  const mac = process.platform === "darwin";
  if ((!mac && process.platform !== "linux") || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) return "image_unusable";
  const { dlopen, ptr, read } = await import("bun:ffi");
  // No O_CREAT, so openat takes three arguments and never consumes a variadic mode.
  const load = (path: string) => dlopen(path, {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    [mac ? "__error" : "__errno_location"]: { args: [], returns: "ptr" },
  } as const);
  const lib = mac ? load("/usr/lib/libSystem.B.dylib") : load("libc.so.6");
  const fds: number[] = [];
  try {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY
      | (mac ? 0x01000000 : 0x80000); // O_CLOEXEC
    let parent = openSync(root.real, flags | constants.O_DIRECTORY);
    fds.push(parent);
    const dir = fstatSync(parent, { bigint: true });
    if (!dir.isDirectory() || dir.dev !== root.dev || dir.ino !== root.ino) return "outside_allowed_folders";
    for (const [i, part] of parts.entries()) {
      const name = Buffer.from(part + "\0");
      const fd = lib.symbols.openat!(parent, ptr(name), flags | (i + 1 < parts.length ? constants.O_DIRECTORY : 0));
      if (fd < 0) {
        const errno = read.i32(lib.symbols[mac ? "__error" : "__errno_location"]!()!);
        if (errno === 2) return "image_not_found";
        if (errno === 20 || errno === (mac ? 62 : 40)) return "links_not_allowed";
        return "image_unusable";
      }
      fds.push(fd);
      parent = fd;
    }
    const file = fstatSync(parent, { bigint: true });
    if (!file.isFile() || file.dev !== root.dev) return "image_unusable";
    if (file.nlink !== 1n) return "links_not_allowed";
    if (file.size > BigInt(MAX_IMAGE)) return "image_too_large";
    const bytes = Buffer.alloc(Number(file.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(parent, bytes, offset, bytes.length - offset, offset);
      if (!count) return "image_unusable";
      offset += count;
    }
    const after = fstatSync(parent, { bigint: true });
    if (after.nlink !== 1n || after.size !== file.size || after.ctimeNs !== file.ctimeNs || after.mtimeNs !== file.mtimeNs) {
      return "image_unusable";
    }
    return { bytes, modified: new Date(Number(file.mtimeMs)).toISOString() };
  } finally {
    for (const fd of fds.reverse()) closeSync(fd);
    lib.close();
  }
}

/** Select an operator root lexically, then only open children relative to held directories. */
export async function readAllowedImage(
  roots: AllowedRoot[], file: string, beforeOpen?: () => void,
): Promise<Image | string> {
  if (!isAbsolute(file) || /\p{Cc}/u.test(file)) return "path_not_absolute";
  if (!localAbsolute(file)) return "outside_allowed_folders";
  const target = resolve(file);
  let selected: { root: AllowedRoot; rel: string } | undefined;
  for (const root of roots) {
    for (const base of [root.given, root.real]) {
      const rel = relative(base, target);
      if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) continue;
      if (!selected || rel.length < selected.rel.length) selected = { root, rel };
    }
  }
  if (!selected) return "outside_allowed_folders";
  const { root, rel } = selected;
  const parts = rel.split(sep);
  if (parts.length > 64 || parts.some(p => !p || p === "." || p === "..")) return "image_unusable";
  try {
    beforeOpen?.();
    if (root.platform === "posix") return await readPosix(root, parts);
    const { readWindowsFileBeneath } = await import("../codex/windows-installation-files");
    const result = await readWindowsFileBeneath(
      { path: root.real, identity: root.identity }, join(root.real, ...parts), MAX_IMAGE,
    );
    if (result.kind === "refused") {
      switch (result.reason) {
        case "not-found": return "image_not_found";
        case "reparse-point":
        case "not-regular-file": return "links_not_allowed";
        case "identity-changed": return "outside_allowed_folders";
        case "size-limit": return "image_too_large";
        default: return "image_unusable";
      }
    }
    const { bytes, identity } = result.files[0]!;
    const ms = (BigInt(identity.lastWriteTime) - 116444736000000000n) / 10000n;
    return { bytes, modified: new Date(Number(ms)).toISOString() };
  } catch { return "image_unusable"; }
}
