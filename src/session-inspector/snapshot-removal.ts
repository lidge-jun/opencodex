import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { sameFileIdentity } from "../lib/file-identity";
import { isWindowsReparsePoint, nativeReparseProbeApplies } from "../lib/private-sqlite-path";
import { darwinSnapshotNames } from "./snapshot-removal-darwin";
import { withWindowsSnapshotRemoval } from "./snapshot-removal-windows";

type Remove = (name: string) => void;

export class SnapshotRemovalUnsupported extends Error {}
export class InvalidSnapshotDirectory extends Error {}

export function supportsSnapshotRemoval(platform = process.platform, arch = process.arch): boolean {
  return platform === "linux" || platform === "darwin" || (platform === "win32" && arch === "x64");
}

/** Enumeration by handle on Windows also excludes native reparse tags. */
export function regularSnapshot(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isFile()) return undefined;
  if (nativeReparseProbeApplies(process.platform, process.arch) && isWindowsReparsePoint(path)) return undefined;
  return entry;
}

function withPosixSnapshotRemoval<T>(dir: string, expected: { dev: bigint; ino: bigint }, run: (names: Iterable<string>, remove: Remove) => T): T {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new Error("Snapshot handles unavailable");
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!sameFileIdentity(expected, fstatSync(fd, { bigint: true }))) throw new Error("Session storage changed");
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const open = (path: string) => dlopen(path, { unlinkat: { args: ["i32", "buffer", "i32"], returns: "i32" } });
    let libc: ReturnType<typeof open>;
    try {
      libc = open(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
    } catch {
      if (process.platform !== "linux") throw new Error("Snapshot handles unavailable");
      libc = open(process.arch === "x64" ? "/lib/ld-musl-x86_64.so.1" : "/lib/ld-musl-aarch64.so.1");
    }
    try {
      const names = process.platform === "darwin" ? darwinSnapshotNames(fd)
        : readdirSync("/proc/self/fd/" + fd, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
      return run(names, name => {
        if (libc.symbols.unlinkat(fd, Buffer.from(name + "\0"), 0) !== 0) throw new Error("Snapshot removal failed");
      });
    } finally {
      libc.close();
    }
  } finally {
    closeSync(fd);
  }
}

/** Use one directory observation for listing, identity checks and removal. */
export function snapshotDirectory(dir: string) {
  const inspector = dirname(dir);
  const inspect = (path: string) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()
      || (nativeReparseProbeApplies(process.platform, process.arch) && isWindowsReparsePoint(path)))) {
      throw new InvalidSnapshotDirectory("Invalid session storage directory");
    }
    return stat;
  };
  const parent = inspect(inspector);
  if (!parent) return undefined;
  const sessions = inspect(dir);
  if (!sessions) return undefined;

  const check = () => {
    const currentParent = inspect(inspector);
    const current = inspect(dir);
    if (!currentParent || !current || !parent.ino || !sessions.ino
        || !sameFileIdentity(parent, currentParent) || !sameFileIdentity(sessions, current)) {
      throw new Error("Session storage changed");
    }
  };
  const clear = (run: (names: Iterable<string>, remove: Remove) => boolean) => {
    function visit(names: Iterable<string>, remove: Remove) {
      check();
      const result = run(names, name => {
        if (!/^[A-Za-z0-9_-]{1,80}\.json(?:\.gz)?$/.test(name)) throw new Error("Invalid snapshot name");
        check();
        remove(name);
      });
      check();
      return result;
    }
    return process.platform === "win32"
      ? withWindowsSnapshotRemoval(dirname(inspector), parent, sessions, visit)
      : withPosixSnapshotRemoval(dir, sessions, visit);
  };
  // Unsupported backends still need to distinguish an empty store from saved files.
  const hasRegularSnapshot = (managed: (name: string) => boolean) => {
    check();
    const found = readdirSync(dir).some(name => managed(name) && regularSnapshot(join(dir, name)));
    check();
    return found;
  };
  return { dir, clear, hasRegularSnapshot };
}
